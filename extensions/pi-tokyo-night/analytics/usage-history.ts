import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { createReadStream } from "node:fs";
import {
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { dirname, join, posix, resolve, win32 } from "node:path";

export type DashboardRange = 3 | 7 | 30 | "all";

export interface UsageRecord {
  timestamp: number;
  provider: string;
  model: string;
  tokens: number;
}

export interface UsageHistory {
  records: readonly UsageRecord[];
  /** Local wall-clock time at which the session history was scanned. */
  collectedAt?: number;
}

export interface DailyUsage {
  dayStart: number;
  tokens: number;
}

export interface ModelUsage {
  provider: string;
  model: string;
  tokens: number;
  /** Token usage per selected natural-day bucket. */
  dailyTokens: number[];
}

export interface UsageDashboardSummary {
  totalTokens: number;
  daily: readonly DailyUsage[];
  models: readonly ModelUsage[];
}

export interface ReadUsageHistoryOptions {
  sessionsDirectory?: string;
  now?: Date;
  signal?: AbortSignal;
  /** Defaults to an extension-owned metadata cache; null disables caching. */
  cachePath?: string | null;
}

type CachedUsageRecord = UsageRecord & { key?: string };

type SessionUsage = {
  sessionId?: string;
  parentSession?: string;
  records: CachedUsageRecord[];
};

type CachedFileState = SessionUsage & {
  size: number;
  mtimeMs: number;
};

const USAGE_HISTORY_CACHE_VERSION = 3;
const WINDOWS_RENAME_RETRY_DELAYS_MS = [50, 100, 200, 400] as const;

export function getUsageHistoryCachePath(agentDir = getAgentDir()): string {
  return join(agentDir, "extensions", "pi-tokyo-night-usage-history-cache.json");
}

function startOfDay(value: Date): number {
  const date = new Date(value);
  date.setHours(0, 0, 0, 0);
  return date.getTime();
}

function dayStartOffset(today: Date, offset: number): number {
  const date = new Date(today);
  date.setDate(date.getDate() + offset);
  date.setHours(0, 0, 0, 0);
  return date.getTime();
}

/** Summarize directly attributable assistant-message usage by local calendar day. */
export function summarizeUsageHistory(
  history: UsageHistory,
  range: DashboardRange,
  now = new Date(),
): UsageDashboardSummary {
  const windowEnd = dayStartOffset(now, 1);
  const firstTimestamp = range === "all"
    ? history.records.reduce<number | undefined>((earliest, record) => {
      if (
        !Number.isFinite(record.timestamp) ||
        !Number.isFinite(record.tokens) ||
        record.tokens <= 0 ||
        record.timestamp >= windowEnd
      ) {
        return earliest;
      }
      return earliest === undefined || record.timestamp < earliest
        ? record.timestamp
        : earliest;
    }, undefined)
    : undefined;
  const windowStart = range === "all"
    ? firstTimestamp === undefined
      ? startOfDay(now)
      : startOfDay(new Date(firstTimestamp))
    : dayStartOffset(now, 1 - range);
  const daily: DailyUsage[] = [];
  for (const day = new Date(windowStart); day.getTime() < windowEnd; day.setDate(day.getDate() + 1)) {
    day.setHours(0, 0, 0, 0);
    daily.push({ dayStart: day.getTime(), tokens: 0 });
  }
  const dailyIndex = new Map(daily.map((day, index) => [day.dayStart, index]));
  const models = new Map<string, ModelUsage>();

  for (const record of history.records) {
    if (
      !Number.isFinite(record.timestamp) ||
      !Number.isFinite(record.tokens) ||
      record.tokens <= 0 ||
      record.timestamp < windowStart ||
      record.timestamp >= windowEnd
    ) {
      continue;
    }

    const dayIndex = dailyIndex.get(startOfDay(new Date(record.timestamp)));
    if (dayIndex === undefined) continue;
    daily[dayIndex]!.tokens += record.tokens;

    const key = `${record.provider}\u0000${record.model}`;
    const existing = models.get(key);
    if (existing) {
      existing.tokens += record.tokens;
      existing.dailyTokens[dayIndex]! += record.tokens;
    } else {
      const dailyTokens = new Array<number>(daily.length).fill(0);
      dailyTokens[dayIndex] = record.tokens;
      models.set(key, {
        provider: record.provider,
        model: record.model,
        tokens: record.tokens,
        dailyTokens,
      });
    }
  }

  const modelDistribution = Array.from(models.values()).sort((left, right) =>
    right.tokens - left.tokens ||
    left.provider.localeCompare(right.provider) ||
    left.model.localeCompare(right.model)
  );

  return {
    totalTokens: daily.reduce((total, day) => total + day.tokens, 0),
    daily,
    models: modelDistribution,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function finiteNonNegative(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : undefined;
}

function parseModelIdentity(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.trim();
  return normalized.length > 0 && !/[\u0000-\u001F\u007F-\u009F]/.test(normalized)
    ? normalized
    : undefined;
}

function parseTimestamp(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return value;
  }
  if (typeof value !== "string") return undefined;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function parseSessionEntry(line: string, awaitingHeader: boolean): Record<string, unknown> | undefined {
  // Skip the large tool-result and user-content lines that dominate session
  // histories before parsing JSON. The shape check below rejects false matches.
  if (!awaitingHeader && (!line.includes('"role"') || !line.includes('"assistant"'))) return undefined;
  try {
    const entry: unknown = JSON.parse(line);
    return isRecord(entry) ? entry : undefined;
  } catch {
    return undefined;
  }
}

function parseAssistantUsageEntry(entry: Record<string, unknown>): CachedUsageRecord | undefined {
  if (entry.type !== "message" || !isRecord(entry.message)) {
    return undefined;
  }

  const message = entry.message;
  if (message.role !== "assistant" || !isRecord(message.usage)) {
    return undefined;
  }
  const provider = parseModelIdentity(message.provider);
  const model = parseModelIdentity(message.model);
  if (!provider || !model) return undefined;

  const input = finiteNonNegative(message.usage.input) ?? 0;
  const output = finiteNonNegative(message.usage.output) ?? 0;
  const cacheWrite = finiteNonNegative(message.usage.cacheWrite) ?? 0;
  const tokens = input + output + cacheWrite;
  const timestamp = parseTimestamp(message.timestamp) ?? parseTimestamp(entry.timestamp);
  if (tokens <= 0 || timestamp === undefined) return undefined;

  return {
    timestamp,
    provider,
    model,
    tokens,
    // A fork may re-chain parentId but preserves the original message and usage.
    key: typeof entry.id === "string" && entry.id
      ? JSON.stringify([entry.id, parseTimestamp(entry.timestamp), timestamp, provider, model, input, output, cacheWrite])
      : undefined,
  };
}

const MAX_NON_ASSISTANT_PREFIX_CHARS = 64 * 1024;
// Normal Pi entries put `role` first. If a differently ordered message object
// has not exposed that role yet, keep buffering: it may be a valid large
// assistant response rather than an ignorable tool result.
const DIRECT_MESSAGE_ROLE_PATTERN =
  /"message"\s*:\s*\{\s*"role"\s*:\s*"([^"\\]*)"/;
const MESSAGE_OBJECT_PATTERN = /"message"\s*:\s*\{/;

function shouldDiscardLargeLine(line: string): boolean {
  const directRole = DIRECT_MESSAGE_ROLE_PATTERN.exec(line)?.[1];
  if (directRole !== undefined) return directRole !== "assistant";
  return !MESSAGE_OBJECT_PATTERN.test(line);
}

async function collectSessionFiles(
  directory: string,
  files: string[],
  signal?: AbortSignal,
  required = false,
): Promise<void> {
  if (signal?.aborted) return;
  try {
    const entries = await readdir(directory, {
      encoding: "utf8",
      withFileTypes: true,
    });
    for (const entry of entries) {
      if (signal?.aborted) return;
      const entryPath = join(directory, entry.name);
      if (entry.isDirectory()) {
        await collectSessionFiles(entryPath, files, signal);
      } else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
        files.push(entryPath);
      }
    }
  } catch (error) {
    if (required) throw error;
    // Skip unreadable nested directories and continue with the rest of history.
  }
}

async function readSessionFile(
  filePath: string,
  signal?: AbortSignal,
): Promise<SessionUsage | undefined> {
  if (signal?.aborted) return undefined;
  const session: SessionUsage = { records: [] };

  let stream: ReturnType<typeof createReadStream> | undefined;
  const abortStream = (): void => {
    stream?.destroy();
  };
  signal?.addEventListener("abort", abortStream, { once: true });
  try {
    stream = createReadStream(filePath, { encoding: "utf8" });
    if (signal?.aborted) {
      stream.destroy();
      return undefined;
    }
    let line = "";
    let discardLine = false;
    let awaitingHeader = true;
    const appendChunk = (chunk: string): void => {
      if (discardLine) return;
      line += chunk;
      if (
        line.length >= MAX_NON_ASSISTANT_PREFIX_CHARS &&
        shouldDiscardLargeLine(line)
      ) {
        line = "";
        discardLine = true;
      }
    };
    const finishLine = (): void => {
      if (!discardLine) {
        const entry = parseSessionEntry(line, awaitingHeader);
        if (entry) {
          if (awaitingHeader && entry.type === "session" && typeof entry.id === "string") {
            session.sessionId = entry.id;
            if (typeof entry.parentSession === "string") session.parentSession = entry.parentSession;
          }
          awaitingHeader = false;
          const parsed = parseAssistantUsageEntry(entry);
          if (parsed) session.records.push(parsed);
        }
      } else {
        awaitingHeader = false;
      }
      line = "";
      discardLine = false;
    };

    for await (const chunk of stream) {
      if (signal?.aborted) {
        stream.destroy();
        return undefined;
      }
      const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      let offset = 0;
      for (;;) {
        const newline = text.indexOf("\n", offset);
        if (newline === -1) {
          appendChunk(text.slice(offset));
          break;
        }
        appendChunk(text.slice(offset, newline));
        finishLine();
        offset = newline + 1;
      }
    }
    if (line.length > 0 && !signal?.aborted) finishLine();
  } catch {
    // Do not cache an empty or partial read under an unchanged fingerprint.
    return undefined;
  } finally {
    signal?.removeEventListener("abort", abortStream);
    stream?.destroy();
  }
  return signal?.aborted ? undefined : session;
}

function isCachedUsageRecord(value: unknown): value is CachedUsageRecord {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const record = value as Partial<CachedUsageRecord>;
  return (
    typeof record.timestamp === "number" && Number.isFinite(record.timestamp) &&
    typeof record.provider === "string" &&
    typeof record.model === "string" &&
    typeof record.tokens === "number" && Number.isFinite(record.tokens) &&
    (record.key === undefined || typeof record.key === "string")
  );
}

async function loadUsageHistoryCache(cachePath: string): Promise<Map<string, CachedFileState>> {
  let payload: unknown;
  try {
    payload = JSON.parse(await readFile(cachePath, "utf8"));
  } catch {
    return new Map();
  }
  if (
    typeof payload !== "object" || payload === null || Array.isArray(payload) ||
    (payload as { version?: unknown }).version !== USAGE_HISTORY_CACHE_VERSION
  ) {
    return new Map();
  }
  const files = (payload as { files?: unknown }).files;
  if (typeof files !== "object" || files === null || Array.isArray(files)) {
    return new Map();
  }

  const cache = new Map<string, CachedFileState>();
  for (const [filePath, value] of Object.entries(files as Record<string, unknown>)) {
    if (typeof value !== "object" || value === null || Array.isArray(value)) continue;
    const entry = value as Partial<CachedFileState>;
    if (
      typeof entry.size !== "number" || !Number.isFinite(entry.size) ||
      typeof entry.mtimeMs !== "number" || !Number.isFinite(entry.mtimeMs) ||
      (entry.sessionId !== undefined && typeof entry.sessionId !== "string") ||
      (entry.parentSession !== undefined && typeof entry.parentSession !== "string") ||
      !Array.isArray(entry.records) || !entry.records.every(isCachedUsageRecord)
    ) {
      continue;
    }
    cache.set(filePath, {
      size: entry.size,
      mtimeMs: entry.mtimeMs,
      sessionId: entry.sessionId,
      parentSession: entry.parentSession,
      records: entry.records,
    });
  }
  return cache;
}

const wait = (milliseconds: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, milliseconds));

async function renameCacheFile(source: string, destination: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await rename(source, destination);
      return;
    } catch (error) {
      const delay = WINDOWS_RENAME_RETRY_DELAYS_MS[attempt];
      const code = typeof error === "object" && error !== null
        ? (error as { code?: unknown }).code
        : undefined;
      if (
        process.platform !== "win32" ||
        delay === undefined ||
        (code !== "EBUSY" && code !== "EACCES" && code !== "EPERM")
      ) {
        throw error;
      }
      await wait(delay);
    }
  }
}

