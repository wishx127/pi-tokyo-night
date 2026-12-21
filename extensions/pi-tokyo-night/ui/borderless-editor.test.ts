import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CustomEditor, type KeybindingsManager } from "@earendil-works/pi-coding-agent";
import { visibleWidth, type EditorTheme, type TUI } from "@earendil-works/pi-tui";
import * as errors from "../core/errors";
import { buildStatusWidgetLines } from "../extension";
import { renderRainPanelLines } from "../rain/rain-panel";
import { BorderlessEditor } from "./borderless-editor";
import { createTokyoNightPalette } from "./theme-palette";
import type { Theme } from "@earendil-works/pi-coding-agent";

const EditorProto = Object.getPrototypeOf(CustomEditor.prototype) as {
  render(width: number): string[];
  handleMouse(event: ReturnType<typeof mouseEvent>): unknown;
};

function mouseEvent(x: number, y: number, width: number, height: number, type: "click" | "drag" = "click") {
  return {
    type, button: "left", x, y, width, height, screenX: x, screenY: y + 10,
    shift: false, ctrl: false, alt: false,
  } as const;
}

const frameAnsi = "\x1b[38;2;61;53;119m";
const palette = createTokyoNightPalette({
  fg: (_color: string, text: string) => `${frameAnsi}${text}\x1b[39m`,
  bg: (_color: string, text: string) => text,
} as unknown as Theme);

const configShape = (panel: boolean, editorFrame: boolean) => ({
  panel,
  editorFrame,
  codexQuota: false,
  kimiQuota: true,
  iconMode: "ascii" as const,
  statusModules: {},
  rainRows: 3,
  rainTickMs: 130,
  maxRainDrops: 25,
});

function makeEditor(
  panel = false,
  editorFrame = true,
  tui: { requestRender: (...args: any[]) => void; mode?: "regular" | "fullscreen" } = { requestRender: vi.fn() },
  renderFullscreenStatus?: (width: number) => string[],
  paddingX = 0,
) {
  const config = { get: vi.fn(() => configShape(panel, editorFrame)) };
  const editor = new BorderlessEditor(
    tui as unknown as TUI,
    {} as EditorTheme,
    {} as KeybindingsManager,
    {
      config: config as any,
      getPalette: () => palette,
      renderFullscreenStatus,
    },
    { paddingX },
  );
  return { editor: editor as BorderlessEditor & typeof EditorProto, config, tui };
}

describe.skipIf(!EditorProto.handleMouse)("BorderlessEditor mouse input", () => {
  afterEach(() => vi.restoreAllMocks());

  it.each([
    // panel, frame, width, padding, click column and row
    [false, true, 40, 0, 6, 1],
    [true, true, 40, 1, 7, 0],
    [false, false, 40, 0, 5, 0],
    [true, true, 8, 0, 3, 0],
  ] as const)("maps wide text with panel=%s frame=%s width=%i padding=%i", (panel, frame, width, padding, x, y) => {
    const tui = { requestRender: vi.fn(), terminal: { rows: 24 } };
    const { editor } = makeEditor(panel, frame, tui, undefined, padding);
    editor.setText("你abc\ndef");
    const lines = editor.render(width);
    const event = mouseEvent(x, y, width, lines.length);

    expect(editor.handleMouse(event)).toMatchObject({ handled: true, focus: true });
    expect(editor.getCursor()).toEqual({ line: 0, col: 1 });
    expect(editor.handleMouse({ ...event, type: "drag" })).toBeUndefined();
  });

  it("tracks wrapping after a resize and excludes fullscreen status and frame cells", () => {
    const tui = { requestRender: vi.fn(), mode: "fullscreen" as const, terminal: { rows: 24 } };
    const { editor } = makeEditor(false, true, tui, () => ["status", "bottom"]);
    editor.setText("abcdefgh");
    editor.render(40);
    const lines = editor.render(8);
    editor.handleMouse(mouseEvent(2, 2, 8, lines.length));
    expect(editor.getCursor()).toEqual({ line: 0, col: 6 });
    for (const [x, y] of [[0, 1], [7, 1], [3, 0], [3, 3]]) {
      expect(editor.handleMouse(mouseEvent(x, y, 8, lines.length))).toBeUndefined();
    }
    expect(editor.getCursor()).toEqual({ line: 0, col: 6 });
  });

  it("restores both removed Pi borders for autocomplete without changing screen coordinates", () => {
    vi.spyOn(EditorProto, "render").mockReturnValue(["", "input", "", "item1", "item2"]);
    const nativeMouse = vi.spyOn(EditorProto, "handleMouse").mockReturnValue({ handled: true });
    const { editor } = makeEditor(true, true);
    const lines = editor.render(40);
    const event = mouseEvent(6, 1, 40, lines.length);
    editor.handleMouse(event);
    expect(nativeMouse).toHaveBeenCalledWith({ ...event, x: 2, y: 3, width: 35, height: 5 });
  });
});

