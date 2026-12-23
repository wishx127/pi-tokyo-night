import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import nodeConsole, { log as importedLog, warn as importedWarn } from "node:console";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { inspect } from "node:util";
import * as PiTui from "@earendil-works/pi-tui";
import type { TUI } from "@earendil-works/pi-tui";
import {
  createTokyoNightErrorSink,
  flushErrorLogWrites,
  getTokyoNightLogPath,
  TOKYO_NIGHT_LOG_MAX_BYTES,
} from "./error-log";
import { TokyoConfigManager } from "./config";
import { handleExtensionError } from "./errors";
import { registerTokyoNightExtension } from "../extension";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

function makeTerminal() {
  const writes: string[] = [];
  return {
    writes,
    start: vi.fn(),
    stop: vi.fn(),
    drainInput: vi.fn(async () => {}),
    write: (data: string) => writes.push(data),
    columns: 80,
    rows: 20,
    kittyProtocolActive: false,
    moveBy: vi.fn(),
    hideCursor: vi.fn(),
    showCursor: vi.fn(),
    clearLine: vi.fn(),
    clearFromCursor: vi.fn(),
    clearScreen: vi.fn(),
    setTitle: vi.fn(),
    setProgress: vi.fn(),
  };
}

type RuntimeTuiConstructor = new (terminal: unknown, showHardwareCursor?: boolean) => TUI;

const tuiExports = PiTui as unknown as {
  TUI?: RuntimeTuiConstructor;
  TuiMainScreen?: RuntimeTuiConstructor;
};
const RuntimeTui = tuiExports.TuiMainScreen ?? tuiExports.TUI;

async function waitForTuiRender(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
}

