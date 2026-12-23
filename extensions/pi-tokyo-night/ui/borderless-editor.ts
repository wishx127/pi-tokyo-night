import { stripVTControlCharacters } from "node:util";
import {
  CustomEditor,
  type KeybindingsManager,
} from "@earendil-works/pi-coding-agent";
import { CURSOR_MARKER, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { EditorOptions, EditorTheme, TUI } from "@earendil-works/pi-tui";
import type { TokyoConfigManager } from "../core/config";
import { handleExtensionError } from "../core/errors";
import { isFullscreenTui, requestHostRender } from "../core/pi-compat";
import {
  composeFrameDock,
  getFrameContentWidth,
  getMainSurfaceFrameRole,
  renderFrameSegment,
} from "./frame-layout";
import type { TokyoNightThemePalette } from "./theme-palette";
import { BOX } from "./ui-primitives";

const FULLSCREEN_EDITOR_MIN_ROWS = 3;
// Pi truncates a scroll border to dots at very narrow widths. Keep a
// zero-width marker until the border's position tells us the direction.
const SCROLL_BORDER = "\x1b[0m";

type MouseBounds = { x: number; y: number; width: number; height: number };

export interface BorderlessEditorDependencies {
  config: TokyoConfigManager;
  getPalette?: () => TokyoNightThemePalette | undefined;
  getWorkingRows?: () => number;
  renderFullscreenStatus?: (width: number) => string[];
}

/**
 * Custom editor that owns only editor input and chrome rendering. Rain is a
 * sibling above-editor widget, so this component never inspects or modifies
 * host TUI implementation details.
 */
export class BorderlessEditor extends CustomEditor {
  private readonly dependencies: BorderlessEditorDependencies;
  private readonly tuiRef: TUI;
  private readonly hideBorder = (border: string) => /[↑↓.]/.test(border) ? SCROLL_BORDER : "";
  private statusRows = Infinity;
  private workingRows = 0;
  private measuredInput?: {
    width: number;
    rows: number;
    fullscreen: boolean;
    padding: number;
    promptWidth: number;
    config: object;
    text: string;
    height: number;
  };
  private disposed = false;
  private mouseLayout?: MouseBounds & {
    layoutWidth: number;
    inputRows: number;
    inputStart: number;
    menuStart: number;
  };

  constructor(
    tui: TUI,
    theme: EditorTheme,
    keybindings: KeybindingsManager,
    dependencies: BorderlessEditorDependencies,
    options?: EditorOptions,
  ) {
    super(tui, theme, keybindings, options);
    this.dependencies = dependencies;
    this.tuiRef = tui;
    this.borderColor = this.hideBorder;

    // Pi 0.80/0.82 have no mouse API. On newer hosts keep Pi in charge of
    // graphemes, scrolling, text selection and autocomplete.
    const editor = this as { handleMouse?(event: MouseBounds): unknown };
    const handleMouse = editor.handleMouse?.bind(this);
    if (handleMouse) {
      editor.handleMouse = (event) => {
        const layout = this.mouseLayout;
        if (!layout) return handleMouse(event);
        const x = event.x - layout.x;
        const y = event.y - layout.y;
        if (x < 0 || x >= layout.width || y < 0 || y >= layout.height) return undefined;
        // Input and menu scroll independently inside Pi's two borders.
        return handleMouse({
          ...event,
          x,
          y: y < layout.inputRows ? layout.inputStart + y : layout.menuStart + y - layout.inputRows,
          width: layout.layoutWidth,
          height: layout.menuStart + layout.height - layout.inputRows,
        });
      };
    }
  }

  dispose(): void {
    this.disposed = true;
    this.measuredInput = undefined;
  }

  invalidate(): void {
    super.invalidate();
    this.measuredInput = undefined;
  }

  setText(text: string): void {
    // Pi clears folded pastes even if the replacement has the same label.
    this.measuredInput = undefined;
    super.setText(text);
  }

  handleInput(data: string): void {
    // Deletion and undo can change which labels are atomic between renders.
    if (this.measuredInput?.text.includes("[paste #")) this.measuredInput = undefined;
    super.handleInput(data);
  }

  /** Reuse only the input height. Pi still paints the cursor and handles scrolling. */
  measureRows(width: number): number {
    const cached = this.measuredInput;
    const config = this.dependencies.config.get();
    try {
      if (
        cached && cached.width === width && cached.rows === this.tuiRef.terminal?.rows &&
        cached.fullscreen === isFullscreenTui(this.tuiRef) && cached.config === config &&
        (!cached.fullscreen || this.workingRows === (this.dependencies.getWorkingRows?.() ?? 0)) &&
        cached.padding === (this.getPaddingX?.() ?? 0) && this.isShowingAutocomplete?.() === false &&
        cached.text === this.getText() && (cached.promptWidth === 0 ||
          cached.promptWidth === visibleWidth(this.promptPrefix(this.dependencies.getPalette?.())))
      ) {
        if (!cached.fullscreen || this.statusRows === 0) return cached.height;
        const bottom = this.dependencies.renderFullscreenStatus?.(width);
        return cached.height + Math.min(this.statusRows, bottom?.length || Number(config.editorFrame));
      }
    } catch {
      // Let the normal render path handle theme or status errors and reserve recovery rows.
    }
    return this.render(width).length;
  }

  requestRender(force = false): void {
    if (!this.disposed) requestHostRender(this.tuiRef, force);
  }

  render(width: number): string[] {
    this.measuredInput = undefined;
    this.statusRows = Infinity;
    try {
      // Pi may copy the default editor appearance into a custom editor after
      // the factory returns. Re-assert the public borderColor field just
      // before rendering without locking its property descriptor.
      this.borderColor = this.hideBorder;
      const config = this.dependencies.config.get();
      this.workingRows = isFullscreenTui(this.tuiRef) ? this.dependencies.getWorkingRows?.() ?? 0 : 0;
      if (width < 10 && config.editorFrame) {
        const innerWidth = getFrameContentWidth(width, true);
        const top = config.panel ? 0 : 1;
        const input = this.renderPiEditor(innerWidth, { x: width >= 2 ? 1 : 0, y: top });
        const lines = renderFrameSegment({
          width,
          lines: input.lines,
          frameEnabled: true,
          role: getMainSurfaceFrameRole(config.panel),
          palette: this.dependencies.getPalette?.(),
        });
        if (width >= 2) {
          for (const [row, arrow] of input.hints) {
            lines[top + row] = lines[top + row].replace(BOX.v, arrow);
          }
        }
        return this.renderDockLines(lines, width, 0);
      }
      return this.renderEditorMode(width);
    } catch (error) {
      handleExtensionError(error, "BorderlessEditor render");
      return isFullscreenTui(this.tuiRef)
        ? this.fillFullscreenDockRows(this.renderPiEditor(width, { x: 0, y: 0 }).lines, width)
        : this.renderPiEditor(width).lines;
    }
  }

  private renderPiEditor(width: number, origin?: { x: number; y: number }) {
    // Pi needs two text columns to wrap a wide grapheme, plus its padding
    // or a cursor column. Clip only after Pi has computed the wrapped rows.
    const paddingX = (this as { getPaddingX?: () => number }).getPaddingX?.() ?? 0;
    const layoutWidth = Math.max(width, 3, 2 * paddingX + 2);
    let lines = super.render(layoutWidth);
    const hints = new Map<number, string>();
    this.mouseLayout = undefined;
    if (origin && lines.length >= 2) {
      const bottomBorder = lines.findIndex(
        (line, index) => index > 0 && (line.length === 0 || line === SCROLL_BORDER),
      );
      if (bottomBorder !== -1) {
        let input = lines.slice(1, bottomBorder);
        let inputOffset = 0;
        let menu = lines.slice(bottomBorder + 1);
        let menuOffset = 0;
        const rows = this.tuiRef.terminal?.rows;
        if ((menu.length || this.workingRows) && Number.isFinite(rows) && rows > 0) {
          // Pi can clip the loader before the editor. Reserve its wrapped rows
          // first. With an idle menu, leave two rows for other widgets.
          const widgetRows = menu.length ? Math.max(2, this.workingRows) : this.workingRows;
          const overhead = isFullscreenTui(this.tuiRef)
            ? 2 + Number(this.dependencies.config.get().editorFrame) + widgetRows
            : 0;
          // An active menu still consumes Enter even if all its rows are clipped.
          // Keep the cursor and one candidate before spending space on context.
          const candidateRows = Number(menu.length > 0);
          const budget = Math.max(1 + candidateRows, Math.floor(rows) - overhead);
          const inputRows = budget - candidateRows;
          if (input.length > inputRows) {
            const cursor = input.findIndex(line => line.includes(CURSOR_MARKER));
            inputOffset = Math.max(0, cursor - inputRows + 1);
            input = input.slice(inputOffset, inputOffset + inputRows);
          }
          const available = budget - input.length;
          if (menu.length > available) {
            const selected = menu.findIndex((line) => stripVTControlCharacters(line).trimStart().startsWith("→ "));
            menuOffset = Math.max(0, selected - available + 1);
            menu = menu.slice(menuOffset, menuOffset + available);
          }
          this.statusRows = available - menu.length;
        }
        if (inputOffset > 0 || lines[0] === SCROLL_BORDER) hints.set(0, "↑");
        if (inputOffset + input.length < bottomBorder - 1 || lines[bottomBorder] === SCROLL_BORDER) {
          hints.set(input.length - 1, "↓");
        }
        lines = [...input, ...menu];
        this.mouseLayout = {
          ...origin, width, height: lines.length, layoutWidth, inputRows: input.length,
          inputStart: 1 + inputOffset, menuStart: bottomBorder + 1 + menuOffset,
        };
      } else {
        lines = lines.slice(1);
      }
    }
    if (layoutWidth !== width) lines = lines.map((line) => truncateToWidth(line, width, ""));
    return { lines, hints };
  }

  /** Regular mode renders the status widget separately, after the editor. */
  fitStatusLines(lines: string[]): string[] {
    if (lines.length <= this.statusRows) return lines;
    // In the last available row prefer a status line to a decorative edge.
    if (this.statusRows < 2 || !this.dependencies.config.get().editorFrame) {
      return lines.slice(0, this.statusRows);
    }
    return [...lines.slice(0, this.statusRows - 1), lines[lines.length - 1]];
  }

  private renderDockLines(lines: string[], width: number, promptWidth: number): string[] {
    const fullscreen = isFullscreenTui(this.tuiRef);
    const rows = this.tuiRef.terminal?.rows;
    const { editorFrame, panel } = this.dependencies.config.get();
    if (Number.isFinite(rows) && rows > 0) {
      if (panel && lines.length <= rows && this.isShowingAutocomplete?.() === false) {
        this.measuredInput = {
          width, rows, fullscreen, promptWidth, padding: this.getPaddingX?.() ?? 0,
          config: this.dependencies.config.get(), text: this.getText(), height: lines.length,
        };
      }
      // Rain owns the shared top edge when enabled. Fullscreen also reserves
      // one transcript row and a spacer above the widgets.
      const reserved = (editorFrame && panel ? 1 : 0) + (fullscreen ? 2 : 0);
      this.statusRows = Math.min(this.statusRows, Math.max(0, Math.floor(rows) - reserved - lines.length));
      if (!fullscreen && lines.length > rows) {
        // Pi scrolls the regular screen to the last row. Limit trailing
        // autocomplete entries when even the editor alone is too tall.
        const cursor = lines.findIndex((line) => line.includes(CURSOR_MARKER));
        if (cursor >= 0) return lines.slice(0, cursor + rows);
      }
    }
    if (!fullscreen || this.statusRows === 0) return lines;
    // Compose fullscreen status inside Pi's minimum-height editor dock.
    return composeFrameDock({
      width,
      lines,
      frameEnabled: editorFrame,
      palette: this.dependencies.getPalette?.(),
      renderBottom: () =>
        this.fitStatusLines(this.dependencies.renderFullscreenStatus?.(width) ?? []),
      recoverLines: () => this.fillFullscreenDockRows(lines, width),
      onBottomError: (error) => {
        handleExtensionError(error, "BorderlessEditor fullscreen status render");
      },
    });
  }

  private fillFullscreenDockRows(lines: string[], width: number): string[] {
    const missingRows = Math.max(0, FULLSCREEN_EDITOR_MIN_ROWS - lines.length);
    if (missingRows === 0) return lines;

    const outputWidth = Math.max(1, Math.floor(width));
    const frameEnabled = this.dependencies.config.get().editorFrame;
    return [
      ...lines,
      ...renderFrameSegment({
        width: outputWidth,
        lines: Array.from({ length: missingRows }, () => ""),
        frameEnabled,
        role: "middle",
        palette: this.dependencies.getPalette?.(),
        padUnframed: true,
      }),
    ];
  }

  private promptPrefix(palette?: TokyoNightThemePalette): string {
    return ` ${palette?.fg("prompt", "❯") ?? "❯"} `;
  }

  private renderEditorMode(width: number): string[] {
    const config = this.dependencies.config.get();
    const frameEnabled = config.editorFrame;
    const palette = this.dependencies.getPalette?.();
    const promptPrefix = this.promptPrefix(palette);
    const promptWidth = visibleWidth(promptPrefix);
    const continuationPrefix = " ".repeat(promptWidth);
    const innerWidth = Math.max(
      1,
      getFrameContentWidth(width, frameEnabled),
    );
    const contentWidth = Math.max(1, innerWidth - promptWidth);
    const { lines, hints } = this.renderPiEditor(contentWidth, {
      x: promptWidth + (frameEnabled ? 1 : 0),
      y: frameEnabled && !config.panel ? 1 : 0,
    });

    const result: string[] = [];
    for (const [row, line] of lines.entries()) {
      const arrow = hints.get(row);
      const prefix = arrow
        ? ` ${palette?.fg("prompt", arrow) ?? arrow} `
        : row === 0 ? promptPrefix : continuationPrefix;
      result.push(`${prefix}${line}`);
    }
    const framed = renderFrameSegment({
      width,
      lines: result,
      frameEnabled,
      role: getMainSurfaceFrameRole(config.panel),
      palette,
    });
    return this.renderDockLines(framed, width, promptWidth);
  }

}