describe("BorderlessEditor public composition", () => {
  beforeEach(() => {
    vi.spyOn(EditorProto, "render").mockImplementation((width) => [
      "",
      " ".repeat(Math.max(1, width)),
      "",
    ]);
  });

  afterEach(() => vi.restoreAllMocks());

  it("leaves the host TUI methods untouched while rendering through the public editor API", () => {
    const requestRender = vi.fn();
    const host = new Proxy({ requestRender }, {
      set: () => { throw new Error("host mutation"); },
    });
    const { editor } = makeEditor(false, true, host);
    // The editor was constructed with a raw public TUI-like object; a redraw
    // is a direct call and never captures or replaces a host method.
    editor.requestRender();
    expect(requestRender).toHaveBeenCalledOnce();
    expect(() => host.requestRender()).not.toThrow();
  });

  it("composes Rain, Editor, and Status as one bounded, uniformly colored frame", () => {
    const { editor } = makeEditor(true, true);
    const lines = [
      ...renderRainPanelLines({
        width: 40,
        frameEnabled: true,
        rainRows: 1,
        snapshot: { drops: [], stars: [] },
        palette,
      }),
      ...editor.render(40),
      ...buildStatusWidgetLines(40, "status", true, palette),
    ];
    const output = lines.join("\n");
    const plain = lines.map((line) =>
      line.replace(/\x1b\[[0-9;]*m/g, "")
    );

    expect(output.match(/╭/g)).toHaveLength(1);
    expect(output.match(/╰/g)).toHaveLength(1);
    expect(lines.every((line) => visibleWidth(line) === 40)).toBe(true);
    expect(lines.every((line) => line.startsWith(frameAnsi))).toBe(true);
    expect(
      plain.slice(1, -1).every((line) =>
        line.startsWith("│") && line.endsWith("│")
      ),
    ).toBe(true);
  });

  it("does not render an editor top border when the permanent rain panel is on", () => {
    const { editor } = makeEditor(true, true);
    const lines = editor.render(40).join("\n");
    expect(lines).not.toMatch(/╭─+╮/);
    expect(lines).toContain("❯");
  });

  it("renders the input prompt with the active Theme accent", () => {
    const activeTheme = {
      fg: vi.fn((color: string, text: string) => `<fg:${color}>${text}</fg:${color}>`),
    } as unknown as Theme;
    const config = { get: vi.fn(() => configShape(false, true)) };
    const editor = new BorderlessEditor(
      { requestRender: vi.fn() } as unknown as TUI,
      {} as EditorTheme,
      {} as KeybindingsManager,
      {
        config: config as any,
        getPalette: () => createTokyoNightPalette(activeTheme),
      },
    );

    expect(editor.render(40).join("\n")).toContain(
      "<fg:accent>❯</fg:accent>",
    );
    expect(activeTheme.fg).toHaveBeenCalledWith("accent", "❯");
  });

  it("composes fullscreen status rows inside the editor dock", () => {
    const renderFullscreenStatus = vi.fn(() => ["status row", "status bottom"]);
    const { editor } = makeEditor(
      true,
      true,
      { requestRender: vi.fn(), mode: "fullscreen" },
      renderFullscreenStatus,
    );

    const lines = editor.render(40);

    expect(renderFullscreenStatus).toHaveBeenCalledWith(40);
    expect(lines).toHaveLength(3);
    expect(lines.slice(-2)).toEqual(["status row", "status bottom"]);
  });

  it("does not compose fullscreen status rows in regular mode", () => {
    const renderFullscreenStatus = vi.fn(() => ["status row", "status bottom"]);
    const { editor } = makeEditor(
      true,
      true,
      { requestRender: vi.fn(), mode: "regular" },
      renderFullscreenStatus,
    );

    const lines = editor.render(40);

    expect(renderFullscreenStatus).not.toHaveBeenCalled();
    expect(lines).toHaveLength(1);
  });

  it("wraps typed text inside the narrow frame using Pi's editor layout", () => {
    vi.mocked(EditorProto.render).mockRestore();
    const tui = { requestRender: vi.fn(), terminal: { rows: 24 } };
    const { editor } = makeEditor(true, true, tui);
    editor.setText("ABCDEFGH");

    const lines = editor.render(8);

    expect(lines.every((line) => visibleWidth(line) === 8)).toBe(true);
    expect(lines.join("").replace(/[^A-Z]/g, "")).toBe("ABCDEFGH");
  });

  it.each([
    [true, 0, 4], [true, 1, 5], [true, 3, 12],
    [false, 0, 5], [false, 1, 6],
  ] as const)("keeps wide text in narrow editors (frame=%s, padding=%i, width=%i)", (frame, padding, width) => {
    vi.mocked(EditorProto.render).mockRestore();
    const error = vi.spyOn(errors, "handleExtensionError").mockImplementation(() => {});
    const tui = { requestRender: vi.fn(), terminal: { rows: 24 } };
    const { editor } = makeEditor(true, frame, tui, undefined, padding);
    editor.setText("你好世界");

    const lines = editor.render(width);

    expect(error).not.toHaveBeenCalled();
    expect(lines.every((line) => visibleWidth(line) <= width)).toBe(true);
    expect(lines.join("").replace(/[^你好世界]/g, "")).toBe("你好世界");
    if (frame) expect(lines.every((line) => line.includes("│"))).toBe(true);
  });

  it("bounds wide text even when no full grapheme fits", () => {
    vi.mocked(EditorProto.render).mockRestore();
    const error = vi.spyOn(errors, "handleExtensionError").mockImplementation(() => {});
    const tui = { requestRender: vi.fn(), terminal: { rows: 24 } };
    for (const frame of [true, false]) {
      const { editor } = makeEditor(true, frame, tui);
      editor.setText("你好世界");
      for (const width of [1, 2, 3]) {
        expect(editor.render(width).every((line) => visibleWidth(line) <= width)).toBe(true);
      }
    }
    expect(error).not.toHaveBeenCalled();
  });

  it("keeps the shared top and side edges through the narrow regular fallback", () => {
    const { editor } = makeEditor(
      false,
      true,
      { requestRender: vi.fn(), mode: "regular" },
    );

    const lines = editor.render(8);
    const output = lines.join("\n");

    expect(output).toContain("╭");
    expect(output).toContain("╮");
    expect(output).toContain("│");
    expect(output).not.toContain("╰");
  });

  it("keeps fullscreen status visible through the narrow editor fallback", () => {
    const renderFullscreenStatus = vi.fn(() => ["status row", "status bottom"]);
    const { editor } = makeEditor(
      true,
      true,
      { requestRender: vi.fn(), mode: "fullscreen" },
      renderFullscreenStatus,
    );

    const lines = editor.render(8);

    expect(renderFullscreenStatus).toHaveBeenCalledWith(8);
    expect(lines).not.toContain("");
    expect(lines.slice(-2)).toEqual(["status row", "status bottom"]);
  });

  it("follows a runtime renderer switch without duplicating status rows", () => {
    const renderFullscreenStatus = vi.fn(() => ["status row", "status bottom"]);
    const tui = { requestRender: vi.fn(), mode: "regular" as "regular" | "fullscreen" };
    const { editor } = makeEditor(true, true, tui, renderFullscreenStatus);

    expect(editor.render(40)).toHaveLength(1);
    tui.mode = "fullscreen";
    expect(editor.render(40)).toHaveLength(3);
    tui.mode = "regular";
    expect(editor.render(40)).toHaveLength(1);
    expect(renderFullscreenStatus).toHaveBeenCalledOnce();
  });

  it("keeps fullscreen dock rows framed when status rendering fails", () => {
    const error = vi.spyOn(errors, "handleExtensionError").mockImplementation(() => {});
    const failure = new Error("status failure");
    const renderFullscreenStatus = vi.fn(() => {
      throw failure;
    });
    const { editor } = makeEditor(
      true,
      true,
      { requestRender: vi.fn(), mode: "fullscreen" },
      renderFullscreenStatus,
    );

    const lines = editor.render(40);

    expect(error).toHaveBeenCalledWith(failure, "BorderlessEditor fullscreen status render");
    expect(lines).toHaveLength(4);
    expect(lines).not.toContain("");
    expect(lines.slice(0, -1).every((line) => line.includes("│"))).toBe(true);
    expect(lines.at(-1)).toContain("╰");
    expect(lines.at(-1)).toContain("╯");
  });

  it("keeps plain mode free of box chrome", () => {
    const { editor } = makeEditor(false, false);
    const lines = editor.render(40).join("\n");
    expect(lines).toContain("❯");
    expect(lines).not.toMatch(/[╭╮╰╯│─]/);
  });

  it("always delegates editor input to the public CustomEditor behavior", () => {
    const superInput = vi.spyOn(CustomEditor.prototype, "handleInput").mockImplementation(() => {});
    const { editor } = makeEditor();

    editor.handleInput("x");
    editor.handleInput("down");

    expect(superInput).toHaveBeenNthCalledWith(1, "x");
    expect(superInput).toHaveBeenNthCalledWith(2, "down");
  });
});