async function saveUsageHistoryCache(
  cachePath: string,
  states: Map<string, CachedFileState>,
): Promise<void> {
  const files: Record<string, CachedFileState> = {};
  for (const [filePath, state] of states) files[filePath] = state;

  await mkdir(dirname(cachePath), { recursive: true });
  const temporaryPath = `${cachePath}.${process.pid}.${Date.now()}.tmp`;
  try {
    await writeFile(
      temporaryPath,
      JSON.stringify({ version: USAGE_HISTORY_CACHE_VERSION, files }),
      "utf8",
    );
    await renameCacheFile(temporaryPath, cachePath);
  } catch (error) {
    await rm(temporaryPath, { force: true }).catch(() => {});
    throw error;
  }
}

function cacheFingerprint(metadata: { size: number; mtimeMs: number }): {
  size: number;
  mtimeMs: number;
} {
  return {
    size: metadata.size,
    mtimeMs: metadata.mtimeMs,
  };
}

function sessionPath(filePath: string): string {
  return /^[a-z]:[\\/]|^[/\\]{2}/i.test(filePath)
    ? win32.normalize(filePath).toLowerCase()
    : posix.normalize(filePath);
}

function dedupeUsageRecords(sessions: Map<string, SessionUsage>): UsageRecord[] {
  // A reimported parent may have a new filename. Only trust the ID in a
  // missing Pi path if a session header confirms it.
  const byId = new Map<string, string>();
  for (const [path, { sessionId }] of sessions) {
    if (sessionId?.trim()) byId.set(sessionId, path);
  }

  // /import preserves the session ID even when Pi renames the file. Connect
  // every copy's ancestry before counting any messages, regardless of scan order.
  const parents = new Map<string, string>();
  function rootOf(path: string): string {
    const id = sessions.get(path)?.sessionId;
    let root = id?.trim() ? `id:${id}` : path;
    const chain: string[] = [];
    while (parents.has(root)) {
      chain.push(root);
      root = parents.get(root)!;
    }
    for (const key of chain) parents.set(key, root);
    return root;
  }

  for (const [path, { parentSession }] of sessions) {
    if (!parentSession) continue;
    const target = sessionPath(win32.isAbsolute(parentSession)
      ? parentSession
      : resolve(dirname(path), parentSession.replaceAll("\\", "/")));
    const match = /^\d{4}-\d\d-\d\dt\d\d-\d\d-\d\d-\d{3}z_(.+)\.jsonl$/i.exec(win32.basename(parentSession));
    const parent = !sessions.has(target) && match ? byId.get(match[1]) ?? target : target;
    const source = rootOf(path);
    const destination = rootOf(parent);
    if (source !== destination) parents.set(source, destination);
  }

  const groups = new Map<string, Set<string>>();
  const result: UsageRecord[] = [];
  for (const [filePath, session] of sessions) {
    const source = rootOf(filePath);
    const seen = groups.get(source) ?? new Set<string>();
    groups.set(source, seen);

    for (const { key, timestamp, provider, model, tokens } of session.records) {
      if (key) {
        if (seen.has(key)) continue;
        seen.add(key);
      }
      result.push({ timestamp, provider, model, tokens });
    }
  }
  return result;
}

