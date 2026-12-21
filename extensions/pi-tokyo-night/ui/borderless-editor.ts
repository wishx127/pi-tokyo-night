import {
  CustomEditor,
  type KeybindingsManager,
} from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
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

const FULLSCREEN_EDITOR_MIN_ROWS = 3;

type MouseBounds = { x: number; y: number; width: number; height: number };

export interface BorderlessEditorDependencies {
  config: TokyoConfigManager;
  getPalette?: () => TokyoNightThemePalette | undefined;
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
  private readonly emptyBorderColor = () => "";
  private disposed = false;
  private mouseLayout?: MouseBounds & { layoutWidth: number; bottomBorder: number };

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
    this.borderColor = this.emptyBorderColor;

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
        // Pi counts its top border and, before autocomplete, its bottom border.
        return handleMouse({
          ...event,
          x,
          y: y + (y + 1 >= layout.bottomBorder ? 2 : 1),
          width: layout.layoutWidth,
          height: layout.height + 2,
        });
      };
    }
  }

  dispose(): void {
    this.disposed = true;
  }

  requestRender(force = false): void {
    if (!this.disposed) requestHostRender(this.tuiRef, force);
  }

  render(width: number): string[] {
    try {
      // Pi may copy the default editor appearance into a custom editor after
      // the factory returns. Re-assert the public borderColor field just
      // before rendering without locking its property descriptor.
      this.borderColor = this.emptyBorderColor;
      const config = this.dependencies.config.get();
      if (width < 10 && config.editorFrame) {
        const innerWidth = getFrameContentWidth(width, true);
        const lines = renderFrameSegment({
          width,
          lines: this.renderPiEditor(innerWidth, {
            x: width >= 2 ? 1 : 0,
            y: config.panel ? 0 : 1,
          }),
          frameEnabled: true,
          role: getMainSurfaceFrameRole(config.panel),
          palette: this.dependencies.getPalette?.(),
        });
        return isFullscreenTui(this.tuiRef)
          ? this.renderFullscreenDockLines(lines, width)
          : lines;
      }
      return this.renderFullscreenDockLines(
        this.renderEditorMode(width),
        width,
      );
    } catch (error) {
      handleExtensionError(error, "BorderlessEditor render");
      return isFullscreenTui(this.tuiRef)
        ? this.fillFullscreenDockRows(this.renderPiEditor(width, { x: 0, y: 0 }), width)
        : this.renderPiEditor(width);
    }
  }

  private renderPiEditor(width: number, origin?: { x: number; y: number }): string[] {
    // Pi needs two text columns to wrap a wide grapheme, plus its padding
    // or a cursor column. Clip only after Pi has computed the wrapped rows.
    const paddingX = (this as { getPaddingX?: () => number }).getPaddingX?.() ?? 0;
    const layoutWidth = Math.max(width, 3, 2 * paddingX + 2);
    let lines = super.render(layoutWidth);
    this.mouseLayout = undefined;
    if (origin && lines.length >= 2) {
      const bottomBorder = lines.findIndex((line, index) => index > 0 && line.length === 0);
      if (bottomBorder !== -1) {
        this.mouseLayout = { ...origin, width, height: lines.length - 2, layoutWidth, bottomBorder };
        lines = [...lines.slice(1, bottomBorder), ...lines.slice(bottomBorder + 1)];
      } else {
        lines = lines.slice(1);
      }
    }
    return layoutWidth === width
      ? lines
      : lines.map((line) => truncateToWidth(line, width, ""));
  }

  /**
   * Pi fullscreen reserves a minimum-height editor dock. Compose Tokyo status
   * into the same component so the host cannot pad between editor content and
   * the below-editor status widget.
   */
  private renderFullscreenDockLines(lines: string[], width: number): string[] {
    if (!isFullscreenTui(this.tuiRef)) return lines;
    return composeFrameDock({
      width,
      lines,
      frameEnabled: this.dependencies.config.get().editorFrame,
      palette: this.dependencies.getPalette?.(),
      renderBottom: () =>
        this.dependencies.renderFullscreenStatus?.(width) ?? [],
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

  private renderEditorMode(width: number): string[] {
    const config = this.dependencies.config.get();
    const frameEnabled = config.editorFrame;
    const palette = this.dependencies.getPalette?.();
    const promptPrefix = ` ${palette?.fg("prompt", "❯") ?? "❯"} `;
    const promptWidth = visibleWidth(promptPrefix);
    const continuationPrefix = " ".repeat(promptWidth);
    const innerWidth = Math.max(
      1,
      getFrameContentWidth(width, frameEnabled),
    );
    const contentWidth = Math.max(1, innerWidth - promptWidth);
    const lines = this.renderPiEditor(contentWidth, {
      x: promptWidth + (frameEnabled ? 1 : 0),
      y: frameEnabled && !config.panel ? 1 : 0,
    });

    const result: string[] = [];
    let first = true;
    for (const line of lines) {
      const prefix = first ? promptPrefix : continuationPrefix;
      const content = truncateToWidth(`${prefix}${line}`, innerWidth);
      result.push(content);
      first = false;
    }
    return renderFrameSegment({
      width,
      lines: result,
      frameEnabled,
      role: getMainSurfaceFrameRole(config.panel),
      palette,
    });
  }

}
