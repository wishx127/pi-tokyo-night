import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CustomEditor, type KeybindingsManager } from "@earendil-works/pi-coding-agent";
import { CURSOR_MARKER, truncateToWidth, visibleWidth, type EditorTheme, type TUI } from "@earendil-works/pi-tui";
import * as errors from "../core/errors";
import { buildStatusWidgetLines } from "../extension";
import { renderRainPanelLines } from "../rain/rain-panel";
import { BorderlessEditor } from "./borderless-editor";
import { createTokyoNightPalette } from "./theme-palette";
import type { Theme } from "@earendil-works/pi-coding-agent";

vi.mock("@earendil-works/pi-tui", async (importOriginal) => {
  const tui = await importOriginal<typeof import("@earendil-works/pi-tui")>();
  return { ...tui, truncateToWidth: vi.fn(tui.truncateToWidth) };
});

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
  getWorkingRows?: () => number,
) {
  const config = { get: vi.fn(() => configShape(panel, editorFrame)) };
  const editor = new BorderlessEditor(
    tui as unknown as TUI,
    {} as EditorTheme,
    { matches: () => false } as unknown as KeybindingsManager,
    {
      config: config as any,
      getPalette: () => palette,
      renderFullscreenStatus,
      getWorkingRows,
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

describe("BorderlessEditor scroll hints", () => {
  const text = Array.from({ length: 16 }, (_, row) => "L" + String(row + 1).padStart(2, "0")).join("\n");

  it.each([
    ["regular", true, 40],
    ["fullscreen", false, 40],
    ["regular", true, 8],
  ] as const)("marks only hidden input in %s (frame=%s, width=%i)", (mode, frame, width) => {
    const tui = { requestRender: vi.fn(), mode, terminal: { rows: 28 } };
    const { editor } = makeEditor(true, frame, tui);
    editor.focused = true;
    editor.setText(text);
    const render = () => {
      const lines = editor.render(width);
      expect(lines.every((line) => visibleWidth(line) <= width)).toBe(true);
      expect(lines.join("")).toContain(CURSOR_MARKER);
      return lines.map((line) => line.replace(/\x1b\[[0-9;]*m/g, ""));
    };
    const last = render();
    expect(last).toHaveLength(8);
    expect(last[0]).toContain(width === 8 ? "↑L09" : " ↑ L09");
    expect(last.join("")).not.toContain("↓");

    for (let i = 0; i < 9; i++) editor.handleInput("\x1b[A");
    const middle = render();
    expect(middle[0]).toContain("↑");
    expect(middle[7]).toContain(width === 8 ? "↓L14" : " ↓ L14");

    for (let i = 0; i < 6; i++) editor.handleInput("\x1b[A");
    const first = render();
    expect(first.join("")).not.toContain("↑");
    expect(first[7]).toContain("↓");
    expect(first[7]).toContain("L08");

    tui.terminal.rows = 60;
    const expanded = render();
    expect(expanded).toHaveLength(16);
    expect(expanded.join("")).not.toMatch(/[↑↓]/);
    expect(editor.getText()).toBe(text);
  });

  it("tracks wrapped rows without adding line breaks to the input", () => {
    const tui = { requestRender: vi.fn(), terminal: { rows: 8 } };
    const { editor } = makeEditor(true, true, tui);
    const input = "中".repeat(24);
    editor.setText(input);
    const lines = editor.render(12);
    expect(lines).toHaveLength(5);
    expect(lines[0]).toContain("↑");
    expect(editor.render(80).join("")).not.toMatch(/[↑↓]/);
    expect(editor.getText()).toBe(input);
  });

  it.skipIf(!EditorProto.handleMouse)("leaves scrolled text click targets in their original columns", () => {
    const tui = { requestRender: vi.fn(), terminal: { rows: 28 } };
    const { editor } = makeEditor(true, true, tui);
    editor.setText(text);
    const lines = editor.render(40);
    expect(lines[0]).toContain("↑");
    expect(editor.handleMouse(mouseEvent(2, 0, 40, lines.length))).toBeUndefined();
    editor.handleMouse(mouseEvent(5, 0, 40, lines.length));
    expect(editor.getCursor()).toEqual({ line: 8, col: 1 });
  });
});

describe("BorderlessEditor short terminals", () => {
  it.each(["regular", "fullscreen"] as const)("reuses a stable folded paste height in %s mode", (mode) => {
    const tui = { requestRender: vi.fn(), mode, terminal: { rows: 12 } };
    let workingRows = 0;
    const { editor, config } = makeEditor(true, true, tui, () => ["status", "bottom"], 0, () => workingRows);
    config.get.mockReturnValue(config.get());
    editor.setText("draft ".repeat(60));
    editor.handleInput("\x1b[200~" + "y".repeat(1001) + "\x1b[201~");
    expect(editor.getText()).toContain("[paste #");
    const height = editor.render(120).length;
    const native = vi.spyOn(EditorProto, "render");
    try {
      for (let tick = 0; tick < 25; tick++) expect(editor.measureRows(120)).toBe(height);
      expect(native).not.toHaveBeenCalled();
      expect(editor.measureRows(40)).toBe(editor.render(40).length);
      workingRows = 4;
      expect(editor.measureRows(40)).toBe(editor.render(40).length);
      tui.terminal.rows = 35;
      expect(editor.measureRows(40)).toBe(editor.render(40).length);
    } finally {
      native.mockRestore();
    }
  });

  it("remeasures when deletion and undo change a paste marker without changing its label", () => {
    const tui = { requestRender: vi.fn(), terminal: { rows: 35 } };
    const { editor, config } = makeEditor(true, true, tui);
    config.get.mockReturnValue(config.get());
    const prefix = "x".repeat(14);
    const suffix = "z".repeat(20);
    editor.setText(suffix);
    editor.handleInput("\x01"); // Home
    editor.insertTextAtCursor(prefix);
    editor.handleInput("\x1b[200~" + "y".repeat(1001) + "\x1b[201~");
    const draft = editor.getText();
    editor.render(40);
    editor.handleInput("\x7f");
    editor.insertTextAtCursor(draft.slice(prefix.length, -suffix.length));
    expect(editor.getText()).toBe(draft);
    expect(editor.measureRows(40)).toBe(editor.render(40).length);
    editor.handleInput("\x1f"); // Undo the insertion and deletion before the next frame.
    editor.handleInput("\x1f");
    expect(editor.getText()).toBe(draft);
    expect(editor.measureRows(40)).toBe(editor.render(40).length);
  });

  it("rechecks wrapping after a live paste marker becomes ordinary text", () => {
    const tui = { requestRender: vi.fn(), terminal: { rows: 35 } };
    const { editor, config } = makeEditor(true, true, tui);
    config.get.mockReturnValue(config.get());
    editor.setText("x".repeat(14));
    editor.handleInput("\x1b[200~" + "y".repeat(1001) + "\x1b[201~");
    editor.insertTextAtCursor("z".repeat(20));
    editor.render(40);
    editor.setText(editor.getText());
    expect(editor.measureRows(40)).toBe(editor.render(40).length);
  });

  it("measures the actual fullscreen dock through mode switches and status failures", () => {
    const tui = { requestRender: vi.fn(), terminal: { rows: 6 }, mode: "regular" as "regular" | "fullscreen" };
    const status = vi.fn(() => ["model", "usage", "context", "bottom"]);
    const { editor, config } = makeEditor(true, true, tui, status);
    config.get.mockReturnValue(config.get());
    editor.render(40);
    tui.mode = "fullscreen";
    expect(editor.measureRows(40)).toBe(editor.render(40).length);
    status.mockReturnValue(["status"]);
    expect(editor.measureRows(40)).toBe(2);
    const error = vi.spyOn(errors, "handleExtensionError").mockImplementation(() => {});
    try {
      status.mockImplementation(() => { throw new Error("status failed"); });
      expect(editor.measureRows(40)).toBe(editor.render(40).length);
    } finally {
      error.mockRestore();
    }
  });

  it.each([1, 5])("reserves fullscreen working rows before status with %i input lines", (count) => {
    const tui = { requestRender: vi.fn(), mode: "fullscreen" as const, terminal: { rows: count + 7 } };
    const status = buildStatusWidgetLines(80, ["model", "usage"], true, palette);
    let workingRows = 0;
    const { editor, config } = makeEditor(true, true, tui, () => status, 0, () => workingRows);
    config.get.mockReturnValue(config.get());
    editor.focused = true;
    editor.setText(Array.from({ length: count }, (_, i) => "Row" + (i + 1)).join("\n"));
    expect(editor.render(80).slice(count)).toEqual(status);

    // The same draft shares the screen with a loader, then a wrapped tool name.
    for (const [working, expected] of [[2, 2], [3, 1], [0, 3]]) {
      workingRows = working;
      expect(editor.measureRows(80)).toBe(count + expected);
      const lines = editor.render(80);
      expect(lines.length + working + 3).toBeLessThanOrEqual(tui.terminal.rows);
      expect(lines[count - 1]).toContain(CURSOR_MARKER);
      expect(lines[count]).toContain("model");
      expect(lines.join("").includes("usage")).toBe(working === 0);
    }
  });

  it("keeps the cursor in a short working viewport and restores the entire draft", () => {
    const tui = { requestRender: vi.fn(), mode: "fullscreen" as "fullscreen" | "regular", terminal: { rows: 8 } };
    const { editor } = makeEditor(true, true, tui, () => ["model", "usage"], 0, () => 2);
    editor.focused = true;
    const draft = "One\nTwo\nThree\nFour\nFive";
    editor.setText(draft);
    const lines = editor.render(80);
    expect(lines).toHaveLength(3);
    expect(lines[0]).toContain("↑");
    expect(lines[2]).toContain(CURSOR_MARKER);
    for (let i = 0; i < 4; i++) editor.handleInput("\x1b[A");
    const first = editor.render(80);
    expect(first[0]).toContain(CURSOR_MARKER);
    expect(first[2]).toContain("↓");
    tui.mode = "regular";
    expect(editor.render(80)).toHaveLength(5);
    expect(editor.fitStatusLines(["model", "usage"])).toHaveLength(2);
    tui.mode = "fullscreen";
    tui.terminal.rows = 20;
    expect(editor.render(80)).toHaveLength(7);
    expect(editor.getText()).toBe(draft);
  });

  function makeCompletingEditor(
    mode: "regular" | "fullscreen", rows: number, count: number, prefix = "/", getWorkingRows?: () => number,
  ) {
    const tui = { requestRender: vi.fn(), mode, terminal: { rows } };
    const config = configShape(true, true);
    const editor = new BorderlessEditor(
      tui as unknown as TUI,
      { selectList: { selectedText: (text: string) => "\x1b[31m" + text + "\x1b[0m" } } as EditorTheme,
      { matches: () => false } as unknown as KeybindingsManager,
      { config: { get: () => config } as any, getWorkingRows },
      { autocompleteMaxVisible: count },
    );
    const items = Array.from({ length: count }, (_, i) => ({
      label: "option-" + (i + 1),
      value: "option-" + (i + 1),
    }));
    editor.focused = true;
    editor.setAutocompleteProvider({
      getSuggestions: async () => ({ prefix, items }),
      applyCompletion: (lines, row, _col, item) => ({
        lines: lines.map((line, index) => index === row ? item.value : line),
        cursorLine: row, cursorCol: item.value.length,
      }),
    });
    return { editor: editor as BorderlessEditor & typeof EditorProto, tui };
  }

  it("accounts for an async completion menu opening without another edit", async () => {
    const { editor } = makeCompletingEditor("regular", 24, 5);
    editor.handleInput("/");
    expect(editor.measureRows(40)).toBe(1);
    await vi.waitFor(() => expect(editor.measureRows(40)).toBeGreaterThan(1));
    expect(editor.measureRows(40)).toBe(editor.render(40).length);
    editor.handleInput("\x1b");
    expect(editor.measureRows(40)).toBe(1);
  });

  it.each([
    ["regular", 8, 10],
    ["regular", 4, 5],
    ["fullscreen", 8, 10],
  ] as const)("keeps the selected completion visible in %s mode at height %i", async (mode, rows, count) => {
    const { editor, tui } = makeCompletingEditor(mode, rows, count);
    editor.handleInput("/");
    await vi.waitFor(() => expect(editor.render(40).join("")).toContain("option-1"));
    editor.handleInput("\x1b[A");
    const compact = editor.render(40);
    expect(compact.length).toBeLessThanOrEqual(rows - (mode === "fullscreen" ? 3 : 0));
    expect(compact[0]).toContain(CURSOR_MARKER);
    expect(compact.at(-1)).toContain("→ option-" + count);
    tui.terminal.rows = 30;
    const expanded = editor.render(40).join("");
    expect(expanded).toContain("option-1 ");
    expect(expanded).toContain("→ option-" + count);
    tui.terminal.rows = rows;
    editor.render(40);
    if (mode === "fullscreen" && typeof EditorProto.handleMouse === "function") {
      editor.handleMouse(mouseEvent(6, compact.length - 2, 40, compact.length));
      expect(editor.getText()).toBe("option-" + (count - 1));
    } else {
      editor.handleInput("\t");
      expect(editor.getText()).toBe("option-" + count);
    }
  });

  it.each([
    ["fullscreen", 8, "first"],
    ["fullscreen", 8, "last"],
    ["regular", 4, "last"],
  ] as const)("keeps the cursor and completion together in %s at height %i on the %s line", async (mode, rows, position) => {
    const first = position === "first";
    const { editor, tui } = makeCompletingEditor(mode, 30, 5, first ? "/" : "./");
    const body = "Row1\nRow2\nRow3\nRow4";
    editor.setText(first ? "\n" + body : body + "\n./");
    editor.render(40);
    if (first) {
      for (let i = 0; i < 4; i++) editor.handleInput("\x1b[A");
    }
    editor.handleInput(first ? "/" : "\t");
    await vi.waitFor(() => expect(editor.render(40).join("")).toContain("→ option-1"));
    const draft = editor.getText();
    tui.terminal.rows = rows;
    for (const index of [1, 5]) {
      if (index === 5) editor.handleInput("\x1b[A");
      const compact = editor.render(40);
      expect(compact.join("")).toContain(CURSOR_MARKER);
      expect(compact.join("")).toContain("→ option-" + index);
      expect(compact.length).toBeLessThanOrEqual(rows - (mode === "fullscreen" ? 3 : 0));
    }
    tui.terminal.rows = 30;
    const expanded = editor.render(40).join("");
    expect(expanded).toContain("Row1");
    expect(expanded).toContain("Row4");
    expect(expanded).toContain("→ option-5");
    expect(editor.getText()).toBe(draft);
    tui.terminal.rows = rows;
    const compact = editor.render(40);
    if (typeof EditorProto.handleMouse === "function") {
      editor.handleMouse(mouseEvent(6, compact.findIndex(line => line.includes("→ option-5")), 40, compact.length));
    } else {
      editor.handleInput("\t");
    }
    expect(editor.getText()).toBe(first ? "option-5\n" + body : body + "\noption-5");
  });

  it("keeps the selection visible alongside the loader or two rows of widgets", async () => {
    let workingRows = 2;
    const { editor } = makeCompletingEditor("fullscreen", 8, 5, "./", () => workingRows);
    editor.setText("One\nTwo\nThree\nFour\n./");
    editor.handleInput("\t");
    await vi.waitFor(() => expect(editor.render(40).join("")).toContain("→ option-1"));
    editor.handleInput("\x1b[B");
    for (const [working, available] of [[2, 3], [3, 2], [0, 3]] as const) {
      workingRows = working;
      const lines = editor.render(40);
      expect(lines.slice(0, available).join("")).toContain("→ option-2");
      expect(lines.join("")).toContain(CURSOR_MARKER);
    }
    expect(editor.getText()).toBe("One\nTwo\nThree\nFour\n./");
  });

  it.skipIf(!EditorProto.handleMouse)("maps clicks to input above a completion after clipping earlier rows", async () => {
    const { editor, tui } = makeCompletingEditor("fullscreen", 30, 5, "./");
    editor.setText("Row1\nRow2\nRow3\nRow4\nRow5\n./");
    editor.handleInput("\t");
    await vi.waitFor(() => expect(editor.render(40).join("")).toContain("→ option-1"));
    tui.terminal.rows = 8;
    const lines = editor.render(40);
    expect(lines.join("")).toContain("→ option-1");
    editor.handleMouse(mouseEvent(5, lines.findIndex(line => line.includes(CURSOR_MARKER)), 40, lines.length));
    expect(editor.getCursor()).toEqual({ line: 5, col: 1 });
  });

  it.each(["regular", "fullscreen"] as const)("keeps the first edited line visible and restores status on resize in %s mode", (mode) => {
    const tui = { requestRender: vi.fn(), mode, terminal: { rows: 8 } };
    const status = buildStatusWidgetLines(40, ["model", "path", "tokens", "quota"], true, palette);
    const { editor } = makeEditor(true, true, tui, () => status);
    editor.focused = true;
    editor.setText("Row1\nRow2\nRow3\nRow4\nRow5\nRow6");
    editor.render(40);
    for (let i = 0; i < 5; i++) editor.handleInput("\x1b[A");
    editor.handleInput("X");
    const dock = () => {
      const input = editor.render(40);
      return mode === "regular" ? [...input, ...editor.fitStatusLines(status)] : input;
    };
    // Rain owns the top edge. Fullscreen adds a transcript row and a spacer.
    const reserved = mode === "fullscreen" ? 3 : 1;
    for (let rows = 5 + reserved; rows <= 12; rows++) {
      tui.terminal.rows = rows;
      const lines = dock();
      expect(lines.length + reserved).toBeLessThanOrEqual(rows);
      expect(lines.find((line) => line.includes(CURSOR_MARKER))).toContain("Row1X");
      if (rows === 6 + reserved) expect(lines.at(-1)).toContain("model");
      if (rows >= 10) expect(lines.at(-1)).toContain("╰");
    }
    tui.terminal.rows = 30;
    expect(dock().slice(-status.length)).toEqual(status);
    expect(editor.getText()).toBe("Row1X\nRow2\nRow3\nRow4\nRow5\nRow6");
  });

  it("keeps an active regular editor visible even when its autocomplete list exceeds the screen", () => {
    const tui = { requestRender: vi.fn(), terminal: { rows: 4 } };
    const { editor } = makeEditor(true, false, tui);
    const native = vi.spyOn(EditorProto, "render").mockReturnValue([
      "", "edit" + CURSOR_MARKER, "", "one", "two", "three", "four", "five",
    ]);
    try {
      const lines = editor.render(40);
      expect(lines).toHaveLength(4);
      expect(lines[0]).toContain("edit" + CURSOR_MARKER);
      expect(lines.at(-1)).toContain("three");
      expect(editor.fitStatusLines(["status"])).toEqual([]);
    } finally {
      native.mockRestore();
    }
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

  it("keeps a fitted prompt and cursor intact without re-truncating the input", () => {
    vi.mocked(EditorProto.render).mockRestore();
    const tui = { requestRender: vi.fn(), terminal: { rows: 24 } };
    const { editor } = makeEditor(true, true, tui);
    editor.focused = true;
    editor.setText("hello");
    vi.mocked(truncateToWidth).mockClear();
    const [line] = editor.render(40);
    expect(line).toContain(CURSOR_MARKER);
    expect(line.replace(/\x1b\[[0-9;]*m/g, "")).toContain("❯ hello");
    expect(visibleWidth(line)).toBe(40);
    expect(truncateToWidth).not.toHaveBeenCalled();
  });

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
