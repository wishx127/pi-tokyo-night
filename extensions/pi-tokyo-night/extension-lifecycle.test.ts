import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as piTui from "@earendil-works/pi-tui";
import extension, {
  buildStatusWidgetLines,
  readPiThemeSetting,
  shouldRunRainAnimation,
  TOKYO_NIGHT_AUTOMATIC_THEME_SETTING,
  type PiThemeSettingResult,
  writePiThemeSetting,
} from "./extension";
import * as usageHistory from "./analytics/usage-history";
import * as errors from "./core/errors";
import { TokyoConfigManager } from "./core/config";
import { RainAnimationManager } from "./rain/rain-manager";
import { createTokyoNightErrorSink, flushErrorLogWrites } from "./core/error-log";
import type { observeTerminalRecovery, TerminalRecoveryCallbacks } from "./core/terminal-recovery";

const theme = { name: "existing-theme", fg: (_color: string, text: string) => text } as any;
const tokyoDarkTheme = { name: "tokyo-night-dark", fg: theme.fg } as any;
const tokyoLightTheme = { name: "tokyo-night-light", fg: theme.fg } as any;

type Mode = "tui" | "rpc" | "json" | "print";

function makeFixture(
  mode: Mode = "tui",
  sessionId = "session-1",
  initialThemeSetting = TOKYO_NIGHT_AUTOMATIC_THEME_SETTING,
  compatibility?: {
    version: string;
    supported: boolean;
    minimum: "0.80.5";
  },
  observeRecovery?: typeof observeTerminalRecovery,
) {
  const handlers = new Map<string, Array<(...args: any[]) => unknown>>();
  const widgets = new Map<string, any>();
  let editorFactory: any;
  let footerFactory: any;
  let customComponent: any;
  let customTuiMode: "regular" | "fullscreen" = "regular";
  const queryTerminalColorScheme = vi.fn(
    async (): Promise<"dark" | "light" | undefined> => "dark",
  );
  const queryTerminalBackgroundColor = vi.fn(async () => undefined);
  const ui = {
    setWidget: vi.fn((key: string, content: unknown) => {
      if (content === undefined) widgets.delete(key);
      else widgets.set(key, content);
    }),
    setEditorComponent: vi.fn((factory: unknown) => { editorFactory = factory; }),
    getEditorComponent: vi.fn(() => editorFactory),
    setFooter: vi.fn((factory: unknown) => { footerFactory = factory; }),
    setWorkingVisible: vi.fn(),
    setWorkingMessage: vi.fn(),
    theme,
    notify: vi.fn(),
    select: vi.fn(),
    confirm: vi.fn(),
    input: vi.fn(),
    onTerminalInput: vi.fn(() => () => {}),
    setStatus: vi.fn(),
    setWorkingIndicator: vi.fn(),
    setHiddenThinkingLabel: vi.fn(),
    getTheme: vi.fn((name: string) =>
      name === "tokyo-night-dark"
        ? tokyoDarkTheme
        : name === "tokyo-night-light"
          ? tokyoLightTheme
          : name === "existing-theme"
            ? theme
            : undefined),
    setTheme: vi.fn(() => ({ success: true })),
    custom: vi.fn((factory: (...args: any[]) => unknown) =>
      new Promise((resolve, reject) => {
        const done = (value: unknown) => resolve(value);
        Promise.resolve(
          factory(
            {
              requestRender: vi.fn(),
              mode: customTuiMode,
              queryTerminalColorScheme,
              queryTerminalBackgroundColor,
            },
            theme,
            {},
            done,
          ),
        ).then((component) => {
          customComponent = component;
        }, reject);
      })),
  } as any;
  ui.setTheme.mockImplementation((themeOrName: string | typeof theme) => {
    const nextTheme = typeof themeOrName === "string"
      ? ui.getTheme(themeOrName)
      : themeOrName;
    if (!nextTheme) {
      return { success: false, error: `Unknown theme: ${themeOrName}` };
    }
    ui.theme = nextTheme;
    return { success: true };
  });
  const ctx = {
    ui,
    mode,
    hasUI: mode === "tui" || mode === "rpc",
    cwd: "/workspace/project",
    model: undefined,
    modelRegistry: { getApiKeyForProvider: vi.fn(async () => undefined) },
    sessionManager: {
      getBranch: () => [],
      getEntries() { return this.getBranch(); },
      getLeafId: () => "leaf-1",
      getSessionId: () => sessionId,
      getSessionFile: () => `/sessions/${sessionId}.jsonl`,
    },
    getContextUsage: () => undefined,
    isIdle: vi.fn(() => true),
    reload: vi.fn(async () => {}),
  } as any;
  let command: any;
  const pi = {
    on(event: string, handler: (...args: any[]) => unknown) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
    },
    registerCommand: vi.fn((_name: string, value: unknown) => { command = value; }),
    getThinkingLevel: () => "high",
    exec: vi.fn(async () => ({ code: 0, stdout: "main\n", stderr: "" })),
  } as any;
  let themeSetting: string | undefined = initialThemeSetting;
  const readPiThemeSetting = vi.fn(() => themeSetting);
  const writePiThemeSetting = vi.fn(
    (nextThemeSetting: string | undefined): PiThemeSettingResult => {
      themeSetting = nextThemeSetting;
      return { success: true };
    },
  );
  const errorSink = vi.fn();
  extension(pi, {
    readPiThemeSetting,
    writePiThemeSetting,
    errorSink,
    compatibility,
    observeTerminalRecovery: observeRecovery,
  });
  return {
    ui, ctx, pi, widgets, readPiThemeSetting, writePiThemeSetting, errorSink,
    queryTerminalColorScheme, queryTerminalBackgroundColor,
    get editorFactory() { return editorFactory; },
    get footerFactory() { return footerFactory; },
    get customComponent() { return customComponent; },
    setCustomTuiMode(mode: "regular" | "fullscreen") { customTuiMode = mode; },
    command,
    async emit(event: string, ...args: any[]) {
      for (const handler of handlers.get(event) ?? []) await handler(...args);
    },
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

beforeEach(() => {
  vi.spyOn(TokyoConfigManager.prototype, "read").mockResolvedValue(undefined);
  vi.spyOn(TokyoConfigManager.prototype, "write").mockResolvedValue(true);
  vi.spyOn(TokyoConfigManager.prototype, "validateForThemeSave").mockResolvedValue(true);
});

describe("Pi theme settings persistence", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-tokyo-night-theme-"));
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it("reads and updates only the global theme setting", () => {
    const settingsPath = path.join(tempDir, "settings.json");
    const original = {
      theme: "tokyo-night-dark",
      defaultProvider: "openai",
      nested: { keep: true },
    };
    fs.writeFileSync(settingsPath, JSON.stringify(original), "utf-8");

    expect(readPiThemeSetting(tempDir)).toBe("tokyo-night-dark");
    expect(
      writePiThemeSetting(TOKYO_NIGHT_AUTOMATIC_THEME_SETTING, tempDir),
    ).toEqual({ success: true });
    expect(JSON.parse(fs.readFileSync(settingsPath, "utf-8"))).toEqual({
      ...original,
      theme: TOKYO_NIGHT_AUTOMATIC_THEME_SETTING,
    });
  });

  it("removes only the global theme setting when restoring an unset value", () => {
    const settingsPath = path.join(tempDir, "settings.json");
    fs.writeFileSync(settingsPath, JSON.stringify({
      theme: "tokyo-night-dark",
      defaultProvider: "openai",
    }), "utf-8");

    expect(writePiThemeSetting(undefined, tempDir)).toEqual({ success: true });
    expect(JSON.parse(fs.readFileSync(settingsPath, "utf-8"))).toEqual({
      defaultProvider: "openai",
    });
  });

  it("creates settings.json when it does not exist", () => {
    const agentDir = path.join(tempDir, "nested", "agent");

    expect(
      writePiThemeSetting(TOKYO_NIGHT_AUTOMATIC_THEME_SETTING, agentDir),
    ).toEqual({ success: true });
    expect(JSON.parse(
      fs.readFileSync(path.join(agentDir, "settings.json"), "utf-8"),
    )).toEqual({ theme: TOKYO_NIGHT_AUTOMATIC_THEME_SETTING });
  });

  it("does not overwrite malformed settings.json", () => {
    const settingsPath = path.join(tempDir, "settings.json");
    const malformed = "{ not-json";
    fs.writeFileSync(settingsPath, malformed, "utf-8");

    const result = writePiThemeSetting(
      TOKYO_NIGHT_AUTOMATIC_THEME_SETTING,
      tempDir,
    );

    expect(result.success).toBe(false);
    expect(fs.readFileSync(settingsPath, "utf-8")).toBe(malformed);
  });

  it("returns no configured theme for missing or malformed settings", () => {
    expect(readPiThemeSetting(tempDir)).toBeUndefined();
    fs.writeFileSync(path.join(tempDir, "settings.json"), "[]", "utf-8");
    expect(readPiThemeSetting(tempDir)).toBeUndefined();
  });
});

describe("temporary settings", () => {
  let agentDir: string;
  let configPath: string;

  beforeEach(() => {
    vi.mocked(TokyoConfigManager.prototype.read).mockRestore();
    vi.mocked(TokyoConfigManager.prototype.write).mockRestore();
    vi.mocked(TokyoConfigManager.prototype.validateForThemeSave).mockRestore();
    agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "tokyo-night-protected-"));
    vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
    fs.mkdirSync(path.join(agentDir, "extensions"));
    configPath = path.join(agentDir, "extensions", "pi-tokyo-night.json");
  });

  afterEach(() => {
    fs.rmSync(agentDir, { recursive: true, force: true });
  });

  it("preserves changes from another window when viewing Usage and saving a separate setting", async () => {
    const first = makeFixture("tui", "first");
    const second = makeFixture("tui", "second");
    await first.emit("session_start", {}, first.ctx);
    await second.emit("session_start", {}, second.ctx);
    try {
      await first.command.handler("off", first.ctx);
      const saved = fs.readFileSync(configPath, "utf8");
      const usage = second.command.handler("", second.ctx);
      await vi.waitFor(() => expect(second.customComponent).toBeDefined());
      const component = second.customComponent;
      component.handleInput("\t");
      component.handleInput("\t");
      component.handleInput("\x1b");
      await usage;
      expect(fs.readFileSync(configPath, "utf8")).toBe(saved);

      const edit = second.command.handler("", second.ctx);
      await vi.waitFor(() => expect(second.customComponent).not.toBe(component));
      second.customComponent.handleInput("\t");
      second.customComponent.handleInput("\r");
      second.customComponent.handleInput("\x1b");
      await edit;
      expect(JSON.parse(fs.readFileSync(configPath, "utf8"))).toMatchObject({
        panel: false, statusModules: { model: false },
      });
      await second.command.handler("on", second.ctx);
      expect(JSON.parse(fs.readFileSync(configPath, "utf8"))).toMatchObject({
        panel: true, statusModules: { model: false },
      });
    } finally {
      await second.emit("session_shutdown", {}, second.ctx);
      await first.emit("session_shutdown", {}, first.ctx);
    }
  });

  it("warns once and applies panel commands temporarily until a successful reload", async () => {
    fs.writeFileSync(configPath, '{"rainRows":9,');
    const fixture = makeFixture();
    await fixture.emit("session_start", {}, fixture.ctx);
    try {
      expect(fixture.ui.notify).toHaveBeenCalledWith(
        expect.stringMatching(/pi-tokyo-night\.json.*session only.*reload/i), "warning",
      );
      const studio = fixture.command.handler("", fixture.ctx);
      await vi.waitFor(() => expect(fixture.customComponent).toBeDefined());
      const lines = fixture.customComponent.render(100).join("\n");
      fixture.customComponent.handleInput("\x1b");
      await studio;
      expect(lines).toContain("Session only");
      expect(lines).not.toContain("Esc save");
      const rain = fixture.widgets.get("tokyo-rain")({ requestRender: vi.fn() });
      await fixture.command.handler("off", fixture.ctx);
      expect(rain.render(80)).toHaveLength(0);
      await fixture.command.handler("on", fixture.ctx);
      expect(rain.render(80).length).toBeGreaterThan(1);
      expect(fixture.ui.notify.mock.calls.filter((c: string[]) => c[1] === "warning")).toHaveLength(1);
      expect(fs.readFileSync(configPath, "utf8")).toBe('{"rainRows":9,');
      fs.writeFileSync(configPath, '{"rainRows":9,"panel":true}');
      await fixture.emit("session_start", { reason: "reload" }, fixture.ctx);
      await fixture.command.handler("off", fixture.ctx);
      expect(JSON.parse(fs.readFileSync(configPath, "utf8"))).toMatchObject({ panel: false, rainRows: 9 });
    } finally {
      await fixture.emit("session_shutdown", {}, fixture.ctx);
    }
  });

  it("keeps a theme-only preview temporary if the config breaks while Studio is open", async () => {
    fs.writeFileSync(configPath, '{"panel":true}');
    const fixture = makeFixture("tui", "theme-only", "tokyo-night-dark");
    await fixture.emit("session_start", {}, fixture.ctx);
    try {
      const studio = fixture.command.handler("", fixture.ctx);
      await vi.waitFor(() => expect(fixture.customComponent).toBeDefined());
      fixture.customComponent.handleInput("\r");
      fs.writeFileSync(configPath, "{bad");
      fixture.customComponent.handleInput("\x1b");
      await studio;
      expect(fixture.writePiThemeSetting).not.toHaveBeenCalled();
      expect(fixture.ui.setTheme).toHaveBeenCalledWith(tokyoLightTheme);
      expect(fixture.ui.notify).toHaveBeenCalledWith(expect.stringMatching(/session only/i), "warning");
      expect(fs.readFileSync(configPath, "utf8")).toBe("{bad");
    } finally {
      await fixture.emit("session_shutdown", {}, fixture.ctx);
    }
  });

  it("closes Studio and warns when the config becomes unreadable during editing", async () => {
    fs.writeFileSync(configPath, '{"panel":true}');
    const fixture = makeFixture("tui", "editing", "tokyo-night-dark");
    await fixture.emit("session_start", {}, fixture.ctx);
    try {
      const studio = fixture.command.handler("", fixture.ctx);
      await vi.waitFor(() => expect(fixture.customComponent).toBeDefined());
      fixture.customComponent.handleInput("\x1b[B");
      fixture.customComponent.handleInput("\r");
      fs.writeFileSync(configPath, "{bad");
      fixture.customComponent.handleInput("\x1b");
      await studio;
      const rain = fixture.widgets.get("tokyo-rain")({ requestRender: vi.fn() });
      expect(rain.render(80)).toHaveLength(0);
      expect(fixture.ui.notify).toHaveBeenCalledWith(expect.stringMatching(/session only/i), "warning");
      expect(fs.readFileSync(configPath, "utf8")).toBe("{bad");
    } finally {
      await fixture.emit("session_shutdown", {}, fixture.ctx);
    }
  });
});