/** Read directly attributable assistant usage from every local Pi session. */
export async function readUsageHistory(
  options: ReadUsageHistoryOptions = {},
): Promise<UsageHistory | null> {
  const now = options.now ?? new Date();
  const sessionsDirectory = options.sessionsDirectory ?? join(getAgentDir(), "sessions");
  const cachePath = options.cachePath === undefined
    ? options.sessionsDirectory === undefined
      ? getUsageHistoryCachePath()
      : null
    : options.cachePath;
  const files: string[] = [];
  await collectSessionFiles(sessionsDirectory, files, options.signal, true);
  if (options.signal?.aborted) return null;

  const previous = cachePath ? await loadUsageHistoryCache(cachePath) : new Map();
  if (options.signal?.aborted) return null;

  files.sort();
  const current = new Map<string, CachedFileState>();
  const sessions = new Map<string, SessionUsage>();
  const scannedFiles = new Set<string>();
  let dirty = false;

  for (const filePath of files) {
    if (options.signal?.aborted) return null;
    let before: { size: number; mtimeMs: number };
    try {
      before = cacheFingerprint(await stat(filePath));
    } catch {
      dirty = true;
      continue;
    }
    scannedFiles.add(filePath);

    const cached = previous.get(filePath);
    const path = sessionPath(resolve(filePath));
    if (cached && cached.size === before.size && cached.mtimeMs === before.mtimeMs) {
      current.set(filePath, cached);
      sessions.set(path, cached);
      continue;
    }

    dirty = true;
    const parsed = await readSessionFile(filePath, options.signal);
    if (options.signal?.aborted) return null;
    if (!parsed) continue;
    sessions.set(path, parsed);

    try {
      const after = cacheFingerprint(await stat(filePath));
      if (after.size === before.size && after.mtimeMs === before.mtimeMs) {
        current.set(filePath, { ...before, ...parsed });
      }
    } catch {
      // A live append or deletion remains usable for this view, but is not cached.
    }
  }

  for (const filePath of previous.keys()) {
    if (!scannedFiles.has(filePath)) dirty = true;
  }

  if (cachePath && dirty && !options.signal?.aborted) {
    await saveUsageHistoryCache(cachePath, current).catch(() => {
      // Cache failures only make a later Dashboard open slower.
    });
    if (options.signal?.aborted) return null;
  }

  return {
    records: dedupeUsageRecords(sessions),
    collectedAt: now.getTime(),
  };
}
