import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import * as errors from "./errors";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const { getAgentDir } = vi.hoisted(() => ({
  getAgentDir: vi.fn(),
}));

vi.mock("@earendil-works/pi-coding-agent", () => ({ getAgentDir }));

import {
  DEFAULT_CONFIG,
  SETTINGS,
  TokyoConfigManager,
} from "./config";

let tempDir: string;

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-tokyo-night-config-"));
  getAgentDir.mockReturnValue(tempDir);
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

describe("TokyoConfigManager validation", () => {
  it("starts new rain scenes with enough height and cadence for layered ASCII motion", () => {
    expect(new TokyoConfigManager().get()).toMatchObject({ rainRows: 8, rainTickMs: 50 });
  });

  it("keeps exported defaults immutable and stable for new managers", () => {
    const originalDefaults = { ...DEFAULT_CONFIG };

    expect(Object.isFrozen(DEFAULT_CONFIG)).toBe(true);
    expect(() => {
      (DEFAULT_CONFIG as unknown as { rainRows: number }).rainRows = 0;
    }).toThrow();
    expect(new TokyoConfigManager().get()).toEqual(originalDefaults);
  });

  it("falls back to defaults for invalid persisted values", async () => {
    fs.writeFileSync(
      path.join(tempDir, "settings.json"),
      JSON.stringify({
        "pi-tokyo-night": {
          rainMode: "auto",
          panel: "yes",
          codexQuota: 1,
          kimiQuota: "yes",
          iconMode: "auto",
          rainRows: 0,
          rainTickMs: 100.5,
          maxRainDrops: 101,
        },
      }),
    );

    const manager = new TokyoConfigManager();
    await manager.read();

    expect(manager.get()).toEqual(DEFAULT_CONFIG);
  });

  it.each([
    ["rainRows", -1],
    ["rainRows", 0],
    ["rainRows", 1.5],
    ["rainRows", 11],
    ["rainTickMs", -1],
    ["rainTickMs", 0],
    ["rainTickMs", 50.5],
    ["rainTickMs", 1001],
    ["maxRainDrops", -1],
    ["maxRainDrops", 0],
    ["maxRainDrops", 5.5],
    ["maxRainDrops", 101],
    ["rainRows", Infinity],
    ["rainRows", NaN],
    ["rainTickMs", Infinity],
    ["rainTickMs", NaN],
    ["maxRainDrops", Infinity],
    ["maxRainDrops", NaN],
  ] as Array<[keyof typeof DEFAULT_CONFIG, number]>) (
    "does not allow invalid %s=%s through set()",
    (key, value) => {
      const manager = new TokyoConfigManager();
      manager.set(key, value);

      expect(manager.get()[key]).toBe(DEFAULT_CONFIG[key]);
    },
  );

  it.each(["panel", "editorFrame", "codexQuota", "kimiQuota"] as const)(
    "does not allow a non-boolean %s through set()",
    (key) => {
      const manager = new TokyoConfigManager();
      manager.set(key, 1 as unknown as boolean);

      expect(manager.get()[key]).toBe(DEFAULT_CONFIG[key]);
    },
  );

  it("rejects unknown runtime keys without changing the config", () => {
    const manager = new TokyoConfigManager();
    const originalConfig = manager.get();
    const unknownKey = "unknownSetting" as keyof typeof DEFAULT_CONFIG;

    manager.set(unknownKey, 123);

    expect(manager.get()).toEqual(originalConfig);
    expect(Object.hasOwn(manager.get(), unknownKey)).toBe(false);
  });

  it("does not allow mutations of a returned snapshot to affect the manager", () => {
    const manager = new TokyoConfigManager();
    const snapshot = manager.get() as unknown as {
      rainTickMs: number;
      maxRainDrops: number;
      rainRows: number;
    };

    expect(Object.isFrozen(snapshot)).toBe(true);
    expect(() => {
      snapshot.rainTickMs = 0;
    }).toThrow();
    expect(() => {
      snapshot.maxRainDrops = Infinity;
    }).toThrow();
    expect(() => {
      snapshot.rainRows = Infinity;
    }).toThrow();
    expect(manager.get()).toEqual(DEFAULT_CONFIG);
  });

  it("defaults new installs to auto rain mode and validates mode changes", () => {
    const manager = new TokyoConfigManager();

    expect(manager.get().rainMode).toBe("auto");
    manager.set("rainMode", "manual");
    expect(manager.get().rainMode).toBe("manual");
    manager.set("rainMode", "adaptive" as unknown as "auto");
    expect(manager.get().rainMode).toBe("auto");
  });

  it("keeps valid values through set()", () => {
    const manager = new TokyoConfigManager();

    manager.set("editorFrame", false);
    manager.set("rainRows", 10);
    manager.set("rainTickMs", 50);
    manager.set("maxRainDrops", 100);

    expect(manager.get()).toMatchObject({
      editorFrame: false,
      rainRows: 10,
      rainTickMs: 50,
      maxRainDrops: 100,
    });
  });

  it("defaults, validates, and persists the status icon mode", async () => {
    const manager = new TokyoConfigManager();

    expect(manager.get().iconMode).toBe("nerd");
    manager.set("iconMode", "ascii");
    expect(manager.get().iconMode).toBe("ascii");

    manager.set("iconMode", "auto" as unknown as "nerd");
    expect(manager.get().iconMode).toBe("nerd");

    expect(await manager.write()).toBe(true);
    const reader = new TokyoConfigManager();
    await reader.read();
    expect(reader.get().iconMode).toBe("nerd");
  });

  it("updates status module visibility through immutable snapshots", () => {
    const manager = new TokyoConfigManager();
    const previous = manager.get();

    manager.setStatusModule("model", false);

    expect(manager.get()).not.toBe(previous);
    expect(manager.get().statusModules).not.toBe(previous.statusModules);
    expect(manager.get().statusModules.model).toBe(false);
    expect(Object.isFrozen(manager.get().statusModules)).toBe(true);
    expect(previous.statusModules.model).toBe(true);
  });

  it("does not expose the nested statusModules object as a scalar setting", () => {
    expect(SETTINGS.some((setting) => setting.id === "statusModules")).toBe(false);
  });

  it("validates and copies a complete statusModules snapshot passed to set()", () => {
    const manager = new TokyoConfigManager();
    const modules = { ...DEFAULT_CONFIG.statusModules, git: false, cost: false };
    manager.set("statusModules", modules);
    modules.cost = true;
    expect(manager.get().statusModules).toEqual({ ...DEFAULT_CONFIG.statusModules, git: false, cost: false });
    expect(Object.isFrozen(manager.get().statusModules)).toBe(true);
  });

  it("loads file-based status module visibility with true defaults", async () => {
    fs.writeFileSync(
      path.join(tempDir, "settings.json"),
      JSON.stringify({
        "pi-tokyo-night": {
          statusModules: {
            model: false,
            path: false,
            cost: false,
          },
        },
      }),
    );

    const manager = new TokyoConfigManager();
    await manager.read();

    expect(manager.get().statusModules).toEqual({
      model: false,
      thinking: true,
      path: false,
      git: true,
      quota: true,
      tokens: true,
      cost: false,
      context: true,
    });
  });
});