describe("public layout and lifecycle contract", () => {
  it.each(["regular", "fullscreen"])("measures stable %s input once across rain ticks and reflows on edits", async (mode) => {
    vi.useFakeTimers();
    const fixture = makeFixture();
    await fixture.emit("session_start", {}, fixture.ctx);
    try {
      const tui = { mode, requestRender: vi.fn(), terminal: { rows: 16, columns: 80 } };
      const editor = fixture.editorFactory(tui, { borderColor: () => "" }, {});
      const rain = fixture.widgets.get("tokyo-rain")(tui);
      const draw = vi.spyOn(editor, "render");
      const initial = rain.render(80).length;
      draw.mockClear();
      rain.hasVisibleChanges();
      expect(rain.render(80)).toHaveLength(initial);
      expect(draw).not.toHaveBeenCalled();

      editor.setText("a\nb\nc\nd\ne");
      expect(rain.render(80).length).toBeLessThan(initial);
      editor.setText("a");
      expect(rain.render(80)).toHaveLength(initial);
      tui.terminal.rows = 8;
      expect(rain.render(80)).toHaveLength(1);
    } finally {
      await fixture.emit("session_shutdown", {}, fixture.ctx);
    }
  });

  it("makes room for the editor on short screens and restores status after growing", async () => {
    const fixture = makeFixture();
    fixture.ctx.model = { id: "a-long-model-with-extra-details", provider: "demo", contextWindow: 64000 };
    await fixture.emit("session_start", {}, fixture.ctx);
    try {
      const tui = { requestRender: vi.fn(), terminal: { rows: 8, columns: 40 } };
      const editor = fixture.editorFactory(tui, { borderColor: () => "" }, {});
      const status = fixture.widgets.get("tokyo-status")(tui, theme);
      editor.setText("one\ntwo\nthree\nfour\nfive\nsix");
      const input = editor.render(40);
      const compact = status.render(40);
      expect(input.length + compact.length).toBeLessThanOrEqual(8);
      tui.terminal.rows = 32;
      editor.render(40);
      const full = status.render(40);
      expect(full.length).toBeGreaterThan(compact.length);
      expect(full.at(-1)).toContain("╰");
    } finally {
      await fixture.emit("session_shutdown", {}, fixture.ctx);
    }
  });

  it("shrinks rain before a multiline editor pushes the dock beyond a short terminal", async () => {
    vi.useFakeTimers();
    vi.mocked(TokyoConfigManager.prototype.read).mockImplementation(async function (this: TokyoConfigManager) {
      this.set("rainRows", 10);
    });
    const fixture = makeFixture();
    await fixture.emit("session_start", {}, fixture.ctx);
    const tui = {
      requestRender: vi.fn(),
      terminal: { rows: 16, columns: 40 },
    };
    const editor = fixture.editorFactory(tui, { borderColor: () => "" }, {});
    const rain = fixture.widgets.get("tokyo-rain")(tui);
    const status = fixture.widgets.get("tokyo-status")(tui, theme);
    editor.setText(Array.from({ length: 12 }, (_, index) => `input ${index}`).join("\n"));

    const rainLines = rain.render(40);
    const dock = [...rainLines, ...editor.render(40), ...status.render(40)];
    // Leave space for the host widget separator, working indicator and history.
    expect(dock.length + 4).toBeLessThanOrEqual(16);
    expect(rainLines[0]).toContain("╭");
    expect(dock.at(-1)).toContain("╰");

    tui.terminal.rows = 50;
    expect(rain.render(40)).toHaveLength(11);
    await fixture.emit("session_shutdown", {}, fixture.ctx);
  });

  it("keeps the rain preview visible in Studio when there is enough room", async () => {
    vi.useFakeTimers();
    const fixture = makeFixture();
    await fixture.emit("session_start", {}, fixture.ctx);
    const tui = { requestRender: vi.fn(), terminal: { rows: 60, columns: 80 } };
    fixture.editorFactory(tui, { borderColor: () => "" }, {});
    const rain = fixture.widgets.get("tokyo-rain")(tui);
    const studio = fixture.command.handler("", fixture.ctx);
    await vi.waitFor(() => expect(fixture.customComponent).toBeDefined());

    expect(rain.render(80)).toHaveLength(9);
    const draw = vi.spyOn(fixture.customComponent, "render");
    rain.hasVisibleChanges();
    expect(rain.render(80)).toHaveLength(9);
    expect(draw).not.toHaveBeenCalled();
    tui.terminal.rows = 12;
    expect(rain.render(80)).toHaveLength(1);
    expect(rain.render(80)[0]).toContain("╭");
    tui.terminal.rows = 60;
    expect(rain.render(80)).toHaveLength(9);

    fixture.customComponent.handleInput("\x1b");
    await studio;
    await fixture.emit("session_shutdown", {}, fixture.ctx);
  });

  it.each([true, false])("keeps animation in the viewport with long tool names and a multiline editor (owned indicator: %s)", async (ownedIndicator) => {
    vi.useFakeTimers();
    vi.mocked(TokyoConfigManager.prototype.read).mockImplementation(async function (this: TokyoConfigManager) {
      this.set("rainRows", 10);
    });
    const fixture = makeFixture();
    if (!ownedIndicator) delete fixture.ui.setWorkingIndicator;
    await fixture.emit("session_start", {}, fixture.ctx);
    const runtime = piTui as unknown as {
      TuiMainScreen?: new (terminal: any) => piTui.TUI;
      TUI?: new (terminal: any) => piTui.TUI;
    };
    const RuntimeTui = runtime.TuiMainScreen ?? runtime.TUI;
    if (!RuntimeTui) throw new Error("Pi TUI constructor unavailable");
    const terminal = {
      columns: 80, rows: 24, write: vi.fn(), hideCursor() {}, showCursor() {}, stop() {},
    };
    const tui = new RuntimeTui(terminal);
    const loader = new piTui.Loader(tui, (text) => text, (text) => text, "", { frames: [""] });
    fixture.ui.setWorkingMessage.mockImplementation((message: string) => loader.setMessage(message ?? ""));
    if (ownedIndicator) {
      fixture.ui.setWorkingIndicator.mockImplementation((indicator: any) => loader.setIndicator(indicator));
    } else {
      loader.setIndicator({ frames: ["⠋"] });
    }
    const editor = fixture.editorFactory(tui, { borderColor: () => "" }, {});
    editor.setText(Array.from({ length: 12 }, (_, index) => `input ${index}`).join("\n"));
    const rain = fixture.widgets.get("tokyo-rain")(tui);
    const status = fixture.widgets.get("tokyo-status")(tui, theme);
    tui.addChild({ render: () => Array.from({ length: 100 }, () => "completed history"), invalidate() {} });
    tui.addChild(loader);
    tui.addChild(new piTui.Spacer(1));
    tui.addChild(rain);
    tui.addChild(editor);
    tui.addChild(status);
    try {
      await fixture.emit("agent_start", {}, fixture.ctx);
      await fixture.emit("tool_execution_start", {
        toolCallId: "long-tool", toolName: "read_".repeat(40),
      }, fixture.ctx);
      if (!ownedIndicator) {
        const message = fixture.ui.setWorkingMessage.mock.calls.at(-1)![0];
        terminal.columns = piTui.visibleWidth(message) + 2;
      }
      const width = terminal.columns;
      tui.requestRender();
      await vi.advanceTimersByTimeAsync(100);
      const fullRedraws = tui.fullRedraws;
      const dock = [...loader.render(width), "", ...rain.render(width), ...editor.render(width), ...status.render(width)];
      expect(dock.length).toBeLessThan(24);
      await vi.advanceTimersByTimeAsync(1500);
      expect(tui.fullRedraws).toBe(fullRedraws);
    } finally {
      await fixture.emit("session_shutdown", {}, fixture.ctx);
      loader.stop();
      tui.stop();
    }
  });

  it.each([true, false])("uses working and tool refresh intervals with the panel set to %s", async (panel) => {
    vi.useFakeTimers();
    vi.mocked(TokyoConfigManager.prototype.read).mockImplementation(async function (this: TokyoConfigManager) {
      this.set("panel", panel);
    });
    const fixture = makeFixture();
    await fixture.emit("session_start", {}, fixture.ctx);
    const requestRender = vi.fn();
    fixture.widgets.get("tokyo-status")({ requestRender }, theme);
    await fixture.emit("agent_start", {}, fixture.ctx);
    requestRender.mockClear();
    await vi.advanceTimersByTimeAsync(200);
    expect(requestRender.mock.calls.length).toBeGreaterThan(0);
    expect(requestRender.mock.calls.length).toBeLessThanOrEqual(panel ? 5 : 3);

    await fixture.emit("tool_execution_start", { toolCallId: "tool", toolName: "read" }, fixture.ctx);
    requestRender.mockClear();
    await vi.advanceTimersByTimeAsync(200);
    expect(requestRender.mock.calls.length).toBeGreaterThan(0);
    expect(requestRender.mock.calls.length).toBeLessThanOrEqual(panel ? 6 : 3);

    await fixture.emit("tool_execution_end", { toolCallId: "tool" }, fixture.ctx);
    requestRender.mockClear();
    await vi.advanceTimersByTimeAsync(200);
    expect(requestRender.mock.calls.length).toBeGreaterThan(0);
    expect(requestRender.mock.calls.length).toBeLessThanOrEqual(panel ? 5 : 3);
    await fixture.emit("session_shutdown", {}, fixture.ctx);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["regular", "fullscreen"] as const)("keeps background working refreshes alive before recovering %s mode once", async (mode) => {
    vi.useFakeTimers();
    let recoveryEvents: TerminalRecoveryCallbacks | undefined;
    const disposeRecovery = vi.fn();
    const observeRecovery = vi.fn((_target, callbacks: TerminalRecoveryCallbacks) => {
      recoveryEvents = callbacks;
      return { dispose: disposeRecovery };
    });
    const fixture = makeFixture("tui", undefined, undefined, undefined, observeRecovery);
    await fixture.emit("session_start", {}, fixture.ctx);
    const tui = { mode, terminal: { columns: 120, rows: 40 }, requestRender: vi.fn() };
    fixture.editorFactory(tui, { borderColor: () => "" }, {});
    fixture.widgets.get("tokyo-status")(tui, theme);
    try {
      expect(observeRecovery).toHaveBeenCalledOnce();
      await fixture.emit("agent_start", {}, fixture.ctx);
      recoveryEvents!.onFocus(false);
      fixture.ui.setWorkingMessage.mockClear();
      tui.requestRender.mockClear();

      await vi.advanceTimersByTimeAsync(1000);

      expect(fixture.ui.setWorkingMessage).toHaveBeenCalled();
      const message = fixture.ui.setWorkingMessage.mock.calls.at(-1)?.[0] as string;
      const elapsed = message.replace(/\x1b\[[0-9;]*m/g, "").match(/Waiting ([\d.]+)s/);
      expect(Number(elapsed?.[1])).toBeGreaterThan(0.5);
      expect(tui.requestRender).toHaveBeenCalledWith();
      expect(tui.requestRender).not.toHaveBeenCalledWith(true);

      const messagesBeforeResize = fixture.ui.setWorkingMessage.mock.calls.length;
      tui.terminal.columns = 96;
      recoveryEvents!.onResize();
      await vi.advanceTimersByTimeAsync(400);
      expect(fixture.ui.setWorkingMessage.mock.calls.length).toBeGreaterThan(messagesBeforeResize);
      expect(tui.requestRender).not.toHaveBeenCalledWith(true);

      tui.requestRender.mockClear();
      recoveryEvents!.onFocus(true);
      await vi.advanceTimersByTimeAsync(199);
      expect(tui.requestRender).not.toHaveBeenCalledWith(true);
      await vi.advanceTimersByTimeAsync(1);
      expect(tui.requestRender.mock.calls.filter(([force]) => force === true)).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(400);
      expect(tui.requestRender.mock.calls.filter(([force]) => force === true)).toHaveLength(1);

      const lastWorkingLine = () => fixture.ui.setWorkingMessage.mock.calls.at(-1)![0].replace(/\x1b\[[0-9;]*m/g, "");
      const pausedGlyph = lastWorkingLine()[0];
      recoveryEvents!.onActive(false);
      recoveryEvents!.onFocus(false);
      fixture.ui.setWorkingMessage.mockClear();
      tui.requestRender.mockClear();
      await vi.advanceTimersByTimeAsync(400);
      expect(fixture.ui.setWorkingMessage).not.toHaveBeenCalled();
      expect(tui.requestRender).not.toHaveBeenCalled();

      recoveryEvents!.onActive(true);
      await vi.advanceTimersByTimeAsync(200);
      expect(lastWorkingLine()).toBe(`${pausedGlyph} Waiting 2.6s`);
      await vi.advanceTimersByTimeAsync(100);
      const glyphs = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏";
      expect(lastWorkingLine()[0]).toBe(glyphs[(glyphs.indexOf(pausedGlyph) + 1) % glyphs.length]);
    } finally {
      await fixture.emit("session_shutdown", {}, fixture.ctx);
    }
    expect(disposeRecovery).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["regular", "fullscreen"] as const)("preserves the draft and avoids forced redraw on a same-size focus return in %s mode", async (mode) => {
    vi.useFakeTimers();
    let recoveryEvents: TerminalRecoveryCallbacks | undefined;
    const observeRecovery = vi.fn((_target, callbacks: TerminalRecoveryCallbacks) => {
      recoveryEvents = callbacks;
      return { dispose() {} };
    });
    const fixture = makeFixture("tui", undefined, undefined, undefined, observeRecovery);
    await fixture.emit("session_start", {}, fixture.ctx);
    const tui = { mode, terminal: { columns: 120, rows: 40 }, requestRender: vi.fn() };
    const editor = fixture.editorFactory(tui, { borderColor: () => "" }, {});
    fixture.widgets.get("tokyo-status")(tui, theme);
    editor.setText("中文 input draft");
    const cursor = editor.getCursor();
    try {
      recoveryEvents!.onFocus(false);
      await vi.advanceTimersByTimeAsync(1000);
      tui.requestRender.mockClear();
      recoveryEvents!.onFocus(true);
      await vi.advanceTimersByTimeAsync(199);
      expect(tui.requestRender).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(tui.requestRender).toHaveBeenCalledWith();
      expect(tui.requestRender).not.toHaveBeenCalledWith(true);
      expect(editor.getText()).toBe("中文 input draft");
      expect(editor.getCursor()).toEqual(cursor);

      recoveryEvents!.onActive(false);
      tui.requestRender.mockClear();
      await vi.advanceTimersByTimeAsync(400);
      expect(tui.requestRender).not.toHaveBeenCalled();
      recoveryEvents!.onActive(true);
      await vi.advanceTimersByTimeAsync(200);
      expect(tui.requestRender.mock.calls.filter(([force]) => force === true)).toHaveLength(1);
    } finally {
      await fixture.emit("session_shutdown", {}, fixture.ctx);
    }
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not rescan pending usage on animation renders and reconciles delayed persistence", async () => {
    vi.useFakeTimers();
    const fixture = makeFixture();
    const entries: any[] = [];
    const getEntries = vi.fn(() => entries);
    fixture.ctx.sessionManager.getEntries = getEntries;
    await fixture.emit("session_start", {}, fixture.ctx);
    const status = fixture.widgets.get("tokyo-status")({ requestRender: vi.fn() }, theme);
    const usage = { input: 10, output: 5, cost: { total: 0.01 } };
    await fixture.emit("message_update", {
      assistantMessageEvent: { type: "text_delta", partial: { usage } },
    }, fixture.ctx);
    await fixture.emit("message_end", { message: { role: "assistant", usage } }, fixture.ctx);
    status.render(500);
    getEntries.mockClear();

    for (let frame = 0; frame < 100; frame++) status.render(500);
    expect(getEntries).not.toHaveBeenCalled();

    entries.push({ type: "message", message: { role: "assistant", usage } });
    await vi.advanceTimersByTimeAsync(100);
    expect(status.render(500).join("\n")).toContain("↑10 ↓5");
    expect(status.render(500).join("\n")).not.toContain("↑20 ↓10");
    expect(getEntries.mock.calls.length).toBeLessThanOrEqual(2);
    getEntries.mockClear();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(getEntries).not.toHaveBeenCalled();
    await fixture.emit("session_shutdown", {}, fixture.ctx);
  });

  it("keeps narrow status output bounded without selector-specific state", () => {
    for (const width of [0, 1, 2, 9]) {
      expect(() => buildStatusWidgetLines(width, "status")).not.toThrow();
    }
  });

  it("reserves frame columns when wrapping narrow Token rows", async () => {
    const fixture = makeFixture();
    fixture.ctx.sessionManager.getBranch = () => [{
      type: "message",
      message: {
        role: "assistant",
        usage: {
          input: 1_500_000,
          output: 198_000,
          cacheRead: 120_000_000,
          cacheWrite: 500_000,
          cost: { total: 0 },
        },
      },
    }];
    await fixture.emit("session_start", { reason: "startup" }, fixture.ctx);
    const status = fixture.widgets.get("tokyo-status")(
      { requestRender: vi.fn(), mode: "regular" },
      theme,
    );
    const plainLines = status.render(9).map((line: string) =>
      line.replace(/\u001b\[[0-9;]*m/g, "")
    );
    const tokenLine = plainLines.find((line: string) => line.includes("↑"));

    expect(tokenLine).toBeDefined();
    expect(tokenLine).toMatch(/^│.*\uE0B0│$/);
    expect(Array.from(tokenLine ?? "")).toHaveLength(9);
    await fixture.emit("session_shutdown", { reason: "quit" }, fixture.ctx);
  });

  it("renders Status as the shared frame bottom segment", () => {
    const lines = buildStatusWidgetLines(20, "status", true);
    const output = lines.join("\n");

    expect(output).not.toContain("╭");
    expect(output).toContain("╰");
    expect(lines.at(-1)).toContain("╯");
  });

  it("shows the minimum-version warning through Pi UI", async () => {
    const fixture = makeFixture(
      "tui",
      "unsupported-session",
      TOKYO_NIGHT_AUTOMATIC_THEME_SETTING,
      { version: "0.80.4", supported: false, minimum: "0.80.5" },
    );

    await fixture.emit("session_start", { reason: "startup" }, fixture.ctx);

    expect(fixture.ui.notify).toHaveBeenCalledWith(
      "[pi-tokyo-night] Pi 0.80.4 is below the supported minimum 0.80.5; interactive UI resources will not be registered.",
      "warning",
    );
    expect(fixture.ui.setWidget).not.toHaveBeenCalled();
    await fixture.emit("session_shutdown", { reason: "quit" }, fixture.ctx);
  });

  it("retries the minimum-version warning when UI notification fails", async () => {
    const fixture = makeFixture(
      "tui",
      "unsupported-retry-session",
      TOKYO_NIGHT_AUTOMATIC_THEME_SETTING,
      { version: "0.80.4", supported: false, minimum: "0.80.5" },
    );
    fixture.ui.notify.mockImplementationOnce(() => {
      throw new Error("notification failed");
    });

    await expect(
      fixture.emit("session_start", { reason: "startup" }, fixture.ctx),
    ).rejects.toThrow("notification failed");
    await fixture.emit("session_start", { reason: "startup" }, fixture.ctx);

    expect(fixture.ui.notify).toHaveBeenCalledTimes(2);
    await fixture.emit("session_shutdown", { reason: "quit" }, fixture.ctx);
  });

  it("preserves existing settings when a panel command runs without session initialization", async () => {
    const fixture = makeFixture("rpc");
    vi.mocked(TokyoConfigManager.prototype.read).mockImplementation(async function (this: TokyoConfigManager) {
      this.set("rainRows", 4);
    });
    await fixture.command.handler("off", fixture.ctx);
    const saved = vi.mocked(TokyoConfigManager.prototype.write).mock.contexts[0];
    expect(saved).toBeInstanceOf(TokyoConfigManager);
    expect((saved as TokyoConfigManager).get()).toMatchObject({ panel: false, rainRows: 4 });
  });

  it("registers rain permanently above the editor and keeps it through selector replacement", async () => {
    const fixture = makeFixture();
    await fixture.emit("session_start", { reason: "startup" }, fixture.ctx);
    expect(fixture.widgets.has("tokyo-rain")).toBe(true);
    expect(fixture.ui.setWidget).toHaveBeenCalledWith("tokyo-rain", expect.any(Function), { placement: "aboveEditor" });
    const tui = { requestRender: vi.fn() };
    const rain = fixture.widgets.get("tokyo-rain")(tui);
    expect(rain.render(40).length).toBeGreaterThan(0);
    // A selector replaces the editor container, not the above-editor widget.
    expect(fixture.widgets.has("tokyo-rain")).toBe(true);
    await fixture.emit("session_shutdown", { reason: "quit" }, fixture.ctx);
  });

  it("uses the current UI theme when an existing status widget rerenders", async () => {
    const fixture = makeFixture();
    const darkTheme = {
      fg: vi.fn((_color: string, text: string) =>
        `\x1b[38;5;1m${text}\x1b[39m`
      ),
      bg: vi.fn((_color: string, text: string) => text),
    } as any;
    const lightTheme = {
      fg: vi.fn((_color: string, text: string) =>
        `\x1b[38;5;2m${text}\x1b[39m`
      ),
      bg: vi.fn((_color: string, text: string) => text),
    } as any;
    let activeTheme = darkTheme;
    const themeProxy = new Proxy({} as any, {
      get: (_target, property) =>
        Reflect.get(activeTheme, property, activeTheme),
    });
    fixture.ui.theme = themeProxy;

    await fixture.emit("session_start", { reason: "startup" }, fixture.ctx);
    const status = fixture.widgets.get("tokyo-status")(
      { requestRender: vi.fn(), mode: "regular" },
      themeProxy,
    );
    const first = status.render(500);

    activeTheme = lightTheme;
    status.invalidate();
    const changed = status.render(500);

    expect(darkTheme.fg).toHaveBeenCalled();
    expect(lightTheme.fg).toHaveBeenCalled();
    expect(changed).not.toEqual(first);
    await fixture.emit("session_shutdown", { reason: "quit" }, fixture.ctx);
  });

  it("hides the separate status widget in fullscreen mode", async () => {
    const fixture = makeFixture();
    await fixture.emit("session_start", { reason: "startup" }, fixture.ctx);
    const statusFactory = fixture.widgets.get("tokyo-status");
    const tui = { requestRender: vi.fn(), mode: "regular" as "regular" | "fullscreen" };
    const status = statusFactory(tui, theme);

    expect(status.render(40).length).toBeGreaterThan(0);
    tui.mode = "fullscreen";
    expect(status.render(40)).toEqual([]);
    tui.mode = "regular";
    expect(status.render(40).length).toBeGreaterThan(0);
    await fixture.emit("session_shutdown", { reason: "quit" }, fixture.ctx);
  });

  it("composes Rain, Neon Studio, and Status into one regular-mode frame", async () => {
    const fixture = makeFixture();
    await fixture.emit("session_start", { reason: "startup" }, fixture.ctx);
    const rain = fixture.widgets.get("tokyo-rain")({ requestRender: vi.fn() });
    const status = fixture.widgets.get("tokyo-status")(
      { requestRender: vi.fn(), mode: "regular" },
      theme,
    );
    const studio = fixture.command.handler("", fixture.ctx);
    await vi.waitFor(() => expect(fixture.customComponent).toBeDefined());

    const layout = [
      ...rain.render(40),
      ...fixture.customComponent.render(40),
      ...status.render(40),
    ].join("\n");

    expect(layout.match(/╭/g)).toHaveLength(1);
    expect(layout.match(/╰/g)).toHaveLength(1);
    fixture.customComponent.handleInput("\x1b");
    await studio;
    await fixture.emit("session_shutdown", { reason: "quit" }, fixture.ctx);
  });

  it("loads historical usage only after Usage becomes active", async () => {
    const readUsageHistory = vi.spyOn(usageHistory, "readUsageHistory").mockResolvedValue({
      records: [{
        timestamp: Date.now(),
        provider: "openai",
        model: "gpt",
        tokens: 42,
      }],
    });
    const fixture = makeFixture();
    await fixture.emit("session_start", { reason: "startup" }, fixture.ctx);

    const studio = fixture.command.handler("", fixture.ctx);
    await vi.waitFor(() => expect(fixture.customComponent).toBeDefined());
    expect(readUsageHistory).not.toHaveBeenCalled();

    for (let index = 0; index < 2; index++) {
      fixture.customComponent.handleInput("\t");
    }
    await vi.waitFor(() => expect(readUsageHistory).toHaveBeenCalledOnce());
    await vi.waitFor(() => {
      expect(fixture.customComponent.render(80).join("\n")).toContain("openai/gpt");
    });

    fixture.customComponent.handleInput("\x1b");
    await studio;
    await fixture.emit("session_shutdown", { reason: "quit" }, fixture.ctx);
  });

  it("uses Pi's custom session directory for Studio without mixing in the default history", async () => {
    const agent = fs.mkdtempSync(path.join(os.tmpdir(), "tokyo-usage-dir-"));
    vi.stubEnv("PI_CODING_AGENT_DIR", agent);
    const fixture = makeFixture();
    const custom = path.join(agent, "custom");
    fixture.ctx.sessionManager.usesDefaultSessionDir = () => false;
    fixture.ctx.sessionManager.getSessionDir = () => custom;
    try {
      for (const [dir, model] of [[custom, "selected"], [path.join(agent, "sessions"), "unrelated"]]) {
        fs.mkdirSync(dir);
        fs.writeFileSync(path.join(dir, "session.jsonl"), [
          JSON.stringify({ type: "session", id: model, cwd: dir, timestamp: new Date().toISOString() }),
          JSON.stringify({ type: "usage", provider: "example", model, timestamp: Date.now(), usage: { input: 100, output: 10 } }),
        ].join("\n"));
      }
      await fixture.emit("session_start", {}, fixture.ctx);
      const studio = fixture.command.handler("", fixture.ctx);
      await vi.waitFor(() => expect(fixture.customComponent).toBeDefined());
      fixture.customComponent.handleInput("\t");
      fixture.customComponent.handleInput("\t");
      const lines = () => fixture.customComponent.render(100).join("\n");
      await vi.waitFor(() => expect(lines()).toContain("example/selected"));
      expect(lines()).not.toContain("unrelated");
      fixture.customComponent.handleInput("\x1b");
      await studio;
    } finally {
      await fixture.emit("session_shutdown", {}, fixture.ctx);
      fs.rmSync(agent, { recursive: true, force: true });
    }
  });

  it("keeps Usage records across Studio openings only until the Pi session ends", async () => {
    const agent = fs.mkdtempSync(path.join(os.tmpdir(), "tokyo-studio-"));
    vi.stubEnv("PI_CODING_AGENT_DIR", agent);
    const fixture = makeFixture();
    const reads = vi.spyOn(usageHistory, "readUsageHistory");
    const openUsage = async () => {
      const previous = fixture.customComponent;
      const studio = fixture.command.handler("", fixture.ctx);
      await vi.waitFor(() => expect(fixture.customComponent).not.toBe(previous));
      fixture.customComponent.handleInput("\t");
      fixture.customComponent.handleInput("\t");
      await vi.waitFor(() => expect(fixture.customComponent.render(80).join("\n")).toContain("example/model"));
      fixture.customComponent.handleInput("\x1b");
      await studio;
      return (await reads.mock.results.at(-1)!.value)?.records;
    };
    try {
      fs.mkdirSync(path.join(agent, "sessions"));
      fs.writeFileSync(path.join(agent, "sessions", "a.jsonl"), JSON.stringify({
        type: "usage", provider: "example", model: "model", timestamp: Date.now(), usage: { input: 42 },
      }));
      await fixture.emit("session_start", {}, fixture.ctx);
      const first = await openUsage();
      expect(await openUsage()).toBe(first);
      await fixture.emit("session_shutdown", { reason: "reload" }, fixture.ctx);
      await fixture.emit("session_start", {}, fixture.ctx);
      const reopened = await openUsage();
      expect(reopened).toEqual(first);
      expect(reopened).not.toBe(first);
    } finally {
      await fixture.emit("session_shutdown", { reason: "quit" }, fixture.ctx);
      fs.rmSync(agent, { recursive: true, force: true });
    }
  });

  it.each(["escape", "shutdown"])("aborts a Usage history scan on Studio close via %s", async (reason) => {
    let scanSignal: AbortSignal | undefined;
    vi.spyOn(usageHistory, "readUsageHistory").mockImplementation(({ signal } = {}) => {
      scanSignal = signal;
      return new Promise(() => {});
    });
    const fixture = makeFixture();
    await fixture.emit("session_start", { reason: "startup" }, fixture.ctx);

    const studio = fixture.command.handler("", fixture.ctx);
    await vi.waitFor(() => expect(fixture.customComponent).toBeDefined());
    fixture.customComponent.handleInput("\x1b[B");
    fixture.customComponent.handleInput("\r");
    for (let index = 0; index < 2; index++) {
      fixture.customComponent.handleInput("\t");
    }
    await vi.waitFor(() => expect(scanSignal).toBeDefined());

    if (reason === "shutdown") {
      let release!: () => void;
      const blocked = new Promise<void>((resolve) => { release = resolve; });
      const save = vi.mocked(TokyoConfigManager.prototype.write).mockImplementationOnce(async () => {
        await blocked;
        return true;
      });
      const shutdown = fixture.emit("session_shutdown", { reason: "quit" }, fixture.ctx);
      try {
        await vi.waitFor(() => expect(save).toHaveBeenCalled());
        expect(scanSignal?.aborted).toBe(true);
      } finally {
        release();
        await Promise.all([studio, shutdown]);
      }
    } else {
      fixture.customComponent.handleInput("\x1b");
      await studio;
      expect(scanSignal?.aborted).toBe(true);
      await fixture.emit("session_shutdown", { reason: "quit" }, fixture.ctx);
    }
  });

  it("reuses fully rendered status lines while semantic inputs stay unchanged", async () => {
    vi.useFakeTimers();
    const fixture = makeFixture();
    await fixture.emit("session_start", { reason: "startup" }, fixture.ctx);
    const renderTheme = { fg: vi.fn((_color: string, text: string) => text) } as any;
    fixture.ui.theme = renderTheme;
    const status = fixture.widgets.get("tokyo-status")(
      { requestRender: vi.fn(), mode: "regular" },
      renderTheme,
    );

    const first = status.render(120);
    const themeCalls = renderTheme.fg.mock.calls.length;
    const cached = status.render(120);

    expect(cached).toBe(first);
    expect(renderTheme.fg).toHaveBeenCalledTimes(themeCalls);

    await vi.advanceTimersByTimeAsync(1000);
    expect(status.render(120)).not.toBe(first);
    expect(renderTheme.fg.mock.calls.length).toBeGreaterThan(themeCalls);
    await fixture.emit("session_shutdown", { reason: "quit" }, fixture.ctx);
  });

  it("skips live usage redraws when Tokens, Cost, and Context are hidden", async () => {
    vi.useFakeTimers();
    vi.mocked(TokyoConfigManager.prototype.read).mockImplementation(async function (this: TokyoConfigManager) {
      this.set("panel", false);
    });
    let now = 0;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    const fixture = makeFixture();
    await fixture.emit("session_start", { reason: "startup" }, fixture.ctx);
    const statusTui = { requestRender: vi.fn(), mode: "regular" as const };
    fixture.widgets.get("tokyo-status")(statusTui, theme);

    const studio = fixture.command.handler("", fixture.ctx);
    await vi.waitFor(() => expect(fixture.customComponent).toBeDefined());
    fixture.customComponent.handleInput("\t");
    for (let index = 0; index < 5; index++) {
      fixture.customComponent.handleInput("\x1b[B");
    }
    fixture.customComponent.handleInput("\r");
    fixture.customComponent.handleInput("\x1b[B");
    fixture.customComponent.handleInput("\r");
    fixture.customComponent.handleInput("\x1b[B");
    fixture.customComponent.handleInput("\r");
    fixture.customComponent.handleInput("\x1b");
    await studio;
    await vi.advanceTimersByTimeAsync(100);
    statusTui.requestRender.mockClear();

    await fixture.emit(
      "message_update",
      {
        assistantMessageEvent: {
          type: "text_delta",
          partial: {
            usage: {
              input: 120,
              output: 34,
              cacheRead: 40,
              cacheWrite: 6,
              cost: { total: 0.03 },
            },
          },
        },
      },
      fixture.ctx,
    );
    await vi.advanceTimersByTimeAsync(100);
    now = 1000;
    await fixture.emit("message_update", {
      assistantMessageEvent: {
        type: "text_delta",
        partial: { usage: { output: 50 } },
      },
    }, fixture.ctx);
    await vi.advanceTimersByTimeAsync(100);

    expect(statusTui.requestRender).not.toHaveBeenCalled();
    await fixture.emit("session_shutdown", { reason: "quit" }, fixture.ctx);
  });

  it("recovers a failed usage read without input, a new leaf or animation", async () => {
    vi.useFakeTimers();
    vi.spyOn(errors, "handleExtensionError").mockImplementation(() => {});
    vi.mocked(TokyoConfigManager.prototype.read).mockImplementation(async function (this: TokyoConfigManager) {
      this.set("panel", false);
      this.setStatusModule("git", false);
    });
    const fixture = makeFixture();
    const read = vi.fn(() => [{ type: "usage", usage: { input: 81, cost: { total: 0.21 } } }])
      .mockImplementationOnce(() => { throw new Error("temporary read failure"); });
    fixture.ctx.sessionManager.getEntries = read;
    await fixture.emit("session_start", {}, fixture.ctx);
    let frame = "";
    const status = fixture.widgets.get("tokyo-status")({
      requestRender: () => { frame = status.render(200).join("\n"); },
    }, theme);
    try {
      frame = status.render(200).join("\n");
      expect(frame).toContain("? tokens");
      expect(frame).toContain("$?");
      await vi.advanceTimersByTimeAsync(800);
      expect(frame).toContain("↑81");
      expect(frame).toContain("$0.21");
      await vi.advanceTimersByTimeAsync(10_000);
      expect(read).toHaveBeenCalledTimes(2);
    } finally {
      await fixture.emit("session_shutdown", {}, fixture.ctx);
    }
  });

  it("bounds automatic usage retries and cancels pending work on shutdown", async () => {
    vi.useFakeTimers();
    vi.spyOn(errors, "handleExtensionError").mockImplementation(() => {});
    vi.mocked(TokyoConfigManager.prototype.read).mockImplementation(async function (this: TokyoConfigManager) {
      this.set("panel", false);
      this.setStatusModule("git", false);
    });
    const fixture = makeFixture();
    const read = vi.fn(() => { throw new Error("persistent read failure"); });
    fixture.ctx.sessionManager.getEntries = read;
    await fixture.emit("session_start", {}, fixture.ctx);
    const requestRender = vi.fn(() => { status.render(200); });
    const status = fixture.widgets.get("tokyo-status")({ requestRender }, theme);
    status.render(200);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(read).toHaveBeenCalledTimes(4);
    fixture.ctx.sessionManager.getLeafId = () => "new-leaf";
    status.render(200);
    await vi.advanceTimersByTimeAsync(600);
    expect(read).toHaveBeenCalledTimes(6);
    await fixture.emit("session_shutdown", {}, fixture.ctx);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("shows partial token and cost usage while an assistant response streams", async () => {
    vi.useFakeTimers();
    const fixture = makeFixture();
    await fixture.emit("session_start", { reason: "startup" }, fixture.ctx);
    const statusTui = { requestRender: vi.fn(), mode: "regular" as const };
    const status = fixture.widgets.get("tokyo-status")(statusTui, theme);

    expect(status.render(500).join("\n")).toContain("Σ 0 tokens");

    await fixture.emit("agent_start", {}, fixture.ctx);
    statusTui.requestRender.mockClear();
    await fixture.emit(
      "message_update",
      {
        assistantMessageEvent: {
          type: "text_delta",
          partial: {
            usage: {
              input: 120,
              output: 34,
              cacheRead: 40,
              cacheWrite: 6,
              cost: { total: 0.03 },
            },
          },
        },
      },
      fixture.ctx,
    );

    expect(status.render(500).join("\n")).toContain("↑120 ↓34 R40 W6");
    expect(status.render(500).join("\n")).toContain("$0.03");
    await vi.advanceTimersByTimeAsync(49);
    expect(statusTui.requestRender).not.toHaveBeenCalled();

    await fixture.emit("session_shutdown", { reason: "quit" }, fixture.ctx);
  });

  it("shows reported output TPS after cache usage while streaming", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    const fixture = makeFixture();
    await fixture.emit("session_start", { reason: "startup" }, fixture.ctx);
    const status = fixture.widgets.get("tokyo-status")(
      { requestRender: vi.fn(), mode: "regular" },
      theme,
    );

    expect(status.render(500).join("\n")).not.toContain("TPS");
    await fixture.emit("turn_start", { turnIndex: 0 }, fixture.ctx);
    await fixture.emit("message_update", {
      assistantMessageEvent: { type: "text_delta", delta: "A", partial: { usage: { output: 0 } } },
    }, fixture.ctx);
    await vi.advanceTimersByTimeAsync(500);
    await fixture.emit("message_update", {
      assistantMessageEvent: { type: "text_delta", delta: "B", partial: { usage: { output: 20 } } },
    }, fixture.ctx);

    expect(status.render(500).join("\n")).toContain("↓20 TPS 40");
    await vi.advanceTimersByTimeAsync(1000);
    await fixture.emit("message_end", {
      message: { role: "assistant", usage: { output: 20 } },
    }, fixture.ctx);
    expect(status.render(500).join("\n")).toContain("TPS 13");
    await fixture.emit("session_shutdown", { reason: "quit" }, fixture.ctx);
  });

  it("keeps the last TPS measurement until reported output tokens change", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    const fixture = makeFixture();
    await fixture.emit("session_start", { reason: "startup" }, fixture.ctx);
    const status = fixture.widgets.get("tokyo-status")(
      { requestRender: vi.fn(), mode: "regular" },
      theme,
    );

    await fixture.emit("message_start", { message: { role: "assistant" } }, fixture.ctx);
    await fixture.emit("message_update", {
      assistantMessageEvent: { type: "text_delta", delta: "A", partial: { usage: { output: 0 } } },
    }, fixture.ctx);
    await vi.advanceTimersByTimeAsync(1000);
    await fixture.emit("message_update", {
      assistantMessageEvent: { type: "text_delta", delta: "B", partial: { usage: { output: 40 } } },
    }, fixture.ctx);
    await vi.advanceTimersByTimeAsync(1000);
    await fixture.emit("message_update", {
      assistantMessageEvent: { type: "text_delta", delta: "C", partial: { usage: { output: 40 } } },
    }, fixture.ctx);

    expect(status.render(500).join("\n")).toContain("TPS 40");
    await fixture.emit("turn_start", { turnIndex: 1 }, fixture.ctx);
    expect(status.render(500).join("\n")).not.toContain("TPS");
    await fixture.emit("session_shutdown", { reason: "quit" }, fixture.ctx);
  });

  it("keeps the last completed TPS through idle turns and messages without output usage", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    const fixture = makeFixture();
    await fixture.emit("session_start", { reason: "startup" }, fixture.ctx);
    const status = fixture.widgets.get("tokyo-status")(
      { requestRender: vi.fn(), mode: "regular" },
      theme,
    );

    await fixture.emit("message_start", { message: { role: "assistant" } }, fixture.ctx);
    await fixture.emit("message_update", {
      assistantMessageEvent: { type: "text_delta", delta: "A", partial: {} },
    }, fixture.ctx);
    await vi.advanceTimersByTimeAsync(2000);
    expect(status.render(500).join("\n")).not.toContain("TPS");

    await fixture.emit("message_end", {
      message: { role: "assistant", usage: { output: 20 } },
    }, fixture.ctx);
    expect(status.render(500).join("\n")).toContain("TPS 10");

    await fixture.emit("turn_start", { turnIndex: 1 }, fixture.ctx);
    expect(status.render(500).join("\n")).toContain("TPS 10");
    await fixture.emit("message_start", { message: { role: "assistant" } }, fixture.ctx);
    expect(status.render(500).join("\n")).toContain("TPS 10");
    await fixture.emit("message_end", {
      message: { role: "assistant", usage: { output: 0 } },
    }, fixture.ctx);
    expect(status.render(500).join("\n")).toContain("TPS 10");
    await fixture.emit("agent_end", { messages: [] }, fixture.ctx);
    expect(status.render(500).join("\n")).toContain("TPS 10");
    await fixture.emit("session_shutdown", { reason: "quit" }, fixture.ctx);
  });

  it("replaces the retained TPS when a later reply reports a new speed", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    const fixture = makeFixture();
    await fixture.emit("session_start", { reason: "startup" }, fixture.ctx);
    const status = fixture.widgets.get("tokyo-status")(
      { requestRender: vi.fn(), mode: "regular" },
      theme,
    );

    await fixture.emit("message_start", { message: { role: "assistant" } }, fixture.ctx);
    await fixture.emit("message_update", {
      assistantMessageEvent: { type: "text_delta", delta: "A", partial: { usage: { output: 0 } } },
    }, fixture.ctx);
    await vi.advanceTimersByTimeAsync(1000);
    await fixture.emit("message_end", {
      message: { role: "assistant", usage: { output: 10 } },
    }, fixture.ctx);
    expect(status.render(500).join("\n")).toContain("TPS 10");

    await fixture.emit("turn_start", { turnIndex: 1 }, fixture.ctx);
    await fixture.emit("message_start", { message: { role: "assistant" } }, fixture.ctx);
    expect(status.render(500).join("\n")).toContain("TPS 10");
    await fixture.emit("message_update", {
      assistantMessageEvent: { type: "text_delta", delta: "B", partial: { usage: { output: 0 } } },
    }, fixture.ctx);
    await vi.advanceTimersByTimeAsync(1000);
    await fixture.emit("message_update", {
      assistantMessageEvent: { type: "text_delta", delta: "C", partial: { usage: { output: 30 } } },
    }, fixture.ctx);
    expect(status.render(500).join("\n")).toContain("TPS 30");

    await vi.advanceTimersByTimeAsync(1000);
    await fixture.emit("message_end", {
      message: { role: "assistant", usage: { output: 30 } },
    }, fixture.ctx);
    expect(status.render(500).join("\n")).toContain("TPS 15");

    const model = {
      id: "next-model",
      provider: "test-provider",
      api: "test-api",
      contextWindow: 1000,
    } as any;
    const nextContext = { ...fixture.ctx, model };
    await fixture.emit("model_select", { model }, nextContext);
    expect(status.render(500).join("\n")).not.toContain("TPS");
    await fixture.emit("session_shutdown", { reason: "quit" }, nextContext);
  });

  it("retains a valid streaming TPS when final usage is missing", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    const fixture = makeFixture();
    await fixture.emit("session_start", { reason: "startup" }, fixture.ctx);
    const status = fixture.widgets.get("tokyo-status")(
      { requestRender: vi.fn(), mode: "regular" },
      theme,
    );

    await fixture.emit("message_start", { message: { role: "assistant" } }, fixture.ctx);
    await fixture.emit("message_update", {
      assistantMessageEvent: { type: "text_delta", delta: "A", partial: { usage: { output: 0 } } },
    }, fixture.ctx);
    await vi.advanceTimersByTimeAsync(1000);
    await fixture.emit("message_update", {
      assistantMessageEvent: { type: "text_delta", delta: "B", partial: { usage: { output: 40 } } },
    }, fixture.ctx);
    expect(status.render(500).join("\n")).toContain("TPS 40");

    await fixture.emit("message_end", {
      message: { role: "assistant" },
    }, fixture.ctx);
    expect(status.render(500).join("\n")).toContain("TPS 40");
    await fixture.emit("turn_start", { turnIndex: 1 }, fixture.ctx);
    expect(status.render(500).join("\n")).toContain("TPS 40");
    await fixture.emit("session_shutdown", { reason: "quit" }, fixture.ctx);
  });

  it("shows average TPS for responses without output deltas", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    const fixture = makeFixture();
    await fixture.emit("session_start", { reason: "startup" }, fixture.ctx);
    const status = fixture.widgets.get("tokyo-status")(
      { requestRender: vi.fn(), mode: "regular" },
      theme,
    );

    await fixture.emit("message_start", { message: { role: "assistant" } }, fixture.ctx);
    await vi.advanceTimersByTimeAsync(2000);
    await fixture.emit("message_end", {
      message: { role: "assistant", usage: { output: 20 } },
    }, fixture.ctx);

    expect(status.render(500).join("\n")).toContain("TPS 10");
    await fixture.emit("session_shutdown", { reason: "quit" }, fixture.ctx);
  });

  it("keeps TPS stable when the wall clock changes during streaming", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    const fixture = makeFixture();
    await fixture.emit("session_start", { reason: "startup" }, fixture.ctx);
    const status = fixture.widgets.get("tokyo-status")(
      { requestRender: vi.fn(), mode: "regular" },
      theme,
    );

    await fixture.emit("message_start", { message: { role: "assistant" } }, fixture.ctx);
    await fixture.emit("message_update", {
      assistantMessageEvent: { type: "text_delta", delta: "A", partial: { usage: { output: 0 } } },
    }, fixture.ctx);
    await vi.advanceTimersByTimeAsync(1000);
    vi.setSystemTime(new Date("2025-12-31T23:00:00Z"));
    await fixture.emit("message_update", {
      assistantMessageEvent: { type: "text_delta", delta: "B", partial: { usage: { output: 40 } } },
    }, fixture.ctx);

    expect(status.render(500).join("\n")).toContain("TPS 40");
    await fixture.emit("session_shutdown", { reason: "quit" }, fixture.ctx);
  });

  it("measures TPS from response start when the first delta already reports tokens", async () => {
    vi.useFakeTimers();
    let now = 0;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    const fixture = makeFixture();
    await fixture.emit("session_start", { reason: "startup" }, fixture.ctx);
    const status = fixture.widgets.get("tokyo-status")(
      { requestRender: vi.fn(), mode: "regular" },
      theme,
    );

    await fixture.emit("message_start", { message: { role: "assistant" } }, fixture.ctx);
    now = 1000;
    await fixture.emit("message_update", {
      assistantMessageEvent: { type: "text_delta", delta: "A", partial: { usage: { output: 40 } } },
    }, fixture.ctx);

    expect(status.render(500).join("\n")).toContain("TPS 40");
    now = 2000;
    await fixture.emit("message_update", {
      assistantMessageEvent: { type: "text_delta", delta: "B", partial: { usage: { output: 80 } } },
    }, fixture.ctx);
    expect(status.render(500).join("\n")).toContain("TPS 40");
    await fixture.emit("session_shutdown", { reason: "quit" }, fixture.ctx);
  });

  it("uses the provider response duration for final TPS", async () => {
    vi.useFakeTimers();
    const fixture = makeFixture();
    await fixture.emit("session_start", { reason: "startup" }, fixture.ctx);
    const status = fixture.widgets.get("tokyo-status")(
      { requestRender: vi.fn(), mode: "regular" },
      theme,
    );

    await fixture.emit("turn_start", { turnIndex: 0 }, fixture.ctx);
    await fixture.emit("message_start", { message: { role: "assistant" } }, fixture.ctx);
    await vi.advanceTimersByTimeAsync(1000);
    await fixture.emit("message_update", {
      assistantMessageEvent: { type: "text_delta", delta: "A", partial: { usage: { output: 40 } } },
    }, fixture.ctx);
    await vi.advanceTimersByTimeAsync(1000);
    await fixture.emit("message_end", {
      message: { role: "assistant", usage: { output: 80 }, durationMs: 4000 },
    }, fixture.ctx);

    expect(status.render(500).join("\n")).toContain("TPS 20");
    await fixture.emit("session_shutdown", { reason: "quit" }, fixture.ctx);
  });

  it("includes request wait time in TPS when provider duration is unavailable", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    const fixture = makeFixture();
    await fixture.emit("session_start", { reason: "startup" }, fixture.ctx);
    const status = fixture.widgets.get("tokyo-status")(
      { requestRender: vi.fn(), mode: "regular" },
      theme,
    );

    await fixture.emit("turn_start", { turnIndex: 0 }, fixture.ctx);
    await vi.advanceTimersByTimeAsync(900);
    await fixture.emit("message_start", { message: { role: "assistant" } }, fixture.ctx);
    await vi.advanceTimersByTimeAsync(100);
    await fixture.emit("message_update", {
      assistantMessageEvent: { type: "text_delta", delta: "A", partial: { usage: { output: 40 } } },
    }, fixture.ctx);
    expect(status.render(500).join("\n")).toContain("TPS 40");
    await vi.advanceTimersByTimeAsync(1000);
    await fixture.emit("message_end", {
      message: { role: "assistant", usage: { output: 40 } },
    }, fixture.ctx);

    expect(status.render(500).join("\n")).toContain("TPS 20");
    await fixture.emit("session_shutdown", { reason: "quit" }, fixture.ctx);
  });

  it.each([undefined, 0, 1, 40, 99])("rejects final TPS for short responses (provider duration: %s)", async (durationMs) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    const fixture = makeFixture();
    await fixture.emit("session_start", { reason: "startup" }, fixture.ctx);
    const status = fixture.widgets.get("tokyo-status")(
      { requestRender: vi.fn(), mode: "regular" },
      theme,
    );

    await fixture.emit("turn_start", { turnIndex: 0 }, fixture.ctx);
    await fixture.emit("message_start", { message: { role: "assistant" } }, fixture.ctx);
    await vi.advanceTimersByTimeAsync(10);
    await fixture.emit("message_update", {
      assistantMessageEvent: { type: "text_delta", delta: "A", partial: { usage: { output: 0 } } },
    }, fixture.ctx);
    await vi.advanceTimersByTimeAsync(40);
    await fixture.emit("message_end", {
      message: { role: "assistant", usage: { output: 1532 }, durationMs },
    }, fixture.ctx);

    expect(status.render(500).join("\n")).not.toContain("TPS");
    await fixture.emit("session_shutdown", { reason: "quit" }, fixture.ctx);
  });

  it.each([
    { output: 15321, durationMs: 100 },
    { output: 22006, durationMs: 500 },
    { output: 10000, durationMs: 1000 },
    { output: 19999, durationMs: 2000 },
  ])("retains the last credible TPS instead of displaying an outlier ($output tokens / $durationMs ms)", async ({ output, durationMs }) => {
    vi.useFakeTimers();
    const fixture = makeFixture();
    await fixture.emit("session_start", { reason: "startup" }, fixture.ctx);
    const status = fixture.widgets.get("tokyo-status")(
      { requestRender: vi.fn(), mode: "regular" },
      theme,
    );

    await fixture.emit("turn_start", { turnIndex: 0 }, fixture.ctx);
    await vi.advanceTimersByTimeAsync(1000);
    await fixture.emit("message_end", {
      message: { role: "assistant", usage: { output: 40 }, durationMs: 1000 },
    }, fixture.ctx);
    expect(status.render(500).join("\n")).toContain("TPS 40");

    await fixture.emit("turn_start", { turnIndex: 1 }, fixture.ctx);
    await vi.advanceTimersByTimeAsync(durationMs);
    await fixture.emit("message_update", {
      assistantMessageEvent: { type: "toolcall_delta", delta: "{}", partial: { usage: { output } } },
    }, fixture.ctx);
    expect(status.render(500).join("\n")).toContain("TPS 40");
    await fixture.emit("message_end", {
      message: { role: "assistant", usage: { output }, durationMs },
    }, fixture.ctx);
    await fixture.emit("turn_start", { turnIndex: 2 }, fixture.ctx);
    expect(status.render(500).join("\n")).toContain("TPS 40");
    await fixture.emit("session_shutdown", { reason: "quit" }, fixture.ctx);
  });

  it.each([
    { output: 80, durationMs: 40 },
    { output: 10000, durationMs: 1000 },
  ])("does not retain a provisional TPS when the final measurement is invalid ($durationMs ms)", async ({ output, durationMs }) => {
    vi.useFakeTimers();
    const fixture = makeFixture();
    await fixture.emit("session_start", { reason: "startup" }, fixture.ctx);
    const status = fixture.widgets.get("tokyo-status")(
      { requestRender: vi.fn(), mode: "regular" },
      theme,
    );

    await fixture.emit("message_end", {
      message: { role: "assistant", usage: { output: 10 }, durationMs: 1000 },
    }, fixture.ctx);
    await fixture.emit("turn_start", { turnIndex: 1 }, fixture.ctx);
    await vi.advanceTimersByTimeAsync(1000);
    await fixture.emit("message_update", {
      assistantMessageEvent: { type: "text_delta", delta: "A", partial: { usage: { output: 40 } } },
    }, fixture.ctx);
    expect(status.render(500).join("\n")).toContain("TPS 40");

    await fixture.emit("message_end", {
      message: { role: "assistant", usage: { output }, durationMs },
    }, fixture.ctx);
    expect(status.render(500).join("\n")).toContain("TPS 10");
    await fixture.emit("session_shutdown", { reason: "quit" }, fixture.ctx);
  });

  it.each([undefined, 60000])("uses full response timing for batched tool-call output (provider duration: %s)", async (durationMs) => {
    vi.useFakeTimers();
    const fixture = makeFixture();
    await fixture.emit("session_start", { reason: "startup" }, fixture.ctx);
    const status = fixture.widgets.get("tokyo-status")(
      { requestRender: vi.fn(), mode: "regular" },
      theme,
    );

    await fixture.emit("turn_start", { turnIndex: 0 }, fixture.ctx);
    await vi.advanceTimersByTimeAsync(60000);
    await fixture.emit("message_start", { message: { role: "assistant" } }, fixture.ctx);
    await fixture.emit("message_update", {
      assistantMessageEvent: { type: "toolcall_delta", delta: "{}", partial: { usage: { output: 15321 } } },
    }, fixture.ctx);
    await vi.advanceTimersByTimeAsync(1);
    await fixture.emit("message_end", {
      message: { role: "assistant", usage: { output: 15321 }, durationMs },
    }, fixture.ctx);

    expect(status.render(500).join("\n")).toContain("TPS 255");
    await fixture.emit("session_shutdown", { reason: "quit" }, fixture.ctx);
  });

  it.each([Number.NaN, Number.POSITIVE_INFINITY, -1, "1000"])("falls back to local response timing for invalid provider duration %s", async (durationMs) => {
    vi.useFakeTimers();
    const fixture = makeFixture();
    await fixture.emit("session_start", { reason: "startup" }, fixture.ctx);
    const status = fixture.widgets.get("tokyo-status")(
      { requestRender: vi.fn(), mode: "regular" },
      theme,
    );

    await fixture.emit("turn_start", { turnIndex: 0 }, fixture.ctx);
    await vi.advanceTimersByTimeAsync(2000);
    await fixture.emit("message_end", {
      message: { role: "assistant", usage: { output: 100 }, durationMs },
    }, fixture.ctx);

    expect(status.render(500).join("\n")).toContain("TPS 50");
    await fixture.emit("session_shutdown", { reason: "quit" }, fixture.ctx);
  });

  it("replaces live usage updates and reconciles with the finalized session stats", async () => {
    vi.useFakeTimers();
    const fixture = makeFixture();
    const branch: any[] = [];
    fixture.ctx.sessionManager.getLeafId = () => "leaf-1";
    fixture.ctx.sessionManager.getBranch = () => branch;
    await fixture.emit("session_start", { reason: "startup" }, fixture.ctx);
    const status = fixture.widgets.get("tokyo-status")(
      { requestRender: vi.fn(), mode: "regular" },
      theme,
    );

    await fixture.emit("agent_start", {}, fixture.ctx);
    await fixture.emit(
      "message_update",
      {
        assistantMessageEvent: {
          type: "text_delta",
          partial: {
            usage: { input: 10, output: 5, cost: { total: 0.01 } },
          },
        },
      },
      fixture.ctx,
    );
    expect(status.render(500).join("\n")).toContain("↑10 ↓5");

    await fixture.emit(
      "message_update",
      {
        assistantMessageEvent: {
          type: "text_delta",
          partial: {
            usage: { input: 10, output: 20, cost: { total: 0.02 } },
          },
        },
      },
      fixture.ctx,
    );
    expect(status.render(500).join("\n")).toContain("↑10 ↓20");
    expect(status.render(500).join("\n")).toContain("$0.02");
    expect(status.render(500).join("\n")).not.toContain("↑20 ↓25");

    branch.push({
      type: "message",
      message: { role: "assistant", usage: { input: 10, output: 20, cost: { total: 0.02 } } },
    });
    // Reconcile even if a host keeps the same leaf identity after updating
    // the branch; the finalized stats cache is explicitly invalidated.
    await fixture.emit("agent_end", {}, fixture.ctx);

    expect(status.render(500).join("\n")).toContain("↑10 ↓20");
    expect(status.render(500).join("\n")).toContain("$0.02");
    await fixture.emit("session_shutdown", { reason: "quit" }, fixture.ctx);
  });

  it("uses final message usage as authoritative without double counting it", async () => {
    vi.useFakeTimers();
    const fixture = makeFixture();
    let leaf = "leaf-1";
    const branch: any[] = [{
      type: "message",
      message: {
        role: "assistant",
        usage: { input: 100, output: 100, cost: { total: 1 } },
      },
    }];
    fixture.ctx.sessionManager.getLeafId = () => leaf;
    fixture.ctx.sessionManager.getBranch = () => branch;
    await fixture.emit("session_start", { reason: "startup" }, fixture.ctx);
    const status = fixture.widgets.get("tokyo-status")(
      { requestRender: vi.fn(), mode: "regular" },
      theme,
    );

    expect(status.render(500).join("\n")).toContain("↑100 ↓100");
    await fixture.emit("agent_start", {}, fixture.ctx);
    await fixture.emit(
      "message_update",
      {
        assistantMessageEvent: {
          type: "text_delta",
          partial: {
            usage: { input: 50, output: 50, cost: { total: 0.5 } },
          },
        },
      },
      fixture.ctx,
    );
    expect(status.render(500).join("\n")).toContain("↑150 ↓150");

    await fixture.emit(
      "message_end",
      {
        message: {
          role: "assistant",
          usage: { input: 20, output: 10, cost: { total: 0.2 } },
        },
      },
      fixture.ctx,
    );
    // The final provider usage is authoritative, even when it corrects the
    // larger partial estimate downward.
    expect(status.render(500).join("\n")).toContain("↑120 ↓110");
    expect(status.render(500).join("\n")).toContain("$1.20");

    branch.push({
      type: "message",
      message: {
        role: "assistant",
        usage: { input: 20, output: 10, cost: { total: 0.2 } },
      },
    });
    leaf = "leaf-2";
    // The persisted message must reconcile before turn_end as well, so a
    // repaint in that interval cannot add the final usage a second time.
    expect(status.render(500).join("\n")).toContain("↑120 ↓110");
    await fixture.emit("turn_end", {}, fixture.ctx);

    expect(status.render(500).join("\n")).toContain("↑120 ↓110");
    expect(status.render(500).join("\n")).not.toContain("↑140 ↓120");
    expect(status.render(500).join("\n")).not.toContain("↑170 ↓160");
    await fixture.emit("session_shutdown", { reason: "quit" }, fixture.ctx);
  });

  it("keeps live assistant usage until the reply itself is persisted alongside standalone usage", async () => {
    vi.useFakeTimers();
    const fixture = makeFixture();
    const entries: any[] = [];
    fixture.ctx.sessionManager.getEntries = () => entries;
    fixture.ctx.sessionManager.getLeafId = () => String(entries.length);
    await fixture.emit("session_start", { reason: "startup" }, fixture.ctx);
    const status = fixture.widgets.get("tokyo-status")(
      { requestRender: vi.fn(), mode: "regular" },
      theme,
    );
    const usage = { input: 10, output: 5, cost: { total: 0.01 } };
    const message = { role: "assistant", usage };
    await fixture.emit("agent_start", {}, fixture.ctx);
    await fixture.emit("message_update", {
      assistantMessageEvent: { type: "text_delta", partial: { usage } },
    }, fixture.ctx);
    entries.push({ type: "usage", kind: "subagent", usage });
    expect(status.render(500).join("\n")).toContain("↑20 ↓10");

    await fixture.emit("message_end", { message }, fixture.ctx);
    await vi.advanceTimersByTimeAsync(100);
    expect(status.render(500).join("\n")).toContain("↑20 ↓10");

    entries.push({ type: "message", message });
    await fixture.emit("turn_end", {}, fixture.ctx);
    expect(status.render(500).join("\n")).toContain("↑20 ↓10");
    expect(status.render(500).join("\n")).toContain("$0.02");
    await fixture.emit("session_shutdown", { reason: "quit" }, fixture.ctx);
  });

  it.each([
    { input: 50, output: 10, cacheRead: 0, sameLeaf: false },
    { input: 32, output: 7, cacheRead: 32, sameLeaf: true },
  ])("uses the persisted reply when another extension lowers its cost (same leaf: $sameLeaf)", async ({ input, output, cacheRead, sameLeaf }) => {
    vi.useFakeTimers();
    const fixture = makeFixture();
    const entries: any[] = [];
    fixture.ctx.sessionManager.getEntries = () => entries;
    fixture.ctx.sessionManager.getLeafId = () => sameLeaf ? "fixed" : String(entries.length);
    await fixture.emit("session_start", {}, fixture.ctx);
    const status = fixture.widgets.get("tokyo-status")({ requestRender: vi.fn(), mode: "regular" }, theme);
    const usage = { input: 50, output: 10, cacheRead: 0, cacheWrite: 0, cost: { total: 0.40 } };
    const message = { role: "assistant", timestamp: 123, responseId: "reply", usage };
    await fixture.emit("message_update", {
      assistantMessageEvent: { type: "text_delta", partial: message },
    }, fixture.ctx);
    await fixture.emit("message_end", { message }, fixture.ctx);
    expect(status.render(500).join("\n")).toContain("$0.40");

    // Pi runs the remaining message_end hooks before appending the reply.
    entries.push({
      type: "message",
      message: { ...message, usage: { ...usage, input, output, cacheRead, cost: { total: 0.03 } } },
    });
    if (sameLeaf) await vi.advanceTimersByTimeAsync(50);
    const rendered = status.render(500).join("\n");
    expect(rendered).toContain("$0.03");
    expect(rendered).toContain(`↑${input} ↓${output}`);
    if (cacheRead) expect(rendered).toContain("R32 CH50.0%");
    await fixture.emit("turn_end", {}, fixture.ctx);
    expect(status.render(500).join("\n")).toContain("$0.03");
    await fixture.emit("session_shutdown", { reason: "quit" }, fixture.ctx);
  });

  it.each([
    { responseId: undefined, change: { timestamp: 124 }, cloned: false },
    { responseId: "original", change: { responseId: "corrected" }, cloned: false },
    { responseId: "original", change: { responseId: "corrected" }, cloned: true },
  ])("tracks message_end corrections ($change, cloned: $cloned)", async ({ responseId, change, cloned }) => {
    vi.useFakeTimers();
    const fixture = makeFixture();
    const entries: any[] = [];
    fixture.ctx.sessionManager.getEntries = () => entries;
    fixture.ctx.sessionManager.getLeafId = () => String(entries.length);
    await fixture.emit("session_start", {}, fixture.ctx);
    const status = fixture.widgets.get("tokyo-status")({ requestRender: vi.fn(), mode: "regular" }, theme);
    const usage = { input: 50, output: 10, cost: { total: 0.40 } };
    const message = { role: "assistant", timestamp: 123, responseId, usage };
    // Another extension can supply an intermediate copy to this hook.
    await fixture.emit("message_end", { message: cloned ? { ...message } : message }, fixture.ctx);
    Object.assign(message, change, { usage: { ...usage, cost: { total: 0.03 } } });
    entries.push({ type: "message", message });
    await fixture.emit("turn_end", cloned ? { message } : {}, fixture.ctx);
    const rendered = status.render(500).join("\n");
    expect(rendered).toContain("$0.03");
    expect(rendered).toContain("↑50 ↓10");
    await fixture.emit("session_shutdown", { reason: "quit" }, fixture.ctx);
  });

  it.each([
    { expected: { responseId: "reply", timestamp: 123 }, other: { responseId: "other", timestamp: 123 } },
    { expected: { timestamp: 123 }, other: { timestamp: 120 } },
  ])("does not settle a pending reply against an unrelated assistant entry ($other)", async ({ expected, other }) => {
    vi.useFakeTimers();
    const fixture = makeFixture();
    const entries: any[] = [];
    fixture.ctx.sessionManager.getEntries = () => entries;
    fixture.ctx.sessionManager.getLeafId = () => String(entries.length);
    await fixture.emit("session_start", {}, fixture.ctx);
    const status = fixture.widgets.get("tokyo-status")({ requestRender: vi.fn(), mode: "regular" }, theme);
    const usage = { input: 50, output: 10, cost: { total: 0.40 } };
    const message = { role: "assistant", ...expected, usage };
    await fixture.emit("message_end", { message }, fixture.ctx);
    entries.push({ type: "message", message: { ...message, ...other } });
    await vi.advanceTimersByTimeAsync(50);
    expect(status.render(500).join("\n")).toContain("↑100 ↓20");
    entries.push({ type: "message", message: { ...message, usage: { ...usage, cost: { total: 0.03 } } } });
    await fixture.emit("turn_end", {}, fixture.ctx);
    expect(status.render(500).join("\n")).toContain("$0.43");
    await fixture.emit("session_shutdown", { reason: "quit" }, fixture.ctx);
  });

  it("shows final usage when no partial update carried usage", async () => {
    vi.useFakeTimers();
    const fixture = makeFixture();
    let leaf = "leaf-1";
    const branch: any[] = [];
    fixture.ctx.sessionManager.getLeafId = () => leaf;
    fixture.ctx.sessionManager.getBranch = () => branch;
    await fixture.emit("session_start", { reason: "startup" }, fixture.ctx);
    const status = fixture.widgets.get("tokyo-status")(
      { requestRender: vi.fn(), mode: "regular" },
      theme,
    );

    await fixture.emit("agent_start", {}, fixture.ctx);
    await fixture.emit(
      "message_end",
      {
        message: {
          role: "assistant",
          usage: { input: 12, output: 8, cost: { total: 0.04 } },
        },
      },
      fixture.ctx,
    );

    expect(status.render(500).join("\n")).toContain("↑12 ↓8");
    expect(status.render(500).join("\n")).toContain("$0.04");

    branch.push({
      type: "message",
      message: {
        role: "assistant",
        usage: { input: 12, output: 8, cost: { total: 0.04 } },
      },
    });
    leaf = "leaf-2";
    expect(status.render(500).join("\n")).toContain("↑12 ↓8");
    expect(status.render(500).join("\n")).not.toContain("↑24 ↓16");
    await fixture.emit("session_shutdown", { reason: "quit" }, fixture.ctx);
  });

  it("keeps the live overlay through delayed message persistence", async () => {
    vi.useFakeTimers();
    const fixture = makeFixture();
    let leaf = "leaf-1";
    let persisted = false;
    const branch: any[] = [];
    fixture.ctx.sessionManager.getLeafId = () => leaf;
    fixture.ctx.sessionManager.getBranch = () => persisted ? branch : [];
    await fixture.emit("session_start", { reason: "startup" }, fixture.ctx);
    const status = fixture.widgets.get("tokyo-status")(
      { requestRender: vi.fn(), mode: "regular" },
      theme,
    );

    await fixture.emit("agent_start", {}, fixture.ctx);
    await fixture.emit(
      "message_update",
      {
        assistantMessageEvent: {
          type: "text_delta",
          partial: {
            usage: { input: 10, output: 5, cost: { total: 0.01 } },
          },
        },
      },
      fixture.ctx,
    );
    expect(status.render(500).join("\n")).toContain("↑10 ↓5");

    await fixture.emit("message_end", { message: { role: "assistant" } }, fixture.ctx);

    // Pi persists the finalized message after extension message_end handlers
    // return. The live value must remain visible during that gap.
    expect(status.render(500).join("\n")).toContain("↑10 ↓5");

    branch.push({
      type: "message",
      message: { role: "assistant", usage: { input: 10, output: 5, cost: { total: 0.01 } } },
    });
    persisted = true;
    leaf = "leaf-2";

    expect(status.render(500).join("\n")).toContain("↑10 ↓5");
    expect(status.render(500).join("\n")).not.toContain("↑20 ↓10");
    await fixture.emit("session_shutdown", { reason: "quit" }, fixture.ctx);
  });

  it("reveals the new CH after delayed persistence keeps the same leaf", async () => {
    vi.useFakeTimers();
    const fixture = makeFixture();
    let persisted = false;
    const branch: any[] = [];
    fixture.ctx.sessionManager.getLeafId = () => "stable-leaf";
    fixture.ctx.sessionManager.getBranch = () => persisted ? branch : [];
    await fixture.emit("session_start", { reason: "startup" }, fixture.ctx);
    const status = fixture.widgets.get("tokyo-status")(
      { requestRender: vi.fn(), mode: "regular" },
      theme,
    );

    await fixture.emit("agent_start", {}, fixture.ctx);
    const usage = {
      input: 10,
      output: 5,
      cacheRead: 20,
      cacheWrite: 0,
      cost: { total: 0.01 },
    };
    await fixture.emit(
      "message_update",
      {
        assistantMessageEvent: {
          type: "text_delta",
          partial: { usage },
        },
      },
      fixture.ctx,
    );
    await fixture.emit(
      "message_end",
      { message: { role: "assistant", usage } },
      fixture.ctx,
    );
    expect(status.render(500).join("\n")).not.toContain("CH");

    branch.push({
      type: "message",
      message: { role: "assistant", usage },
    });
    persisted = true;

    await vi.advanceTimersByTimeAsync(50);
    const output = status.render(500).join("\n");
    expect(output).toContain("↑10 ↓5 R20 CH66.7%");
    expect(output).not.toContain("↑20 ↓10 R40");
    await fixture.emit("session_shutdown", { reason: "quit" }, fixture.ctx);
  });

  it("retries CH reconciliation until delayed persistence becomes visible", async () => {
    vi.useFakeTimers();
    const fixture = makeFixture();
    let persisted = false;
    const branch: any[] = [];
    fixture.ctx.sessionManager.getLeafId = () => "stable-retry-leaf";
    fixture.ctx.sessionManager.getBranch = () => persisted ? branch : [];
    await fixture.emit("session_start", { reason: "startup" }, fixture.ctx);
    const statusTui = { requestRender: vi.fn(), mode: "regular" as const };
    const status = fixture.widgets.get("tokyo-status")(statusTui, theme);

    await fixture.emit("agent_start", {}, fixture.ctx);
    const usage = {
      input: 10,
      output: 5,
      cacheRead: 20,
      cacheWrite: 0,
      cost: { total: 0.01 },
    };
    await fixture.emit(
      "message_update",
      {
        assistantMessageEvent: {
          type: "text_delta",
          partial: { usage },
        },
      },
      fixture.ctx,
    );
    await fixture.emit(
      "message_end",
      { message: { role: "assistant", usage } },
      fixture.ctx,
    );
    await fixture.emit("turn_end", {}, fixture.ctx);
    await vi.advanceTimersByTimeAsync(1200);

    branch.push({
      type: "message",
      message: { role: "assistant", usage },
    });
    persisted = true;
    statusTui.requestRender.mockClear();
    await vi.advanceTimersByTimeAsync(1000);

    expect(statusTui.requestRender).toHaveBeenCalled();
    expect(status.render(500).join("\n")).toContain("CH66.7%");
    await fixture.emit("session_shutdown", { reason: "quit" }, fixture.ctx);
  });

  it("reconciles live usage before a subsequent turn starts", async () => {
    vi.useFakeTimers();
    const fixture = makeFixture();
    let leaf = "leaf-1";
    let persisted = false;
    const branch: any[] = [];
    fixture.ctx.sessionManager.getLeafId = () => leaf;
    fixture.ctx.sessionManager.getBranch = () => persisted ? branch : [];
    await fixture.emit("session_start", { reason: "startup" }, fixture.ctx);
    const status = fixture.widgets.get("tokyo-status")(
      { requestRender: vi.fn(), mode: "regular" },
      theme,
    );

    await fixture.emit("agent_start", {}, fixture.ctx);
    await fixture.emit(
      "message_update",
      {
        assistantMessageEvent: {
          type: "text_delta",
          partial: {
            usage: { input: 10, output: 5, cost: { total: 0.01 } },
          },
        },
      },
      fixture.ctx,
    );

    branch.push({
      type: "message",
      message: { role: "assistant", usage: { input: 10, output: 5, cost: { total: 0.01 } } },
    });
    persisted = true;
    leaf = "leaf-2";
    await fixture.emit("turn_start", {}, fixture.ctx);

    expect(status.render(500).join("\n")).toContain("↑10 ↓5");
    expect(status.render(500).join("\n")).not.toContain("↑20 ↓10");
    // The next reply can report exactly the same usage before a retry runs.
    await fixture.emit("message_update", {
      assistantMessageEvent: {
        type: "text_delta",
        partial: { usage: { input: 10, output: 5, cost: { total: 0.01 } } },
      },
    }, fixture.ctx);
    expect(status.render(500).join("\n")).toContain("↑20 ↓10");
    await fixture.emit("session_shutdown", { reason: "quit" }, fixture.ctx);
  });

  it("lets host stream frames carry status updates without a separate redraw", async () => {
    vi.useFakeTimers();
    const fixture = makeFixture();
    await fixture.emit("session_start", { reason: "startup" }, fixture.ctx);
    const statusTui = { requestRender: vi.fn(), mode: "regular" as const };
    fixture.widgets.get("tokyo-status")(statusTui, theme);

    await fixture.emit("agent_start", {}, fixture.ctx);
    statusTui.requestRender.mockClear();
    const update = (output: number) => fixture.emit(
      "message_update",
      {
        assistantMessageEvent: {
          type: "text_delta",
          partial: {
            usage: { input: 10, output, cost: { total: 0.01 } },
          },
        },
      },
      fixture.ctx,
    );

    await update(1);
    await vi.advanceTimersByTimeAsync(20);
    await update(2);
    await vi.advanceTimersByTimeAsync(13);

    expect(statusTui.requestRender).not.toHaveBeenCalled();
    await fixture.emit("session_shutdown", { reason: "quit" }, fixture.ctx);
  });

  it("refreshes cached status data when the active model changes", async () => {
    const fixture = makeFixture();
    await fixture.emit("session_start", { reason: "startup" }, fixture.ctx);
    const status = fixture.widgets.get("tokyo-status")(
      { requestRender: vi.fn(), mode: "regular" },
      theme,
    );
    expect(status.render(500).join("\n")).toContain("pi-agent");

    const model = {
      id: "next-model",
      provider: "test-provider",
      api: "test-api",
      contextWindow: 1000,
    } as any;
    const nextContext = { ...fixture.ctx, model };
    await fixture.emit("model_select", { model }, nextContext);

    expect(status.render(500).join("\n")).toContain("next-model");
    await fixture.emit("session_shutdown", { reason: "quit" }, nextContext);
  });

  it("refreshes cached status data when the thinking level changes", async () => {
    const fixture = makeFixture();
    await fixture.emit("session_start", { reason: "startup" }, fixture.ctx);
    const status = fixture.widgets.get("tokyo-status")(
      { requestRender: vi.fn(), mode: "regular" },
      theme,
    );
    expect(status.render(500).join("\n")).toContain("high");

    fixture.pi.getThinkingLevel = () => "low";
    await fixture.emit("thinking_level_select", { level: "low" }, fixture.ctx);

    expect(status.render(500).join("\n")).toContain("low");
    await fixture.emit("session_shutdown", { reason: "quit" }, fixture.ctx);
  });

  it("keeps status visible while Neon Studio replaces the fullscreen editor", async () => {
    const fixture = makeFixture();
    fixture.setCustomTuiMode("fullscreen");
    await fixture.emit("session_start", { reason: "startup" }, fixture.ctx);

    const studio = fixture.command.handler("", fixture.ctx);
    await Promise.resolve();
    const rain = fixture.widgets.get("tokyo-rain")({ requestRender: vi.fn() });
    const lines = [
      ...rain.render(80),
      ...fixture.customComponent.render(80),
    ];
    const output = lines.join("\n");

    expect(output).toContain("pi-agent");
    expect(output.match(/╭/g)).toHaveLength(1);
    expect(output.match(/╰/g)).toHaveLength(1);
    fixture.customComponent.handleInput("\x1b");
    await studio;
    await fixture.emit("session_shutdown", { reason: "quit" }, fixture.ctx);
  });

  it("skips Git subprocesses when the branch module is hidden", async () => {
    vi.mocked(TokyoConfigManager.prototype.read).mockImplementation(async function (this: TokyoConfigManager) {
      this.setStatusModule("git", false);
    });
    const fixture = makeFixture();
    await fixture.emit("session_start", {}, fixture.ctx);
    const status = fixture.widgets.get("tokyo-status")({ requestRender: vi.fn() }, theme);
    status.render(500);
    expect(fixture.pi.exec).not.toHaveBeenCalled();
    await fixture.emit("session_shutdown", {}, fixture.ctx);
  });

  async function openGitSetting(fixture: ReturnType<typeof makeFixture>) {
    const studio = fixture.command.handler("", fixture.ctx);
    await vi.waitFor(() => expect(fixture.customComponent).toBeDefined());
    const input = (key: string) => fixture.customComponent.handleInput(key);
    input("\t");
    for (let i = 0; i < 3; i++) input("\x1b[B");
    expect(fixture.customComponent.render(80).join("")).toContain("❯ Git Branch");
    return {
      toggle: () => input("\r"),
      close: () => { input("\x1b"); return studio; },
    };
  }

  it("only observes the Pi branch while Git is visible and resyncs on every enable", async () => {
    vi.useFakeTimers();
    vi.mocked(TokyoConfigManager.prototype.read).mockImplementation(async function (this: TokyoConfigManager) {
      this.setStatusModule("git", false);
      this.set("panel", false);
    });
    const fixture = makeFixture();
    await fixture.emit("session_start", {}, fixture.ctx);
    const tui = { requestRender: vi.fn() };
    const status = fixture.widgets.get("tokyo-status")(tui, theme);
    const listeners = new Set<() => void>();
    const getGitBranch = vi.fn(() => "first-branch");
    const onBranchChange = vi.fn((listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    });
    const footer = fixture.footerFactory(tui, theme, { getGitBranch, onBranchChange });
    try {
      expect(status.render(160).join("")).not.toContain("first-branch");
      expect(getGitBranch).not.toHaveBeenCalled();
      expect(onBranchChange).not.toHaveBeenCalled();
      const setting = await openGitSetting(fixture);
      setting.toggle();
      expect(status.render(160).join("")).toContain("first-branch");
      expect(listeners.size).toBe(1);
      const stale = [...listeners][0]!;
      setting.toggle();
      await vi.advanceTimersByTimeAsync(250);
      expect(listeners.size).toBe(0);
      tui.requestRender.mockClear();
      getGitBranch.mockReturnValue("second-branch");
      stale();
      await vi.advanceTimersByTimeAsync(250);
      expect(getGitBranch).toHaveBeenCalledOnce();
      expect(tui.requestRender).not.toHaveBeenCalled();
      setting.toggle();
      expect(status.render(160).join("")).toContain("second-branch");
      expect(listeners.size).toBe(1);
      stale();
      expect(getGitBranch).toHaveBeenCalledTimes(2);
      getGitBranch.mockReturnValue("third-branch");
      for (const listener of listeners) listener();
      expect(status.render(160).join("")).toContain("third-branch");
      expect(fixture.pi.exec).not.toHaveBeenCalled();
      await setting.close();
    } finally {
      await fixture.emit("session_shutdown", {}, fixture.ctx);
      footer.dispose();
    }
    expect(listeners.size).toBe(0);
  });

  it("ignores retired footer instances even when Pi reuses the branch provider", async () => {
    vi.useFakeTimers();
    vi.mocked(TokyoConfigManager.prototype.read).mockImplementation(async function (this: TokyoConfigManager) {
      this.set("panel", false);
    });
    const fixture = makeFixture();
    await fixture.emit("session_start", {}, fixture.ctx);
    const tui = { requestRender: vi.fn() };
    fixture.widgets.get("tokyo-status")(tui, theme);
    const stop = vi.fn();
    const data = { getGitBranch: () => "main", onBranchChange: vi.fn(() => stop) };
    const mount = fixture.footerFactory;
    const old = mount(tui, theme, data);
    const current = mount(tui, theme, data);
    try {
      await vi.advanceTimersByTimeAsync(250);
      tui.requestRender.mockClear();
      old.dispose();
      old.invalidate();
      await vi.advanceTimersByTimeAsync(250);
      expect(stop).toHaveBeenCalledOnce();
      expect(tui.requestRender).not.toHaveBeenCalled();
      current.invalidate();
      await vi.advanceTimersByTimeAsync(250);
      expect(tui.requestRender).toHaveBeenCalled();
    } finally {
      await fixture.emit("session_shutdown", {}, fixture.ctx);
    }
    mount(tui, theme, data).dispose();
    expect(data.onBranchChange).toHaveBeenCalledTimes(2);
    expect(stop).toHaveBeenCalledTimes(2);
  });

  it("leaves a replacement footer alone if Git is hidden and then restored", async () => {
    const fixture = makeFixture();
    await fixture.emit("session_start", {}, fixture.ctx);
    const tui = { requestRender: vi.fn() };
    const status = fixture.widgets.get("tokyo-status")(tui, theme);
    const stop = vi.fn();
    const onBranchChange = vi.fn(() => stop);
    const footer = fixture.footerFactory(tui, theme, { getGitBranch: () => "old", onBranchChange });
    const setting = await openGitSetting(fixture);
    setting.toggle();
    expect(stop).toHaveBeenCalledOnce();
    footer.dispose();
    fixture.ui.setFooter.mockClear();
    setting.toggle();
    status.render(160);
    await Promise.resolve();
    expect(status.render(160).join("")).toContain("main");
    expect(onBranchChange).toHaveBeenCalledOnce();
    await setting.close();
    await fixture.emit("session_shutdown", {}, fixture.ctx);
    expect(fixture.ui.setFooter).not.toHaveBeenCalled();
    expect(stop).toHaveBeenCalledOnce();
  });

  it("aborts hidden fallback Git reads and ignores a late result after Git is enabled again", async () => {
    vi.useFakeTimers();
    const fixture = makeFixture();
    let finish!: (result: { code: number; stdout: string }) => void;
    fixture.pi.exec.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    await fixture.emit("session_start", {}, fixture.ctx);
    const status = fixture.widgets.get("tokyo-status")({ requestRender: vi.fn() }, theme);
    try {
      status.render(160);
      const signal = fixture.pi.exec.mock.calls[0][2].signal;
      const setting = await openGitSetting(fixture);
      setting.toggle();
      expect(signal.aborted).toBe(true);
      status.render(160);
      expect(fixture.pi.exec).toHaveBeenCalledOnce();
      setting.toggle();
      status.render(160);
      await Promise.resolve();
      expect(status.render(160).join("")).toContain("main");
      finish({ code: 0, stdout: "outdated" });
      await Promise.resolve();
      expect(status.render(160).join("")).not.toContain("outdated");
      expect(fixture.pi.exec).toHaveBeenCalledTimes(2);
      await setting.close();
    } finally {
      await fixture.emit("session_shutdown", {}, fixture.ctx);
    }
  });

  it("updates the path and fallback Git branch immediately when cwd changes", async () => {
    vi.useFakeTimers();
    const fixture = makeFixture();
    await fixture.emit("session_start", {}, fixture.ctx);
    const status = fixture.widgets.get("tokyo-status")({ requestRender: vi.fn() }, theme);
    status.render(500);
    await Promise.resolve();
    expect(status.render(500).join("")).toContain("main");
    fixture.ctx.cwd = "/workspace/other";
    fixture.pi.exec.mockResolvedValueOnce({ code: 128, stdout: "", stderr: "not a git repository" });
    const changed = status.render(500).join("");
    expect(changed).toContain("other");
    expect(changed).not.toContain("main");
    expect(fixture.pi.exec).toHaveBeenCalledTimes(2);
    expect(fixture.pi.exec.mock.lastCall[2].cwd).toBe(fixture.ctx.cwd);
    await fixture.emit("session_shutdown", {}, fixture.ctx);
  });

  it("refreshes fullscreen Status and Git data during a full UI Theme preview", async () => {
    const fixture = makeFixture();
    fixture.queryTerminalColorScheme.mockResolvedValue("light");
    fixture.setCustomTuiMode("fullscreen");
    await fixture.emit("session_start", { reason: "startup" }, fixture.ctx);

    const studio = fixture.command.handler("", fixture.ctx);
    await vi.waitFor(() => {
      expect(fixture.customComponent).toBeDefined();
      expect(fixture.ui.setTheme).toHaveBeenLastCalledWith(tokyoLightTheme);
    });
    fixture.customComponent.render(80);
    await Promise.resolve();
    await Promise.resolve();
    fixture.customComponent.render(80);
    await Promise.resolve();
    fixture.pi.exec.mockClear();
    fixture.ui.setTheme.mockClear();
    fixture.ctx.cwd = "/workspace/changed";

    fixture.customComponent.handleInput("\r");
    fixture.customComponent.render(80);
    await Promise.resolve();

    expect(fixture.ui.setTheme).toHaveBeenCalledOnce();
    expect(fixture.ui.setTheme).toHaveBeenLastCalledWith(tokyoDarkTheme);
    expect(fixture.pi.exec).toHaveBeenCalledOnce();
    fixture.customComponent.handleInput("\x1b");
    await studio;
    await fixture.emit("session_shutdown", { reason: "quit" }, fixture.ctx);
  });

  it("keeps the fullscreen editor/status dock free of empty separator rows", async () => {
    const fixture = makeFixture();
    await fixture.emit("session_start", { reason: "startup" }, fixture.ctx);
    const tui = {
      requestRender: vi.fn(),
      mode: "fullscreen" as const,
      terminal: { rows: 24, columns: 80 },
    };
    const editor = fixture.editorFactory(tui, { borderColor: (value: string) => value } as any, {} as any);

    const lines = editor.render(40);

    expect(lines.length).toBeGreaterThanOrEqual(3);
    expect(lines).not.toContain("");
    await fixture.emit("session_shutdown", { reason: "quit" }, fixture.ctx);
  });

  it("requests rain redraw through a dynamic host proxy without mutation or recursion", async () => {
    vi.useFakeTimers();
    const fixture = makeFixture();
    await fixture.emit("session_start", { reason: "startup" }, fixture.ctx);
    const regular = { requestRender: vi.fn() };
    const fullscreen = { requestRender: vi.fn() };
    let current = regular;
    const proxy = new Proxy({} as any, {
      get: (_target, property) => (...args: unknown[]) => Reflect.apply(current[property as "requestRender"], current, args),
      set: () => { throw new Error("host method mutation"); },
    });
    const rain = fixture.widgets.get("tokyo-rain")(proxy);
    rain.render(40);
    current = fullscreen;
    await fixture.emit("agent_start", { type: "agent_start" }, fixture.ctx);
    await vi.advanceTimersByTimeAsync(540);
    expect(() => rain.requestRender()).not.toThrow();
    expect(fullscreen.requestRender).toHaveBeenCalled();
    await fixture.emit("session_shutdown", { reason: "quit" }, fixture.ctx);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("drives rain from model phases and keeps parallel tools in control until they all finish", async () => {
    vi.useFakeTimers();
    let seed = 12345;
    vi.spyOn(Math, "random").mockImplementation(() => {
      seed = Math.imul(seed, 1664525) + 1013904223 | 0;
      return (seed >>> 0) / 4294967296;
    });
    vi.mocked(TokyoConfigManager.prototype.read).mockImplementation(async function (this: TokyoConfigManager) {
      this.set("rainRows", 4);
      this.set("editorFrame", false);
    });
    const fixture = makeFixture();
    await fixture.emit("session_start", {}, fixture.ctx);
    const rain = fixture.widgets.get("tokyo-rain")({ requestRender: vi.fn() });
    rain.render(180);
    const sample = async () => {
      await vi.advanceTimersByTimeAsync(1200);
      let strokes = 0;
      // Sample several births because the waiting phase leaves long gaps between drops.
      for (let frame = 0; frame < 60; frame++) {
        await vi.advanceTimersByTimeAsync(100);
        strokes += (rain.render(180).join("").match(/[\\╻]/g) ?? []).length;
      }
      return strokes;
    };
    const phase = (type: string) => fixture.emit("message_update", { assistantMessageEvent: { type } }, fixture.ctx);
    try {
      expect(await sample()).toBe(0);
      await fixture.emit("agent_start", {}, fixture.ctx);
      const waiting = await sample();
      expect(waiting).toBeGreaterThan(0);
      await phase("thinking_delta");
      const thinking = await sample();
      expect(thinking).toBeGreaterThan(waiting);
      await phase("text_delta");
      const streaming = await sample();
      expect(streaming).toBeGreaterThan(thinking);
      for (const toolCallId of ["first", "second"]) {
        await fixture.emit("tool_execution_start", { toolCallId, toolName: "read" }, fixture.ctx);
      }
      const tools = await sample();
      expect(tools).toBeGreaterThan(streaming);
      await phase("thinking_delta");
      await fixture.emit("tool_execution_end", { toolCallId: "first" }, fixture.ctx);
      expect(await sample()).toBeGreaterThan(streaming);
      await phase("text_delta");
      await fixture.emit("tool_execution_end", { toolCallId: "second" }, fixture.ctx);
      expect(await sample()).toBeLessThan(tools);
      await fixture.emit("agent_end", {}, fixture.ctx);
      // Existing slow background drops finish falling after births stop.
      await vi.advanceTimersByTimeAsync(3000);
      expect(await sample()).toBe(0);
      await fixture.emit("tool_execution_start", { toolCallId: "late", toolName: "read" }, fixture.ctx);
      await phase("text_delta");
      expect(await sample()).toBe(0);
      await fixture.emit("agent_settled", {}, fixture.ctx);
      expect(await sample()).toBe(0);
    } finally {
      await fixture.emit("session_shutdown", {}, fixture.ctx);
    }
  });

  it("auto rain follows Pi activity without clearing the visible frame", async () => {
    vi.useFakeTimers();
    const fixture = makeFixture();
    await fixture.emit("session_start", { reason: "startup" }, fixture.ctx);
    vi.spyOn(Math, "random").mockReturnValue(0.4);
    const rainTui = { requestRender: vi.fn() };
    const rain = fixture.widgets.get("tokyo-rain")(rainTui);
    rain.render(80);

    await vi.advanceTimersByTimeAsync(1000);
    const idleFrame = rain.render(80).join("\n");
    expect(idleFrame).not.toContain("\\");

    await fixture.emit("agent_start", {}, fixture.ctx);
    const activeFrame = rain.render(80).join("\n");
    expect(activeFrame).toBe(idleFrame);
    await vi.advanceTimersByTimeAsync(1000);
    const activeTickFrame = rain.render(80).join("\n");
    expect(activeTickFrame).not.toBe(activeFrame);

    await fixture.emit(
      "tool_execution_start",
      { toolCallId: "tool", toolName: "read", args: {} },
      fixture.ctx,
    );
    expect(rain.render(80).join("\n")).toBe(activeTickFrame);
    await vi.advanceTimersByTimeAsync(200);
    expect(rain.render(80).join("\n")).not.toBe(activeTickFrame);
    const firstToolFrame = rain.render(80).join("\n");
    vi.mocked(Math.random).mockReturnValue(0.6);
    await vi.advanceTimersByTimeAsync(200);
    expect(rain.render(80).join("\n")).not.toBe(firstToolFrame);

    await fixture.emit("session_shutdown", { reason: "quit" }, fixture.ctx);
  });

  it("lets working heartbeat renders carry rain frames without extra rain requests", async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0.4);
    const fixture = makeFixture();
    await fixture.emit("session_start", { reason: "startup" }, fixture.ctx);
    const tui = { requestRender: vi.fn() };
    const rain = fixture.widgets.get("tokyo-rain")(tui);
    const beforeFrame = rain.render(40);
    tui.requestRender.mockClear();

    await fixture.emit("agent_start", { type: "agent_start" }, fixture.ctx);
    tui.requestRender.mockClear();
    await vi.advanceTimersByTimeAsync(1000);
    expect(rain.render(40)).not.toEqual(beforeFrame);
    expect(rain.render(40).join("\n")).toContain("\\");
    expect(tui.requestRender.mock.calls.length).toBeGreaterThan(0);
    expect(tui.requestRender.mock.calls.length).toBeLessThanOrEqual(20);
    const activeRequests = tui.requestRender.mock.calls.length;

    await fixture.emit("agent_end", { type: "agent_end" }, fixture.ctx);
    expect(tui.requestRender).toHaveBeenCalledTimes(activeRequests);
    await vi.advanceTimersByTimeAsync(160);
    expect(tui.requestRender.mock.calls.length).toBeGreaterThan(activeRequests);
    expect(tui.requestRender.mock.calls.length).toBeLessThanOrEqual(activeRequests + 2);

    await fixture.emit("session_shutdown", { reason: "quit" }, fixture.ctx);
  });

  it.each(["This extension instance is stale", "render unavailable"])("stops failed asynchronous refreshes safely: %s", async (message) => {
    vi.useFakeTimers();
    const fixture = makeFixture();
    await fixture.emit("session_start", {}, fixture.ctx);
    const requestRender = vi.fn(() => { throw new Error(message); });
    fixture.widgets.get("tokyo-rain")({ requestRender }).render(80);
    await fixture.emit("agent_start", {}, fixture.ctx);
    await expect(vi.advanceTimersByTimeAsync(3000)).resolves.not.toThrow();
    expect(requestRender).toHaveBeenCalledTimes(message.includes("stale") ? 1 : 3);
    expect(vi.getTimerCount()).toBe(0);
    await fixture.emit("session_shutdown", {}, fixture.ctx);
  });

  it("keeps rain refreshes alive when working UI updates fail", async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0.4);
    const fixture = makeFixture();
    await fixture.emit("session_start", { reason: "startup" }, fixture.ctx);
    const tui = { requestRender: vi.fn() };
    const rain = fixture.widgets.get("tokyo-rain")(tui);
    const beforeFrame = rain.render(40);
    fixture.ui.setWorkingIndicator.mockImplementation(() => {
      throw new Error("This extension instance is stale");
    });
    fixture.ui.setWorkingMessage.mockImplementation(() => {
      throw new Error("This extension ctx is stale");
    });
    tui.requestRender.mockClear();

    await fixture.emit("agent_start", { type: "agent_start" }, fixture.ctx);
    expect(tui.requestRender).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1000);
    expect(rain.render(40)).not.toEqual(beforeFrame);
    expect(rain.render(40).join("\n")).toContain("\\");
    expect(tui.requestRender.mock.calls.length).toBeGreaterThan(1);
    expect(tui.requestRender.mock.calls.length).toBeLessThanOrEqual(21);

    await fixture.emit("session_shutdown", { reason: "quit" }, fixture.ctx);
  });

  it("does not patch setWidget and lets another extension register agents", async () => {
    const fixture = makeFixture();
    await fixture.emit("session_start", { reason: "startup" }, fixture.ctx);
    fixture.ui.setWidget("agents", ["other extension"]);
    expect(fixture.widgets.get("agents")).toEqual(["other extension"]);
    await fixture.emit("session_shutdown", { reason: "quit" }, fixture.ctx);
  });

  it("cleans only an editor factory it still owns", async () => {
    const fixture = makeFixture();
    await fixture.emit("session_start", { reason: "startup" }, fixture.ctx);
    const replacement = vi.fn();
    fixture.ui.setEditorComponent(replacement);
    await fixture.emit("session_shutdown", { reason: "quit" }, fixture.ctx);
    expect(fixture.ui.getEditorComponent()).toBe(replacement);
  });

  it("restores the built-in footer while it still owns the footer slot", async () => {
    const fixture = makeFixture();
    await fixture.emit("session_start", { reason: "startup" }, fixture.ctx);
    const footerData = {
      getGitBranch: () => "main",
      onBranchChange: () => () => {},
    } as any;
    fixture.footerFactory({ requestRender: vi.fn() }, theme, footerData);
    fixture.ui.setFooter.mockClear();

    await fixture.emit("session_shutdown", { reason: "quit" }, fixture.ctx);

    expect(fixture.ui.setFooter).toHaveBeenCalledWith(undefined);
  });

  it("does not clear a footer after its component has disposed", async () => {
    const fixture = makeFixture();
    await fixture.emit("session_start", { reason: "startup" }, fixture.ctx);
    const footerData = {
      getGitBranch: () => "main",
      onBranchChange: () => () => {},
    } as any;
    const footer = fixture.footerFactory({ requestRender: vi.fn() }, theme, footerData);
    footer.dispose();
    fixture.ui.setFooter.mockClear();
    await fixture.emit("session_shutdown", { reason: "quit" }, fixture.ctx);
    expect(fixture.ui.setFooter).not.toHaveBeenCalledWith(undefined);
  });

  it("does not open a second Studio while the first one is active", async () => {
    const fixture = makeFixture();
    await fixture.emit("session_start", { reason: "startup" }, fixture.ctx);

    const firstStudio = fixture.command.handler("", fixture.ctx);
    await Promise.resolve();
    const firstComponent = fixture.customComponent;
    const secondStudio = fixture.command.handler("", fixture.ctx);
    await Promise.resolve();

    expect(fixture.ui.custom).toHaveBeenCalledOnce();
    expect(fixture.ui.notify).toHaveBeenCalledWith(
      "Neon Studio is already open.",
      "info",
    );
    firstComponent.handleInput("\x1b");
    await firstStudio;
    await secondStudio;
    await fixture.emit("session_shutdown", { reason: "quit" }, fixture.ctx);
  });

  it("saves and closes an open Studio during session shutdown", async () => {
    const fixture = makeFixture();
    await fixture.emit("session_start", { reason: "startup" }, fixture.ctx);
    const write = vi.mocked(TokyoConfigManager.prototype.write);
    write.mockClear();

    const studio = fixture.command.handler("", fixture.ctx);
    await Promise.resolve();
    expect(fixture.customComponent).toBeDefined();
    fixture.customComponent.handleInput("\x1b[B");
    fixture.customComponent.handleInput("\r");

    await fixture.emit("session_shutdown", { reason: "quit" }, fixture.ctx);

    expect(write).toHaveBeenCalledOnce();
    await studio;
  });

  it("flushes accepted logs before completing session shutdown", async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-tokyo-night-flush-"));
    const logPath = path.join(tempDir, "shutdown.log");
    const fixture = makeFixture("print");
    await fixture.emit("session_start", { reason: "start" }, fixture.ctx);
    const append = fs.promises.appendFile.bind(fs.promises);
    let release = () => {};
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    const appendSpy = vi.spyOn(fs.promises, "appendFile").mockImplementation(async (...args) => {
      if (args[0] === logPath) await blocked;
      return append(...args);
    });
    createTokyoNightErrorSink({ logFilePath: logPath })(new Error("accepted before shutdown"), "flush regression");
    await vi.waitFor(() => expect(appendSpy).toHaveBeenCalled());
    let closed = false;
    const shutdown = fixture.emit("session_shutdown", { reason: "quit" }, fixture.ctx).then(() => { closed = true; });
    try {
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(closed).toBe(false);
      release();
      await shutdown;
      expect(fs.readFileSync(logPath, "utf-8")).toContain("accepted before shutdown");
    } finally {
      release();
      await shutdown;
      await flushErrorLogWrites();
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("waits for an in-flight Studio save before completing session shutdown", async () => {
    vi.mocked(TokyoConfigManager.prototype.read).mockRestore();
    vi.mocked(TokyoConfigManager.prototype.write).mockRestore();
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-tokyo-night-close-"));
    vi.stubEnv("PI_CODING_AGENT_DIR", tempDir);
    const fixture = makeFixture();
    await fixture.emit("session_start", { reason: "start" }, fixture.ctx);
    const studio = fixture.command.handler("", fixture.ctx);
    await vi.waitFor(() => expect(fixture.customComponent).toBeDefined());
    fixture.customComponent.handleInput("\x1b[B");
    fixture.customComponent.handleInput("\r");
    const rename = fs.promises.rename.bind(fs.promises);
    let release = () => {};
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    const renameSpy = vi.spyOn(fs.promises, "rename").mockImplementation(async (...args) => {
      await blocked;
      return rename(...args);
    });
    fixture.customComponent.handleInput("\x1b");
    await vi.waitFor(() => expect(renameSpy).toHaveBeenCalledOnce());
    let closed = false;
    const shutdown = fixture.emit("session_shutdown", { reason: "quit" }, fixture.ctx).then(() => { closed = true; });
    try {
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(closed).toBe(false);
      release();
      await shutdown;
      await studio;
      expect(renameSpy).toHaveBeenCalledOnce();
      expect(fixture.writePiThemeSetting).not.toHaveBeenCalled();
    } finally {
      release();
      await shutdown;
      await studio;
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("restores the opening Theme without saving a stale preview on shutdown", async () => {
    const fixture = makeFixture("tui", "session-1", "tokyo-night-dark");
    const openingTheme = fixture.ui.theme;
    await fixture.emit("session_start", { reason: "startup" }, fixture.ctx);

    const studio = fixture.command.handler("", fixture.ctx);
    await vi.waitFor(() => expect(fixture.customComponent).toBeDefined());
    fixture.customComponent.handleInput("\r");
    fixture.customComponent.handleInput("\r");

    await fixture.emit("session_shutdown", { reason: "quit" }, fixture.ctx);
    await studio;

    expect(fixture.writePiThemeSetting).not.toHaveBeenCalled();
    expect(fixture.ui.setTheme).toHaveBeenLastCalledWith(openingTheme);
    expect(fixture.ctx.reload).not.toHaveBeenCalled();
  });

  it("does not resolve or send Kimi credentials across origins", async () => {
    vi.useFakeTimers();
    const fixture = makeFixture();
    fixture.ctx.model = {
      id: "proxied-kimi",
      provider: "kimi-coding",
      api: "anthropic-messages",
      baseUrl: "https://proxy.example.com/coding",
      contextWindow: 128000,
    };
    fixture.ctx.modelRegistry.getApiKeyForProvider.mockResolvedValue(
      "proxy-key",
    );
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue({
      ok: false,
      status: 500,
    } as Response);

    await fixture.emit("session_start", { reason: "startup" }, fixture.ctx);
    await vi.advanceTimersByTimeAsync(0);

    expect(
      fixture.ctx.modelRegistry.getApiKeyForProvider,
    ).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();

    await fixture.emit("session_shutdown", { reason: "quit" }, fixture.ctx);
  });

  it("stops Kimi polling when the current same-id model changes origin", async () => {
    vi.useFakeTimers();
    const fixture = makeFixture();
    fixture.ctx.model = {
      id: "kimi-for-coding",
      provider: "kimi-coding",
      api: "anthropic-messages",
      baseUrl: "https://api.kimi.com/coding",
      contextWindow: 128000,
    };
    fixture.ctx.modelRegistry.getApiKeyForProvider.mockResolvedValue(
      "proxy-key",
    );
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue({
      ok: false,
      status: 500,
    } as Response);

    await fixture.emit("session_start", { reason: "startup" }, fixture.ctx);
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchSpy).toHaveBeenCalledOnce();

    fixture.ctx.model = {
      ...fixture.ctx.model,
      baseUrl: "https://proxy.example.com/coding",
    };
    await vi.advanceTimersByTimeAsync(60_000);

    expect(fetchSpy).toHaveBeenCalledOnce();
    expect(
      fixture.ctx.modelRegistry.getApiKeyForProvider,
    ).toHaveBeenCalledOnce();

    await fixture.emit("session_shutdown", { reason: "quit" }, fixture.ctx);
  });

  it("rechecks the current Kimi origin after credential resolution", async () => {
    vi.useFakeTimers();
    const fixture = makeFixture();
    fixture.ctx.model = {
      id: "kimi-for-coding",
      provider: "kimi-coding",
      api: "anthropic-messages",
      baseUrl: "https://api.kimi.com/coding",
      contextWindow: 128000,
    };
    let resolveCredential: ((value: string) => void) | undefined;
    fixture.ctx.modelRegistry.getApiKeyForProvider.mockImplementation(
      () => new Promise<string>((resolve) => {
        resolveCredential = resolve;
      }),
    );
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue({
      ok: false,
      status: 500,
    } as Response);

    await fixture.emit("session_start", { reason: "startup" }, fixture.ctx);
    expect(
      fixture.ctx.modelRegistry.getApiKeyForProvider,
    ).toHaveBeenCalledOnce();

    fixture.ctx.model = {
      ...fixture.ctx.model,
      baseUrl: "https://proxy.example.com/coding",
    };
    resolveCredential?.("proxy-key");
    await vi.advanceTimersByTimeAsync(0);

    expect(fetchSpy).not.toHaveBeenCalled();

    await fixture.emit("session_shutdown", { reason: "quit" }, fixture.ctx);
  });

  it("backs off Kimi usage requests after consecutive failures", async () => {
    vi.useFakeTimers();
    const fixture = makeFixture();
    fixture.ctx.model = {
      id: "kimi-for-coding",
      provider: "kimi-coding",
      api: "anthropic-messages",
      baseUrl: "https://api.kimi.com/coding",
      contextWindow: 128000,
    };
    fixture.ctx.modelRegistry.getApiKeyForProvider.mockResolvedValue("kimi-key");
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue({
      ok: false,
      status: 500,
    } as Response);

    await fixture.emit("session_start", { reason: "startup" }, fixture.ctx);
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetchSpy).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(4 * 60_000);
    expect(fetchSpy).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetchSpy).toHaveBeenCalledTimes(4);
    await vi.advanceTimersByTimeAsync(14 * 60_000);
    expect(fetchSpy).toHaveBeenCalledTimes(4);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetchSpy).toHaveBeenCalledTimes(5);
    await vi.advanceTimersByTimeAsync(14 * 60_000);
    expect(fetchSpy).toHaveBeenCalledTimes(5);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetchSpy).toHaveBeenCalledTimes(6);

    await fixture.emit("session_shutdown", { reason: "quit" }, fixture.ctx);
  });

  it("backs off Kimi credential resolution when no credential is available", async () => {
    vi.useFakeTimers();
    vi.stubEnv("PI_CODING_AGENT_DIR", "/nonexistent/pi-tokyo-night-test");
    vi.stubEnv("HOME", "/nonexistent/pi-tokyo-night-test");
    const fixture = makeFixture();
    fixture.ctx.model = {
      id: "kimi-for-coding",
      provider: "kimi-coding",
      api: "anthropic-messages",
      baseUrl: "https://api.kimi.com/coding",
      contextWindow: 128000,
    };

    await fixture.emit("session_start", { reason: "startup" }, fixture.ctx);
    await vi.advanceTimersByTimeAsync(0);
    expect(fixture.ctx.modelRegistry.getApiKeyForProvider).toHaveBeenCalledOnce();

    await vi.advanceTimersByTimeAsync(60_000);
    expect(fixture.ctx.modelRegistry.getApiKeyForProvider).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fixture.ctx.modelRegistry.getApiKeyForProvider).toHaveBeenCalledTimes(2);

    await fixture.emit("session_shutdown", { reason: "quit" }, fixture.ctx);
  });

  it("logs a Kimi polling failure once until a successful recovery", async () => {
    vi.useFakeTimers();
    const fixture = makeFixture();
    fixture.ctx.model = {
      id: "kimi-for-coding",
      provider: "kimi-coding",
      api: "anthropic-messages",
      baseUrl: "https://api.kimi.com/coding",
      contextWindow: 128000,
    };
    fixture.ctx.modelRegistry.getApiKeyForProvider.mockResolvedValue("kimi-key");
    const unavailable = { ok: false, status: 500 } as Response;
    const available = {
      ok: true,
      status: 200,
      json: async () => ({
        limits: [{
          window: { duration: "300", timeUnit: "TIME_UNIT_MINUTE" },
          detail: {
            limit: "100",
            used: "25",
            resetTime: new Date(Date.now() + 60 * 60_000).toISOString(),
          },
        }],
      }),
    } as Response;
    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(unavailable)
      .mockResolvedValueOnce(unavailable)
      .mockResolvedValueOnce(available)
      .mockResolvedValueOnce(unavailable);

    await fixture.emit("session_start", { reason: "startup" }, fixture.ctx);
    await vi.advanceTimersByTimeAsync(0);
    expect(fixture.errorSink).toHaveBeenCalledOnce();

    await vi.advanceTimersByTimeAsync(60_000);
    expect(fixture.errorSink).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    expect(fixture.errorSink).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fixture.errorSink).toHaveBeenCalledTimes(2);
    expect(fixture.errorSink).toHaveBeenLastCalledWith(
      expect.objectContaining({ message: "HTTP 500" }),
      "kimi usage poll",
    );

    await fixture.emit("session_shutdown", { reason: "quit" }, fixture.ctx);
  });

  it("hides a stale Kimi usage snapshot after ten minutes of failures", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-25T12:00:00Z"));
    const fixture = makeFixture();
    fixture.ctx.model = {
      id: "kimi-for-coding",
      provider: "kimi-coding",
      api: "anthropic-messages",
      baseUrl: "https://api.kimi.com/coding",
      contextWindow: 128000,
    };
    fixture.ctx.modelRegistry.getApiKeyForProvider.mockResolvedValue("kimi-key");
    const available = {
      ok: true,
      status: 200,
      json: async () => ({
        limits: [{
          window: { duration: "300", timeUnit: "TIME_UNIT_MINUTE" },
          detail: {
            limit: "100",
            used: "25",
            resetTime: "2026-07-25T14:00:00Z",
          },
        }],
      }),
    } as Response;
    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(available)
      .mockResolvedValue({ ok: false, status: 500 } as Response);

    await fixture.emit("session_start", { reason: "startup" }, fixture.ctx);
    await vi.advanceTimersByTimeAsync(0);
    const status = fixture.widgets.get("tokyo-status")(
      { requestRender: vi.fn(), mode: "regular" },
      theme,
    );
    expect(status.render(500).join("\n")).toContain("LIMIT");

    await vi.advanceTimersByTimeAsync(10 * 60_000 - 1);
    expect(status.render(500).join("\n")).toContain("LIMIT");
    await vi.advanceTimersByTimeAsync(1);
    expect(status.render(500).join("\n")).not.toContain("LIMIT");

    await fixture.emit("session_shutdown", { reason: "quit" }, fixture.ctx);
  });

  it("does not overlap Kimi polling while a usage request is pending", async () => {
    vi.useFakeTimers();
    const fixture = makeFixture();
    fixture.ctx.model = {
      id: "kimi-for-coding",
      provider: "kimi-coding",
      api: "anthropic-messages",
      baseUrl: "https://api.kimi.com/coding",
      contextWindow: 128000,
    };
    fixture.ctx.modelRegistry.getApiKeyForProvider.mockResolvedValue("kimi-key");
    let requestSignal: AbortSignal | undefined;
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation((_input, init) => {
      requestSignal = init?.signal ?? undefined;
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          reject(new DOMException("The operation was aborted.", "AbortError"));
        }, { once: true });
      });
    });

    await fixture.emit("session_start", { reason: "startup" }, fixture.ctx);
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchSpy).toHaveBeenCalledOnce();

    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetchSpy).toHaveBeenCalledOnce();

    await fixture.emit("session_shutdown", { reason: "quit" }, fixture.ctx);
    expect(requestSignal?.aborted).toBe(true);
  });

  it("stops Kimi polling when Studio previews Provider Limit off", async () => {
    vi.useFakeTimers();
    const fixture = makeFixture();
    fixture.ctx.model = {
      id: "kimi-for-coding",
      provider: "kimi-coding",
      api: "anthropic-messages",
      baseUrl: "https://api.kimi.com/coding",
      contextWindow: 128000,
    };
    fixture.ctx.modelRegistry.getApiKeyForProvider.mockResolvedValue("kimi-key");
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        limits: [{
          window: { duration: "300", timeUnit: "TIME_UNIT_MINUTE" },
          detail: {
            limit: "100",
            used: "25",
            resetTime: new Date(Date.now() + 60 * 60_000).toISOString(),
          },
        }],
      }),
    } as Response));

    await fixture.emit("session_start", { reason: "startup" }, fixture.ctx);
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchSpy).toHaveBeenCalledOnce();

    const studio = fixture.command.handler("", fixture.ctx);
    await Promise.resolve();
    fixture.customComponent.handleInput("\t");
    for (let index = 0; index < 4; index++) {
      fixture.customComponent.handleInput("\x1b[B");
    }
    fixture.customComponent.handleInput("\r");
    await vi.advanceTimersByTimeAsync(2 * 60_000);

    expect(fetchSpy).toHaveBeenCalledOnce();
    fixture.customComponent.handleInput("\x1b");
    await studio;
    await fixture.emit("session_shutdown", { reason: "quit" }, fixture.ctx);
  });

  it("redraws each Codex window without animation and reschedules when fresh headers arrive", async () => {
    vi.useFakeTimers();
    vi.mocked(TokyoConfigManager.prototype.read).mockImplementation(async function (this: TokyoConfigManager) {
      this.set("panel", false);
      this.setStatusModule("git", false);
      this.set("codexQuota", true);
    });
    const fixture = makeFixture();
    fixture.ctx.model = { id: "gpt", provider: "openai-codex" };
    await fixture.emit("session_start", {}, fixture.ctx);
    const requestRender = vi.fn();
    const status = fixture.widgets.get("tokyo-status")({ requestRender }, theme);
    const line = () => status.render(500).join("\n");
    const capture = (primaryReset: string) => fixture.emit("after_provider_response", { headers: {
      "x-codex-primary-used-percent": "100",
      "x-codex-primary-window-minutes": "300",
      "x-codex-primary-reset-after-seconds": primaryReset,
      "x-codex-secondary-used-percent": "20",
      "x-codex-secondary-window-minutes": "10080",
      "x-codex-secondary-reset-after-seconds": "5",
    } }, fixture.ctx);

    await capture("90");
    await capture("2");
    await vi.advanceTimersByTimeAsync(200);
    expect(line()).toContain("5h 0% (<1m) · wk 80%");
    requestRender.mockClear();
    await vi.advanceTimersByTimeAsync(2000);
    expect(requestRender).toHaveBeenCalledOnce();
    expect(line()).toContain("5h ? · wk 80%");
    requestRender.mockClear();
    await vi.advanceTimersByTimeAsync(3000);
    expect(requestRender).toHaveBeenCalledOnce();
    expect(line()).toContain("5h ? · wk ?");
    expect(vi.getTimerCount()).toBe(0);

    await capture("2");
    expect(line()).toContain("5h 0% (<1m) · wk 80%");
    await fixture.emit("session_shutdown", { reason: "quit" }, fixture.ctx);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("redraws an expired Kimi window without an extra usage request", async () => {
    vi.useFakeTimers();
    vi.mocked(TokyoConfigManager.prototype.read).mockImplementation(async function (this: TokyoConfigManager) {
      this.set("panel", false);
      this.setStatusModule("git", false);
      this.set("kimiQuota", true);
    });
    const fixture = makeFixture();
    fixture.ctx.model = {
      id: "kimi-for-coding", provider: "kimi-coding", baseUrl: "https://api.kimi.com/coding",
    };
    fixture.ctx.modelRegistry.getApiKeyForProvider.mockResolvedValue("kimi-key");
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue({
      ok: true,
      json: async () => ({
        usage: { limit: "100", used: "40", resetTime: new Date(Date.now() + 1500).toISOString() },
      }),
    } as Response);
    await fixture.emit("session_start", {}, fixture.ctx);
    const requestRender = vi.fn();
    const status = fixture.widgets.get("tokyo-status")({ requestRender }, theme);
    await vi.advanceTimersByTimeAsync(200);
    expect(status.render(500).join("\n")).toContain("wk 60%");
    requestRender.mockClear();
    await vi.advanceTimersByTimeAsync(1500);
    expect(requestRender).toHaveBeenCalledOnce();
    expect(status.render(500).join("\n")).toContain("wk ?");
    expect(fetchSpy).toHaveBeenCalledOnce();
    await fixture.emit("session_shutdown", { reason: "quit" }, fixture.ctx);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("only schedules Codex redraws for a visible countdown or pending reset", async () => {
    vi.useFakeTimers();
    vi.mocked(TokyoConfigManager.prototype.read).mockImplementation(async function (this: TokyoConfigManager) {
      this.set("panel", false);
      this.set("codexQuota", true);
    });
    const fixture = makeFixture();
    fixture.ctx.model = { id: "gpt", provider: "openai-codex" };
    await fixture.emit("session_start", {}, fixture.ctx);
    const requestRender = vi.fn();
    fixture.widgets.get("tokyo-status")({ requestRender }, theme);
    const capture = (window: "primary" | "secondary") =>
      fixture.emit("after_provider_response", { headers: {
        [`x-codex-${window}-used-percent`]: "10",
        [`x-codex-${window}-window-minutes`]: window === "primary" ? "300" : "10080",
        [`x-codex-${window}-reset-after-seconds`]: "90",
      } }, fixture.ctx);

    await capture("secondary");
    await vi.advanceTimersByTimeAsync(200);
    expect(requestRender).toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(1);
    requestRender.mockClear();
    await vi.advanceTimersByTimeAsync(89_000);
    expect(requestRender).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1000);
    expect(requestRender).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);

    await capture("primary");
    await vi.advanceTimersByTimeAsync(200);
    expect(vi.getTimerCount()).toBe(1);
    const studio = fixture.command.handler("", fixture.ctx);
    await Promise.resolve();
    fixture.customComponent.handleInput("\t");
    for (let i = 0; i < 4; i++) fixture.customComponent.handleInput("\x1b[B");
    fixture.customComponent.handleInput("\r");
    await vi.advanceTimersByTimeAsync(200);
    expect(vi.getTimerCount()).toBe(0);
    requestRender.mockClear();
    await capture("primary");
    await vi.advanceTimersByTimeAsync(200);
    expect(requestRender).not.toHaveBeenCalled();

    fixture.customComponent.handleInput("\r");
    fixture.customComponent.handleInput("\x1b");
    await studio;
    await vi.advanceTimersByTimeAsync(200);
    expect(vi.getTimerCount()).toBe(1);
    requestRender.mockClear();
    await vi.advanceTimersByTimeAsync(90_000);
    expect(requestRender).toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    await fixture.emit("session_shutdown", {}, fixture.ctx);
  });

  it("stops Kimi polling when Studio previews Kimi Limit off", async () => {
    vi.useFakeTimers();
    vi.stubEnv("PI_CODING_AGENT_DIR", "/nonexistent/pi-tokyo-night-test");
    vi.stubEnv("HOME", "/nonexistent/pi-tokyo-night-test");
    const fixture = makeFixture();
    fixture.ctx.model = {
      id: "kimi-for-coding",
      provider: "kimi-coding",
      api: "anthropic-messages",
      baseUrl: "https://api.kimi.com/coding",
      contextWindow: 128000,
    };
    await fixture.emit("session_start", { reason: "startup" }, fixture.ctx);
    await Promise.resolve();
    expect(vi.getTimerCount()).toBe(2);

    const studio = fixture.command.handler("", fixture.ctx);
    await Promise.resolve();
    fixture.customComponent.handleInput("\t");
    for (let index = 0; index < 9; index++) {
      fixture.customComponent.handleInput("\x1b[B");
    }
    fixture.customComponent.handleInput("\r");
    await vi.advanceTimersByTimeAsync(100);

    expect(vi.getTimerCount()).toBe(1);
    fixture.customComponent.handleInput("\x1b");
    await studio;
    await fixture.emit("session_shutdown", { reason: "quit" }, fixture.ctx);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("restarts the rain animation with the previewed tick interval", async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0.4);
    vi.spyOn(TokyoConfigManager.prototype, "read").mockImplementation(async function (this: TokyoConfigManager) {
      this.set("rainMode", "manual");
    });
    const applyProfile = vi.spyOn(RainAnimationManager.prototype, "applyProfile");
    const fixture = makeFixture();
    await fixture.emit("session_start", { reason: "startup" }, fixture.ctx);
    await fixture.emit("agent_start", {}, fixture.ctx);
    const rainTui = { requestRender: vi.fn() };
    const rain = fixture.widgets.get("tokyo-rain")(rainTui);
    rain.render(80);
    // Use falling drops to observe cadence; an untouched water plane stays empty.
    await vi.advanceTimersByTimeAsync(1320);

    const studio = fixture.command.handler("", fixture.ctx);
    await Promise.resolve();
    fixture.customComponent.handleInput("\t");
    fixture.customComponent.handleInput("\t");
    fixture.customComponent.handleInput("\t");
    fixture.customComponent.handleInput("\x1b[B");
    fixture.customComponent.handleInput("\x1b[B");
    fixture.customComponent.handleInput("\x1b[C");
    expect(applyProfile).toHaveBeenLastCalledWith(expect.objectContaining({ tickMs: 60 }));
    await vi.advanceTimersByTimeAsync(100);
    const beforeFirstTick = rain.render(80).join("\n");
    // A simulation tick can map to the same cells; let a drop enter the sky.
    await vi.advanceTimersByTimeAsync(300);
    expect(rain.render(80).join("\n")).not.toBe(beforeFirstTick);
    expect(rainTui.requestRender).toHaveBeenCalled();

    fixture.customComponent.handleInput("\x1b");
    await studio;
    await fixture.emit("session_shutdown", { reason: "quit" }, fixture.ctx);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("stops the rain animation when Studio previews Top Panel off", async () => {
    vi.useFakeTimers();
    const fixture = makeFixture();
    await fixture.emit("session_start", { reason: "startup" }, fixture.ctx);
    expect(vi.getTimerCount()).toBe(1);

    const studio = fixture.command.handler("", fixture.ctx);
    await Promise.resolve();
    fixture.customComponent.handleInput("\x1b[B");
    fixture.customComponent.handleInput("\r");
    await vi.advanceTimersByTimeAsync(160);

    expect(vi.getTimerCount()).toBe(0);
    fixture.customComponent.handleInput("\x1b");
    await studio;
    await fixture.emit("session_shutdown", { reason: "quit" }, fixture.ctx);
  });

  it("redraws the status widget when Studio previews a module change", async () => {
    vi.useFakeTimers();
    const fixture = makeFixture();
    await fixture.emit("session_start", { reason: "startup" }, fixture.ctx);
    const statusTui = { requestRender: vi.fn(), mode: "regular" as const };
    const status = fixture.widgets.get("tokyo-status")(statusTui, theme);
    expect(status.render(500).join("\n")).toContain("pi-agent");

    const studio = fixture.command.handler("", fixture.ctx);
    await Promise.resolve();
    expect(fixture.customComponent).toBeDefined();
    statusTui.requestRender.mockClear();

    fixture.customComponent.handleInput("\t");
    fixture.customComponent.handleInput("\r");
    await vi.advanceTimersByTimeAsync(160);

    expect(statusTui.requestRender).toHaveBeenCalledOnce();
    expect(status.render(500).join("\n")).not.toContain("pi-agent");
    fixture.customComponent.handleInput("\x1b");
    await studio;
    await fixture.emit("session_shutdown", { reason: "quit" }, fixture.ctx);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("cycles the three cached theme states through in-memory full UI previews", async () => {
    const fixture = makeFixture();
    await fixture.emit("session_start", { reason: "startup" }, fixture.ctx);

    const studio = fixture.command.handler("", fixture.ctx);
    await vi.waitFor(() => {
      expect(fixture.customComponent).toBeDefined();
      expect(fixture.queryTerminalColorScheme).toHaveBeenCalledOnce();
      expect(fixture.ui.setTheme).toHaveBeenLastCalledWith(tokyoDarkTheme);
    });
    expect(fixture.ui.getTheme).toHaveBeenCalledWith("tokyo-night-dark");
    expect(fixture.ui.getTheme).toHaveBeenCalledWith("tokyo-night-light");
    fixture.ui.getTheme.mockClear();
    fixture.ui.setTheme.mockClear();
    fixture.queryTerminalColorScheme.mockClear();

    fixture.customComponent.handleInput("\r");
    fixture.customComponent.handleInput("\r");
    fixture.customComponent.handleInput("\r");

    await vi.waitFor(() => {
      expect(fixture.queryTerminalColorScheme).toHaveBeenCalledOnce();
      expect(fixture.ui.setTheme.mock.calls.map(([value]: [unknown]) => value)).toEqual([
        tokyoLightTheme,
        tokyoDarkTheme,
      ]);
    });
    expect(fixture.ui.getTheme).not.toHaveBeenCalled();
    expect(fixture.writePiThemeSetting).not.toHaveBeenCalled();
    expect(fixture.customComponent.render(80).join("\n")).toContain(
      "Theme: Automatic",
    );

    fixture.customComponent.handleInput("\x1b");
    await studio;
    expect(fixture.ui.setTheme).toHaveBeenCalledTimes(2);
    expect(fixture.writePiThemeSetting).not.toHaveBeenCalled();
    expect(fixture.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining("Restart Pi"),
      "info",
    );
    expect(fixture.ui.notify).toHaveBeenCalledOnce();
    await fixture.emit("session_shutdown", { reason: "quit" }, fixture.ctx);
  });

  it("keeps Pi native auto-sync when Automatic already matches the terminal scheme", async () => {
    const fixture = makeFixture(
      "tui",
      "session-1",
      TOKYO_NIGHT_AUTOMATIC_THEME_SETTING,
    );
    fixture.ui.theme = tokyoDarkTheme;
    fixture.queryTerminalColorScheme.mockResolvedValue("dark");
    await fixture.emit("session_start", { reason: "startup" }, fixture.ctx);

    const studio = fixture.command.handler("", fixture.ctx);
    await vi.waitFor(() => {
      expect(fixture.customComponent).toBeDefined();
      expect(fixture.queryTerminalColorScheme).toHaveBeenCalledOnce();
    });
    await Promise.resolve();

    expect(fixture.ui.setTheme).not.toHaveBeenCalled();
    fixture.customComponent.handleInput("\x1b");
    await studio;
    expect(fixture.ui.notify).not.toHaveBeenCalled();
    await fixture.emit("session_shutdown", { reason: "quit" }, fixture.ctx);
  });

  it("keeps native sync when previewing the already active color and returning to Automatic", async () => {
    const fixture = makeFixture();
    fixture.ui.theme = tokyoDarkTheme;
    await fixture.emit("session_start", {}, fixture.ctx);
    const studio = fixture.command.handler("", fixture.ctx);
    await vi.waitFor(() => expect(fixture.customComponent).toBeDefined());
    fixture.customComponent.handleInput("\r");
    fixture.customComponent.handleInput("\x1b[D");
    fixture.customComponent.handleInput("\x1b");
    await studio;
    expect(fixture.ui.setTheme).not.toHaveBeenCalled();
    expect(fixture.writePiThemeSetting).not.toHaveBeenCalled();
    expect(fixture.ui.notify).not.toHaveBeenCalled();
    await fixture.emit("session_shutdown", {}, fixture.ctx);
  });

  it("refreshes an initially Automatic theme from the current terminal scheme", async () => {
    const fixture = makeFixture(
      "tui",
      "session-1",
      TOKYO_NIGHT_AUTOMATIC_THEME_SETTING,
    );
    fixture.queryTerminalColorScheme.mockResolvedValue("light");
    await fixture.emit("session_start", { reason: "startup" }, fixture.ctx);

    const studio = fixture.command.handler("", fixture.ctx);
    await vi.waitFor(() => {
      expect(fixture.customComponent).toBeDefined();
      expect(fixture.queryTerminalColorScheme).toHaveBeenCalledOnce();
      expect(fixture.ui.setTheme).toHaveBeenLastCalledWith(tokyoLightTheme);
    });
    expect(fixture.customComponent.render(80).join("\n")).toContain(
      "Theme: Automatic",
    );

    fixture.customComponent.handleInput("\x1b");
    await studio;
    expect(fixture.ui.notify).toHaveBeenCalledWith(expect.stringContaining("Restart Pi"), "info");
    await fixture.emit("session_shutdown", { reason: "quit" }, fixture.ctx);
  });

  it("previews Automatic from the current terminal scheme instead of the opening Theme", async () => {
    const fixture = makeFixture("tui", "session-1", "tokyo-night-dark");
    fixture.queryTerminalColorScheme.mockResolvedValue("dark");
    await fixture.emit("session_start", { reason: "startup" }, fixture.ctx);

    const studio = fixture.command.handler("", fixture.ctx);
    await vi.waitFor(() => expect(fixture.customComponent).toBeDefined());
    fixture.customComponent.handleInput("\r");
    fixture.customComponent.handleInput("\r");

    await vi.waitFor(() => {
      expect(fixture.queryTerminalColorScheme).toHaveBeenCalledOnce();
      expect(fixture.ui.setTheme).toHaveBeenLastCalledWith(tokyoDarkTheme);
    });
    expect(fixture.customComponent.render(80).join("\n")).toContain(
      "Theme: Automatic",
    );

    fixture.customComponent.handleInput("\x1b");
    await studio;
    await fixture.emit("session_shutdown", { reason: "quit" }, fixture.ctx);
  });

  it("finalizes a pending Automatic preview after cycling back to the persisted choice", async () => {
    const fixture = makeFixture(
      "tui",
      "session-1",
      TOKYO_NIGHT_AUTOMATIC_THEME_SETTING,
    );
    fixture.ui.theme = tokyoDarkTheme;
    let resolveSecondScheme!: (scheme: "dark" | "light" | undefined) => void;
    fixture.queryTerminalColorScheme
      .mockResolvedValueOnce("dark")
      .mockImplementationOnce(() =>
        new Promise((resolve) => { resolveSecondScheme = resolve; })
      );
    await fixture.emit("session_start", { reason: "startup" }, fixture.ctx);

    const studio = fixture.command.handler("", fixture.ctx);
    await vi.waitFor(() => {
      expect(fixture.customComponent).toBeDefined();
      expect(fixture.queryTerminalColorScheme).toHaveBeenCalledOnce();
    });
    fixture.customComponent.handleInput("\r");
    fixture.customComponent.handleInput("\r");
    fixture.customComponent.handleInput("\r");
    await vi.waitFor(() =>
      expect(fixture.queryTerminalColorScheme).toHaveBeenCalledTimes(2)
    );
    fixture.customComponent.handleInput("\x1b");
    await studio;

    expect(fixture.writePiThemeSetting).not.toHaveBeenCalled();
    expect(fixture.ui.setTheme).toHaveBeenLastCalledWith(tokyoDarkTheme);
    expect(fixture.ui.notify).toHaveBeenCalledWith(expect.stringContaining("Restart Pi"), "info");
    resolveSecondScheme("light");
    await Promise.resolve();
    await Promise.resolve();
    expect(fixture.ui.setTheme).toHaveBeenLastCalledWith(tokyoDarkTheme);
    await fixture.emit("session_shutdown", { reason: "quit" }, fixture.ctx);
  });

  it("does not leave a pinned preview active when Automatic is saved during detection", async () => {
    const fixture = makeFixture("tui", "session-1", "tokyo-night-dark");
    let resolveScheme!: (scheme: "dark" | "light" | undefined) => void;
    fixture.queryTerminalColorScheme.mockImplementation(() =>
      new Promise((resolve) => { resolveScheme = resolve; })
    );
    await fixture.emit("session_start", { reason: "startup" }, fixture.ctx);

    const studio = fixture.command.handler("", fixture.ctx);
    await vi.waitFor(() => expect(fixture.customComponent).toBeDefined());
    fixture.customComponent.handleInput("\r");
    fixture.customComponent.handleInput("\r");
    await vi.waitFor(() => expect(fixture.queryTerminalColorScheme).toHaveBeenCalledOnce());
    fixture.customComponent.handleInput("\x1b");
    await studio;

    expect(fixture.writePiThemeSetting).toHaveBeenCalledWith(
      TOKYO_NIGHT_AUTOMATIC_THEME_SETTING,
    );
    expect(fixture.ui.setTheme).toHaveBeenLastCalledWith(theme);
    resolveScheme("dark");
    await Promise.resolve();
    await Promise.resolve();
    expect(fixture.ui.setTheme).toHaveBeenLastCalledWith(theme);
    await fixture.emit("session_shutdown", { reason: "quit" }, fixture.ctx);
  });

  it("ignores a stale Automatic detection after a pinned Theme is selected", async () => {
    const fixture = makeFixture("tui", "session-1", "tokyo-night-dark");
    let resolveScheme!: (scheme: "dark" | "light" | undefined) => void;
    fixture.queryTerminalColorScheme.mockImplementation(() =>
      new Promise((resolve) => { resolveScheme = resolve; })
    );
    await fixture.emit("session_start", { reason: "startup" }, fixture.ctx);

    const studio = fixture.command.handler("", fixture.ctx);
    await vi.waitFor(() => expect(fixture.customComponent).toBeDefined());
    fixture.customComponent.handleInput("\r");
    fixture.customComponent.handleInput("\r");
    await vi.waitFor(() => expect(fixture.queryTerminalColorScheme).toHaveBeenCalledOnce());
    fixture.customComponent.handleInput("\r");
    resolveScheme("light");
    await Promise.resolve();
    await Promise.resolve();

    expect(fixture.customComponent.render(80).join("\n")).toContain(
      "Theme: Tokyo Night Dark",
    );
    expect(fixture.ui.setTheme).toHaveBeenLastCalledWith(tokyoDarkTheme);

    fixture.customComponent.handleInput("\x1b");
    await studio;
    await fixture.emit("session_shutdown", { reason: "quit" }, fixture.ctx);
  });

  it("supports local preview when the current Pi Theme is anonymous", async () => {
    const fixture = makeFixture();
    fixture.ui.theme = { fg: theme.fg };
    await fixture.emit("session_start", { reason: "startup" }, fixture.ctx);

    const studio = fixture.command.handler("", fixture.ctx);
    await vi.waitFor(() => expect(fixture.customComponent).toBeDefined());
    fixture.customComponent.handleInput("\r");

    expect(fixture.ui.setTheme).not.toHaveBeenCalled();
    expect(fixture.ui.notify).not.toHaveBeenCalledWith(
      expect.stringContaining("cannot be safely restored"),
      "error",
    );
    expect(fixture.customComponent.render(80).join("\n")).toContain(
      "Theme: Tokyo Night Dark",
    );

    fixture.customComponent.handleInput("\x1b");
    await studio;
    expect(fixture.ui.setTheme).toHaveBeenCalledOnce();
    expect(fixture.ui.setTheme).toHaveBeenLastCalledWith("tokyo-night-dark");
    await fixture.emit("session_shutdown", { reason: "quit" }, fixture.ctx);
  });

  it("shows a temporary active theme without persisting it on close", async () => {
    const fixture = makeFixture("tui", "session-1", "tokyo-night-dark");
    fixture.ui.theme = tokyoLightTheme;
    await fixture.emit("session_start", { reason: "startup" }, fixture.ctx);

    const studio = fixture.command.handler("", fixture.ctx);
    await vi.waitFor(() => expect(fixture.customComponent).toBeDefined());

    expect(fixture.customComponent.render(80).join("\n")).toContain(
      "Theme: Tokyo Night Light",
    );
    fixture.customComponent.handleInput("\x1b");
    await studio;

    expect(fixture.writePiThemeSetting).not.toHaveBeenCalled();
    expect(fixture.ui.setTheme).not.toHaveBeenCalled();
    expect(fixture.ctx.reload).not.toHaveBeenCalled();
    await fixture.emit("session_shutdown", { reason: "quit" }, fixture.ctx);
  });

  it("persists a temporary active theme after the user explicitly selects it", async () => {
    const fixture = makeFixture("tui", "session-1", "tokyo-night-dark");
    fixture.ui.theme = tokyoLightTheme;
    await fixture.emit("session_start", { reason: "startup" }, fixture.ctx);

    const studio = fixture.command.handler("", fixture.ctx);
    await vi.waitFor(() => expect(fixture.customComponent).toBeDefined());

    fixture.customComponent.handleInput("\r");
    fixture.customComponent.handleInput("\r");
    fixture.customComponent.handleInput("\r");
    fixture.customComponent.handleInput("\x1b");
    await studio;

    expect(fixture.ui.setTheme.mock.calls.map(([value]: [unknown]) => value)).toEqual([
      tokyoDarkTheme,
      tokyoLightTheme,
      "tokyo-night-light",
    ]);
    expect(fixture.writePiThemeSetting).toHaveBeenCalledWith(
      "tokyo-night-light",
    );
    expect(fixture.ctx.reload).not.toHaveBeenCalled();
    await fixture.emit("session_shutdown", { reason: "quit" }, fixture.ctx);
  });

  it("shows Automatic when the saved theme is the Tokyo Night pair", async () => {
    const fixture = makeFixture(
      "tui",
      "session-1",
      TOKYO_NIGHT_AUTOMATIC_THEME_SETTING,
    );
    fixture.ui.theme = tokyoLightTheme;
    await fixture.emit("session_start", { reason: "startup" }, fixture.ctx);

    const studio = fixture.command.handler("", fixture.ctx);
    await vi.waitFor(() => expect(fixture.customComponent).toBeDefined());

    expect(fixture.customComponent.render(80).join("\n")).toContain(
      "Theme: Automatic",
    );
    fixture.customComponent.handleInput("\x1b");
    await studio;

    expect(fixture.writePiThemeSetting).not.toHaveBeenCalled();
    expect(fixture.ui.setTheme).toHaveBeenCalledOnce();
    expect(fixture.ui.setTheme).toHaveBeenLastCalledWith(tokyoDarkTheme);
    await fixture.emit("session_shutdown", { reason: "quit" }, fixture.ctx);
  });

  it("opens on the saved three-state theme without rewriting it", async () => {
    const fixture = makeFixture("tui", "session-1", "tokyo-night-light");
    await fixture.emit("session_start", { reason: "startup" }, fixture.ctx);

    const studio = fixture.command.handler("", fixture.ctx);
    await vi.waitFor(() => expect(fixture.customComponent).toBeDefined());

    expect(fixture.readPiThemeSetting).toHaveBeenCalledOnce();
    expect(fixture.customComponent.render(80).join("\n")).toContain(
      "Theme: Tokyo Night Light",
    );
    fixture.customComponent.handleInput("\x1b");
    await studio;

    expect(fixture.writePiThemeSetting).not.toHaveBeenCalled();
    expect(fixture.ui.setTheme).not.toHaveBeenCalled();
    await fixture.emit("session_shutdown", { reason: "quit" }, fixture.ctx);
  });

  it("discards an unsavable theme without retrying when Pi tears down Studio", async () => {
    const fixture = makeFixture("tui", "discard", "other-theme");
    fixture.writePiThemeSetting.mockReturnValue({ success: false, error: "settings write failed" });
    await fixture.emit("session_start", {}, fixture.ctx);
    try {
      const studio = fixture.command.handler("", fixture.ctx);
      await vi.waitFor(() => expect(fixture.customComponent).toBeDefined());
      const component = fixture.customComponent;
      component.handleInput("\r");
      component.handleInput("\x1b");
      await vi.waitFor(() => expect(fixture.ui.notify).toHaveBeenCalledWith("settings write failed", "error"));
      expect(component.render(80).join("\n")).toContain("Ctrl+C");
      component.handleInput("\x03");
      await studio;
      expect(fixture.writePiThemeSetting).toHaveBeenCalledOnce();
      expect(fixture.ui.setTheme).toHaveBeenLastCalledWith(theme);
    } finally {
      await fixture.emit("session_shutdown", {}, fixture.ctx);
    }
  });

  it("does not persist a fallback when the saved theme is unrelated", async () => {
    const fixture = makeFixture("tui", "session-1", "other-theme");
    await fixture.emit("session_start", { reason: "startup" }, fixture.ctx);

    const studio = fixture.command.handler("", fixture.ctx);
    await vi.waitFor(() => expect(fixture.customComponent).toBeDefined());
    expect(fixture.customComponent.render(80).join("\n")).toContain(
      "Theme: Automatic",
    );

    fixture.customComponent.handleInput("\x1b");
    await studio;

    expect(fixture.writePiThemeSetting).not.toHaveBeenCalled();
    expect(fixture.ui.setTheme).not.toHaveBeenCalled();
    await fixture.emit("session_shutdown", { reason: "quit" }, fixture.ctx);
  });

  it("persists Automatic without reloading Pi settings", async () => {
    const fixture = makeFixture("tui", "session-1", "tokyo-night-dark");
    await fixture.emit("session_start", { reason: "startup" }, fixture.ctx);

    const studio = fixture.command.handler("", fixture.ctx);
    await vi.waitFor(() => expect(fixture.customComponent).toBeDefined());
    fixture.customComponent.handleInput("\r");
    fixture.customComponent.handleInput("\r");

    expect(fixture.customComponent.render(80).join("\n")).toContain(
      "Theme: Automatic",
    );
    fixture.customComponent.handleInput("\x1b");
    await studio;

    expect(fixture.writePiThemeSetting).toHaveBeenCalledWith(
      TOKYO_NIGHT_AUTOMATIC_THEME_SETTING,
    );
    expect(fixture.ui.setTheme.mock.calls.map(([value]: [unknown]) => value)).toEqual([
      tokyoLightTheme,
      theme,
    ]);
    expect(fixture.ctx.reload).not.toHaveBeenCalled();
    expect(fixture.ui.notify).toHaveBeenCalledWith(
      "Automatic Tokyo Night saved. Restart Pi to keep following terminal theme changes.",
      "info",
    );
    await fixture.emit("session_shutdown", { reason: "quit" }, fixture.ctx);
  });

  it("reapplies the detected Automatic theme after a failed save is retried", async () => {
    const fixture = makeFixture("tui", "session-1", "tokyo-night-dark");
    fixture.queryTerminalColorScheme.mockResolvedValue("dark");
    fixture.writePiThemeSetting.mockReturnValueOnce({
      success: false,
      error: "settings write failed",
    });
    await fixture.emit("session_start", { reason: "startup" }, fixture.ctx);

    const studio = fixture.command.handler("", fixture.ctx);
    await vi.waitFor(() => expect(fixture.customComponent).toBeDefined());
    fixture.customComponent.handleInput("\r");
    fixture.customComponent.handleInput("\r");
    await vi.waitFor(() =>
      expect(fixture.ui.setTheme).toHaveBeenLastCalledWith(tokyoDarkTheme)
    );

    fixture.customComponent.handleInput("\x1b");
    await vi.waitFor(() => expect(fixture.ui.notify).toHaveBeenCalledWith("settings write failed", "error"));
    expect(fixture.ui.setTheme).toHaveBeenLastCalledWith(theme);
    fixture.customComponent.handleInput("\x1b");
    await studio;

    expect(fixture.writePiThemeSetting).toHaveBeenCalledTimes(2);
    expect(fixture.ui.setTheme).toHaveBeenLastCalledWith(tokyoDarkTheme);
    await fixture.emit("session_shutdown", { reason: "quit" }, fixture.ctx);
  });

  it("keeps Studio open when the Automatic settings write fails", async () => {
    const fixture = makeFixture("tui", "session-1", "tokyo-night-dark");
    fixture.writePiThemeSetting.mockReturnValueOnce({
      success: false,
      error: "settings write failed",
    });
    await fixture.emit("session_start", { reason: "startup" }, fixture.ctx);

    const studio = fixture.command.handler("", fixture.ctx);
    await vi.waitFor(() => expect(fixture.customComponent).toBeDefined());
    fixture.customComponent.handleInput("\r");
    fixture.customComponent.handleInput("\r");
    fixture.customComponent.handleInput("\x1b");

    await vi.waitFor(() => expect(fixture.ui.notify).toHaveBeenCalledWith("settings write failed", "error"));
    expect(fixture.ui.setTheme.mock.calls.map(([value]: [unknown]) => value)).toEqual([
      tokyoLightTheme,
      theme,
    ]);
    expect(fixture.ui.notify).toHaveBeenCalledWith(
      "settings write failed",
      "error",
    );
    expect(fixture.ctx.reload).not.toHaveBeenCalled();

    fixture.customComponent.handleInput("\x1b");
    await studio;
    expect(fixture.writePiThemeSetting).toHaveBeenCalledTimes(2);
    expect(fixture.ctx.reload).not.toHaveBeenCalled();
    await fixture.emit("session_shutdown", { reason: "quit" }, fixture.ctx);
  });

  it("restores the previous setting when applying a persisted fixed Theme throws", async () => {
    const fixture = makeFixture("tui", "session-1", "other-theme");
    const setTheme = fixture.ui.setTheme.getMockImplementation()!;
    fixture.ui.setTheme.mockImplementation((value: unknown) => {
      if (typeof value === "string") throw new Error("fixed apply failed");
      return setTheme(value);
    });
    await fixture.emit("session_start", { reason: "startup" }, fixture.ctx);

    const studio = fixture.command.handler("", fixture.ctx);
    await vi.waitFor(() => expect(fixture.customComponent).toBeDefined());
    fixture.customComponent.handleInput("\r");
    fixture.customComponent.handleInput("\x1b");

    await vi.waitFor(() => expect(fixture.ui.notify).toHaveBeenCalledWith("fixed apply failed", "error"));
    expect(fixture.writePiThemeSetting.mock.calls.map(
      ([value]: [string | undefined]) => value,
    )).toEqual([
      "tokyo-night-dark",
      "other-theme",
    ]);
    expect(fixture.ui.setTheme).toHaveBeenLastCalledWith(theme);
    expect(fixture.ui.notify).toHaveBeenCalledWith(
      "fixed apply failed",
      "error",
    );

    fixture.ui.setTheme.mockImplementation(setTheme);
    fixture.customComponent.handleInput("\x1b");
    await studio;
    await fixture.emit("session_shutdown", { reason: "quit" }, fixture.ctx);
  });

  it("keeps Studio open and restores the opening Theme when fixed-theme persistence fails", async () => {
    const fixture = makeFixture("tui", "session-1", "tokyo-night-dark");
    fixture.writePiThemeSetting.mockReturnValueOnce({
      success: false,
      error: "fixed theme write failed",
    });
    await fixture.emit("session_start", { reason: "startup" }, fixture.ctx);

    const studio = fixture.command.handler("", fixture.ctx);
    await vi.waitFor(() => expect(fixture.customComponent).toBeDefined());
    fixture.customComponent.handleInput("\r");
    fixture.customComponent.handleInput("\x1b");

    await vi.waitFor(() => expect(fixture.ui.notify).toHaveBeenCalledWith("fixed theme write failed", "error"));
    expect(fixture.writePiThemeSetting).toHaveBeenCalledWith(
      "tokyo-night-light",
    );
    expect(fixture.ui.setTheme).toHaveBeenLastCalledWith(theme);
    expect(fixture.ui.setTheme).not.toHaveBeenCalledWith("tokyo-night-light");
    expect(fixture.ui.notify).toHaveBeenCalledWith(
      "fixed theme write failed",
      "error",
    );

    fixture.customComponent.handleInput("\x1b");
    await studio;
    expect(fixture.writePiThemeSetting).toHaveBeenCalledTimes(2);
    expect(fixture.ui.setTheme).toHaveBeenLastCalledWith("tokyo-night-light");
    await fixture.emit("session_shutdown", { reason: "quit" }, fixture.ctx);
  });

  it("previews the selected Theme across the UI before persisting it on close", async () => {
    const fixture = makeFixture();
    fixture.queryTerminalColorScheme.mockResolvedValue("light");
    await fixture.emit("session_start", { reason: "startup" }, fixture.ctx);

    const studio = fixture.command.handler("", fixture.ctx);
    await vi.waitFor(() => {
      expect(fixture.customComponent).toBeDefined();
      expect(fixture.queryTerminalColorScheme).toHaveBeenCalledOnce();
      expect(fixture.ui.setTheme).toHaveBeenLastCalledWith(tokyoLightTheme);
    });
    fixture.ui.setTheme.mockClear();
    fixture.customComponent.handleInput("\r");

    expect(fixture.ui.getTheme).toHaveBeenCalledWith("tokyo-night-dark");
    expect(fixture.ui.setTheme).toHaveBeenCalledOnce();
    expect(fixture.ui.setTheme).toHaveBeenLastCalledWith(tokyoDarkTheme);
    expect(fixture.writePiThemeSetting).not.toHaveBeenCalled();
    expect(fixture.customComponent.render(80).join("\n")).toContain(
      "Theme: Tokyo Night Dark",
    );

    fixture.customComponent.handleInput("\x1b");
    await studio;

    expect(fixture.writePiThemeSetting).toHaveBeenCalledWith(
      "tokyo-night-dark",
    );
    expect(fixture.ui.setTheme).toHaveBeenCalledTimes(2);
    expect(fixture.ui.setTheme).toHaveBeenLastCalledWith("tokyo-night-dark");
    expect(fixture.ui.notify).not.toHaveBeenCalled();
    await fixture.emit("session_shutdown", { reason: "quit" }, fixture.ctx);
  });

  it("closes an unchanged Studio without an overlay or a config write", async () => {
    const fixture = makeFixture();
    await fixture.emit("session_start", { reason: "startup" }, fixture.ctx);

    const studio = fixture.command.handler("", fixture.ctx);
    await vi.waitFor(() => expect(fixture.customComponent).toBeDefined());

    expect(fixture.ui.custom).toHaveBeenCalledOnce();
    expect(fixture.ui.custom.mock.calls[0]).toHaveLength(1);
    fixture.customComponent.handleInput("\x1b");
    await studio;

    expect(vi.mocked(TokyoConfigManager.prototype.write)).not.toHaveBeenCalled();
    await fixture.emit("session_shutdown", { reason: "quit" }, fixture.ctx);
  });

  it("keeps the panel running when /tokyo-night off cannot be persisted", async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0.4);
    const fixture = makeFixture();
    await fixture.emit("session_start", { reason: "startup" }, fixture.ctx);
    await fixture.emit("agent_start", {}, fixture.ctx);
    const rainTui = { requestRender: vi.fn() };
    const rain = fixture.widgets.get("tokyo-rain")(rainTui);
    expect(rain.render(40).length).toBeGreaterThan(0);
    rainTui.requestRender.mockClear();

    vi.mocked(TokyoConfigManager.prototype.write).mockResolvedValue(false);
    await fixture.command.handler("off", fixture.ctx);
    await vi.advanceTimersByTimeAsync(1500);

    expect(rain.render(40).length).toBeGreaterThan(0);
    expect(rainTui.requestRender).toHaveBeenCalled();
    expect(fixture.ui.notify).toHaveBeenCalledWith(
      "Could not save Tokyo Night panel settings.",
      "error",
    );
    expect(fixture.ui.notify).not.toHaveBeenCalledWith(
      "Tokyo Night panel off",
      "info",
    );

    await fixture.emit("session_shutdown", { reason: "quit" }, fixture.ctx);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("serializes repeated panel commands through a failed pending disk save", async () => {
    vi.mocked(TokyoConfigManager.prototype.read).mockRestore();
    vi.mocked(TokyoConfigManager.prototype.write).mockRestore();
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-tokyo-night-panel-"));
    vi.stubEnv("PI_CODING_AGENT_DIR", tempDir);
    const fixture = makeFixture();
    const rename = fs.promises.rename.bind(fs.promises);
    let release = () => {};
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    const renameSpy = vi.spyOn(fs.promises, "rename").mockImplementationOnce(async () => {
      await blocked;
      throw Object.assign(new Error("save failed"), { code: "EIO" });
    }).mockImplementation(rename);
    let first: Promise<void> | undefined;
    let second: Promise<void> | undefined;
    try {
      await fixture.emit("session_start", { reason: "start" }, fixture.ctx);
      const rain = fixture.widgets.get("tokyo-rain")({ requestRender: vi.fn() });
      first = fixture.command.handler("off", fixture.ctx);
      await vi.waitFor(() => expect(renameSpy).toHaveBeenCalledOnce());
      second = fixture.command.handler("off", fixture.ctx);
      release();
      await Promise.all([first, second]);

      expect(fixture.ui.notify).toHaveBeenCalledWith("Could not save Tokyo Night panel settings.", "error");
      expect(fixture.ui.notify).toHaveBeenCalledWith("Tokyo Night panel off", "info");
      expect(JSON.parse(fs.readFileSync(path.join(tempDir, "extensions", "pi-tokyo-night.json"), "utf-8")).panel).toBe(false);
      expect(rain.render(80)).toEqual([]);
    } finally {
      release();
      await Promise.all([first, second]);
      await fixture.emit("session_shutdown", { reason: "quit" }, fixture.ctx);
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("reports a panel persistence failure through Pi UI in RPC mode", async () => {
    const fixture = makeFixture("rpc");
    vi.mocked(TokyoConfigManager.prototype.write).mockImplementationOnce(
      async (errorSink) => {
        expect(errorSink).toBe(fixture.errorSink);
        errorSink!(new Error("rename failed"), "writeTokyoConfig");
        return false;
      },
    );

    await fixture.command.handler("off", fixture.ctx);

    expect(fixture.errorSink).toHaveBeenCalledOnce();
    expect(fixture.ui.notify).toHaveBeenCalledWith(
      "Could not save Tokyo Night panel settings.",
      "error",
    );
  });

  it.each(["json", "print"] as const)(
    "keeps a panel persistence failure silent in %s mode",
    async (mode) => {
      const fixture = makeFixture(mode);
      const log = vi.spyOn(console, "log").mockImplementation(() => {});
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      vi.mocked(TokyoConfigManager.prototype.write).mockImplementationOnce(
        async (errorSink) => {
          expect(errorSink).toBe(fixture.errorSink);
          errorSink!(new Error("rename failed"), "writeTokyoConfig");
          return false;
        },
      );

      await expect(
        fixture.command.handler("off", fixture.ctx),
      ).resolves.toBeUndefined();

      expect(fixture.errorSink).toHaveBeenCalledOnce();
      expect(fixture.ui.notify).not.toHaveBeenCalled();
      expect(log).not.toHaveBeenCalled();
      expect(error).not.toHaveBeenCalled();
      expect(warn).not.toHaveBeenCalled();
    },
  );

  it("does not write protocol-breaking text outside TUI mode", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});

    for (const mode of ["rpc", "json", "print"] as const) {
      const fixture = makeFixture(mode);
      await fixture.command.handler("", fixture.ctx);
      if (mode === "rpc") {
        expect(fixture.ui.notify).toHaveBeenCalledWith(
          "Neon Studio is only available in TUI mode.",
          "info",
        );
      } else {
        expect(fixture.ui.notify).not.toHaveBeenCalled();
      }
    }

    expect(log).not.toHaveBeenCalled();
  });

  it("does not perform TUI work in non-interactive modes", async () => {
    for (const mode of ["rpc", "json", "print"] as const) {
      const fixture = makeFixture(mode);
      await fixture.emit("session_start", { reason: "start" }, fixture.ctx);
      expect(fixture.ui.setWidget).not.toHaveBeenCalled();
      expect(fixture.ui.setEditorComponent).not.toHaveBeenCalled();
      expect(fixture.ui.setFooter).not.toHaveBeenCalled();
      await fixture.emit("session_shutdown", { reason: "quit" }, fixture.ctx);
    }
  });

  it("keeps working state through agent end and resets only after the agent settles", async () => {
    vi.useFakeTimers();
    const fixture = makeFixture();
    await fixture.emit("session_start", { reason: "start" }, fixture.ctx);
    await fixture.emit("agent_start", { type: "agent_start" }, fixture.ctx);
    expect(fixture.ui.setWorkingMessage).toHaveBeenLastCalledWith(expect.stringContaining("Waiting"));
    const workingMessageCalls = fixture.ui.setWorkingMessage.mock.calls.length;

    await fixture.emit("agent_end", { type: "agent_end" }, fixture.ctx);

    expect(fixture.ui.setWorkingMessage).toHaveBeenCalledTimes(workingMessageCalls);
    await fixture.emit("agent_settled", { type: "agent_settled" }, fixture.ctx);
    expect(fixture.ui.setWorkingMessage).toHaveBeenLastCalledWith();
    await fixture.emit("session_shutdown", { reason: "quit" }, fixture.ctx);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not clear a new run started by an earlier settled handler", async () => {
    const fixture = makeFixture();
    await fixture.emit("session_start", { reason: "start" }, fixture.ctx);
    await fixture.emit("agent_start", { type: "agent_start" }, fixture.ctx);
    await fixture.emit("agent_end", { type: "agent_end" }, fixture.ctx);
    await fixture.emit("agent_start", { type: "agent_start" }, fixture.ctx);
    fixture.ui.setWorkingMessage.mockClear();
    fixture.ctx.isIdle.mockReturnValue(false);

    await fixture.emit("agent_settled", { type: "agent_settled" }, fixture.ctx);

    expect(fixture.ui.setWorkingMessage).not.toHaveBeenCalled();
    await fixture.emit("session_shutdown", { reason: "quit" }, fixture.ctx);
  });

  it("cancels a pending session start when its shutdown arrives before registration", async () => {
    vi.useFakeTimers();
    const fixture = makeFixture();
    const start = fixture.emit("session_start", { reason: "start" }, fixture.ctx);
    const stop = fixture.emit("session_shutdown", { reason: "quit" }, fixture.ctx);
    await Promise.all([start, stop]);
    expect(fixture.widgets.size).toBe(0);
    expect(fixture.ui.setWidget).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps a pending replacement startup when another session shuts down late", async () => {
    vi.mocked(TokyoConfigManager.prototype.read).mockRestore();
    vi.mocked(TokyoConfigManager.prototype.write).mockRestore();
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-tokyo-night-replace-"));
    vi.stubEnv("PI_CODING_AGENT_DIR", tempDir);
    const fixture = makeFixture("tui", "first");
    const replacement = makeFixture("tui", "second");
    try {
      await fixture.emit("session_start", { reason: "start" }, fixture.ctx);
      const started = fixture.emit("session_start", { reason: "replace" }, replacement.ctx);
      const oldShutdown = fixture.emit("session_shutdown", { reason: "replace" }, fixture.ctx);
      await Promise.all([started, oldShutdown]);

      expect(replacement.widgets.size).toBe(2);
      expect(replacement.ui.getEditorComponent()).toBeDefined();
    } finally {
      await fixture.emit("session_shutdown", { reason: "quit" }, replacement.ctx);
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it.each([true, false])(
    "waits for a pending Studio save before replacing the session (save succeeds: %s)",
    async (saveSucceeds) => {
      vi.mocked(TokyoConfigManager.prototype.read).mockRestore();
      vi.mocked(TokyoConfigManager.prototype.write).mockRestore();
      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-tokyo-night-studio-replace-"));
      vi.stubEnv("PI_CODING_AGENT_DIR", tempDir);
      const fixture = makeFixture("tui", "first", "tokyo-night-dark");
      const replacement = makeFixture("tui", "second", "tokyo-night-dark");
      const rename = fs.promises.rename.bind(fs.promises);
      let release = () => {};
      const blocked = new Promise<void>((resolve) => { release = resolve; });
      let studio: Promise<void> | undefined;
      let started: Promise<void> | undefined;
      let oldShutdown: Promise<void> | undefined;
      try {
        await fixture.emit("session_start", { reason: "start" }, fixture.ctx);
        studio = fixture.command.handler("", fixture.ctx);
        await vi.waitFor(() => expect(fixture.customComponent).toBeDefined());
        fixture.customComponent.handleInput("\r");
        fixture.customComponent.handleInput("\x1b[B");
        fixture.customComponent.handleInput("\r");
        const renameSpy = vi.spyOn(fs.promises, "rename").mockImplementationOnce(async (...args) => {
          await blocked;
          if (!saveSucceeds) throw Object.assign(new Error("save failed"), { code: "EIO" });
          return rename(...args);
        }).mockImplementation(rename);
        fixture.customComponent.handleInput("\x1b");
        await vi.waitFor(() => expect(renameSpy).toHaveBeenCalledOnce());

        started = fixture.emit("session_start", { reason: "replace" }, replacement.ctx);
        oldShutdown = fixture.emit("session_shutdown", { reason: "replace" }, fixture.ctx);
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(replacement.widgets.size).toBe(0);
        release();
        await Promise.all([studio, started, oldShutdown]);

        expect(fixture.writePiThemeSetting).not.toHaveBeenCalled();
        expect(renameSpy).toHaveBeenCalledOnce();
        const rain = replacement.widgets.get("tokyo-rain")({ requestRender: vi.fn() });
        if (saveSucceeds) expect(rain.render(80)).toEqual([]);
        else expect(rain.render(80).length).toBeGreaterThan(0);
        expect(replacement.ui.notify).not.toHaveBeenCalledWith(
          expect.stringContaining("Could not save"),
          "error",
        );
      } finally {
        release();
        await Promise.allSettled([
          studio, started, oldShutdown,
          fixture.emit("session_shutdown", { reason: "quit" }, fixture.ctx),
          fixture.emit("session_shutdown", { reason: "quit" }, replacement.ctx),
        ]);
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    },
  );

  it.each(["session_start", "session_shutdown"] as const)(
    "keeps %s waiting when a panel save is queued behind the save it already awaits",
    async (transitionEvent) => {
      vi.mocked(TokyoConfigManager.prototype.read).mockRestore();
      vi.mocked(TokyoConfigManager.prototype.write).mockRestore();
      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-tokyo-night-panel-tail-"));
      vi.stubEnv("PI_CODING_AGENT_DIR", tempDir);
      const fixture = makeFixture("tui", "first");
      const replacement = makeFixture("tui", "second");
      const rename = fs.promises.rename.bind(fs.promises);
      let releaseFirst = () => {};
      let releaseSecond = () => {};
      const firstBlocked = new Promise<void>((resolve) => { releaseFirst = resolve; });
      const secondBlocked = new Promise<void>((resolve) => { releaseSecond = resolve; });
      const renameSpy = vi.spyOn(fs.promises, "rename")
        .mockImplementationOnce(async (...args) => {
          await firstBlocked;
          return rename(...args);
        })
        .mockImplementationOnce(async () => {
          await secondBlocked;
          throw Object.assign(new Error("second save failed"), { code: "EIO" });
        })
        .mockImplementation(rename);
      let firstSave: Promise<void> | undefined;
      let secondSave: Promise<void> | undefined;
      let transition: Promise<void> | undefined;
      try {
        await fixture.emit("session_start", { reason: "start" }, fixture.ctx);
        firstSave = fixture.command.handler("off", fixture.ctx);
        await vi.waitFor(() => expect(renameSpy).toHaveBeenCalledOnce());
        let transitionFinished = false;
        transition = fixture.emit(
          transitionEvent,
          { reason: "replace" },
          transitionEvent === "session_start" ? replacement.ctx : fixture.ctx,
        ).then(() => { transitionFinished = true; });
        await new Promise<void>((resolve) => setImmediate(resolve));
        secondSave = fixture.command.handler("on", fixture.ctx);
        releaseFirst();
        await vi.waitFor(() => expect(renameSpy).toHaveBeenCalledTimes(2));
        await new Promise<void>((resolve) => setImmediate(resolve));

        expect(transitionFinished).toBe(false);
        if (transitionEvent === "session_start") expect(replacement.widgets.size).toBe(0);
        releaseSecond();
        await Promise.all([firstSave, secondSave, transition]);
      } finally {
        releaseFirst();
        releaseSecond();
        await Promise.allSettled([
          firstSave, secondSave, transition,
          fixture.emit("session_shutdown", { reason: "quit" }, fixture.ctx),
          fixture.emit("session_shutdown", { reason: "quit" }, replacement.ctx),
        ]);
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    },
  );

  it("saves panel commands after a retired Studio rolls back an unsaved frame preview", async () => {
    vi.mocked(TokyoConfigManager.prototype.read).mockRestore();
    vi.mocked(TokyoConfigManager.prototype.write).mockRestore();
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-tokyo-night-studio-panel-"));
    vi.stubEnv("PI_CODING_AGENT_DIR", tempDir);
    const fixture = makeFixture("tui", "first", "tokyo-night-dark");
    const rename = fs.promises.rename.bind(fs.promises);
    let release = () => {};
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    const renameSpy = vi.spyOn(fs.promises, "rename").mockImplementationOnce(async () => {
      await blocked;
      throw Object.assign(new Error("Studio save failed"), { code: "EIO" });
    }).mockImplementation(rename);
    let studio: Promise<void> | undefined;
    let shutdown: Promise<void> | undefined;
    let panelCommand: Promise<void> | undefined;
    try {
      await fixture.emit("session_start", { reason: "start" }, fixture.ctx);
      studio = fixture.command.handler("", fixture.ctx);
      await vi.waitFor(() => expect(fixture.customComponent).toBeDefined());
      fixture.customComponent.handleInput("\x1b[B");
      fixture.customComponent.handleInput("\x1b[B");
      fixture.customComponent.handleInput("\r");
      expect(fixture.customComponent.render(80).join("\n")).toContain("Interface Frame: Off");

      shutdown = fixture.emit("session_shutdown", { reason: "quit" }, fixture.ctx);
      await vi.waitFor(() => expect(renameSpy).toHaveBeenCalledOnce());
      panelCommand = fixture.command.handler("off", fixture.ctx);
      await new Promise<void>((resolve) => setImmediate(resolve));
      release();
      await Promise.all([studio, shutdown, panelCommand]);

      const saved = new TokyoConfigManager();
      await saved.read(fixture.errorSink);
      expect(saved.get().panel).toBe(false);
      expect(saved.get().editorFrame).toBe(true);
      expect(renameSpy).toHaveBeenCalledTimes(2);
    } finally {
      release();
      await Promise.allSettled([
        studio, shutdown, panelCommand,
        fixture.emit("session_shutdown", { reason: "quit" }, fixture.ctx),
      ]);
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("waits for config migration before installing interactive resources", async () => {
    vi.mocked(TokyoConfigManager.prototype.read).mockRestore();
    vi.mocked(TokyoConfigManager.prototype.write).mockRestore();
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-tokyo-night-start-"));
    vi.stubEnv("PI_CODING_AGENT_DIR", tempDir);
    fs.writeFileSync(path.join(tempDir, "settings.json"), JSON.stringify({ "pi-tokyo-night": { panel: false } }));
    const fixture = makeFixture();
    const rename = fs.promises.rename.bind(fs.promises);
    let release = () => {};
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    const renameSpy = vi.spyOn(fs.promises, "rename").mockImplementation(async (...args) => {
      await blocked;
      return rename(...args);
    });
    const started = fixture.emit("session_start", { reason: "start" }, fixture.ctx);
    try {
      await vi.waitFor(() => expect(renameSpy).toHaveBeenCalledOnce());
      expect(fixture.widgets.size).toBe(0);
      release();
      await started;
      expect(fixture.widgets.get("tokyo-rain")({ requestRender: vi.fn() }).render(80)).toEqual([]);
    } finally {
      release();
      await started;
      await vi.waitFor(() => expect(fs.existsSync(path.join(tempDir, "extensions", "pi-tokyo-night.json"))).toBe(true));
      await fixture.emit("session_shutdown", { reason: "quit" }, fixture.ctx);
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("releases old rain and footer resources when the replacement uses another UI", async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0.4);
    const fixture = makeFixture("tui", "first");
    const replacement = makeFixture("tui", "second");
    await fixture.emit("session_start", { reason: "start" }, fixture.ctx);
    const oldTui = { requestRender: vi.fn(), mode: "regular" };
    const oldPanel = fixture.widgets.get("tokyo-rain")(oldTui, theme);
    const unsubscribe = vi.fn();
    let oldBranchListener = () => {};
    const footer = fixture.footerFactory(oldTui, theme, {
      getGitBranch: () => "main",
      onBranchChange: (listener: () => void) => {
        oldBranchListener = listener;
        return unsubscribe;
      },
    });
    await vi.advanceTimersByTimeAsync(100);
    expect(vi.getTimerCount()).toBe(1);
    fixture.ui.setWidget.mockClear();
    fixture.ui.setFooter.mockClear();
    fixture.ui.setEditorComponent.mockClear();
    fixture.ui.setWorkingMessage.mockClear();

    await fixture.emit("session_start", { reason: "replace" }, replacement.ctx);

    expect(unsubscribe).toHaveBeenCalledOnce();
    expect(oldPanel.render(80)).toEqual([]);
    expect(vi.getTimerCount()).toBe(1);
    expect(fixture.ui.setWidget).not.toHaveBeenCalled();
    expect(fixture.ui.setFooter).not.toHaveBeenCalled();
    expect(fixture.ui.setEditorComponent).not.toHaveBeenCalled();
    expect(fixture.ui.setWorkingMessage).not.toHaveBeenCalled();
    const newTui = { requestRender: vi.fn(), mode: "regular" };
    const newPanel = replacement.widgets.get("tokyo-rain")(newTui, theme);
    expect(newPanel.render(80).length).toBeGreaterThan(0);
    await fixture.emit("agent_start", {}, replacement.ctx);
    oldTui.requestRender.mockClear();
    newTui.requestRender.mockClear();
    oldPanel.requestRender(true);
    oldBranchListener();
    await vi.advanceTimersByTimeAsync(1500);
    expect(oldTui.requestRender).not.toHaveBeenCalled();
    expect(newTui.requestRender).toHaveBeenCalled();
    footer.dispose();
    await fixture.emit("session_shutdown", { reason: "replace" }, fixture.ctx);
    expect(unsubscribe).toHaveBeenCalledOnce();
    await fixture.emit("session_shutdown", { reason: "quit" }, replacement.ctx);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not let a late old shutdown clear replacement resources", async () => {
    const fixture = makeFixture("tui", "first");
    const firstCtx = fixture.ctx;
    await fixture.emit("session_start", { reason: "start" }, firstCtx);
    const secondCtx = { ...fixture.ctx, sessionManager: { ...fixture.ctx.sessionManager, getSessionId: () => "second", getSessionFile: () => "/sessions/second.jsonl" } };
    await fixture.emit("session_start", { reason: "replace" }, secondCtx);
    const currentWidget = fixture.widgets.get("tokyo-status");
    await fixture.emit("session_shutdown", { reason: "replace" }, firstCtx);
    expect(fixture.widgets.get("tokyo-status")).toBe(currentWidget);
    await fixture.emit("session_shutdown", { reason: "quit" }, secondCtx);
  });

  it("exposes the single animation gate", () => {
    expect(shouldRunRainAnimation("tui", true)).toBe(true);
    expect(shouldRunRainAnimation("tui", false)).toBe(false);
    expect(shouldRunRainAnimation("rpc", true)).toBe(false);
  });
});
