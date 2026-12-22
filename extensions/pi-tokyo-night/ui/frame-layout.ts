import { CURSOR_MARKER, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import {
  DEFAULT_TOKYO_NIGHT_PALETTE,
  type TokyoNightThemePalette,
} from "./theme-palette";
import { BOX } from "./ui-primitives";

export type FrameSegmentRole = "top" | "middle" | "bottom" | "standalone";

export interface FrameSegmentOptions {
  width: number;
  lines: readonly string[];
  frameEnabled: boolean;
  role: FrameSegmentRole;
  palette?: TokyoNightThemePalette;
  padUnframed?: boolean;
}

export interface FrameDockOptions {
  width: number;
  lines: readonly string[];
  frameEnabled: boolean;
  palette?: TokyoNightThemePalette;
  renderBottom?: () => readonly string[];
  recoverLines?: () => readonly string[];
  onBottomError?: (error: unknown) => void;
}

function safeWidth(width: number): number {
  return Number.isFinite(width) ? Math.max(0, Math.floor(width)) : 0;
}

export function getFrameContentWidth(
  width: number,
  frameEnabled: boolean,
): number {
  const outputWidth = safeWidth(width);
  return frameEnabled && outputWidth >= 2
    ? outputWidth - 2
    : outputWidth;
}

export function getMainSurfaceFrameRole(
  panelVisible: boolean,
): FrameSegmentRole {
  return panelVisible ? "middle" : "top";
}

function hasTopEdge(role: FrameSegmentRole): boolean {
  return role === "top" || role === "standalone";
}

function hasBottomEdge(role: FrameSegmentRole): boolean {
  return role === "bottom" || role === "standalone";
}

function frameColor(
  value: string,
  palette: TokyoNightThemePalette,
): string {
  return value.length > 0 ? palette.fg("frame", value) : "";
}

function renderEdge(
  width: number,
  edge: "top" | "bottom",
  palette: TokyoNightThemePalette,
): string {
  if (width === 0) return "";
  if (width === 1) return frameColor(edge === "top" ? BOX.tl : BOX.bl, palette);
  const left = edge === "top" ? BOX.tl : BOX.bl;
  const right = edge === "top" ? BOX.tr : BOX.br;
  return frameColor(`${left}${BOX.h.repeat(width - 2)}${right}`, palette);
}

function fitsExactly(line: string, width: number): boolean {
  if (width === 0 || line.length < width) return false;
  // Pi knows the width of its own cursor and selection markers.
  if (line.includes(CURSOR_MARKER)) {
    return !/[^\x00-\x7f❯]/.test(line) && visibleWidth(line) === width;
  }
  // For rain and simple prompts, UTF-16 length after removing SGR equals
  // terminal width (including two units for 🌙). Other text needs Pi's fitter.
  const plain = line.replace(/\x1b\[[0-9;]*m/g, "");
  return plain.length === width && !/[^\x20-\x7e·🌙❯]/u.test(plain);
}

function fitLine(line: string, width: number, pad: boolean): string {
  if (fitsExactly(line, width)) return line;
  const clipped = truncateToWidth(line, width);
  return pad
    ? clipped + " ".repeat(Math.max(0, width - visibleWidth(clipped)))
    : clipped;
}

/**
 * Render one vertical segment of the shared Tokyo Night frame. Adjacent
 * surfaces own complementary edges so the complete dock has one top and one
 * bottom border regardless of which main surface is active.
 */
export function renderFrameSegment(options: FrameSegmentOptions): string[] {
  const outputWidth = safeWidth(options.width);
  if (!options.frameEnabled) {
    return options.lines.map((line) =>
      fitLine(line, outputWidth, options.padUnframed ?? false)
    );
  }

  const palette = options.palette ?? DEFAULT_TOKYO_NIGHT_PALETTE;
  const contentWidth = getFrameContentWidth(outputWidth, true);
  const body = options.lines.map((line) => {
    const content = fitLine(line, contentWidth, true);
    return outputWidth >= 2
      ? frameColor(BOX.v, palette) + content + frameColor(BOX.v, palette)
      : content;
  });
  const result: string[] = [];
  if (hasTopEdge(options.role)) {
    result.push(renderEdge(outputWidth, "top", palette));
  }
  result.push(...body);
  if (hasBottomEdge(options.role)) {
    result.push(renderEdge(outputWidth, "bottom", palette));
  }
  return result;
}

/** Join a rendered main surface to its Status-owned bottom frame segment. */
export function composeFrameDock(options: FrameDockOptions): string[] {
  let lines = [...options.lines];
  try {
    const bottom = options.renderBottom?.() ?? [];
    if (bottom.length > 0) return [...lines, ...bottom];
  } catch (error) {
    try {
      options.onBottomError?.(error);
    } catch {
      // Error reporting must not prevent the shared frame from closing.
    }
    try {
      if (options.recoverLines) lines = [...options.recoverLines()];
    } catch {
      // Preserve the original main-surface rows if recovery itself fails.
    }
  }

  return [
    ...lines,
    ...renderFrameSegment({
      width: options.width,
      lines: [],
      frameEnabled: options.frameEnabled,
      role: "bottom",
      palette: options.palette,
    }),
  ];
}
