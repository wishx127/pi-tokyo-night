import { createReadStream } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  readUsageHistory,
  summarizeUsageHistory,
  type UsageHistory,
} from "./usage-history";

vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return { ...fs, createReadStream: vi.fn(fs.createReadStream) };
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
      vi.mocked(createReadStream).mockImplementationOnce(() => {
        throw new Error("Temporary read failure");
      });
      const first = await readUsageHistory({ sessionsDirectory, cachePath });
      const second = await readUsageHistory({ sessionsDirectory, cachePath });

      expect(first?.records.map((record) => record.tokens)).toEqual([20]);
      expect(second?.records.map((record) => record.tokens)).toEqual([10, 20]);
    } finally {
      await rm(sessionsDirectory, { recursive: true, force: true });
    }
  });

  it.each([1, 2])("rebuilds version %i caches even if metadata matches", async (version) => {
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

  function session(id: string, parentSession?: string, entry = assistant): string {
    return JSON.stringify({ type: "session", version: 3, id, parentSession }) + "\n" +
      JSON.stringify(entry) + "\n";
  }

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
        { model: "other" },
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