describe("Tokyo Night error log", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("uses the agent directory directly for its log file", () => {
    expect(getTokyoNightLogPath("/home/test/.pi/agent")).toBe(
      path.join("/home/test/.pi/agent", "pi-tokyo-night.log"),
    );
  });

  it("writes injected errors directly to the Tokyo Night log without using console", async () => {
    const tempRoot = await mkdtemp(path.join(os.tmpdir(), "pi-tokyo-night-error-sink-"));
    const logPath = path.join(tempRoot, "agent", "pi-tokyo-night.log");
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const sink = createTokyoNightErrorSink({
      logFilePath: logPath,
      now: () => new Date("2026-04-01T12:34:56.000Z"),
    });

    try {
      sink(new Error("rename failed"), "migrateLegacyTokyoConfig");
      await flushErrorLogWrites();

      const content = await readFile(logPath, "utf8");
      expect(content).toContain(
        "[2026-04-01T12:34:56.000Z] ERROR [pi-tokyo-night] migrateLegacyTokyoConfig: Error: rename failed",
      );
      expect(consoleError).not.toHaveBeenCalled();
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("creates the log directory and preserves asynchronous write order", async () => {
    const tempRoot = await mkdtemp(path.join(os.tmpdir(), "pi-tokyo-night-"));
    const logPath = path.join(tempRoot, "agent", "pi-tokyo-night.log");
    const sink = createTokyoNightErrorSink({
      logFilePath: logPath,
      now: () => new Date("2026-04-01T12:34:56.000Z"),
    });

    try {
      sink("first", "test");
      sink("second", "test");
      sink("third", "test");
      await flushErrorLogWrites();

      const content = await readFile(logPath, "utf8");
      expect(content).toBe(
        ["first", "second", "third"]
          .map((message) => `[2026-04-01T12:34:56.000Z] ERROR [pi-tokyo-night] test: ${message}\n`)
          .join(""),
      );
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("batches an error burst while preserving every entry in order", async () => {
    const tempRoot = await mkdtemp(path.join(os.tmpdir(), "pi-tokyo-night-batch-"));
    const logPath = path.join(tempRoot, "agent", "pi-tokyo-night.log");
    const sink = createTokyoNightErrorSink({ logFilePath: logPath });
    const append = vi.spyOn(fs.promises, "appendFile");
    const inspect = vi.spyOn(fs.promises, "stat");

    try {
      for (let index = 0; index < 1_000; index++) sink(`burst-${index}`, "test");
      await flushErrorLogWrites();

      const content = await readFile(logPath, "utf8");
      expect(content.match(/test: burst-\d+/g)).toEqual(
        Array.from({ length: 1_000 }, (_, index) => `test: burst-${index}`),
      );
      expect(append.mock.calls.length).toBeLessThanOrEqual(3);
      expect(inspect.mock.calls.length).toBeLessThanOrEqual(3);
    } finally {
      append.mockRestore();
      inspect.mockRestore();
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("flushes its call-time records without waiting for later writes", async () => {
    const tempRoot = await mkdtemp(path.join(os.tmpdir(), "pi-tokyo-night-flush-"));
    const logPath = path.join(tempRoot, "pi-tokyo-night.log");
    const sink = createTokyoNightErrorSink({ logFilePath: logPath });
    const firstStarted = deferred();
    const releaseFirst = deferred();
    const laterStarted = deferred();
    const releaseLater = deferred();
    const originalAppend = fs.promises.appendFile;
    const append = vi.spyOn(fs.promises, "appendFile").mockImplementation(async (...args) => {
      if (args[0] === logPath && String(args[1]).includes("before-flush")) {
        firstStarted.resolve();
        await releaseFirst.promise;
      } else if (args[0] === logPath) {
        laterStarted.resolve();
        await releaseLater.promise;
      }
      return Reflect.apply(originalAppend, fs.promises, args);
    });

    try {
      sink("before-flush", "test");
      await firstStarted.promise;
      const earlyFlush = flushErrorLogWrites();
      sink("after-flush", "test");
      releaseFirst.resolve();
      await laterStarted.promise;

      expect(await Promise.race([
        earlyFlush.then(() => true),
        new Promise<boolean>((resolve) => setImmediate(() => resolve(false))),
      ])).toBe(true);
      expect(await readFile(logPath, "utf8")).toContain("before-flush");
      releaseLater.resolve();
      await flushErrorLogWrites();
      expect(await readFile(logPath, "utf8")).toContain("after-flush");
    } finally {
      releaseFirst.resolve();
      releaseLater.resolve();
      await flushErrorLogWrites();
      append.mockRestore();
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("keeps later records outside a flush barrier before the scheduled batch starts", async () => {
    const tempRoot = await mkdtemp(path.join(os.tmpdir(), "pi-tokyo-night-scheduled-flush-"));
    const logPath = path.join(tempRoot, "pi-tokyo-night.log");
    const sink = createTokyoNightErrorSink({ logFilePath: logPath });
    const releaseLater = deferred();
    let laterStarted = false;
    const originalAppend = fs.promises.appendFile;
    const append = vi.spyOn(fs.promises, "appendFile").mockImplementation(async (...args) => {
      if (args[0] === logPath && String(args[1]).includes("after-scheduled-flush")) {
        laterStarted = true;
        await releaseLater.promise;
      }
      return Reflect.apply(originalAppend, fs.promises, args);
    });

    try {
      sink("before-scheduled-flush", "test");
      const earlyFlush = flushErrorLogWrites();
      sink("after-scheduled-flush", "test");
      await vi.waitFor(() => expect(laterStarted).toBe(true));
      expect(await Promise.race([
        earlyFlush.then(() => true),
        new Promise<boolean>((resolve) => setImmediate(() => resolve(false))),
      ])).toBe(true);
      expect(await readFile(logPath, "utf8")).toContain("before-scheduled-flush");
      releaseLater.resolve();
      await flushErrorLogWrites();
    } finally {
      releaseLater.resolve();
      await flushErrorLogWrites();
      append.mockRestore();
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("shares the writer with an error sink loaded by a replacement module", async () => {
    const tempRoot = await mkdtemp(path.join(os.tmpdir(), "pi-tokyo-night-reload-log-"));
    const logPath = path.join(tempRoot, "pi-tokyo-night.log");
    const sink = createTokyoNightErrorSink({ logFilePath: logPath });
    const started = deferred();
    const release = deferred();
    const originalAppend = fs.promises.appendFile;
    const originalMkdir = fs.promises.mkdir;
    const originalStat = fs.promises.stat;
    await writeFile(logPath, "", "utf8");
    const metadata = await stat(logPath);
    const prepare = vi.spyOn(fs.promises, "mkdir").mockImplementation(async (...args) => {
      if (args[0] === tempRoot) return undefined;
      return Reflect.apply(originalMkdir, fs.promises, args);
    });
    const inspect = vi.spyOn(fs.promises, "stat").mockImplementation(async (...args) => {
      if (args[0] === logPath) return metadata;
      return Reflect.apply(originalStat, fs.promises, args);
    });
    const append = vi.spyOn(fs.promises, "appendFile").mockImplementation(async (...args) => {
      if (args[0] === logPath && String(args[1]).includes("old-module")) {
        started.resolve();
        await release.promise;
      }
      return Reflect.apply(originalAppend, fs.promises, args);
    });

    try {
      sink("old-module", "test");
      await started.promise;
      vi.resetModules();
      const replacement = await import("./error-log");
      const replacementSink = replacement.createTokyoNightErrorSink({ logFilePath: logPath });
      replacementSink("replacement-module", "reload");
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(append).toHaveBeenCalledTimes(1);

      release.resolve();
      await replacement.flushErrorLogWrites();
      const content = await readFile(logPath, "utf8");
      expect(content).toContain("old-module");
      expect(content).toContain("replacement-module");
      expect(content.indexOf("old-module")).toBeLessThan(content.indexOf("replacement-module"));
    } finally {
      release.resolve();
      await flushErrorLogWrites();
      append.mockRestore();
      inspect.mockRestore();
      prepare.mockRestore();
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("drops the oldest pending entries at the count limit and reports the exact total", async () => {
    const tempRoot = await mkdtemp(path.join(os.tmpdir(), "pi-tokyo-night-count-"));
    const logPath = path.join(tempRoot, "pi-tokyo-night.log");
    const sink = createTokyoNightErrorSink({ logFilePath: logPath });

    try {
      for (let index = 0; index < 3_000; index++) sink(`bounded-${index}`, "test");
      await flushErrorLogWrites();

      const content = await readFile(logPath, "utf8");
      expect(content.includes("dropped 952 oldest pending log entries due to queue limit")).toBe(true);
      expect(content.match(/test: bounded-\d+/g)).toEqual(
        Array.from({ length: 2_048 }, (_, index) => `test: bounded-${index + 952}`),
      );
      sink("after-overload", "test");
      await flushErrorLogWrites();
      expect(await readFile(logPath, "utf8")).toContain("after-overload");
    } finally {
      await flushErrorLogWrites();
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("bounds pending bytes during an in-flight write and keeps the newest large entries", async () => {
    const tempRoot = await mkdtemp(path.join(os.tmpdir(), "pi-tokyo-night-pending-bytes-"));
    const logPath = path.join(tempRoot, "pi-tokyo-night.log");
    const sink = createTokyoNightErrorSink({ logFilePath: logPath });
    const started = deferred();
    const release = deferred();
    const originalAppend = fs.promises.appendFile;
    const append = vi.spyOn(fs.promises, "appendFile").mockImplementation(async (...args) => {
      if (args[0] === logPath && String(args[1]).includes("in-flight-entry")) {
        started.resolve();
        await release.promise;
      }
      return Reflect.apply(originalAppend, fs.promises, args);
    });

    try {
      sink("a".repeat(512 * 1024), "in-flight-entry");
      await started.promise;
      for (const name of ["queued-oldest", "queued-middle", "queued-newest"]) {
        sink("雨".repeat(130 * 1024), name);
      }
      expect(append).toHaveBeenCalledTimes(1);
      release.resolve();
      await flushErrorLogWrites();

      const content = await readFile(logPath, "utf8");
      expect(content.includes("dropped 1 oldest pending log entries due to queue limit")).toBe(true);
      expect(content.includes("queued-oldest")).toBe(false);
      expect(content.includes("queued-middle")).toBe(true);
      expect(content.includes("queued-newest")).toBe(true);
      expect(content.includes("�")).toBe(false);
      expect((await stat(logPath)).size).toBeLessThanOrEqual(TOKYO_NIGHT_LOG_MAX_BYTES);
    } finally {
      release.resolve();
      await flushErrorLogWrites();
      append.mockRestore();
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("preserves new drop counts during a notice write and flushes dropped call-time records", async () => {
    const tempRoot = await mkdtemp(path.join(os.tmpdir(), "pi-tokyo-night-drop-flush-"));
    const logPath = path.join(tempRoot, "pi-tokyo-night.log");
    const sink = createTokyoNightErrorSink({ logFilePath: logPath });
    const releaseFirstNotice = deferred();
    const releaseSecondNotice = deferred();
    const releaseLaterEntries = deferred();
    let noticeWrites = 0;
    let laterEntriesStarted = false;
    const originalAppend = fs.promises.appendFile;
    const append = vi.spyOn(fs.promises, "appendFile").mockImplementation(async (...args) => {
      if (args[0] === logPath && String(args[1]).includes("due to queue limit")) {
        noticeWrites++;
        await (noticeWrites === 1 ? releaseFirstNotice.promise : releaseSecondNotice.promise);
      } else if (args[0] === logPath && String(args[1]).includes("new-burst-")) {
        laterEntriesStarted = true;
        await releaseLaterEntries.promise;
      }
      return Reflect.apply(originalAppend, fs.promises, args);
    });

    try {
      for (let index = 0; index < 3_000; index++) sink(`old-burst-${index}`, "test");
      await vi.waitFor(() => expect(noticeWrites).toBe(1));
      const earlyFlush = flushErrorLogWrites();
      for (let index = 0; index < 3_000; index++) sink(`new-burst-${index}`, "test");
      releaseFirstNotice.resolve();
      await vi.waitFor(() => expect(noticeWrites).toBe(2));

      expect(await Promise.race([
        earlyFlush.then(() => true),
        new Promise<boolean>((resolve) => setImmediate(() => resolve(false))),
      ])).toBe(false);
      releaseSecondNotice.resolve();
      await vi.waitFor(() => expect(laterEntriesStarted).toBe(true));
      expect(await Promise.race([
        earlyFlush.then(() => true),
        new Promise<boolean>((resolve) => setImmediate(() => resolve(false))),
      ])).toBe(true);

      releaseLaterEntries.resolve();
      await flushErrorLogWrites();
      const content = await readFile(logPath, "utf8");
      expect(content.match(/dropped \d+ oldest pending log entries/g)).toEqual([
        "dropped 952 oldest pending log entries",
        "dropped 3000 oldest pending log entries",
      ]);
      expect(content).not.toContain("old-burst-");
      expect(content.match(/test: new-burst-\d+/g)).toHaveLength(2_048);
    } finally {
      releaseFirstNotice.resolve();
      releaseSecondNotice.resolve();
      releaseLaterEntries.resolve();
      await flushErrorLogWrites();
      append.mockRestore();
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("counts in-flight records against the entry limit", async () => {
    const tempRoot = await mkdtemp(path.join(os.tmpdir(), "pi-tokyo-night-active-count-"));
    const logPath = path.join(tempRoot, "pi-tokyo-night.log");
    const sink = createTokyoNightErrorSink({ logFilePath: logPath });
    const started = deferred();
    const release = deferred();
    const originalAppend = fs.promises.appendFile;
    const append = vi.spyOn(fs.promises, "appendFile").mockImplementation(async (...args) => {
      if (args[0] === logPath && String(args[1]).includes("active-record")) {
        started.resolve();
        await release.promise;
      }
      return Reflect.apply(originalAppend, fs.promises, args);
    });

    try {
      sink("active-record", "test");
      await started.promise;
      for (let index = 0; index < 3_000; index++) sink(`waiting-${index}`, "test");
      release.resolve();
      await flushErrorLogWrites();

      const content = await readFile(logPath, "utf8");
      expect(content.includes("dropped 953 oldest pending log entries due to queue limit")).toBe(true);
      expect(content).toContain("active-record");
      expect(content.match(/test: waiting-\d+/g)).toEqual(
        Array.from({ length: 2_047 }, (_, index) => `test: waiting-${index + 953}`),
      );
    } finally {
      release.resolve();
      await flushErrorLogWrites();
      append.mockRestore();
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("bounds an oversized entry before its write and preserves subsequent batched entries", async () => {
    const tempRoot = await mkdtemp(path.join(os.tmpdir(), "pi-tokyo-night-active-utf8-"));
    const logPath = path.join(tempRoot, "pi-tokyo-night.log");
    const sink = createTokyoNightErrorSink({ logFilePath: logPath });
    const release = deferred();
    let activeBytes = 0;
    const originalAppend = fs.promises.appendFile;
    const append = vi.spyOn(fs.promises, "appendFile").mockImplementation(async (...args) => {
      if (args[0] === logPath && String(args[1]).includes("oversized-active")) {
        activeBytes = Buffer.byteLength(String(args[1]), "utf8");
        await release.promise;
      }
      return Reflect.apply(originalAppend, fs.promises, args);
    });

    try {
      sink("雨".repeat(400 * 1024), "oversized-active");
      await vi.waitFor(() => expect(activeBytes).toBeGreaterThan(0));
      expect(activeBytes).toBeLessThanOrEqual(TOKYO_NIGHT_LOG_MAX_BYTES);
      for (let index = 0; index < 5; index++) sink(`after-large-${index}`, "test");
      release.resolve();
      await flushErrorLogWrites();

      const content = await readFile(logPath, "utf8");
      expect(content.match(/test: after-large-\d+/g)).toEqual(
        Array.from({ length: 5 }, (_, index) => `test: after-large-${index}`),
      );
      expect(content.includes("log entry truncated")).toBe(true);
      expect(content.includes("�")).toBe(false);
      expect(content.includes("due to queue limit")).toBe(false);
      expect((await stat(logPath)).size).toBeLessThanOrEqual(TOKYO_NIGHT_LOG_MAX_BYTES);
    } finally {
      release.resolve();
      await flushErrorLogWrites();
      append.mockRestore();
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("disables a failed file and keeps other error sinks ordered", async () => {
    const tempRoot = await mkdtemp(path.join(os.tmpdir(), "pi-tokyo-night-failed-queue-"));
    const failedPath = path.join(tempRoot, "failed.log");
    const healthyPath = path.join(tempRoot, "healthy.log");
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const failed = createTokyoNightErrorSink({ logFilePath: failedPath });
    const healthy = createTokyoNightErrorSink({ logFilePath: healthyPath });
    const originalAppend = fs.promises.appendFile;
    const append = vi.spyOn(fs.promises, "appendFile").mockImplementation(async (...args) => {
      if (args[0] === failedPath) throw new Error("disk unavailable");
      return Reflect.apply(originalAppend, fs.promises, args);
    });

    try {
      for (let index = 0; index < 5; index++) failed(`failed-${index}`, "queued");
      healthy("healthy-first", "direct");
      for (let index = 5; index < 10; index++) failed(`failed-${index}`, "queued");
      healthy("healthy-middle", "direct");
      healthy("healthy-last", "direct");
      await flushErrorLogWrites();
      failed("after-disable", "queued");
      await flushErrorLogWrites();

      const content = await readFile(healthyPath, "utf8");
      expect(content.match(/healthy-(first|middle|last)/g)).toEqual([
        "healthy-first", "healthy-middle", "healthy-last",
      ]);
      expect(append.mock.calls.filter((args) => args[0] === failedPath)).toHaveLength(1);
      expect(consoleError).not.toHaveBeenCalled();
    } finally {
      await flushErrorLogWrites();
      append.mockRestore();
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("shares the retry deadline across reloads and starts a new cooldown after a failed retry", async () => {
    const tempRoot = await mkdtemp(path.join(os.tmpdir(), "pi-tokyo-night-log-retry-"));
    const logFilePath = path.join(tempRoot, "retry.log");
    const sink = createTokyoNightErrorSink({ logFilePath });
    const start = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(start);
    const busy = Object.assign(new Error("busy"), { code: "EBUSY" });
    const append = vi.spyOn(fs.promises, "appendFile")
      .mockRejectedValueOnce(busy)
      .mockRejectedValueOnce(busy);
    try {
      sink("failed", "original");
      await flushErrorLogWrites();
      vi.resetModules();
      const replacement = await import("./error-log");
      const reloaded = replacement.createTokyoNightErrorSink({ logFilePath });

      clock.mockReturnValue(start + 59_999);
      reloaded("skipped", "reload");
      await replacement.flushErrorLogWrites();
      expect(append).toHaveBeenCalledTimes(1);

      clock.mockReturnValue(start + 60_000);
      reloaded("retry-failed", "reload");
      await flushErrorLogWrites();
      expect(append).toHaveBeenCalledTimes(2);

      clock.mockReturnValue(start + 119_999);
      sink("skipped-again", "original");
      await flushErrorLogWrites();
      expect(append).toHaveBeenCalledTimes(2);

      clock.mockReturnValue(start + 120_000);
      sink("recovered-first", "original");
      reloaded("recovered-second", "reload");
      await replacement.flushErrorLogWrites();
      const content = await readFile(logFilePath, "utf8");
      expect(content).not.toMatch(/failed|skipped/);
      expect(content.match(/recovered-\w+/g)).toEqual(["recovered-first", "recovered-second"]);
    } finally {
      await flushErrorLogWrites();
      append.mockRestore();
      clock.mockRestore();
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("rechecks the directory when a pre-cooldown writer disabled a file before /reload", async () => {
    const tempRoot = await mkdtemp(path.join(os.tmpdir(), "pi-tokyo-night-log-upgrade-"));
    const directory = path.join(tempRoot, "logs");
    const logFilePath = path.join(directory, "retry.log");
    try {
      createTokyoNightErrorSink({ logFilePath })("initial", "test");
      await flushErrorLogWrites();
      await rm(directory, { recursive: true });
      // The previous writer kept the prepared directory and only marked the file disabled.
      const writer = Reflect.get(globalThis, Symbol.for("pi-tokyo-night.console-log-writer"));
      writer.disabledFiles.add(logFilePath);
      vi.resetModules();
      const reloaded = await import("./error-log");
      reloaded.createTokyoNightErrorSink({ logFilePath })("recovered", "test");
      await reloaded.flushErrorLogWrites();
      expect(await readFile(logFilePath, "utf8")).toContain("test: recovered");
    } finally {
      await flushErrorLogWrites();
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("prepares a deleted log directory again on the first new entry after cooldown", async () => {
    const tempRoot = await mkdtemp(path.join(os.tmpdir(), "pi-tokyo-night-log-dir-retry-"));
    const directory = path.join(tempRoot, "logs");
    const logFilePath = path.join(directory, "retry.log");
    const sink = createTokyoNightErrorSink({ logFilePath });
    const start = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(start);
    try {
      sink("initial", "test");
      await flushErrorLogWrites();
      await rm(directory, { recursive: true });
      sink("missing", "test");
      await flushErrorLogWrites();
      clock.mockReturnValue(start + 60_000);
      await flushErrorLogWrites();
      expect(fs.existsSync(directory)).toBe(false);
      sink("recovered", "test");
      await flushErrorLogWrites();
      expect(await readFile(logFilePath, "utf8")).toContain("test: recovered");
    } finally {
      await flushErrorLogWrites();
      clock.mockRestore();
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("bounds notices across many log files while reporting every discarded entry", async () => {
    const tempRoot = await mkdtemp(path.join(os.tmpdir(), "pi-tokyo-night-many-log-files-"));
    const append = vi.spyOn(fs.promises, "appendFile");
    try {
      for (let index = 0; index < 3_000; index++) {
        const sink = createTokyoNightErrorSink({ logFilePath: path.join(tempRoot, `${index}.log`) });
        sink(`many-files-${index}`, "bounded");
      }
      await flushErrorLogWrites();

      const notices = append.mock.calls
        .map((args) => String(args[1]))
        .filter((content) => content.includes("due to queue limit"));
      expect(notices).toHaveLength(128);
      expect(notices.reduce((total, content) =>
        total + Number(/dropped (\d+) oldest pending log entries/.exec(content)?.[1] ?? 0), 0,
      )).toBe(952);
      expect(notices.filter((content) => content.includes("across log files"))).toHaveLength(1);
      expect(notices.find((content) => content.includes("across log files")))
        .toContain("dropped 825 oldest pending log entries across log files (824 from other log files)");
      expect(notices.filter((content) => !content.includes("across log files"))
        .every((content) => content.includes("dropped 1 oldest pending log entries"))).toBe(true);
      expect(append.mock.calls.filter((args) => String(args[1]).includes("ERROR"))).toHaveLength(2_048);
    } finally {
      await flushErrorLogWrites();
      append.mockRestore();
      await rm(tempRoot, { recursive: true, force: true });
    }
  }, 20_000);

  it.each(["in-flight", "queued"] as const)(
    "preserves cross-file drop counts when the failed anchor owns the %s notice",
    async (noticeLocation) => {
      const tempRoot = await mkdtemp(path.join(os.tmpdir(), "pi-tokyo-night-drop-anchor-"));
      const heldPath = path.join(tempRoot, "held.log");
      const failedPath = path.join(tempRoot, "0.log");
      const heldStarted = deferred();
      const releaseHeld = deferred();
      const noticeStarted = deferred();
      const releaseNotice = deferred();
      const outputs: string[] = [];
      const inspect = vi.spyOn(fs.promises, "stat").mockResolvedValue({ size: 0 } as fs.Stats);
      const append = vi.spyOn(fs.promises, "appendFile").mockImplementation(async (...args) => {
        const content = String(args[1]);
        if (args[0] === heldPath) {
          heldStarted.resolve();
          await releaseHeld.promise;
        }
        if (args[0] === failedPath && content.includes("due to queue limit")) {
          noticeStarted.resolve();
          await releaseNotice.promise;
          throw Object.assign(new Error("anchor unavailable"), { code: "EIO" });
        }
        outputs.push(content);
      });
      try {
        if (noticeLocation === "in-flight") {
          createTokyoNightErrorSink({ logFilePath: heldPath })("held", "bounded");
          await heldStarted.promise;
          for (let index = 0; index < 5_000; index++) {
            createTokyoNightErrorSink({ logFilePath: path.join(tempRoot, `${index}.log`) })("tiny", "bounded");
          }
          releaseHeld.resolve();
          await noticeStarted.promise;
        } else {
          const failed = createTokyoNightErrorSink({ logFilePath: failedPath });
          for (let index = 0; index < 3_000; index++) failed("old", "bounded");
          await noticeStarted.promise;
          for (let index = 1; index <= 5_000; index++) {
            createTokyoNightErrorSink({ logFilePath: path.join(tempRoot, `${index}.log`) })("tiny", "bounded");
          }
        }
        releaseNotice.resolve();
        await flushErrorLogWrites();

        const notices = outputs.filter((content) => content.includes("due to queue limit"));
        const reportedDrops = notices.reduce((total, content) =>
          total + Number(/dropped (\d+) oldest pending log entries/.exec(content)?.[1] ?? 0), 0,
        );
        expect(reportedDrops).toBe(2_952);
        expect(notices.length).toBeLessThanOrEqual(128);
        expect(append.mock.calls.filter((args) => args[0] === failedPath)).toHaveLength(1);
      } finally {
        releaseHeld.resolve();
        releaseNotice.resolve();
        await flushErrorLogWrites();
        append.mockRestore();
        inspect.mockRestore();
        await rm(tempRoot, { recursive: true, force: true });
      }
    },
  );

  it("moves cross-file drops to a pending healthy file while preserving an earlier flush boundary", async () => {
    const tempRoot = await mkdtemp(path.join(os.tmpdir(), "pi-tokyo-night-drop-recipient-"));
    const heldPath = path.join(tempRoot, "held.log");
    const failedPaths = new Set(Array.from({ length: 128 }, (_, index) => path.join(tempRoot, `${index}.log`)));
    const heldStarted = deferred();
    const releaseHeld = deferred();
    const noticeStarted = deferred();
    const releaseNotice = deferred();
    const laterStarted = deferred();
    const releaseLater = deferred();
    const outputs: string[] = [];
    const inspect = vi.spyOn(fs.promises, "stat").mockResolvedValue({ size: 0 } as fs.Stats);
    const append = vi.spyOn(fs.promises, "appendFile").mockImplementation(async (...args) => {
      const filePath = String(args[0]);
      const content = String(args[1]);
      if (filePath === heldPath) {
        heldStarted.resolve();
        await releaseHeld.promise;
      } else if (failedPaths.has(filePath)) {
        throw Object.assign(new Error("anchor unavailable"), { code: "EIO" });
      } else if (content.includes("due to queue limit")) {
        noticeStarted.resolve();
        await releaseNotice.promise;
      } else if (content.includes("newer-entry")) {
        laterStarted.resolve();
        await releaseLater.promise;
      }
      outputs.push(content);
    });
    try {
      createTokyoNightErrorSink({ logFilePath: heldPath })("held", "bounded");
      await heldStarted.promise;
      for (const filePath of failedPaths) createTokyoNightErrorSink({ logFilePath: filePath })("old", "bounded");
      const earlyFlush = flushErrorLogWrites();
      for (let index = 128; index < 5_128; index++) {
        createTokyoNightErrorSink({ logFilePath: path.join(tempRoot, `${index}.log`) })("newer-entry", "bounded");
      }
      releaseHeld.resolve();
      await noticeStarted.promise;

      expect(await Promise.race([
        earlyFlush.then(() => true),
        new Promise<boolean>((resolve) => setImmediate(() => resolve(false))),
      ])).toBe(false);
      releaseNotice.resolve();
      await laterStarted.promise;
      expect(await Promise.race([
        earlyFlush.then(() => true),
        new Promise<boolean>((resolve) => setImmediate(() => resolve(false))),
      ])).toBe(true);
      releaseLater.resolve();
      await flushErrorLogWrites();

      const notices = outputs.filter((content) => content.includes("due to queue limit"));
      expect(notices).toHaveLength(1);
      expect(notices[0]).toContain("dropped 2953 oldest pending log entries across log files (2953 from other log files)");
      expect(append.mock.calls.filter((args) => failedPaths.has(String(args[0])))).toHaveLength(128);
    } finally {
      releaseHeld.resolve();
      releaseNotice.resolve();
      releaseLater.resolve();
      await flushErrorLogWrites();
      append.mockRestore();
      inspect.mockRestore();
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("retries a failed file after enough newer failed paths replace its metadata", async () => {
    const tempRoot = await mkdtemp(path.join(os.tmpdir(), "pi-tokyo-night-failed-paths-"));
    const firstPath = path.join(tempRoot, "first.log");
    let firstAttempts = 0;
    const originalAppend = fs.promises.appendFile;
    const append = vi.spyOn(fs.promises, "appendFile").mockImplementation(async (...args) => {
      if (args[0] !== firstPath || ++firstAttempts === 1) throw new Error("temporary failure");
      return Reflect.apply(originalAppend, fs.promises, args);
    });
    try {
      const first = createTokyoNightErrorSink({ logFilePath: firstPath });
      first("initial-failure", "bounded");
      await flushErrorLogWrites();
      for (let index = 0; index < 128; index++) {
        const sink = createTokyoNightErrorSink({ logFilePath: path.join(tempRoot, `${index}.log`) });
        sink("newer-failure", "bounded");
      }
      await flushErrorLogWrites();
      first("retry-after-eviction", "bounded");
      await flushErrorLogWrites();

      expect(firstAttempts).toBe(2);
      expect(await readFile(firstPath, "utf8")).toContain("retry-after-eviction");
      const recentPath = path.join(tempRoot, "127.log");
      createTokyoNightErrorSink({ logFilePath: recentPath })("still-disabled", "bounded");
      await flushErrorLogWrites();
      expect(append.mock.calls.filter((args) => args[0] === recentPath)).toHaveLength(1);
    } finally {
      await flushErrorLogWrites();
      append.mockRestore();
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("recreates an old log directory after its prepared metadata is replaced", async () => {
    const tempRoot = await mkdtemp(path.join(os.tmpdir(), "pi-tokyo-night-log-directories-"));
    const firstDirectory = path.join(tempRoot, "0");
    const firstPath = path.join(firstDirectory, "log.txt");
    const prepare = vi.spyOn(fs.promises, "mkdir");
    try {
      for (let index = 0; index < 130; index++) {
        const sink = createTokyoNightErrorSink({ logFilePath: path.join(tempRoot, `${index}`, "log.txt") });
        sink("directory-entry", "bounded");
      }
      await flushErrorLogWrites();
      await rm(firstDirectory, { recursive: true, force: true });
      createTokyoNightErrorSink({ logFilePath: firstPath })("recreated-directory", "bounded");
      await flushErrorLogWrites();

      expect(prepare.mock.calls.filter((args) => args[0] === firstDirectory)).toHaveLength(2);
      expect(await readFile(firstPath, "utf8")).toContain("recreated-directory");
    } finally {
      await flushErrorLogWrites();
      prepare.mockRestore();
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("caps the log at 1 MiB and retains recent entries after discarding the oldest half", async () => {
    const tempRoot = await mkdtemp(path.join(os.tmpdir(), "pi-tokyo-night-cap-"));
    const logPath = path.join(tempRoot, "agent", "pi-tokyo-night.log");
    const sink = createTokyoNightErrorSink({ logFilePath: logPath });
    const payload = "x".repeat(300 * 1024);

    try {
      sink(payload, "oldest-entry");
      sink(payload, "second-entry");
      await flushErrorLogWrites();
      sink(payload, "third-entry");
      sink(payload, "newest-entry");
      await flushErrorLogWrites();

      const fileStats = await stat(logPath);
      const content = await readFile(logPath, "utf8");
      expect(fileStats.size).toBeLessThanOrEqual(TOKYO_NIGHT_LOG_MAX_BYTES);
      expect(content).not.toContain("oldest-entry");
      expect(content).toContain("newest-entry");
      expect(content).toContain("discarded oldest log entries");
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("truncates one oversized UTF-8 entry without exceeding the cap", async () => {
    const tempRoot = await mkdtemp(path.join(os.tmpdir(), "pi-tokyo-night-utf8-"));
    const logPath = path.join(tempRoot, "agent", "pi-tokyo-night.log");
    const sink = createTokyoNightErrorSink({ logFilePath: logPath });

    try {
      sink("雨".repeat(400 * 1024), "oversized-entry");
      await flushErrorLogWrites();

      const content = await readFile(logPath, "utf8");
      expect((await stat(logPath)).size).toBeLessThanOrEqual(TOKYO_NIGHT_LOG_MAX_BYTES);
      expect(content).toContain("oversized-entry");
      expect(content).toContain("log entry truncated");
      expect(content).not.toContain("�");
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("keeps a complete recent line when the retained tail starts at its boundary", async () => {
    const tempRoot = await mkdtemp(path.join(os.tmpdir(), "pi-tokyo-night-boundary-"));
    const logPath = path.join(tempRoot, "agent", "pi-tokyo-night.log");
    const retainedBytes = TOKYO_NIGHT_LOG_MAX_BYTES / 2;
    const recentHeader = "recent-boundary-entry\n";
    const retained = `${recentHeader}${"r".repeat(retainedBytes - recentHeader.length - 1)}\n`;
    const discarded = `${"d".repeat(TOKYO_NIGHT_LOG_MAX_BYTES - retainedBytes - 1)}\n`;
    await mkdir(path.dirname(logPath), { recursive: true });
    await writeFile(logPath, `${discarded}${retained}`, "utf8");
    const sink = createTokyoNightErrorSink({ logFilePath: logPath });

    try {
      sink("new-entry", "test");
      await flushErrorLogWrites();

      const content = await readFile(logPath, "utf8");
      expect(content).toContain("recent-boundary-entry");
      expect(content).toContain("new-entry");
      expect((await stat(logPath)).size).toBeLessThanOrEqual(TOKYO_NIGHT_LOG_MAX_BYTES);
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("keeps Tokyo Night errors off the real TUI during redraws", async () => {
    const terminal = makeTerminal();
    const rawError = vi.spyOn(console, "error").mockImplementation((...args) => {
      terminal.write(args.map(String).join(" "));
    });
    const appendLine = vi.fn();
    const sink = createTokyoNightErrorSink({ appendLine });
    if (!RuntimeTui) throw new Error("Pi TUI runtime constructor is unavailable");
    const tui = new RuntimeTui(terminal, false);
    const component = {
      render: vi.fn(() => ["rain", "input"]),
      invalidate: vi.fn(),
    };
    tui.addChild(component);

    try {
      tui.start();
      await waitForTuiRender();
      const redrawsBeforeError = tui.fullRedraws;

      sink("synthetic TUI failure", "render");
      tui.requestRender(true);
      await waitForTuiRender();

      expect(appendLine).toHaveBeenCalledOnce();
      expect(rawError).not.toHaveBeenCalled();
      expect(terminal.writes.join("\n")).not.toContain("synthetic TUI failure");
      expect(component.render).toHaveBeenCalled();
      expect(tui.fullRedraws).toBeGreaterThan(redrawsBeforeError);
    } finally {
      tui.stop();
    }
  });

  it("keeps the error message if a custom inspector throws", () => {
    const appendLine = vi.fn();
    const sink = createTokyoNightErrorSink({ appendLine });
    const failure = Object.assign(new Error("failed to render"), {
      [inspect.custom]() { throw new Error("cannot inspect"); },
    });
    sink(failure, "render");
    expect(appendLine).toHaveBeenCalledWith(
      expect.any(String), expect.stringContaining("render: Error: failed to render"),
    );
  });

  it("does not write a failed log sink back to the terminal", () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const sink = createTokyoNightErrorSink({
      appendLine: () => {
        throw new Error("disk full");
      },
    });

    sink("must stay off the TUI", "render");
    expect(consoleError).not.toHaveBeenCalled();
  });
});

type SessionMode = "tui" | "rpc" | "json" | "print";

function makeIntegrationFixture(mode: SessionMode) {
  const handlers = new Map<string, Array<(...args: any[]) => unknown>>();
  const ui = {
    setWidget: vi.fn(),
    setEditorComponent: vi.fn(),
    getEditorComponent: vi.fn(() => undefined),
    setFooter: vi.fn(),
    setWorkingVisible: vi.fn(),
    setWorkingMessage: vi.fn(),
    notify: vi.fn(),
    select: vi.fn(),
    confirm: vi.fn(),
    input: vi.fn(),
    onTerminalInput: vi.fn(() => () => {}),
    setStatus: vi.fn(),
    setWorkingIndicator: vi.fn(),
    setHiddenThinkingLabel: vi.fn(),
  } as any;
  const ctx = {
    ui,
    mode,
    hasUI: mode === "tui" || mode === "rpc",
    cwd: "/workspace/project",
    model: undefined,
    modelRegistry: {
      getApiKeyForProvider: vi.fn(async () => undefined),
    },
    sessionManager: {
      getBranch: () => [],
      getLeafId: () => "leaf-1",
      getSessionId: () => `session-${mode}`,
      getSessionFile: () => `/sessions/session-${mode}.jsonl`,
    },
    getContextUsage: () => undefined,
  } as any;
  const pi = {
    on(event: string, handler: (...args: any[]) => unknown) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
    },
    registerCommand: vi.fn(),
    getThinkingLevel: () => "high",
    exec: vi.fn(async () => ({ code: 0, stdout: "", stderr: "" })),
  } as any;

  const errorSink = vi.fn();
  registerTokyoNightExtension(pi, { errorSink });

  return {
    ctx,
    errorSink,
    async emit(event: string, ...args: any[]) {
      for (const handler of handlers.get(event) ?? []) {
        await handler(...args);
      }
    },
  };
}

describe("Tokyo Night session logging", () => {
  const methods = ["log", "info", "debug", "trace", "warn", "error", "dir", "dirxml"] as const;
  let agentDir: string;

  beforeEach(async () => {
    agentDir = await mkdtemp(path.join(os.tmpdir(), "tokyo-night-session-log-"));
    vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
    vi.spyOn(TokyoConfigManager.prototype, "read").mockImplementation(async () => {});
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await rm(agentDir, { recursive: true, force: true });
  });

  it("keeps Console output off the TUI and flushes it separately from Tokyo Night errors", async () => {
    const spies = methods.map((method) => vi.spyOn(console, method).mockImplementation(() => {}));
    const fixture = makeIntegrationFixture("tui");
    expect(console.log).toBe(spies[0]);
    try {
      await fixture.emit("session_start", { reason: "startup" }, fixture.ctx);
      for (const method of methods) console[method]("outside-" + method + "!");
      console.warn("external %s %d", "message", 7);
      console.error("[pi-tokyo-night] outside with a matching prefix");
      handleExtensionError(new Error("panel failed"), "internal render");
    } finally {
      await fixture.emit("session_shutdown", { reason: "quit" }, fixture.ctx);
    }
    for (const [index, method] of methods.entries()) {
      expect(spies[index]).not.toHaveBeenCalled();
      expect(console[method]).toBe(spies[index]);
    }
    const own = await readFile(getTokyoNightLogPath(agentDir), "utf8");
    const external = await readFile(path.join(agentDir, "console.log"), "utf8");
    expect(own).toContain("internal render: Error: panel failed");
    expect(own).not.toContain("outside");
    expect(external).not.toContain("panel failed");
    expect(external).toContain("WARN external message 7");
    expect(external).toContain("ERROR [pi-tokyo-night] outside with a matching prefix");
    for (const method of methods) {
      expect(external.split("outside-" + method + "!")).toHaveLength(2);
      expect(external).toContain("] " + method.toUpperCase() + " ");
    }
  });

  it("recovers the external Console independently and flushes its retry on shutdown", async () => {
    const original = vi.spyOn(console, "log").mockImplementation(() => {});
    const fixture = makeIntegrationFixture("tui");
    const logPath = path.join(agentDir, "console.log");
    const start = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(start);
    const { flushConsoleLogWrites } = await import("./error-log");
    await fixture.emit("session_start", { reason: "startup" }, fixture.ctx);
    try {
      vi.spyOn(fs.promises, "appendFile").mockRejectedValueOnce(new Error("disk unavailable"));
      console.log("external-failure");
      await flushConsoleLogWrites();
      console.log("external-skipped");
      handleExtensionError("local-error", "render");
      await flushErrorLogWrites();
      expect(await readFile(getTokyoNightLogPath(agentDir), "utf8")).toContain("local-error");
      clock.mockReturnValue(start + 60_000);
      console.log("external-recovery");
    } finally {
      await fixture.emit("session_shutdown", { reason: "quit" }, fixture.ctx);
    }
    expect(original).not.toHaveBeenCalled();
    const content = await readFile(logPath, "utf8");
    expect(content).toContain("external-recovery");
    expect(content).not.toMatch(/external-failure|external-skipped|local-error/);
  });

  it("preserves custom redaction for global, nested, pre-bound and imported Console output", async () => {
    const fixture = makeIntegrationFixture("tui");
    const cached = nodeConsole.log.bind(nodeConsole);
    const note = { text: "private-note", [inspect.custom]: () => "[hidden]" };
    vi.stubGlobal("console", nodeConsole);
    try {
      await fixture.emit("session_start", { reason: "startup" }, fixture.ctx);
      console.log(note);
      console.warn("nested %O", { note });
      cached("cached", note);
      importedLog("imported", note);
    } finally {
      await fixture.emit("session_shutdown", { reason: "quit" }, fixture.ctx);
      vi.unstubAllGlobals();
    }
    const external = await readFile(path.join(agentDir, "console.log"), "utf8");
    expect(external).not.toContain("private-note");
    expect(external).toContain("LOG [hidden]");
    expect(external).toContain("WARN nested { note: [hidden] }");
    expect(external).toContain("cached [hidden]");
    expect(external).toContain("imported [hidden]");
  });

  it("contains throwing and reentrant inspectors without printing raw values or losing later logs", async () => {
    const fixture = makeIntegrationFixture("tui");
    const raw = vi.spyOn(console, "error").mockImplementation(() => {});
    const note = {
      text: "private-note",
      [inspect.custom]() {
        console.error("recursive output");
        return "[hidden]";
      },
    };
    try {
      await fixture.emit("session_start", { reason: "startup" }, fixture.ctx);
      console.error({ text: "private-note", [inspect.custom]() { throw new Error("cannot inspect"); } });
      console.error(note);
      console.error("still active");
    } finally {
      await fixture.emit("session_shutdown", { reason: "quit" }, fixture.ctx);
    }
    expect(console.error).toBe(raw);
    expect(raw).not.toHaveBeenCalled();
    const external = await readFile(path.join(agentDir, "console.log"), "utf8");
    expect(external).not.toMatch(/private-note|recursive output|cannot inspect/);
    expect(external).toContain("ERROR [hidden]");
    expect(external).toContain("ERROR still active");
  });

  it("keeps custom inspection opt-in for console.dir", async () => {
    const fixture = makeIntegrationFixture("tui");
    const value = { label: "ordinary-field", [inspect.custom]: () => "[custom]" };
    try {
      await fixture.emit("session_start", { reason: "startup" }, fixture.ctx);
      console.dir(value);
      console.dir(value, { customInspect: true });
    } finally {
      await fixture.emit("session_shutdown", { reason: "quit" }, fixture.ctx);
    }
    const external = await readFile(path.join(agentDir, "console.log"), "utf8");
    expect(external.split("ordinary-field")).toHaveLength(2);
    expect(external).toContain("DIR [custom]");
  });

  it("captures previously bound and imported Node Console methods without replacing process streams", async () => {
    const fixture = makeIntegrationFixture("tui");
    const cached = nodeConsole.log.bind(nodeConsole);
    const stdout = process.stdout.write;
    const stderr = process.stderr.write;
    const originalOut = Reflect.get(nodeConsole, "_stdout");
    const originalErr = Reflect.get(nodeConsole, "_stderr");
    vi.stubGlobal("console", nodeConsole);
    try {
      await fixture.emit("session_start", { reason: "startup" }, fixture.ctx);
      cached("bound before startup");
      importedLog("imported %d", 123);
      importedWarn("imported warning");
      expect(process.stdout.write).toBe(stdout);
      expect(process.stderr.write).toBe(stderr);
    } finally {
      await fixture.emit("session_shutdown", { reason: "quit" }, fixture.ctx);
      vi.unstubAllGlobals();
    }
    expect(Reflect.get(nodeConsole, "_stdout")).toBe(originalOut);
    expect(Reflect.get(nodeConsole, "_stderr")).toBe(originalErr);
    const external = await readFile(path.join(agentDir, "console.log"), "utf8");
    for (const message of ["bound before startup", "imported 123", "imported warning"]) {
      expect(external.split(message)).toHaveLength(2);
    }
  });

  it("forwards a cached Console destination after shutdown and keeps later destinations", async () => {
    const fixture = makeIntegrationFixture("tui");
    const isolated = Object.create(console);
    const later = { write: vi.fn() };
    Object.assign(isolated, { _stdout: process.stdout, _stderr: later });
    vi.stubGlobal("console", isolated);
    let cached;
    try {
      await fixture.emit("session_start", { reason: "startup" }, fixture.ctx);
      cached = isolated._stdout;
      expect(cached).not.toBe(process.stdout);
      expect(isolated._stderr).toBe(later);
      isolated._stdout = later;
    } finally {
      await fixture.emit("session_shutdown", { reason: "quit" }, fixture.ctx);
      vi.unstubAllGlobals();
    }
    expect(isolated._stdout).toBe(later);
    const write = vi.spyOn(process.stdout, "write").mockReturnValue(true);
    try {
      cached.write("after shutdown");
      expect(write.mock.calls[0]?.[0]).toBe("after shutdown");
    } finally {
      write.mockRestore();
    }
  });

  it("blocks console.clear and keeps the remaining methods usable if one is read-only", async () => {
    const fixture = makeIntegrationFixture("tui");
    const clear = vi.fn();
    const log = vi.fn();
    const isolated = Object.create(console);
    Object.assign(isolated, { clear, log });
    Object.defineProperty(isolated, "debug", { value: vi.fn(), writable: false });
    vi.stubGlobal("console", isolated);
    try {
      await fixture.emit("session_start", { reason: "startup" }, fixture.ctx);
      console.clear();
      console.log("still captured");
      Object.defineProperty(isolated, "warn", { writable: false });
      await fixture.emit("session_shutdown", { reason: "quit" }, fixture.ctx);
      expect(console.clear).toBe(clear);
      expect(console.log).toBe(log);
      expect(clear).not.toHaveBeenCalled();
      expect(log).not.toHaveBeenCalled();
      const external = await readFile(path.join(agentDir, "console.log"), "utf8");
      expect(external).toContain("still captured");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("routes cached wrappers to the active TUI only while it is running", async () => {
    const original = vi.spyOn(console, "log").mockImplementation(() => {});
    const fixture = makeIntegrationFixture("tui");
    await fixture.emit("session_start", { reason: "startup" }, fixture.ctx);
    const cached = console.log;
    await fixture.emit("session_shutdown", { reason: "reload" }, fixture.ctx);
    try {
      await fixture.emit("session_start", { reason: "reload" }, fixture.ctx);
      cached("cached while active");
      expect(original).not.toHaveBeenCalled();
    } finally {
      await fixture.emit("session_shutdown", { reason: "quit" }, fixture.ctx);
    }
    cached("after shutdown");
    expect(original).toHaveBeenCalledWith("after shutdown");
    const external = await readFile(path.join(agentDir, "console.log"), "utf8");
    expect(external).toContain("cached while active");
    expect(external).not.toContain("after shutdown");
  });

  it("does not evict a pending Tokyo Night error when the Console queue overflows", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const fixture = makeIntegrationFixture("tui");
    try {
      await fixture.emit("session_start", { reason: "startup" }, fixture.ctx);
      handleExtensionError("keep this error", "render");
      console.log("x".repeat(TOKYO_NIGHT_LOG_MAX_BYTES));
      console.log("last external message");
    } finally {
      await fixture.emit("session_shutdown", { reason: "quit" }, fixture.ctx);
    }
    const own = await readFile(getTokyoNightLogPath(agentDir), "utf8");
    expect(own).toContain("keep this error");
    expect(own).not.toContain("dropped");
    const external = await readFile(path.join(agentDir, "console.log"), "utf8");
    expect(external).toContain("last external message");
    expect(Buffer.byteLength(external)).toBeLessThanOrEqual(TOKYO_NIGHT_LOG_MAX_BYTES);
  });

  it("keeps a replacement session protected when an older runtime shuts down", async () => {
    const original = vi.spyOn(console, "log").mockImplementation(() => {});
    const first = makeIntegrationFixture("tui");
    const second = makeIntegrationFixture("tui");
    try {
      await first.emit("session_start", { reason: "startup" }, first.ctx);
      await second.emit("session_start", { reason: "reload" }, second.ctx);
      await first.emit("session_shutdown", { reason: "reload" }, first.ctx);
      console.log("after reload");
      expect(original).not.toHaveBeenCalled();
    } finally {
      await second.emit("session_shutdown", { reason: "quit" }, second.ctx);
    }
    expect(console.log).toBe(original);
    const external = await readFile(path.join(agentDir, "console.log"), "utf8");
    expect(external.split("after reload")).toHaveLength(2);
  });

  it("releases the console on a non-interactive switch and preserves newer wrappers", async () => {
    const original = vi.spyOn(console, "log").mockImplementation(() => {});
    const fixture = makeIntegrationFixture("tui");
    const rpc = makeIntegrationFixture("rpc");
    const before = console.warn;
    try {
      await fixture.emit("session_start", { reason: "startup" }, fixture.ctx);
      expect(console.log).not.toBe(original);
      const later = vi.fn();
      console.warn = later;
      await fixture.emit("session_start", { reason: "switch" }, rpc.ctx);
      expect(console.log).toBe(original);
      expect(console.warn).toBe(later);
    } finally {
      await fixture.emit("session_shutdown", { reason: "quit" }, rpc.ctx);
      console.warn = before;
    }
  });

  it.each(["rpc", "json", "print"] as const)(
    "leaves other extensions' console output alone during %s sessions",
    async (mode) => {
      const spies = methods.map((method) => vi.spyOn(console, method).mockImplementation(() => {}));
      const fixture = makeIntegrationFixture(mode);
      try {
        await fixture.emit("session_start", { reason: "startup" }, fixture.ctx);
        for (const [index, method] of methods.entries()) {
          expect(console[method]).toBe(spies[index]);
          console[method]("another extension");
          expect(spies[index]).toHaveBeenCalledWith("another extension");
        }
        expect(fixture.errorSink).not.toHaveBeenCalled();
      } finally {
        await fixture.emit("session_shutdown", { reason: "quit" }, fixture.ctx);
      }
      for (const [index, method] of methods.entries()) {
        expect(console[method]).toBe(spies[index]);
      }
    },
  );
});