describe("TokyoConfigManager persistence", () => {
  it("allows a theme save without creating a missing config or migrating legacy settings", async () => {
    fs.writeFileSync(path.join(tempDir, "settings.json"), '{"pi-tokyo-night":{"panel":false}}');
    const manager = new TokyoConfigManager();
    expect(await manager.validateForThemeSave()).toBe(true);
    expect(fs.readdirSync(tempDir)).toEqual(["settings.json"]);
    expect(manager.get()).toEqual(DEFAULT_CONFIG);
  });

  it("checks a theme-only save without reloading external changes or moving the local baseline", async () => {
    const configPath = path.join(tempDir, "extensions", "pi-tokyo-night.json");
    fs.mkdirSync(path.dirname(configPath));
    fs.writeFileSync(configPath, '{"rainRows":9}');
    const manager = new TokyoConfigManager();
    await manager.read();
    const local = manager.get();
    fs.writeFileSync(configPath, '{"rainRows":3}');
    expect(await manager.validateForThemeSave()).toBe(true);
    expect(manager.get()).toBe(local);
    expect(manager.hasChanges).toBe(false);
    expect(fs.readFileSync(configPath, "utf8")).toBe('{"rainRows":3}');
  });

  it("blocks theme saves once the config becomes unreadable until a successful reload", async () => {
    const configPath = path.join(tempDir, "extensions", "pi-tokyo-night.json");
    fs.mkdirSync(path.dirname(configPath));
    fs.writeFileSync(configPath, '{"panel":false}');
    const manager = new TokyoConfigManager();
    const sink = vi.fn();
    await manager.read(sink);
    const local = manager.get();
    fs.writeFileSync(configPath, "{unfinished");
    expect(await manager.validateForThemeSave(sink)).toBe(false);
    expect(manager.blockedFile).toBe("pi-tokyo-night.json");
    expect(manager.get()).toBe(local);
    expect(manager.hasChanges).toBe(false);
    expect(fs.readFileSync(configPath, "utf8")).toBe("{unfinished");
    fs.writeFileSync(configPath, "{}");
    expect(await manager.validateForThemeSave(sink)).toBe(false);
    expect(sink).toHaveBeenCalledOnce();
    expect(sink).toHaveBeenCalledWith(expect.any(SyntaxError), "readTokyoConfig");
    await manager.read(sink);
    expect(await manager.validateForThemeSave(sink)).toBe(true);
  });

  it("keeps theme changes temporary when Pi cannot resolve the config path", async () => {
    const manager = new TokyoConfigManager();
    const sink = vi.fn();
    const failure = new Error("Agent directory unavailable");
    getAgentDir.mockImplementationOnce(() => { throw failure; });
    expect(await manager.validateForThemeSave(sink)).toBe(false);
    expect(manager.blockedFile).toBe("pi-tokyo-night.json");
    expect(sink).toHaveBeenCalledWith(failure, "readTokyoConfig");
  });

  it("merges simultaneous changes from two windows, including individual status modules", async () => {
    const first = new TokyoConfigManager();
    const second = new TokyoConfigManager();
    await Promise.all([first.read(), second.read()]);
    first.set("panel", false);
    first.setStatusModule("git", false);
    second.set("rainRows", 4);
    second.setStatusModule("cost", false);

    expect(await Promise.all([first.write(), second.write()])).toEqual([true, true]);
    const reader = new TokyoConfigManager();
    await reader.read();
    expect(reader.get()).toMatchObject({
      panel: false, rainRows: 4, statusModules: { git: false, cost: false },
    });

    // Saving an unrelated value later must not replay this window's old changes.
    first.set("panel", true);
    expect(await first.write()).toBe(true);
    second.set("rainRows", 5);
    expect(await second.write()).toBe(true);
    await reader.read();
    expect(reader.get()).toMatchObject({
      panel: true, rainRows: 5, statusModules: { git: false, cost: false },
    });
  });

  it("preserves manual changes and unknown fields while applying an explicit panel command", async () => {
    const configPath = path.join(tempDir, "extensions", "pi-tokyo-night.json");
    fs.mkdirSync(path.dirname(configPath));
    fs.writeFileSync(configPath, JSON.stringify({ panel: true }));
    const manager = new TokyoConfigManager();
    await manager.read();
    fs.writeFileSync(configPath, JSON.stringify({
      panel: false, rainRows: 3, futureSetting: 42, statusModules: { git: false, extra: true },
    }));
    manager.setStatusModule("model", false);
    expect(await manager.write()).toBe(true);
    expect(JSON.parse(fs.readFileSync(configPath, "utf8"))).toMatchObject({
      panel: false, rainRows: 3, futureSetting: 42,
      statusModules: { model: false, git: false, extra: true },
    });
    expect(manager.get().rainRows).toBe(DEFAULT_CONFIG.rainRows);
    manager.set("panel", true);
    expect(await manager.write(vi.fn(), "panel")).toBe(true);
    expect(JSON.parse(fs.readFileSync(configPath, "utf8"))).toMatchObject({
      panel: true, rainRows: 3, futureSetting: 42,
      statusModules: { model: false, git: false, extra: true },
    });
  });

  it("rechecks manual edits before retrying a Windows rename", async () => {
    const configPath = path.join(tempDir, "extensions", "pi-tokyo-night.json");
    fs.mkdirSync(path.dirname(configPath));
    fs.writeFileSync(configPath, JSON.stringify({ panel: true, rainRows: 8 }));
    const manager = new TokyoConfigManager();
    await manager.read();
    manager.set("panel", false);
    const platform = process.platform;
    Object.defineProperty(process, "platform", { configurable: true, value: "win32" });
    try {
      vi.spyOn(fs.promises, "rename").mockImplementationOnce(async () => {
        fs.writeFileSync(configPath, JSON.stringify({ panel: true, rainRows: 2 }));
        throw Object.assign(new Error("sharing violation"), { code: "EPERM" });
      });
      expect(await manager.write()).toBe(true);
      expect(JSON.parse(fs.readFileSync(configPath, "utf8"))).toMatchObject({
        panel: false, rainRows: 2,
      });
    } finally {
      Object.defineProperty(process, "platform", { configurable: true, value: platform });
    }
  });

  it("does not steal an old lock from a live window paused just before rename", async () => {
    const configPath = path.join(tempDir, "extensions", "pi-tokyo-night.json");
    const first = new TokyoConfigManager();
    const second = new TokyoConfigManager();
    await Promise.all([first.read(), second.read()]);
    first.set("panel", false);
    second.set("rainRows", 3);
    let competingSave: boolean | undefined;
    const rename = fs.promises.rename;
    vi.spyOn(fs.promises, "rename").mockImplementationOnce(async (from, to) => {
      const beforeSleep = new Date(Date.now() - 40_000);
      fs.utimesSync(`${configPath}.lock`, beforeSleep, beforeSleep);
      competingSave = await second.write(vi.fn());
      await rename(from, to);
    });
    expect(await first.write()).toBe(true);
    expect(competingSave).toBe(false);
    expect(await second.write()).toBe(true);
    expect(JSON.parse(fs.readFileSync(configPath, "utf8"))).toMatchObject({ panel: false, rainRows: 3 });
  });

  it("does not release another window's replacement lock", async () => {
    const lock = path.join(tempDir, "extensions", "pi-tokyo-night.json.lock");
    const rename = fs.promises.rename;
    vi.spyOn(fs.promises, "rename").mockImplementationOnce(async (from, to) => {
      await rename(from, to);
      fs.renameSync(lock, `${lock}.old`);
      fs.mkdirSync(lock);
    });
    const manager = new TokyoConfigManager();
    manager.set("panel", false);
    expect(await manager.write()).toBe(true);
    expect(fs.existsSync(lock)).toBe(true);
  });

  it("recovers a stale lock from a previous process and cleans it up after saving", async () => {
    const configPath = path.join(tempDir, "extensions", "pi-tokyo-night.json");
    const lock = `${configPath}.lock`;
    fs.mkdirSync(path.join(lock, "123456.abandoned"), { recursive: true });
    const probe = vi.spyOn(process, "kill").mockImplementation(() => {
      throw Object.assign(new Error("process exited"), { code: "ESRCH" });
    });
    const abandoned = new Date(Date.now() - 60_000);
    fs.utimesSync(lock, abandoned, abandoned);
    const manager = new TokyoConfigManager();
    manager.set("panel", false);
    expect(await manager.write()).toBe(true);
    expect(probe).toHaveBeenCalledWith(123456, 0);
    expect(fs.readdirSync(path.dirname(configPath))).toEqual(["pi-tokyo-night.json"]);
  });

  it.each(["{unfinished", "", "null", "[]", "false"])(
    "keeps invalid config %j untouched until a successful reload",
    async (broken) => {
      const configPath = path.join(tempDir, "extensions", "pi-tokyo-night.json");
      fs.mkdirSync(path.dirname(configPath));
      fs.writeFileSync(configPath, broken);
      const sink = vi.fn();
      const manager = new TokyoConfigManager();
      await manager.read(sink);
      expect(manager.get()).toEqual(DEFAULT_CONFIG);
      manager.set("panel", false);
      manager.setStatusModule("cost", false);
      expect(await manager.write(sink)).toBe(false);
      expect(manager.blockedFile).toBe("pi-tokyo-night.json");
      expect(manager.get()).toMatchObject({ panel: false, statusModules: { cost: false } });
      expect(fs.readFileSync(configPath, "utf8")).toBe(broken);
      expect(fs.readdirSync(path.dirname(configPath))).toEqual(["pi-tokyo-night.json"]);
      expect(sink).toHaveBeenCalledOnce();

      await manager.read(sink);
      expect(manager.get()).toEqual(DEFAULT_CONFIG);
      fs.writeFileSync(configPath, JSON.stringify({ panel: true, rainRows: 9 }));
      expect(await manager.write(sink)).toBe(false);
      await manager.read(sink);
      expect(manager.blockedFile).toBeUndefined();
      expect(manager.get()).toMatchObject({ panel: true, rainRows: 9, statusModules: { cost: true } });
      manager.set("panel", false);
      expect(await manager.write(sink)).toBe(true);
      expect(JSON.parse(fs.readFileSync(configPath, "utf8"))).toMatchObject({ panel: false, rainRows: 9 });
    },
  );

  it("retains the last loaded settings when reloading an unreadable file", async () => {
    const configPath = path.join(tempDir, "extensions", "pi-tokyo-night.json");
    fs.mkdirSync(path.dirname(configPath));
    const original = JSON.stringify({ editorFrame: false, rainRows: 9 });
    fs.writeFileSync(configPath, original);
    const manager = new TokyoConfigManager();
    const sink = vi.fn();
    await manager.read(sink);
    vi.spyOn(fs, "readFileSync").mockImplementationOnce(() => {
      throw Object.assign(new Error("access denied"), { code: "EACCES" });
    });
    await manager.read(sink);
    expect(manager.get()).toMatchObject({ editorFrame: false, rainRows: 9 });
    manager.set("panel", false);
    expect(await manager.write(sink)).toBe(false);
    expect(fs.readFileSync(configPath, "utf8")).toBe(original);
    expect(sink).toHaveBeenCalledOnce();
  });

  it("blocks queued saves when the config is damaged after startup", async () => {
    const configPath = path.join(tempDir, "extensions", "pi-tokyo-night.json");
    fs.mkdirSync(path.dirname(configPath));
    fs.writeFileSync(configPath, JSON.stringify({ panel: true }));
    const manager = new TokyoConfigManager();
    const sink = vi.fn();
    await manager.read(sink);
    manager.set("panel", false);
    fs.writeFileSync(configPath, "{unfinished");
    expect(await Promise.all([manager.write(sink), manager.write(sink)])).toEqual([false, false]);
    expect(manager.blockedFile).toBe("pi-tokyo-night.json");
    expect(fs.readFileSync(configPath, "utf8")).toBe("{unfinished");
    expect(fs.readdirSync(path.dirname(configPath))).toEqual(["pi-tokyo-night.json"]);
    expect(sink).toHaveBeenCalledOnce();
  });

  it("does not replace a file damaged during a Windows rename retry", async () => {
    const configPath = path.join(tempDir, "extensions", "pi-tokyo-night.json");
    fs.mkdirSync(path.dirname(configPath));
    fs.writeFileSync(configPath, "{}");
    const manager = new TokyoConfigManager();
    const sink = vi.fn();
    await manager.read(sink);
    const platform = process.platform;
    Object.defineProperty(process, "platform", { configurable: true, value: "win32" });
    try {
      vi.spyOn(fs.promises, "rename").mockImplementationOnce(async () => {
        fs.writeFileSync(configPath, "{partial");
        throw Object.assign(new Error("sharing violation"), { code: "EPERM" });
      });
      expect(await manager.write(sink)).toBe(false);
      expect(manager.blockedFile).toBe("pi-tokyo-night.json");
      expect(fs.readFileSync(configPath, "utf8")).toBe("{partial");
      expect(sink).toHaveBeenCalledOnce();
    } finally {
      Object.defineProperty(process, "platform", { configurable: true, value: platform });
    }
  });

  it("reads the committed configuration after an already pending save", async () => {
    const configPath = path.join(tempDir, "extensions", "pi-tokyo-night.json");
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(configPath, JSON.stringify({ panel: true }));
    let releaseSave!: () => void;
    const released = new Promise<void>((resolve) => { releaseSave = resolve; });
    let observeSave!: () => void;
    const started = new Promise<void>((resolve) => { observeSave = resolve; });
    const rename = fs.promises.rename;
    vi.spyOn(fs.promises, "rename").mockImplementationOnce(async (from, to) => {
      observeSave();
      await released;
      await rename(from, to);
    });
    const manager = new TokyoConfigManager();
    manager.set("panel", false);
    const save = manager.write();
    await started;
    const read = manager.read();
    releaseSave();
    await save;
    await read;

    expect(manager.get().panel).toBe(false);
  });

  it("persists overlapping save requests in order using their opening snapshots", async () => {
    vi.spyOn(fs.promises, "mkdir").mockImplementation(async (directory, options) =>
      fs.mkdirSync(directory, options as fs.MakeDirectoryOptions & { recursive: true }),
    );
    vi.spyOn(fs.promises, "writeFile").mockImplementation(async (file, content, options) => {
      fs.writeFileSync(file as fs.PathOrFileDescriptor, content as string, options as fs.WriteFileOptions);
    });
    let releaseFirst!: () => void;
    const firstRelease = new Promise<void>((resolve) => { releaseFirst = resolve; });
    let observeFirst!: () => void;
    const firstStarted = new Promise<void>((resolve) => { observeFirst = resolve; });
    vi.spyOn(fs.promises, "rename")
      .mockImplementationOnce(async (from, to) => {
        observeFirst();
        await firstRelease;
        fs.renameSync(from, to);
      })
      .mockImplementation(async (from, to) => { fs.renameSync(from, to); });
    const manager = new TokyoConfigManager();
    manager.set("panel", false);
    const first = manager.write();
    await firstStarted;
    manager.set("panel", true);
    manager.set("rainRows", 7);
    const second = manager.write();
    manager.set("rainRows", 9);
    getAgentDir.mockReturnValue(path.join(tempDir, "later-agent"));
    await new Promise<void>((resolve) => setImmediate(resolve));
    releaseFirst();

    await expect(Promise.all([first, second])).resolves.toEqual([true, true]);
    expect(JSON.parse(fs.readFileSync(
      path.join(tempDir, "extensions", "pi-tokyo-night.json"), "utf8",
    ))).toMatchObject({ panel: true, rainRows: 7 });
  });

  it("continues with a queued save after the previous save fails", async () => {
    vi.spyOn(fs.promises, "rename").mockRejectedValueOnce(new Error("rename failed"));
    const sink = vi.fn();
    const manager = new TokyoConfigManager();
    manager.set("panel", false);
    const first = manager.write(sink);
    manager.set("rainRows", 7);
    const second = manager.write(sink);

    await expect(Promise.all([first, second])).resolves.toEqual([false, true]);
    expect(sink).toHaveBeenCalledOnce();
    expect(JSON.parse(fs.readFileSync(
      path.join(tempDir, "extensions", "pi-tokyo-night.json"), "utf8",
    ))).toMatchObject({ panel: false, rainRows: 7 });
    expect(fs.readdirSync(path.join(tempDir, "extensions")).filter((file) => file.endsWith(".tmp"))).toEqual([]);
  });

  it.each(["save", "migration"] as const)("keeps the main thread responsive while retrying a Windows %s", async (operation) => {
    const manager = new TokyoConfigManager();
    manager.set("panel", false);
    if (operation === "migration") {
      fs.writeFileSync(path.join(tempDir, "settings.json"), JSON.stringify({
        "pi-tokyo-night": { panel: false },
      }));
    }
    const originalPlatform = process.platform;
    Object.defineProperty(process, "platform", {
      configurable: true,
      value: "win32",
    });
    let observeRetry!: () => void;
    const retryStarted = new Promise<void>((resolve) => { observeRetry = resolve; });
    vi.spyOn(fs.promises, "rename")
      .mockImplementationOnce(async () => {
        observeRetry();
        const error = new Error("sharing violation") as NodeJS.ErrnoException;
        error.code = "EPERM";
        throw error;
      })
      .mockImplementation(async (from, to) => { fs.renameSync(from, to); });

    try {
      let completed = false;
      const save = operation === "save" ? manager.write() : manager.read();
      expect(save).toBeInstanceOf(Promise);
      void Promise.resolve(save).then(() => { completed = true; });
      await retryStarted;
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(completed).toBe(false);
      await expect(save).resolves.toBe(operation === "save" ? true : undefined);
      expect(JSON.parse(fs.readFileSync(
        path.join(tempDir, "extensions", "pi-tokyo-night.json"), "utf8",
      ))).toMatchObject({ panel: false });
    } finally {
      Object.defineProperty(process, "platform", {
        configurable: true,
        value: originalPlatform,
      });
    }
  });

  it("migrates legacy settings into the dedicated file without deleting the legacy key", async () => {
    const settingsPath = path.join(tempDir, "settings.json");
    const legacySettings = {
      theme: "tokyo-night-dark",
      "pi-tokyo-night": {
        panel: false,
        iconMode: "ascii",
        statusModules: { cost: false },
      },
    };
    fs.writeFileSync(settingsPath, JSON.stringify(legacySettings));

    const manager = new TokyoConfigManager();
    await manager.read();

    const expectedConfig = {
      ...DEFAULT_CONFIG,
      rainMode: "manual",
      panel: false,
      iconMode: "ascii",
      statusModules: {
        ...DEFAULT_CONFIG.statusModules,
        cost: false,
      },
    };
    expect(manager.get()).toEqual(expectedConfig);
    expect(
      JSON.parse(
        fs.readFileSync(
          path.join(tempDir, "extensions", "pi-tokyo-night.json"),
          "utf8",
        ),
      ),
    ).toEqual(expectedConfig);
    expect(JSON.parse(fs.readFileSync(settingsPath, "utf8"))).toEqual(
      legacySettings,
    );
  });

  it("keeps legacy config in memory and cleans temporary files when migration persistence fails", async () => {
    const settingsPath = path.join(tempDir, "settings.json");
    const legacySettings = {
      "pi-tokyo-night": { panel: false },
    };
    fs.writeFileSync(settingsPath, JSON.stringify(legacySettings));
    vi.spyOn(fs.promises, "rename").mockImplementation(() => {
      throw new Error("rename failed");
    });
    const error = vi.spyOn(errors, "handleExtensionError").mockImplementation(() => {});

    const manager = new TokyoConfigManager();
    await manager.read();

    const configDirectory = path.join(tempDir, "extensions");
    expect(manager.get()).toEqual({
      ...DEFAULT_CONFIG,
      rainMode: "manual",
      panel: false,
    });
    expect(
      fs.existsSync(path.join(configDirectory, "pi-tokyo-night.json")),
    ).toBe(false);
    expect(
      fs.readdirSync(configDirectory).filter((file) => file.endsWith(".tmp")),
    ).toEqual([]);
    expect(JSON.parse(fs.readFileSync(settingsPath, "utf8"))).toEqual(
      legacySettings,
    );
    expect(error).toHaveBeenCalledOnce();
    expect(error).toHaveBeenCalledWith(
      expect.objectContaining({ message: "rename failed" }),
      "migrateLegacyTokyoConfig",
    );
  });

  it("reports migration persistence failures through an injected sink exactly once", async () => {
    const settingsPath = path.join(tempDir, "settings.json");
    fs.writeFileSync(
      settingsPath,
      JSON.stringify({ "pi-tokyo-night": { panel: false } }),
    );
    vi.spyOn(fs.promises, "rename").mockImplementation(() => {
      throw new Error("rename failed");
    });
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const sink = vi.fn();

    const manager = new TokyoConfigManager();
    await manager.read(sink);

    expect(sink).toHaveBeenCalledOnce();
    expect(sink).toHaveBeenCalledWith(
      expect.objectContaining({ message: "rename failed" }),
      "migrateLegacyTokyoConfig",
    );
    expect(consoleError).not.toHaveBeenCalled();
  });

  it("silently falls back to defaults when both config sources are missing", async () => {
    const error = vi.spyOn(errors, "handleExtensionError").mockImplementation(() => {});
    const manager = new TokyoConfigManager();
    manager.set("panel", false);

    await manager.read();

    expect(error).not.toHaveBeenCalled();
    expect(manager.get()).toEqual(DEFAULT_CONFIG);
  });

  it("creates the dedicated config file without creating settings.json", async () => {
    const agentDir = path.join(tempDir, "nested", "agent");
    getAgentDir.mockReturnValue(agentDir);
    const manager = new TokyoConfigManager();
    manager.set("panel", false);

    expect(await manager.write()).toBe(true);

    const configPath = path.join(
      agentDir,
      "extensions",
      "pi-tokyo-night.json",
    );
    expect(JSON.parse(fs.readFileSync(configPath, "utf8"))).toEqual({
      ...DEFAULT_CONFIG,
      panel: false,
    });
    expect(fs.existsSync(path.join(agentDir, "settings.json"))).toBe(false);
  });

  it("round-trips status module changes made by Neon Studio", async () => {
    const writer = new TokyoConfigManager();
    writer.setStatusModule("model", false);
    writer.setStatusModule("cost", false);
    expect(await writer.write()).toBe(true);

    const reader = new TokyoConfigManager();
    await reader.read();

    expect(reader.get().statusModules).toEqual({
      ...DEFAULT_CONFIG.statusModules,
      model: false,
      cost: false,
    });
  });

  it("round-trips the kimiQuota toggle through write/read", async () => {
    const writer = new TokyoConfigManager();
    writer.set("kimiQuota", false);
    expect(await writer.write()).toBe(true);

    const reader = new TokyoConfigManager();
    await reader.read();

    expect(reader.get().kimiQuota).toBe(false);
    expect(reader.get()).toEqual({ ...DEFAULT_CONFIG, kimiQuota: false });
  });

  it("migrates existing dedicated configs without rainMode to manual", async () => {
    const configPath = path.join(
      tempDir,
      "extensions",
      "pi-tokyo-night.json",
    );
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(configPath, JSON.stringify({
      panel: true,
      rainTickMs: 240,
      maxRainDrops: 40,
    }));

    const manager = new TokyoConfigManager();
    await manager.read();

    expect(manager.get()).toMatchObject({
      rainMode: "manual",
      rainTickMs: 240,
      maxRainDrops: 40,
    });
  });

  it("persists explicit auto rain mode", async () => {
    const writer = new TokyoConfigManager();
    writer.set("rainMode", "auto");
    expect(await writer.write()).toBe(true);

    const reader = new TokyoConfigManager();
    await reader.read();
    expect(reader.get().rainMode).toBe("auto");
  });

  it("prefers the dedicated config over stale legacy settings", async () => {
    const configPath = path.join(
      tempDir,
      "extensions",
      "pi-tokyo-night.json",
    );
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(configPath, JSON.stringify({ panel: false }));
    fs.writeFileSync(
      path.join(tempDir, "settings.json"),
      JSON.stringify({ "pi-tokyo-night": { panel: true } }),
    );

    const manager = new TokyoConfigManager();
    await manager.read();

    expect(manager.get()).toEqual({
      ...DEFAULT_CONFIG,
      rainMode: "manual",
      panel: false,
    });
  });

  it("loads partial status module visibility from the dedicated config", async () => {
    const configPath = path.join(
      tempDir,
      "extensions",
      "pi-tokyo-night.json",
    );
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(
      configPath,
      JSON.stringify({ statusModules: { model: false, cost: false } }),
    );

    const manager = new TokyoConfigManager();
    await manager.read();

    expect(manager.get().statusModules).toEqual({
      ...DEFAULT_CONFIG.statusModules,
      model: false,
      cost: false,
    });
  });

  it("does not replace a damaged dedicated config with stale legacy settings", async () => {
    const configPath = path.join(
      tempDir,
      "extensions",
      "pi-tokyo-night.json",
    );
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(configPath, "{not json");
    fs.writeFileSync(
      path.join(tempDir, "settings.json"),
      JSON.stringify({ "pi-tokyo-night": { panel: false } }),
    );
    const error = vi.spyOn(errors, "handleExtensionError").mockImplementation(() => {});

    const manager = new TokyoConfigManager();
    await manager.read();

    expect(manager.get()).toEqual(DEFAULT_CONFIG);
    expect(error).toHaveBeenCalled();
  });

  it("never modifies unrelated top-level settings", async () => {
    const settingsPath = path.join(tempDir, "settings.json");
    const settings = { theme: "custom", nested: { enabled: true } };
    fs.writeFileSync(settingsPath, JSON.stringify(settings));
    const manager = new TokyoConfigManager();
    manager.set("codexQuota", true);

    expect(await manager.write()).toBe(true);

    expect(JSON.parse(fs.readFileSync(settingsPath, "utf8"))).toEqual(settings);
    expect(
      JSON.parse(
        fs.readFileSync(
          path.join(tempDir, "extensions", "pi-tokyo-night.json"),
          "utf8",
        ),
      ),
    ).toEqual({ ...DEFAULT_CONFIG, codexQuota: true });
  });

  it("resets to defaults when legacy settings have no extension node", async () => {
    const settingsPath = path.join(tempDir, "settings.json");
    const manager = new TokyoConfigManager();
    manager.set("panel", false);
    fs.writeFileSync(settingsPath, JSON.stringify({ theme: "custom" }));

    await manager.read();

    expect(manager.get()).toEqual(DEFAULT_CONFIG);
    expect(
      fs.existsSync(
        path.join(tempDir, "extensions", "pi-tokyo-night.json"),
      ),
    ).toBe(false);
  });

  it("does not shadow unreadable legacy settings with a new dedicated file", async () => {
    const settingsPath = path.join(tempDir, "settings.json");
    fs.writeFileSync(settingsPath, "{not json");
    const sink = vi.fn();
    const manager = new TokyoConfigManager();
    await manager.read(sink);
    expect(manager.get()).toEqual(DEFAULT_CONFIG);
    manager.set("panel", false);
    expect(await manager.write(sink)).toBe(false);
    expect(await manager.validateForThemeSave(sink)).toBe(false);
    expect(manager.blockedFile).toBe("settings.json");
    expect(fs.readFileSync(settingsPath, "utf8")).toBe("{not json");
    expect(fs.readdirSync(tempDir)).toEqual(["settings.json"]);
    fs.writeFileSync(settingsPath, JSON.stringify({ "pi-tokyo-night": { rainRows: 9 } }));
    await manager.read(sink);
    expect(manager.get()).toMatchObject({ panel: true, rainRows: 9 });
    expect(manager.blockedFile).toBeUndefined();
    expect(fs.existsSync(path.join(tempDir, "extensions", "pi-tokyo-night.json"))).toBe(true);
  });

  it("retries a transient Windows rename failure", async () => {
    const manager = new TokyoConfigManager();
    manager.set("panel", false);
    const originalPlatform = process.platform;
    Object.defineProperty(process, "platform", {
      configurable: true,
      value: "win32",
    });

    try {
      const rename = vi.spyOn(fs.promises, "rename")
        .mockImplementationOnce(() => {
          const error = new Error("sharing violation") as NodeJS.ErrnoException;
          error.code = "EPERM";
          throw error;
        })
        .mockImplementationOnce(async (from, to) => {
          fs.copyFileSync(from, to);
          fs.unlinkSync(from);
        });

      expect(await manager.write()).toBe(true);
      expect(rename).toHaveBeenCalledTimes(2);
      expect(
        JSON.parse(
          fs.readFileSync(
            path.join(tempDir, "extensions", "pi-tokyo-night.json"),
            "utf8",
          ),
        ),
      ).toMatchObject({ panel: false });
    } finally {
      Object.defineProperty(process, "platform", {
        configurable: true,
        value: originalPlatform,
      });
    }
  });

  it("reports write failures through an injected sink without using console", async () => {
    const manager = new TokyoConfigManager();
    manager.set("panel", false);
    vi.spyOn(fs.promises, "rename").mockImplementation(() => {
      throw new Error("rename failed");
    });
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const sink = vi.fn();

    expect(await manager.write(sink)).toBe(false);
    expect(sink).toHaveBeenCalledOnce();
    expect(sink).toHaveBeenCalledWith(
      expect.objectContaining({ message: "rename failed" }),
      "writeTokyoConfig",
    );
    expect(consoleError).not.toHaveBeenCalled();
  });

  it("returns false and preserves the original file when atomic rename fails", async () => {
    const configPath = path.join(
      tempDir,
      "extensions",
      "pi-tokyo-night.json",
    );
    const original = { ...DEFAULT_CONFIG, panel: true };
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(configPath, JSON.stringify(original));
    const manager = new TokyoConfigManager();
    manager.set("panel", false);
    vi.spyOn(fs.promises, "rename").mockImplementation(() => {
      throw new Error("rename failed");
    });
    vi.spyOn(errors, "handleExtensionError").mockImplementation(() => {});

    expect(await manager.write()).toBe(false);
    expect(JSON.parse(fs.readFileSync(configPath, "utf8"))).toEqual(original);
  });
});
