import { appendFileSync, createReadStream } from "node:fs";
import { appendFile, mkdir, mkdtemp, readdir, readFile, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import {
  getUsageHistoryCachePath,
  readUsageHistory,
  summarizeUsageHistory,
  UsageHistoryCache,
  type UsageHistory,
} from "./usage-history";

vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return { ...fs, createReadStream: vi.fn(fs.createReadStream) };
});

vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return { ...fs, rename: vi.fn(fs.rename), writeFile: vi.fn(fs.writeFile) };
});

function localDate(
  year: number,
  month: number,
  day: number,
  hour = 12,
): number {
  return new Date(year, month, day, hour).getTime();
}

describe("summarizeUsageHistory", () => {
  it("groups the last three natural days into daily totals and model distribution", () => {
    const now = new Date(2026, 2, 10, 15);
    const history: UsageHistory = {
      records: [
        { timestamp: localDate(2026, 2, 8), provider: "openai", model: "gpt", tokens: 120 },
        { timestamp: localDate(2026, 2, 9), provider: "anthropic", model: "claude", tokens: 50 },
        { timestamp: localDate(2026, 2, 10), provider: "openai", model: "gpt", tokens: 30 },
        { timestamp: localDate(2026, 2, 7), provider: "openai", model: "gpt", tokens: 999 },
      ],
    };

    const summary = summarizeUsageHistory(history, 3, now);

    expect(summary.totalTokens).toBe(200);
    expect(summary.daily.map((day) => day.tokens)).toEqual([120, 50, 30]);
    expect(summary.models).toEqual([
      { provider: "openai", model: "gpt", tokens: 150, dailyTokens: [120, 0, 30] },
      { provider: "anthropic", model: "claude", tokens: 50, dailyTokens: [0, 50, 0] },
    ]);
  });

  it.each([new Date(2026, 2, 9, 12), new Date(2026, 10, 2, 12)])(
    "keeps unordered sessions and models separate across local midnight before %s",
    (now) => {
      const midnight = new Date(now).setHours(0, 0, 0, 0);
      const previous = localDate(now.getFullYear(), now.getMonth(), now.getDate() - 1, 0);
      const history: UsageHistory = {
        records: [
          { timestamp: previous, provider: "a", model: "x", tokens: 1 },
          { timestamp: midnight - 1, provider: "a", model: "x", tokens: 2 },
          { timestamp: midnight, provider: "a", model: "x", tokens: 4 },
          { timestamp: midnight, provider: "b", model: "x", tokens: 8 },
          { timestamp: NaN, provider: "a", model: "x", tokens: 999 },
          { timestamp: previous, provider: "b", model: "y", tokens: 16 },
          { timestamp: previous - 1, provider: "a", model: "x", tokens: 32 },
        ],
      };

      const summary = summarizeUsageHistory(history, "all", now);

      expect(summary.daily.map((day) => day.tokens)).toEqual([32, 19, 12]);
      expect(summary.models).toEqual([
        { provider: "a", model: "x", tokens: 39, dailyTokens: [32, 3, 4] },
        { provider: "b", model: "y", tokens: 16, dailyTokens: [0, 16, 0] },
        { provider: "b", model: "x", tokens: 8, dailyTokens: [0, 0, 8] },
      ]);
    },
  );

  it("builds an all-conversations daily window from the first valid record through today", () => {
    const now = new Date(2026, 2, 10, 15);
    const history: UsageHistory = {
      records: [
        { timestamp: localDate(2026, 2, 1), provider: "openai", model: "gpt", tokens: 10 },
        { timestamp: localDate(2026, 2, 10), provider: "anthropic", model: "claude", tokens: 20 },
        { timestamp: localDate(2026, 2, 11), provider: "openai", model: "future", tokens: 99 },
      ],
    };

    const summary = summarizeUsageHistory(history, "all", now);

    expect(summary.totalTokens).toBe(30);
    expect(summary.daily).toHaveLength(10);
    expect(summary.daily[0]?.tokens).toBe(10);
    expect(summary.daily.at(-1)?.tokens).toBe(20);
    expect(summary.models.map((model) => model.model)).toEqual(["claude", "gpt"]);
  });

  it("backfills direct assistant usage from nested Pi session files", async () => {
    const sessionsDirectory = await mkdtemp(join(tmpdir(), "tokyo-usage-"));
    const now = new Date(2026, 2, 10, 15);
    try {
      await mkdir(join(sessionsDirectory, "parent", "run-0"), { recursive: true });
      await writeFile(
        join(sessionsDirectory, "parent", "session.jsonl"),
        [
          JSON.stringify({
            type: "message",
            id: "assistant-a",
            timestamp: "2026-03-10T08:00:00.000Z",
            message: {
              role: "assistant",
              timestamp: localDate(2026, 2, 10, 8),
              provider: "openai",
              model: "gpt",
              usage: { input: 10, output: 5, cacheRead: 500, cacheWrite: 2 },
            },
          }),
          JSON.stringify({
            type: "message",
            id: "tool-a",
            message: {
              role: "toolResult",
              usage: { input: 100, output: 100, cacheWrite: 100 },
            },
          }),
        ].join("\n") + "\n",
      );
      await writeFile(
        join(sessionsDirectory, "parent", "run-0", "session.jsonl"),
        JSON.stringify({
          type: "message",
          id: "assistant-b",
          timestamp: "2026-03-09T08:00:00.000Z",
          message: {
            role: "assistant",
            timestamp: localDate(2026, 2, 9, 8),
            provider: "anthropic",
            model: "claude",
            usage: { input: 20, output: 8, cacheWrite: 1 },
          },
        }) + "\n",
      );

      const history = await readUsageHistory({ sessionsDirectory, now });
      const summary = summarizeUsageHistory(history!, 3, now);

      expect(history?.collectedAt).toBe(now.getTime());
      expect(summary.totalTokens).toBe(46);
      expect(summary.models).toEqual([
        { provider: "anthropic", model: "claude", tokens: 29, dailyTokens: [0, 29, 0] },
        { provider: "openai", model: "gpt", tokens: 17, dailyTokens: [0, 0, 17] },
      ]);
    } finally {
      await rm(sessionsDirectory, { recursive: true, force: true });
    }
  });

  it("retains all historical records so the All range is not source-limited to 30 days", async () => {
    const sessionsDirectory = await mkdtemp(join(tmpdir(), "tokyo-usage-"));
    const now = new Date(2026, 2, 10, 15);
    try {
      await writeFile(
        join(sessionsDirectory, "old-session.jsonl"),
        JSON.stringify({
          type: "message",
          id: "old-assistant",
          message: {
            role: "assistant",
            timestamp: localDate(2025, 0, 1, 8),
            provider: "openai",
            model: "gpt",
            usage: { input: 10, output: 5 },
          },
        }) + "\n",
      );

      const history = await readUsageHistory({ sessionsDirectory, now, cachePath: null });

      expect(history?.records).toEqual([
        { timestamp: localDate(2025, 0, 1, 8), provider: "openai", model: "gpt", tokens: 15 },
      ]);
    } finally {
      await rm(sessionsDirectory, { recursive: true, force: true });
    }
  });

  it("reuses unchanged records within a Pi session and checks the calendar day and file list again", async () => {
    const sessionsDirectory = await mkdtemp(join(tmpdir(), "tokyo-usage-"));
    const sessionCache = new UsageHistoryCache();
    const options = { sessionsDirectory, cachePath: null, sessionCache };
    const file = join(sessionsDirectory, "a.jsonl");
    const now = new Date(2026, 2, 10, 15);
    const tomorrow = new Date(2026, 2, 11, 15);
    const entry = (input: number) => JSON.stringify({
      type: "usage", timestamp: now.getTime(), usage: { input },
    }) + "\n";
    try {
      await writeFile(file, entry(10));
      const first = await readUsageHistory({ ...options, now });
      vi.mocked(createReadStream).mockClear();
      const next = await readUsageHistory({ ...options, now: tomorrow });
      expect(next?.records).toBe(first?.records);
      expect(next?.collectedAt).toBe(tomorrow.getTime());
      expect(createReadStream).not.toHaveBeenCalled();

      await writeFile(file, entry(10) + entry(20));
      await writeFile(join(sessionsDirectory, "b.jsonl"), entry(30));
      const changed = await readUsageHistory(options);
      expect(changed?.records.map((r) => r.tokens)).toEqual([10, 20, 30]);
      await rm(file);
      const removed = await readUsageHistory(options);
      expect(removed?.records.map((r) => r.tokens)).toEqual([30]);
    } finally {
      await sessionCache.dispose();
      await rm(sessionsDirectory, { recursive: true, force: true });
    }
  });

  it("returns usage before a blocked write and flushes only the latest pending snapshot at shutdown", async () => {
    const sessionsDirectory = await mkdtemp(join(tmpdir(), "tokyo-usage-"));
    const sessionCache = new UsageHistoryCache();
    const cachePath = join(sessionsDirectory, "cache.json");
    const options = { sessionsDirectory, sessionCache, cachePath };
    const file = join(sessionsDirectory, "one.jsonl");
    const entry = (input: number) => JSON.stringify({
      type: "usage", timestamp: 1, usage: { input }, content: "private body",
    });
    const publish = vi.mocked(rename);
    const original = publish.getMockImplementation()!;
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    publish.mockClear().mockImplementationOnce(async (...args) => {
      await blocked;
      await original(...args);
    });
    let displayed: number | undefined;
    let read: Promise<void> | undefined;
    try {
      await writeFile(file, entry(1));
      read = readUsageHistory(options).then((history) => { displayed = history?.records[0]?.tokens; });
      await vi.waitFor(() => expect(publish).toHaveBeenCalledOnce());
      expect(displayed).toBe(1);
      for (const input of [22, 333]) {
        await writeFile(file, entry(input));
        expect((await readUsageHistory(options))?.records[0]?.tokens).toBe(input);
      }
      expect(publish).toHaveBeenCalledOnce();
      release();
      await sessionCache.dispose();
      expect(publish).toHaveBeenCalledTimes(2);
      const persisted = await readFile(cachePath, "utf8");
      expect(persisted).not.toContain("private body");
      expect(JSON.parse(persisted).files[file].records[0].tokens).toBe(333);
    } finally {
      release();
      await read;
      await sessionCache.dispose();
      publish.mockReset();
      await rm(sessionsDirectory, { recursive: true, force: true });
    }
  });

  it("keeps the visible totals and retries a failed cache save on the next unchanged read", async () => {
    const sessionsDirectory = await mkdtemp(join(tmpdir(), "tokyo-usage-"));
    const sessionCache = new UsageHistoryCache();
    const cachePath = join(sessionsDirectory, "cache.json");
    const options = { sessionsDirectory, sessionCache, cachePath };
    const publish = vi.mocked(rename);
    try {
      await writeFile(join(sessionsDirectory, "a.jsonl"), JSON.stringify({
        type: "usage", timestamp: 1, usage: { input: 42 },
      }));
      publish.mockClear().mockRejectedValueOnce(new Error("disk unavailable"));
      const first = await readUsageHistory(options);
      expect(first?.records[0]?.tokens).toBe(42);
      await vi.waitFor(async () => {
        expect(publish).toHaveBeenCalledOnce();
        expect(await readdir(sessionsDirectory)).toEqual(["a.jsonl"]);
      });
      expect((await readUsageHistory(options))?.records).toBe(first?.records);
      await sessionCache.dispose();
      expect(publish).toHaveBeenCalledTimes(2);
      expect(JSON.parse(await readFile(cachePath, "utf8")).version).toBe(4);
    } finally {
      await sessionCache.dispose();
      publish.mockReset();
      await rm(sessionsDirectory, { recursive: true, force: true });
    }
  });

  it.each([4096, 0])("chunks large caches with %i records and reopens them from disk", async (length) => {
    const sessionsDirectory = await mkdtemp(join(tmpdir(), "tokyo-usage-"));
    const cachePath = join(sessionsDirectory, "cache.json");
    const sessionCache = new UsageHistoryCache();
    const write = vi.mocked(writeFile);
    const original = write.getMockImplementation()!;
    let chunks = 0;
    try {
      const entries = Array.from({ length }, (_, i) => JSON.stringify({
        type: "usage", timestamp: i + 1, model: 'model "星"', usage: { input: i + 1 },
      }));
      // Exercise a cache dominated by file metadata without creating thousands of files.
      if (!length) entries.push(JSON.stringify({ type: "session", id: "x".repeat(150_000) }));
      await writeFile(join(sessionsDirectory, "large.jsonl"), entries.join("\n"));
      await writeFile(join(sessionsDirectory, "empty.jsonl"), "");
      write.mockImplementationOnce(async (file, data, options) => {
        if (typeof data === "string" || ArrayBuffer.isView(data)) return original(file, data, options);
        const source = data;
        async function* count() {
          for await (const chunk of source) {
            chunks++;
            yield chunk;
          }
        }
        await original(file, count(), options);
      });
      const first = await readUsageHistory({ sessionsDirectory, cachePath, sessionCache });
      await sessionCache.dispose();
      expect(first?.records).toHaveLength(length);
      expect(chunks).toBeGreaterThan(1);
      vi.mocked(createReadStream).mockClear();
      const reopened = await readUsageHistory({ sessionsDirectory, cachePath });
      expect(reopened?.records).toEqual(first?.records);
      expect(createReadStream).not.toHaveBeenCalled();
    } finally {
      await sessionCache.dispose();
      write.mockReset();
      await rm(sessionsDirectory, { recursive: true, force: true });
    }
  });

  it("writes a metadata-only cache without prompt content", async () => {
    const sessionsDirectory = await mkdtemp(join(tmpdir(), "tokyo-usage-"));
    const sessionFile = join(sessionsDirectory, "session.jsonl");
    const cachePath = join(sessionsDirectory, "usage-cache.json");
    const now = new Date(2026, 2, 10, 15);
    const sessionEntry = (input: number) => JSON.stringify({
      type: "message",
      id: "cached-assistant",
      message: {
        role: "assistant",
        timestamp: localDate(2026, 2, 10, 8),
        provider: "openai",
        model: "gpt",
        content: "secret-prompt-body",
        usage: { input, output: 5 },
      },
    }) + "\n";
    try {
      await writeFile(sessionFile, sessionEntry(10));
      const first = await readUsageHistory({ sessionsDirectory, now, cachePath });
      const second = await readUsageHistory({ sessionsDirectory, now, cachePath });
      const cachedPayload = await readFile(cachePath, "utf8");

      expect(first?.records[0]?.tokens).toBe(15);
      expect(second?.records[0]?.tokens).toBe(15);
      expect(cachedPayload).not.toContain("secret-prompt-body");
    } finally {
      await rm(sessionsDirectory, { recursive: true, force: true });
    }
  });

  function holdSessionReads() {
    const streams = new Map<string, PassThrough>();
    vi.mocked(createReadStream).mockImplementation((file) => {
      const stream = new PassThrough();
      streams.set(String(file), stream);
      return stream as unknown as ReturnType<typeof createReadStream>;
    });
    return streams;
  }

  it("bounds overlapping file reads and preserves filename order when they finish out of order", async () => {
    const sessionsDirectory = await mkdtemp(join(tmpdir(), "tokyo-usage-"));
    const cachePath = join(sessionsDirectory, "usage-cache.json");
    const controller = new AbortController();
    const files = [1, 2, 3, 4, 5, 6].map((n) => join(sessionsDirectory, `${n}.jsonl`));
    let pending: ReturnType<typeof readUsageHistory> | undefined;
    try {
      await Promise.all(files.map((file) => writeFile(file, "")));
      const streams = holdSessionReads();
      const finish = (n: number) => streams.get(files[n - 1]!)!.end(JSON.stringify({
        type: "usage", timestamp: 1, usage: { input: n },
      }));
      pending = readUsageHistory({ sessionsDirectory, cachePath, signal: controller.signal });
      await vi.waitFor(() => expect([...streams.keys()].sort()).toEqual(files.slice(0, 4)));
      finish(4);
      finish(3);
      await vi.waitFor(() => expect(streams.size).toBe(6));
      for (const n of [6, 5, 2, 1]) finish(n);
      const history = await pending;
      expect(history?.records.map((record) => record.tokens)).toEqual([1, 2, 3, 4, 5, 6]);
      vi.mocked(createReadStream).mockReset();
      const cached = await readUsageHistory({ sessionsDirectory, cachePath });
      expect(cached?.records).toEqual(history?.records);
      expect(createReadStream).not.toHaveBeenCalled();
    } finally {
      controller.abort();
      await pending;
      vi.mocked(createReadStream).mockReset();
      await rm(sessionsDirectory, { recursive: true, force: true });
    }
  });

  it.each(["panel", "session"])("cancels active reads on %s close without opening queued files or replacing the cache", async (owner) => {
    const sessionsDirectory = await mkdtemp(join(tmpdir(), "tokyo-usage-"));
    const cachePath = join(sessionsDirectory, "usage-cache.json");
    const controller = new AbortController();
    const sessionCache = new UsageHistoryCache();
    let pending: ReturnType<typeof readUsageHistory> | undefined;
    try {
      await writeFile(cachePath, "{}");
      await Promise.all([1, 2, 3, 4, 5].map((n) => writeFile(join(sessionsDirectory, `${n}.jsonl`), "")));
      const streams = holdSessionReads();
      pending = readUsageHistory({ sessionsDirectory, cachePath, sessionCache, signal: controller.signal });
      await vi.waitFor(() => expect(streams.size).toBe(4));
      if (owner === "session") await sessionCache.dispose();
      else controller.abort();
      await expect(pending).resolves.toBeNull();
      expect(streams.size).toBe(4);
      expect([...streams.values()].every((stream) => stream.destroyed)).toBe(true);
      expect(await readFile(cachePath, "utf8")).toBe("{}");
    } finally {
      controller.abort();
      await sessionCache.dispose();
      await pending;
      vi.mocked(createReadStream).mockReset();
      await rm(sessionsDirectory, { recursive: true, force: true });
    }
  });

  it("retries unchanged files after a transient read failure and keeps other sessions usable", async () => {
    const sessionsDirectory = await mkdtemp(join(tmpdir(), "tokyo-usage-"));
    const cachePath = join(sessionsDirectory, "usage-cache.json");
    try {
      for (const input of [10, 20]) {
        await writeFile(join(sessionsDirectory, `${input}.jsonl`), JSON.stringify({
          type: "message",
          message: {
            role: "assistant",
            timestamp: localDate(2026, 2, 10),
            provider: "openai",
            model: "gpt",
            usage: { input },
          },
        }));
      }
      const open = vi.mocked(createReadStream).getMockImplementation()!;
      vi.mocked(createReadStream).mockImplementation((file, options) => {
        if (file === join(sessionsDirectory, "10.jsonl")) throw new Error("Temporary read failure");
        return open(file, options);
      });
      const first = await readUsageHistory({ sessionsDirectory, cachePath });
      vi.mocked(createReadStream).mockReset();
      const second = await readUsageHistory({ sessionsDirectory, cachePath });

      expect(first?.records.map((record) => record.tokens)).toEqual([20]);
      expect(second?.records.map((record) => record.tokens)).toEqual([10, 20]);
    } finally {
      vi.mocked(createReadStream).mockReset();
      await rm(sessionsDirectory, { recursive: true, force: true });
    }
  });

  it.each([1, 2, 3])("rebuilds version %i caches even if metadata matches", async (version) => {
    const sessionsDirectory = await mkdtemp(join(tmpdir(), "tokyo-usage-"));
    const sessionFile = join(sessionsDirectory, "session.jsonl");
    const cachePath = join(sessionsDirectory, "usage-cache.json");
    try {
      await writeFile(sessionFile, JSON.stringify({
        type: "message",
        message: {
          role: "assistant",
          timestamp: localDate(2026, 2, 10),
          provider: "openai",
          model: "gpt",
          usage: { input: 10, output: 5 },
        },
      }));
      const { size, mtimeMs } = await stat(sessionFile);
      await writeFile(cachePath, JSON.stringify({
        version,
        files: { [sessionFile]: { size, mtimeMs, records: [] } },
      }));

      const history = await readUsageHistory({ sessionsDirectory, cachePath });

      expect(history?.records.map((record) => record.tokens)).toEqual([15]);
    } finally {
      await rm(sessionsDirectory, { recursive: true, force: true });
    }
  });

  it("reparses a session when its size or mtime fingerprint changes", async () => {
    const sessionsDirectory = await mkdtemp(join(tmpdir(), "tokyo-usage-"));
    const sessionFile = join(sessionsDirectory, "session.jsonl");
    const cachePath = join(sessionsDirectory, "usage-cache.json");
    const now = new Date(2026, 2, 10, 15);
    const sessionEntry = (input: number) => JSON.stringify({
      type: "message",
      id: "changed-assistant",
      message: {
        role: "assistant",
        timestamp: localDate(2026, 2, 10, 8),
        provider: "openai",
        model: "gpt",
        usage: { input, output: 5 },
      },
    }) + "\n";
    try {
      await writeFile(sessionFile, sessionEntry(10));
      const first = await readUsageHistory({ sessionsDirectory, now, cachePath });
      const original = await stat(sessionFile);
      await writeFile(sessionFile, sessionEntry(20));
      await utimes(sessionFile, original.atimeMs / 1000 + 2, original.mtimeMs / 1000 + 2);

      const second = await readUsageHistory({ sessionsDirectory, now, cachePath });

      expect(first?.records[0]?.tokens).toBe(15);
      expect(second?.records[0]?.tokens).toBe(25);
    } finally {
      await rm(sessionsDirectory, { recursive: true, force: true });
    }
  });

  it("reuses verified usage lines on append and rechecks edits inside a growing session", async () => {
    const sessionsDirectory = await mkdtemp(join(tmpdir(), "tokyo-usage-"));
    const file = join(sessionsDirectory, "live.jsonl");
    const sessionCache = new UsageHistoryCache();
    const options = { sessionsDirectory, cachePath: null, sessionCache };
    const header = JSON.stringify({ type: "session", id: "live" }) + "\n";
    const large = JSON.stringify({ type: "message", message: {
      role: "toolResult", content: "x".repeat(600 * 1024),
    } }) + "\n";
    const entry = (id: string, input: number) => JSON.stringify({
      type: "usage", id, timestamp: 1, usage: { input },
    });
    const initial = (input: number) => header + large + entry("middle", input) + "\n" + large;
    const parse = vi.spyOn(JSON, "parse");
    try {
      await writeFile(file, initial(10));
      expect((await readUsageHistory(options))?.records.map(r => r.tokens)).toEqual([10]);

      await appendFile(file, entry("next", 20) + "\n");
      parse.mockClear();
      expect((await readUsageHistory(options))?.records.map(r => r.tokens)).toEqual([10, 20]);
      expect(parse).not.toHaveBeenCalledWith(entry("middle", 10));
      expect(parse).toHaveBeenCalledWith(entry("next", 20));

      // Same file and old boundaries, but a usage value changed in the middle.
      await writeFile(file, initial(70) + entry("next", 20) + "\n" + entry("last", 30) + "\n");
      const updated = await readUsageHistory(options);
      expect(updated?.records.map(r => r.tokens)).toEqual([70, 20, 30]);
      expect(updated?.records).toEqual((await readUsageHistory({ sessionsDirectory }))?.records);
      await writeFile(file, header + entry("replacement", 5));
      expect((await readUsageHistory(options))?.records.map(r => r.tokens)).toEqual([5]);
    } finally {
      parse.mockRestore();
      await sessionCache.dispose();
      await rm(sessionsDirectory, { recursive: true, force: true });
    }
  });

  it("keeps UTF-8 and usage keys split over reads and completes unfinished lines only once", async () => {
    const sessionsDirectory = await mkdtemp(join(tmpdir(), "tokyo-usage-"));
    const file = join(sessionsDirectory, "split.jsonl");
    const sessionCache = new UsageHistoryCache();
    const options = { sessionsDirectory, cachePath: null, sessionCache };
    const record = JSON.stringify({
      type: "usage", timestamp: 1, provider: "test", model: "東京", usage: { input: 13 },
    });
    const open = vi.mocked(createReadStream).getMockImplementation()!;
    vi.mocked(createReadStream).mockImplementation((path, options) =>
      open(path, { ...(typeof options === "object" ? options : {}), highWaterMark: 2 }));
    try {
      await writeFile(file, record + "\r\n" + record.slice(0, -1));
      expect((await readUsageHistory(options))?.records.map(r => r.model)).toEqual(["東京"]);
      await appendFile(file, "}\n");
      expect((await readUsageHistory(options))?.records.map(r => r.model)).toEqual(["東京", "東京"]);
    } finally {
      vi.mocked(createReadStream).mockReset();
      await sessionCache.dispose();
      await rm(sessionsDirectory, { recursive: true, force: true });
    }
  });

  it("does not read byte by byte if a session grows after the initial empty stat", async () => {
    const sessionsDirectory = await mkdtemp(join(tmpdir(), "tokyo-usage-"));
    const file = join(sessionsDirectory, "empty.jsonl");
    const open = vi.mocked(createReadStream).getMockImplementation()!;
    let readSize = 0;
    try {
      await writeFile(file, "");
      vi.mocked(createReadStream).mockImplementationOnce((path, options) => {
        appendFileSync(file, JSON.stringify({ type: "usage", timestamp: 1, usage: { input: 8 } }) + "\n");
        const stream = open(path, options);
        readSize = stream.readableHighWaterMark;
        return stream;
      });
      const history = await readUsageHistory({ sessionsDirectory });
      expect(history?.records.map(r => r.tokens)).toEqual([8]);
      expect(readSize).toBeGreaterThanOrEqual(64 * 1024);
    } finally {
      vi.mocked(createReadStream).mockReset();
      await rm(sessionsDirectory, { recursive: true, force: true });
    }
  });

  it("retains a large assistant entry when role appears after content", async () => {
    const sessionsDirectory = await mkdtemp(join(tmpdir(), "tokyo-usage-"));
    const now = new Date(2026, 2, 10, 15);
    try {
      await writeFile(
        join(sessionsDirectory, "large-assistant.jsonl"),
        JSON.stringify({
          type: "message",
          id: "large-assistant",
          message: {
            content: "x".repeat(70 * 1024),
            role: "assistant",
            timestamp: localDate(2026, 2, 10, 8),
            provider: "openai",
            model: "gpt",
            usage: { input: 10, output: 5 },
          },
        }) + "\n",
      );

      const history = await readUsageHistory({ sessionsDirectory, now, cachePath: null });

      expect(history?.records).toEqual([
        { timestamp: localDate(2026, 2, 10, 8), provider: "openai", model: "gpt", tokens: 15 },
      ]);
    } finally {
      await rm(sessionsDirectory, { recursive: true, force: true });
    }
  });

  it("reads late usage fields even when large details contain a nested user message", async () => {
    const sessionsDirectory = await mkdtemp(join(tmpdir(), "tokyo-usage-"));
    try {
      const details = { message: { role: "user" }, text: "x".repeat(70 * 1024) };
      const timestamp = localDate(2026, 2, 10);
      const entries = [
        { type: "message", message: { details, role: "toolResult", timestamp, usage: { input: 10 } } },
        { type: "compaction", details, timestamp, usage: { input: 30 } },
        { type: "branch_summary", details, timestamp, usage: { input: 40 } },
      ];
      await writeFile(join(sessionsDirectory, "details.jsonl"), entries.map(e => JSON.stringify(e)).join("\n"));
      const history = await readUsageHistory({ sessionsDirectory });
      expect(history?.records.map(r => r.tokens)).toEqual([10, 30, 40]);
    } finally {
      await rm(sessionsDirectory, { recursive: true, force: true });
    }
  });

  it("does not parse oversized tool output with a nested assistant-role decoy", async () => {
    const sessionsDirectory = await mkdtemp(join(tmpdir(), "tokyo-usage-"));
    const now = new Date(2026, 2, 10, 15);
    const parse = vi.spyOn(JSON, "parse");
    try {
      await writeFile(
        join(sessionsDirectory, "large-tool-output.jsonl"),
        [
          JSON.stringify({
            type: "message",
            message: {
              role: "toolResult",
              metadata: { role: "assistant" },
              content: "x".repeat(70 * 1024),
            },
          }),
          JSON.stringify({
            type: "message",
            id: "assistant-after-tool",
            message: {
              role: "assistant",
              timestamp: localDate(2026, 2, 10, 8),
              provider: "openai",
              model: "gpt",
              usage: { input: 10, output: 5 },
            },
          }),
        ].join("\n") + "\n",
      );

      const history = await readUsageHistory({ sessionsDirectory, now, cachePath: null });

      expect(summarizeUsageHistory(history!, 3, now).totalTokens).toBe(15);
      expect(parse).toHaveBeenCalledTimes(1);
    } finally {
      parse.mockRestore();
      await rm(sessionsDirectory, { recursive: true, force: true });
    }
  });

  it("includes valid in-range usage even when a copied session has an old mtime", async () => {
    const sessionsDirectory = await mkdtemp(join(tmpdir(), "tokyo-usage-"));
    const now = new Date(2026, 2, 10, 15);
    const sessionFile = join(sessionsDirectory, "old-session.jsonl");
    try {
      await writeFile(
        sessionFile,
        JSON.stringify({
          type: "message",
          id: "old-file",
          message: {
            role: "assistant",
            timestamp: localDate(2026, 2, 10, 8),
            provider: "openai",
            model: "gpt",
            usage: { input: 10, output: 5 },
          },
        }) + "\n",
      );
      const old = new Date(now);
      old.setDate(old.getDate() - 30);
      await utimes(sessionFile, old, old);

      const history = await readUsageHistory({ sessionsDirectory, now });

      expect(history?.records).toEqual([
        { timestamp: localDate(2026, 2, 10, 8), provider: "openai", model: "gpt", tokens: 15 },
      ]);
    } finally {
      await rm(sessionsDirectory, { recursive: true, force: true });
    }
  });

  it("ignores usage records without a safe provider and model attribution", async () => {
    const sessionsDirectory = await mkdtemp(join(tmpdir(), "tokyo-usage-"));
    const now = new Date(2026, 2, 10, 15);
    try {
      await writeFile(
        join(sessionsDirectory, "session.jsonl"),
        [
          JSON.stringify({
            type: "message",
            id: "unsafe-model",
            message: {
              role: "assistant",
              timestamp: localDate(2026, 2, 10, 8),
              provider: "openai\u001b[2J",
              model: "gpt",
              usage: { input: 10, output: 5 },
            },
          }),
          JSON.stringify({
            type: "message",
            id: "safe-model",
            message: {
              role: "assistant",
              timestamp: localDate(2026, 2, 10, 9),
              provider: "openai",
              model: "gpt",
              usage: { input: 10, output: 5 },
            },
          }),
        ].join("\n") + "\n",
      );

      const history = await readUsageHistory({ sessionsDirectory, now });

      expect(history?.records).toEqual([
        { timestamp: localDate(2026, 2, 10, 9), provider: "openai", model: "gpt", tokens: 15 },
      ]);
    } finally {
      await rm(sessionsDirectory, { recursive: true, force: true });
    }
  });

  it("keeps separate id-less assistant records with the same display fingerprint", async () => {
    const sessionsDirectory = await mkdtemp(join(tmpdir(), "tokyo-usage-"));
    const now = new Date(2026, 2, 10, 15);
    try {
      await writeFile(
        join(sessionsDirectory, "imported.jsonl"),
        [
          JSON.stringify({
            type: "message",
            message: {
              role: "assistant",
              timestamp: localDate(2026, 2, 10, 8),
              provider: "openai",
              model: "gpt",
              usage: { input: 10, output: 5 },
            },
          }),
          JSON.stringify({
            type: "message",
            message: {
              role: "assistant",
              timestamp: localDate(2026, 2, 10, 8),
              provider: "openai",
              model: "gpt",
              usage: { input: 5, output: 10 },
            },
          }),
        ].join("\n") + "\n",
      );

      const history = await readUsageHistory({ sessionsDirectory, now });

      expect(summarizeUsageHistory(history!, 3, now).totalTokens).toBe(30);
    } finally {
      await rm(sessionsDirectory, { recursive: true, force: true });
    }
  });

  it("returns no history when cancellation is already requested", async () => {
    const sessionsDirectory = await mkdtemp(join(tmpdir(), "tokyo-usage-"));
    const controller = new AbortController();
    controller.abort();
    try {
      await expect(
        readUsageHistory({ sessionsDirectory, signal: controller.signal }),
      ).resolves.toBeNull();
    } finally {
      await rm(sessionsDirectory, { recursive: true, force: true });
    }
  });

  it("returns empty history before Pi creates its first sessions directory", async () => {
    const directory = await mkdtemp(join(tmpdir(), "tokyo-usage-"));
    const sessionsDirectory = join(directory, "sessions");
    try {
      const now = new Date(2026, 2, 10);
      await expect(readUsageHistory({ sessionsDirectory, now })).resolves.toEqual({
        records: [],
        collectedAt: now.getTime(),
      });
      await expect(stat(sessionsDirectory)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("reports an unreadable session root instead of presenting empty history", async () => {
    const directory = await mkdtemp(join(tmpdir(), "tokyo-usage-"));
    const sessionsPath = join(directory, "not-a-directory");
    try {
      await writeFile(sessionsPath, "not a session directory");

      await expect(readUsageHistory({ sessionsDirectory: sessionsPath })).rejects.toThrow();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  const assistant = {
    type: "message",
    id: "a1b2c3d4",
    parentId: "label",
    timestamp: "2026-03-10T08:00:00.000Z",
    message: {
      role: "assistant",
      timestamp: localDate(2026, 2, 10, 8),
      provider: "openai",
      model: "gpt",
      usage: { input: 10, output: 5, cacheWrite: 2 },
    },
  };

  function session(id: string, parentSession?: string, entry: object = assistant): string {
    return JSON.stringify({ type: "session", version: 3, id, parentSession }) + "\n" +
      JSON.stringify(entry) + "\n";
  }

  it("keeps default history across projects when Pi has no custom session directory", async () => {
    const agent = await mkdtemp(join(tmpdir(), "tokyo-usage-"));
    vi.stubEnv("PI_CODING_AGENT_DIR", agent);
    try {
      const project = join(agent, "sessions", "a");
      for (const name of ["a", "b"]) {
        const directory = join(agent, "sessions", name);
        await mkdir(directory, { recursive: true });
        await writeFile(join(directory, "main.jsonl"), session(name));
      }
      for (const sessionManager of [
        { usesDefaultSessionDir: () => true, getSessionDir: () => project },
        { getSessionDir: () => project },
        // Older Pi versions return false and an empty path for in-memory sessions.
        { usesDefaultSessionDir: () => false, getSessionDir: () => "" },
      ]) {
        const history = await readUsageHistory({ sessionManager });
        expect(history?.records).toHaveLength(2);
      }
    } finally {
      vi.unstubAllEnvs();
      await rm(agent, { recursive: true, force: true });
    }
  });

  it("scans only direct files in Pi's custom session directory without replacing the default cache", async () => {
    const agent = await mkdtemp(join(tmpdir(), "tokyo-usage-"));
    const custom = join(agent, "custom");
    const sessionCache = new UsageHistoryCache();
    const sessionManager = { usesDefaultSessionDir: () => false, getSessionDir: () => custom };
    vi.stubEnv("PI_CODING_AGENT_DIR", agent);
    try {
      await mkdir(join(agent, "sessions", "a"), { recursive: true });
      await writeFile(join(agent, "sessions", "a", "main.jsonl"), session("default"));
      await mkdir(join(custom, "nested"), { recursive: true });
      await writeFile(join(custom, "main.jsonl"), session("custom", undefined, {
        type: "usage", timestamp: 1, usage: { input: 123 },
      }));
      await writeFile(join(custom, "nested", "other.jsonl"), session("nested"));

      await readUsageHistory({ sessionCache });
      const history = await readUsageHistory({ sessionManager, sessionCache });
      expect(history?.records.map((record) => record.tokens)).toEqual([123]);
      expect((await readUsageHistory({ sessionManager, sessionCache }))?.records).toBe(history?.records);
      const explicit = await readUsageHistory({ sessionManager, sessionCache, sessionsDirectory: custom });
      expect(explicit?.records).toHaveLength(2);
      await sessionCache.dispose();
      const saved = JSON.parse(await readFile(getUsageHistoryCachePath(agent), "utf8"));
      expect(Object.keys(saved.files)).toEqual([join(agent, "sessions", "a", "main.jsonl")]);
    } finally {
      await sessionCache.dispose();
      vi.unstubAllEnvs();
      await rm(agent, { recursive: true, force: true });
    }
  });

  it("requires the first valid entry to be a session only for Pi's custom directory", async () => {
    const directory = await mkdtemp(join(tmpdir(), "tokyo-usage-"));
    const sessionCache = new UsageHistoryCache();
    const sessionManager = { usesDefaultSessionDir: () => false, getSessionDir: () => directory };
    try {
      await writeFile(join(directory, "usage.jsonl"), JSON.stringify(assistant));
      await writeFile(join(directory, "late.jsonl"), '{}\n' + session("late"));
      await writeFile(join(directory, "valid.jsonl"), '\n{bad\n{"type":"session"}\n' + JSON.stringify(assistant));
      const explicit = { sessionCache, sessionsDirectory: directory };
      const custom = { sessionCache, sessionManager };
      expect((await readUsageHistory(explicit))?.records).toHaveLength(3);
      const history = await readUsageHistory(custom);
      expect(history?.records).toHaveLength(1);
      expect((await readUsageHistory(custom))?.records).toBe(history?.records);
      expect((await readUsageHistory(explicit))?.records).toHaveLength(3);
    } finally {
      await sessionCache.dispose();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("excludes a whole custom session when Pi cannot read its name, even after a valid reply", async () => {
    const directory = await mkdtemp(join(tmpdir(), "tokyo-usage-"));
    const sessionCache = new UsageHistoryCache();
    const sessionManager = { usesDefaultSessionDir: () => false, getSessionDir: () => directory };
    const options = { sessionManager, sessionCache };
    const info = (name: unknown) => JSON.stringify({ type: "session_info", name });
    try {
      const invalid = [123, 0, true, false, {}, []];
      for (const [i, name] of invalid.entries()) {
        const id = `bad-${i}`;
        await writeFile(join(directory, `${id}.jsonl`), session(id) + info(name) + "\n" + info("later") + "\n");
      }
      const valid = join(directory, "valid.jsonl");
      const names = ["name", "", null, undefined].map(info).join("\n");
      const nested = JSON.stringify({ type: "custom", data: { type: "session_info", name: 0 } });
      await writeFile(valid, session("valid") + names + "\n" + nested + "\n");
      const first = await readUsageHistory(options);
      expect(first?.records.map(record => record.tokens)).toEqual([17]);
      expect((await readUsageHistory(options))?.records).toBe(first?.records);

      // The last line without a newline uses the byte path outside the dense run.
      await appendFile(valid, info(false));
      expect((await readUsageHistory(options))?.records).toEqual([]);
      expect((await readUsageHistory({ sessionsDirectory: directory }))?.records).toHaveLength(invalid.length + 1);
    } finally {
      await sessionCache.dispose();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("counts the same Pi usage sources as the status bar once across forks and imports", async () => {
    const sessionsDirectory = await mkdtemp(join(tmpdir(), "tokyo-usage-"));
    const original = join(sessionsDirectory, "main.jsonl");
    const middle = join(sessionsDirectory, "elsewhere", "fork.jsonl");
    const entry = { ...assistant, parentId: "eecc1122" };
    const now = new Date(2026, 2, 10, 15);
    const options = { sessionsDirectory, now, cachePath: join(sessionsDirectory, "usage-cache.json") };
    const timestamp = new Date(localDate(2026, 2, 9)).toISOString();
    const usage = { input: 40, output: 10, cacheRead: 500, cacheWrite: 5, totalTokens: 555 };
    const other = { input: 2, output: 1 };
    const rows = [
      { type: "usage", kind: "subagent", provider: "anthropic", model: "claude", usage },
      { type: "usage", kind: "cache_warm", provider: "openai", model: "gpt", usage: other },
      { type: "compaction", summary: "x".repeat(70 * 1024), usage: other },
      { type: "branch_summary", usage: other },
      { type: "message", message: {
        role: "toolResult", content: "x".repeat(70 * 1024), timestamp: localDate(2026, 2, 10),
        usage: other, details: { usage },
      } },
      { type: "message", message: { role: "user", usage } },
      { type: "custom", usage },
      { type: "usage", kind: "cache_warm", usage: { input: 0, output: 0, cacheRead: 500 } },
    ].map((entry, i) => JSON.stringify({ id: String(i), timestamp, ...entry })).join("\n");
    try {
      await mkdir(join(sessionsDirectory, "elsewhere"));
      await writeFile(original, session("main", undefined, entry) + rows);
      await writeFile(middle, session("fork", original, entry) + rows);
      const leaf = session("leaf", middle, entry) + rows;
      await writeFile(join(sessionsDirectory, "a.jsonl"), leaf);
      const summary = async () => summarizeUsageHistory((await readUsageHistory(options))!, 3, now);
      const first = await summary();
      expect(first.totalTokens).toBe(84);
      expect(first.daily.map((day) => day.tokens)).toEqual([0, 64, 20]);
      expect(first.models).toEqual([
        { model: "claude", provider: "anthropic", tokens: 55, dailyTokens: [0, 55, 0] },
        { model: "gpt", provider: "openai", tokens: 20, dailyTokens: [0, 3, 17] },
        { model: "Others", provider: "", tokens: 9, dailyTokens: [0, 6, 3] },
      ]);
      vi.mocked(createReadStream).mockClear();
      expect(await summary()).toEqual(first);
      await rm(middle);
      expect(await summary()).toEqual(first);
      expect(createReadStream).not.toHaveBeenCalled();
      await writeFile(join(sessionsDirectory, "copy.jsonl"), leaf);
      expect(await summary()).toEqual(first);
      expect(summarizeUsageHistory((await readUsageHistory({ sessionsDirectory }))!, 3, now)).toEqual(first);
    } finally {
      await rm(sessionsDirectory, { recursive: true, force: true });
    }
  });

  it.each([undefined, "resp-abc"])("recognizes copied replies after deleting the middle fork (response %s)", async (responseId) => {
    const sessionsDirectory = await mkdtemp(join(tmpdir(), "tokyo-usage-"));
    const options = { sessionsDirectory, cachePath: join(sessionsDirectory, "cache.json") };
    const original = join(sessionsDirectory, "z.jsonl");
    const middle = join(sessionsDirectory, "b.jsonl");
    const entry = { ...assistant, parentId: "eecc1122", message: { ...assistant.message, responseId } };
    try {
      await writeFile(original, session("original", undefined, entry));
      await writeFile(middle, session("middle", original, entry));
      await writeFile(join(sessionsDirectory, "a.jsonl"), session("leaf", middle, {
        ...entry, parentId: responseId ? "11223344" : entry.parentId,
      }));
      expect((await readUsageHistory(options))?.records).toHaveLength(1);
      await rm(middle);
      expect((await readUsageHistory(options))?.records).toHaveLength(1);
      expect((await readUsageHistory({ sessionsDirectory }))?.records).toHaveLength(1);
    } finally {
      await rm(sessionsDirectory, { recursive: true, force: true });
    }
  });

  it("retains unrelated and uncertain matches even if another fork has a missing parent", async () => {
    const sessionsDirectory = await mkdtemp(join(tmpdir(), "tokyo-usage-"));
    const missing = join(sessionsDirectory, "missing.jsonl");
    const entry = { ...assistant, parentId: "11223344", message: { ...assistant.message, responseId: "resp-a" } };
    try {
      await writeFile(join(sessionsDirectory, "one.jsonl"), session("one", undefined, entry));
      await writeFile(join(sessionsDirectory, "two.jsonl"), session("two", undefined, entry));
      await writeFile(join(sessionsDirectory, "orphan.jsonl"), session("orphan", missing, {
        ...entry, message: { ...entry.message, responseId: "resp-b" },
      }));
      await writeFile(join(sessionsDirectory, "unconfirmed.jsonl"), session("uncertain", "gone.jsonl", assistant));
      await writeFile(join(sessionsDirectory, "ambiguous.jsonl"), session("ambiguous", "lost.jsonl", entry));
      expect((await readUsageHistory({ sessionsDirectory }))?.records).toHaveLength(5);
    } finally {
      await rm(sessionsDirectory, { recursive: true, force: true });
    }
  });

  it("does not reconnect a missing parent when replies point to conflicting sources", async () => {
    const sessionsDirectory = await mkdtemp(join(tmpdir(), "tokyo-usage-"));
    const a = { ...assistant, parentId: "11111111" };
    const b = { ...a, id: "bbccddee" };
    const extra = JSON.stringify({ type: "usage", id: "aa22", timestamp: a.timestamp, usage: { input: 5 } });
    try {
      await writeFile(join(sessionsDirectory, "a.jsonl"), session("a", undefined, a) + extra);
      await writeFile(join(sessionsDirectory, "b.jsonl"), session("b", undefined, b));
      await writeFile(join(sessionsDirectory, "leaf.jsonl"), session("leaf", "gone.jsonl", a) + JSON.stringify(b) + "\n" + extra);
      const history = await readUsageHistory({ sessionsDirectory });
      expect(history?.records).toHaveLength(6);
    } finally {
      await rm(sessionsDirectory, { recursive: true, force: true });
    }
  });

  it("keeps identical entry IDs and usage in unrelated sessions and imports without a session ID", async () => {
    const sessionsDirectory = await mkdtemp(join(tmpdir(), "tokyo-usage-"));
    try {
      await mkdir(join(sessionsDirectory, "other"));
      await writeFile(join(sessionsDirectory, "run.jsonl"), session("one"));
      await writeFile(join(sessionsDirectory, "other", "run.jsonl"), session("two"));
      await writeFile(join(sessionsDirectory, "a.jsonl"), JSON.stringify(assistant));
      await writeFile(join(sessionsDirectory, "b.jsonl"), JSON.stringify(assistant));
      await writeFile(join(sessionsDirectory, "c.jsonl"), session(" "));
      await writeFile(join(sessionsDirectory, "d.jsonl"), session(" "));

      const history = await readUsageHistory({ sessionsDirectory });

      expect(history?.records.map((entry) => entry.tokens)).toEqual([17, 17, 17, 17, 17, 17]);
    } finally {
      await rm(sessionsDirectory, { recursive: true, force: true });
    }
  });

  it("counts an imported session once and keeps new replies in both copies", async () => {
    const sessionsDirectory = await mkdtemp(join(tmpdir(), "tokyo-usage-"));
    const options = { sessionsDirectory, cachePath: join(sessionsDirectory, "usage-cache.json") };
    const original = join(sessionsDirectory, "run.jsonl");
    const imported = join(sessionsDirectory, "run-1.jsonl");
    const shared = session("original");
    const reply = (id: string, input: number) => JSON.stringify({
      ...assistant,
      id,
      message: { ...assistant.message, usage: { input } },
    }) + "\n";
    try {
      await writeFile(original, shared);
      expect((await readUsageHistory(options))?.records).toHaveLength(1);
      await writeFile(imported, shared);
      expect((await readUsageHistory(options))?.records).toHaveLength(1);

      await writeFile(original, shared + reply("11111111", 21));
      await writeFile(imported, shared + reply("22222222", 32));
      await writeFile(join(sessionsDirectory, "fork.jsonl"), session("fork", imported) + reply("22222222", 32));
      const tokens = async () => (await readUsageHistory(options))?.records
        .map((record) => record.tokens)
        .sort((a, b) => a - b);
      expect(await tokens()).toEqual([17, 21, 32]);
      vi.mocked(createReadStream).mockClear();
      expect(await tokens()).toEqual([17, 21, 32]);
      expect(createReadStream).not.toHaveBeenCalled();
    } finally {
      await rm(sessionsDirectory, { recursive: true, force: true });
    }
  });

  it("keeps fork ancestry when an imported copy resolves its relative parent in a different directory", async () => {
    const sessionsDirectory = await mkdtemp(join(tmpdir(), "tokyo-usage-"));
    try {
      await mkdir(join(sessionsDirectory, "backup"));
      await writeFile(join(sessionsDirectory, "parent.jsonl"), session("parent"));
      const fork = session("fork", "parent.jsonl");
      await writeFile(join(sessionsDirectory, "backup", "fork.jsonl"), fork);
      await writeFile(join(sessionsDirectory, "fork.jsonl"), fork);

      const history = await readUsageHistory({ sessionsDirectory });
      expect(history?.records).toHaveLength(1);
    } finally {
      await rm(sessionsDirectory, { recursive: true, force: true });
    }
  });

  it("counts shared history once across forks, including cached descendants of a deleted parent", async () => {
    const sessionsDirectory = await mkdtemp(join(tmpdir(), "tokyo-usage-"));
    const cachePath = join(sessionsDirectory, "usage-cache.json");
    const original = join(sessionsDirectory, "z.jsonl");
    const fork = join(sessionsDirectory, "b.jsonl");
    try {
      await writeFile(original, session("original"));
      // Pi re-chains parentId when removing labels, preserving the actual message.
      await writeFile(fork, session("fork", original, { ...assistant, parentId: "user" }));
      await writeFile(join(sessionsDirectory, "a.jsonl"), session("grandchild", fork));
      await writeFile(join(sessionsDirectory, "c.jsonl"), session("sibling", original));
      const read = () => readUsageHistory({ sessionsDirectory, cachePath });

      expect((await read())?.records).toHaveLength(1);
      vi.mocked(createReadStream).mockClear();
      expect((await read())?.records).toHaveLength(1);
      await rm(original);
      expect((await read())?.records).toHaveLength(1);
      expect(createReadStream).not.toHaveBeenCalled();
    } finally {
      await rm(sessionsDirectory, { recursive: true, force: true });
    }
  });

  it("keeps distinct messages with the same ID within related sessions", async () => {
    const sessionsDirectory = await mkdtemp(join(tmpdir(), "tokyo-usage-"));
    const original = join(sessionsDirectory, "original.jsonl");
    try {
      await writeFile(original, session("original"));
      const variants = [
        { timestamp: localDate(2026, 2, 10, 9) },
        { responseId: "different-response" },
        { model: "other" },
        { usage: { input: 10, output: 5, cacheWrite: 2, cacheRead: 9 } },
        { usage: { input: 12, output: 5, cacheWrite: 2 } },
        { usage: { input: 7, output: 8, cacheWrite: 2 } },
      ];
      for (const [index, change] of variants.entries()) {
        await writeFile(join(sessionsDirectory, `${index}.jsonl`), session(String(index), original, {
          ...assistant,
          message: { ...assistant.message, ...change },
        }));
      }
      const history = await readUsageHistory({ sessionsDirectory });
      expect(history?.records).toHaveLength(1 + variants.length);
    } finally {
      await rm(sessionsDirectory, { recursive: true, force: true });
    }
  });

  it("recognizes the first valid session header after empty or malformed lines", async () => {
    const sessionsDirectory = await mkdtemp(join(tmpdir(), "tokyo-usage-"));
    const original = join(sessionsDirectory, "original.jsonl");
    try {
      await writeFile(original, session("original"));
      await writeFile(join(sessionsDirectory, "fork.jsonl"), "\n{bad json\n" + session("fork", original));
      const options = { sessionsDirectory, cachePath: join(sessionsDirectory, "cache.json") };
      expect((await readUsageHistory(options))?.records).toHaveLength(1);
      expect((await readUsageHistory(options))?.records).toHaveLength(1);
    } finally {
      await rm(sessionsDirectory, { recursive: true, force: true });
    }
  });

  it("matches an imported parent by its original Pi session ID after a rename", async () => {
    const sessionsDirectory = await mkdtemp(join(tmpdir(), "tokyo-usage-"));
    try {
      const original = "/old/2026-03-10T08-00-00-000Z_original.jsonl";
      await writeFile(join(sessionsDirectory, "backup.jsonl"), session("original"));
      await writeFile(join(sessionsDirectory, "fork.jsonl"), session("fork", original));
      const options = { sessionsDirectory, cachePath: join(sessionsDirectory, "cache.json") };
      expect((await readUsageHistory(options))?.records).toHaveLength(1);
      expect((await readUsageHistory(options))?.records).toHaveLength(1);
    } finally {
      await rm(sessionsDirectory, { recursive: true, force: true });
    }
  });

  it("does not connect a relocated parent to a file with a different session ID", async () => {
    const sessionsDirectory = await mkdtemp(join(tmpdir(), "tokyo-usage-"));
    const name = "2026-03-10T08-00-00-000Z_original.jsonl";
    try {
      await writeFile(join(sessionsDirectory, name), session("unrelated"));
      await writeFile(join(sessionsDirectory, "fork.jsonl"), session("fork", "/old/" + name));
      const history = await readUsageHistory({ sessionsDirectory });
      expect(history?.records).toHaveLength(2);
    } finally {
      await rm(sessionsDirectory, { recursive: true, force: true });
    }
  });

  it("resolves relocated Pi paths without following external files or looping on malformed ancestry", async () => {
    const sessionsDirectory = await mkdtemp(join(tmpdir(), "tokyo-usage-"));
    const name = "2026-03-10T08-00-00-000Z_original.jsonl";
    const a = join(sessionsDirectory, "a.jsonl");
    const b = join(sessionsDirectory, "b.jsonl");
    try {
      await writeFile(join(sessionsDirectory, name), session("original"));
      await writeFile(join(sessionsDirectory, "fork.jsonl"), session("fork", `C:\\old\\${name}`));
      await writeFile(join(sessionsDirectory, "clone.jsonl"), session("clone", `/old/${name}`));
      await writeFile(a, session("a", b));
      await writeFile(b, session("b", a));

      vi.mocked(createReadStream).mockClear();
      const history = await readUsageHistory({ sessionsDirectory });
      expect(history?.records).toHaveLength(2);
      expect(createReadStream).toHaveBeenCalledTimes(5);
    } finally {
      await rm(sessionsDirectory, { recursive: true, force: true });
    }
  });
});
