import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { hash, randomUUID } from "node:crypto";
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
import { sessionUsage, usageSource } from "./session-usage";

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
  sessionManager?: {
    usesDefaultSessionDir?(): boolean;
    getSessionDir(): string;
  };
  now?: Date;
  signal?: AbortSignal;
  /** Defaults to an extension-owned metadata cache; null disables disk caching. */
  cachePath?: string | null;
  sessionCache?: UsageHistoryCache;
}

// Symbols stay out of the disk cache. Never retain the original message text.
const sourceDigest = Symbol("sourceDigest");
type CachedUsageRecord = UsageRecord & { key?: string; replyIdentity?: string; [sourceDigest]?: string };

type SessionUsage = {
  /** Only check Pi's session header and names for a custom directory. */
  validSessionMetadata?: boolean;
  sessionId?: string;
  parentSession?: string;
  records: CachedUsageRecord[];
};

type CachedFileState = SessionUsage & {
  size: number;
  mtimeMs: number;
};

const USAGE_HISTORY_CACHE_VERSION = 4;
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

/** Find the last local midnight at or before an in-window timestamp. */
function findDayIndex(daily: readonly DailyUsage[], timestamp: number): number {
  let low = 0;
  let high = daily.length;
  while (low + 1 < high) {
    const middle = Math.floor((low + high) / 2);
    if (daily[middle]!.dayStart <= timestamp) low = middle;
    else high = middle;
  }
  return low;
}

/** Summarize Pi session usage by local calendar day. */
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
  if (daily.length === 0) return { totalTokens: 0, daily, models: [] };
  const models = new Map<string, ModelUsage>();
  let dayIndex = 0;
  let model: ModelUsage | undefined;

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

    // Adjacent replies often share a day and model, but sessions can arrive out of order.
    if (
      record.timestamp < daily[dayIndex]!.dayStart ||
      record.timestamp >= (daily[dayIndex + 1]?.dayStart ?? windowEnd)
    ) {
      dayIndex = findDayIndex(daily, record.timestamp);
    }
    daily[dayIndex]!.tokens += record.tokens;

    if (!model || model.provider !== record.provider || model.model !== record.model) {
      const key = `${record.provider}\u0000${record.model}`;
      model = models.get(key);
      if (!model) {
        model = {
          provider: record.provider,
          model: record.model,
          tokens: 0,
          dailyTokens: new Array<number>(daily.length).fill(0),
        };
        models.set(key, model);
      }
    }
    model.tokens += record.tokens;
    model.dailyTokens[dayIndex]! += record.tokens;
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

function parseSessionEntry(line: string, checkHeader: boolean): Record<string, unknown> | undefined | null {
  try {
    const entry: unknown = JSON.parse(line);
    // Like Pi's All list, skip malformed lines but stop at the first non-session entry.
    if (checkHeader && entry && (!isRecord(entry) || entry.type !== "session")) return null;
    return isRecord(entry) ? entry : undefined;
  } catch {
    return undefined;
  }
}

function parseUsageEntry(entry: Record<string, unknown>): CachedUsageRecord | undefined {
  const source = usageSource(entry);
  if (!source) return undefined;
  const usage = sessionUsage(source.usage);
  if (!usage) return undefined;
  const { input, output, cacheWrite } = usage;
  const tokens = input + output + cacheWrite;
  const entryTime = parseTimestamp(entry.timestamp);
  const messageTime = source !== entry ? parseTimestamp(source.timestamp) : undefined;
  const timestamp = messageTime ?? entryTime;
  if (!Number.isFinite(tokens) || tokens <= 0 || timestamp === undefined) return undefined;

  const provider = parseModelIdentity(source.provider);
  const model = parseModelIdentity(source.model);
  if ((source.provider && !provider) || (source.model && !model)) return undefined;
  const kind = entry.type === "usage" && typeof entry.kind === "string"
    ? "usage:" + entry.kind
    : source === entry ? entry.type : source.role;
  const responseId = kind === "assistant" ? parseModelIdentity(source.responseId) : undefined;
  let replyIdentity: string | undefined;
  if (kind === "assistant" && provider && model) {
    // A provider response ID is already part of the key. Otherwise require
    // both original timestamps and the same Pi-generated parent entry ID.
    if (responseId) replyIdentity = "response";
    else if (entryTime && messageTime && typeof entry.parentId === "string" && /^[a-f0-9]{8}$/i.test(entry.parentId)) {
      replyIdentity = "parent:" + entry.parentId;
    }
  }

  return {
    timestamp,
    provider: provider && model ? provider : "",
    model: provider && model ? model : "Others",
    tokens,
    replyIdentity,
    // A fork may re-chain parentId but preserves the original message and usage.
    key: typeof entry.id === "string" && entry.id
      ? JSON.stringify([
        kind, entry.id, entryTime, timestamp, provider, model, responseId,
        input, output, usage.cacheRead, cacheWrite,
      ])
      : undefined,
  };
}

const USAGE_MARKER = Buffer.from('"usage"');
const SESSION_INFO_MARKER = Buffer.from('"session_info"');
const LARGE_ENTRY_PREFIX_BYTES = 64 * 1024;
const SESSION_READ_BYTES = 512 * 1024;
const SHORT_ROW_BYTES = 512;
// A nested message in tool details cannot identify the role of the outer
// message. Discard only unambiguous prefixes, before any nested object.
const DIRECT_MESSAGE_ROLE_PATTERN =
  /^\s*\{[^{}]*"message"\s*:\s*\{\s*"role"\s*:\s*"([^"\\]*)"/;

function shouldDiscardLargeLine(line: string): boolean {
  const directRole = DIRECT_MESSAGE_ROLE_PATTERN.exec(line)?.[1];
  return directRole !== undefined && directRole !== "assistant" && directRole !== "toolResult";
}

async function collectSessionFiles(
  directory: string,
  files: string[],
  signal?: AbortSignal,
  scope: "recursive" | "flat" | "nested" = "nested",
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
      if (entry.isDirectory() && scope !== "flat") {
        await collectSessionFiles(entryPath, files, signal);
      } else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
        files.push(entryPath);
      }
    }
  } catch (error) {
    if (scope !== "nested" && !(isRecord(error) && error.code === "ENOENT")) throw error;
    // Skip unreadable nested directories and continue with the rest of history.
  }
}

async function readSessionFile(
  filePath: string,
  size: number,
  requireHeader: boolean,
  previous: readonly CachedUsageRecord[] | undefined,
  signal?: AbortSignal,
): Promise<SessionUsage | undefined> {
  if (signal?.aborted) return undefined;
  const session: SessionUsage = { records: [] };
  if (requireHeader) session.validSessionMetadata = false;

  let stream: ReturnType<typeof createReadStream> | undefined;
  const abortStream = (): void => {
    stream?.destroy();
  };
  signal?.addEventListener("abort", abortStream, { once: true });
  try {
    // Even an empty file can grow between stat and open. Keep the default
    // read size for small files and batch reads for large sessions.
    stream = createReadStream(filePath, size >= SESSION_READ_BYTES ? { highWaterMark: SESSION_READ_BYTES } : {});
    if (signal?.aborted) {
      stream.destroy();
      return undefined;
    }
    let parts: Buffer[] = [];
    let pendingBytes = 0;
    let discardLine = false;
    let awaitingHeader = true;
    const consume = (line: string, reuse: boolean): boolean => {
      const checkHeader = requireHeader && awaitingHeader;
      if (!checkHeader && !line.includes('"usage"') &&
          !(awaitingHeader && line.includes('"session"')) && !(requireHeader && line.includes('"session_info"'))) {
        return true;
      }
      // Growth alone cannot rule out edits. Verify the actual row before
      // reuse. For long or densely packed rows direct parsing costs less.
      const digest = previous && reuse && !awaitingHeader ? hash("sha256", line, "base64") : undefined;
      if (digest) {
        const cached = previous?.[session.records.length];
        if (cached?.[sourceDigest] === digest) {
          session.records.push(cached);
          return true;
        }
      }
      const entry = parseSessionEntry(line, checkHeader);
      if (entry === null) return false;
      if (!entry) return true;
      if (checkHeader) session.validSessionMetadata = true;
      // Pi's /resume skips the whole session if name?.trim() would fail.
      if (requireHeader && entry.type === "session_info" && entry.name != null && typeof entry.name !== "string") {
        session.validSessionMetadata = false;
        session.records.length = 0;
        return false;
      }
      if (awaitingHeader && entry.type === "session" && typeof entry.id === "string") {
        session.sessionId = entry.id;
        if (typeof entry.parentSession === "string") session.parentSession = entry.parentSession;
      }
      awaitingHeader = false;
      const parsed = parseUsageEntry(entry);
      if (parsed) {
        if (digest) parsed[sourceDigest] = digest;
        session.records.push(parsed);
      }
      return true;
    };

    const consumeBytes = (line: Buffer): boolean => {
      if (!awaitingHeader && !line.includes(USAGE_MARKER) && !(requireHeader && line.includes(SESSION_INFO_MARKER))) return true;
      return consume(line.toString("utf8"), line.length <= SHORT_ROW_BYTES);
    };

    for await (const chunk of stream) {
      if (signal?.aborted) {
        stream.destroy();
        return undefined;
      }
      const bytes: Buffer = chunk;
      // Decode dense runs once. Leave incomplete UTF-8 and JSON at chunk
      // boundaries to the same byte assembly as large tool results.
      const first = bytes.indexOf(10);
      const second = first >= 0 && first < SHORT_ROW_BYTES ? bytes.indexOf(10, first + 1) : -1;
      const bulkEnd = second >= 0 && second - first <= SHORT_ROW_BYTES ? bytes.lastIndexOf(10) : -1;
      let offset = 0;
      while (offset < bytes.length) {
        if (offset < bulkEnd && !discardLine && !parts.length) {
          const text = bytes.toString("utf8", offset, bulkEnd + 1);
          let start = 0;
          while (start < text.length) {
            const end = text.indexOf("\n", start);
            if (!consume(text.slice(start, end), false)) return session;
            start = end + 1;
          }
          offset = bulkEnd + 1;
          continue;
        }
        const newline = bytes.indexOf(10, offset);
        const part = bytes.subarray(offset, newline < 0 ? bytes.length : newline);
        if (!discardLine && !(requireHeader && awaitingHeader) &&
            pendingBytes < LARGE_ENTRY_PREFIX_BYTES && pendingBytes + part.length >= LARGE_ENTRY_PREFIX_BYTES) {
          const prefix = part.subarray(0, LARGE_ENTRY_PREFIX_BYTES - pendingBytes);
          discardLine = shouldDiscardLargeLine((parts.length ? Buffer.concat([...parts, prefix]) : prefix).toString("utf8"));
        }
        if (newline < 0) {
          if (!discardLine) {
            parts.push(part);
            pendingBytes += part.length;
          }
          break;
        }
        if (discardLine) awaitingHeader = false;
        else if (!consumeBytes(parts.length ? Buffer.concat([...parts, part]) : part)) return session;
        if (parts.length) parts = [];
        pendingBytes = 0;
        discardLine = false;
        offset = newline + 1;
      }
    }
    if (parts.length && !discardLine && !signal?.aborted) consumeBytes(Buffer.concat(parts));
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
    (record.key === undefined || typeof record.key === "string") &&
    (record.replyIdentity === undefined || typeof record.replyIdentity === "string")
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
      validSessionMetadata: typeof entry.validSessionMetadata === "boolean" ? entry.validSessionMetadata : undefined,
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

// writeFile awaits each chunk, leaving time for input and repainting even
// when a single session accounts for most of the cache.
function* encodeUsageHistoryCache(states: Map<string, CachedFileState>): Generator<string> {
  const batchSize = 256;
  let chunk = `{"version":${USAGE_HISTORY_CACHE_VERSION},"files":{`;
  let separator = "";
  for (const [path, { records, ...metadata }] of states) {
    chunk += `${separator}${JSON.stringify(path)}:${JSON.stringify(metadata).slice(0, -1)},"records":[`;
    separator = ",";
    // Check the chunk size even for sessions with only a header.
    let offset = 0;
    do {
      if (offset > 0) chunk += ",";
      chunk += JSON.stringify(records.slice(offset, offset + batchSize)).slice(1, -1);
      offset += batchSize;
      if (chunk.length >= 128 * 1024) {
        yield chunk;
        chunk = "";
      }
    } while (offset < records.length);
    chunk += "]}";
  }
  yield chunk + "}}";
}

async function saveUsageHistoryCache(
  cachePath: string,
  states: Map<string, CachedFileState>,
): Promise<void> {
  await mkdir(dirname(cachePath), { recursive: true });
  const temporaryPath = `${cachePath}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporaryPath, encodeUsageHistoryCache(states), "utf8");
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
  const missingParents = new Set<string>();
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
    if (!sessions.has(parent)) missingParents.add(parent);
    const source = rootOf(path);
    const destination = rootOf(parent);
    if (source !== destination) parents.set(source, destination);
  }

  // A missing intermediate fork can split a family. Only an identified assistant
  // reply can reconnect it, and all matches must agree on one intact source.
  const knownRecords = new Map<string, { root: string; identity?: string } | null>();
  const origins = new Map<string, string | null>();
  if (missingParents.size) {
    for (const [path, session] of sessions) {
      const root = rootOf(path);
      if (!session.sessionId?.trim() || missingParents.has(root)) continue;
      for (const { key, replyIdentity } of session.records) {
        if (!key) continue;
        const known = knownRecords.get(key);
        if (known === undefined) knownRecords.set(key, { root, identity: replyIdentity });
        else if (known && (known.root !== root || known.identity !== replyIdentity)) knownRecords.set(key, null);
      }
    }
    for (const [path, session] of sessions) {
      const orphan = rootOf(path);
      if (!missingParents.has(orphan)) continue;
      for (const { key, replyIdentity } of session.records) {
        if (!key || !replyIdentity) continue;
        const known = knownRecords.get(key);
        if (known === undefined || (known && known.identity !== replyIdentity)) continue;
        const previous = origins.get(orphan);
        if (known && previous === undefined) origins.set(orphan, known.root);
        else if (!known || previous !== known.root) origins.set(orphan, null);
      }
    }
  }
  const groups = new Map<string, Set<string>>();
  const result: UsageRecord[] = [];
  for (const [filePath, session] of sessions) {
    const source = rootOf(filePath);
    const origin = origins.get(source);
    const seen = groups.get(source) ?? new Set<string>();
    groups.set(source, seen);

    for (const { key, timestamp, provider, model, tokens } of session.records) {
      if (key) {
        if (seen.has(key)) continue;
        seen.add(key);
        if (origin && knownRecords.get(key)?.root === origin) continue;
      }
      result.push({ timestamp, provider, model, tokens });
    }
  }
  return result;
}

const SESSION_SCAN_CONCURRENCY = 4;

async function scanSessionFile(
  filePath: string,
  cached: CachedFileState | undefined,
  requireHeader: boolean,
  live: boolean,
  signal?: AbortSignal,
): Promise<SessionUsage | CachedFileState | undefined> {
  let before: { size: number; mtimeMs: number };
  try {
    before = cacheFingerprint(await stat(filePath));
  } catch {
    return undefined;
  }
  if (cached && (cached.validSessionMetadata !== undefined) === requireHeader &&
      cached.size === before.size && cached.mtimeMs === before.mtimeMs) {
    return cached;
  }

  const previous = live && before.size >= SESSION_READ_BYTES ? cached?.records ?? [] : undefined;
  const parsed = await readSessionFile(filePath, before.size, requireHeader, previous, signal);
  if (!parsed || signal?.aborted) return undefined;
  try {
    const after = cacheFingerprint(await stat(filePath));
    if (after.size === before.size && after.mtimeMs === before.mtimeMs) {
      return { ...before, ...parsed };
    }
  } catch {
    // A live append or deletion remains usable for this view, but is not cached.
  }
  return parsed;
}

type UsageSnapshot = {
  sessionsDirectory: string;
  cachePath: string | null;
  files: Map<string, CachedFileState>;
  records: readonly UsageRecord[];
  retrySave?: boolean;
};

/** One owner per live Pi session, shared across Studio openings. */
export class UsageHistoryCache {
  private snapshot?: UsageSnapshot;
  private scan?: AbortController;
  private pending?: { path: string; files: Map<string, CachedFileState> };
  private writing?: Promise<void>;
  private disposed = false;

  begin(sessionsDirectory: string, cachePath: string | null, signal?: AbortSignal) {
    this.scan?.abort();
    this.scan = new AbortController();
    if (this.disposed) this.scan.abort();
    const previous = this.snapshot;
    return {
      signal: signal ? AbortSignal.any([signal, this.scan.signal]) : this.scan.signal,
      previous: previous?.sessionsDirectory === sessionsDirectory && previous.cachePath === cachePath
        ? previous : undefined,
    };
  }

  remember(snapshot: UsageSnapshot | undefined): void {
    this.snapshot = snapshot;
  }

  save(path: string, files: Map<string, CachedFileState>): void {
    this.pending = { path, files };
    this.writing ??= this.drain();
  }

  private async drain(): Promise<void> {
    // Let Studio receive the result first. Only the latest pending view needs saving.
    await new Promise<void>((resolve) => setImmediate(resolve));
    while (this.pending) {
      const { path, files } = this.pending;
      this.pending = undefined;
      await saveUsageHistoryCache(path, files).catch(() => {
        if (this.snapshot?.files === files) this.snapshot.retrySave = true;
      });
    }
    this.writing = undefined;
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.scan?.abort();
    this.snapshot = undefined;
    await this.writing;
  }
}

/** Read reported usage in Pi's All sessions scope, or an explicit directory tree. */
export async function readUsageHistory(
  options: ReadUsageHistoryOptions = {},
): Promise<UsageHistory | null> {
  if (options.signal?.aborted) return null;
  const now = options.now ?? new Date();
  // Pi stores default sessions by project, but lists a custom directory non-recursively.
  const manager = options.sessionManager;
  const customDirectory = options.sessionsDirectory === undefined && manager?.usesDefaultSessionDir?.() === false
    ? manager.getSessionDir() || undefined
    : undefined;
  const directory = options.sessionsDirectory ?? customDirectory;
  const sessionsDirectory = directory ?? join(getAgentDir(), "sessions");
  const cachePath = options.cachePath === undefined
    ? directory === undefined
      ? getUsageHistoryCachePath()
      : null
    : options.cachePath;
  const request = options.sessionCache?.begin(sessionsDirectory, cachePath, options.signal);
  const signal = request?.signal ?? options.signal;
  const files: string[] = [];
  await collectSessionFiles(sessionsDirectory, files, signal, customDirectory ? "flat" : "recursive");
  if (signal?.aborted) return null;

  const snapshot = request?.previous;
  const previous = snapshot?.files ?? (cachePath ? await loadUsageHistoryCache(cachePath) : new Map<string, CachedFileState>());
  if (signal?.aborted) return null;

  files.sort();
  // Bound open streams and abort listeners. Merge in filename order even
  // when a large session finishes after later files.
  const results = new Array<SessionUsage | CachedFileState | undefined>(files.length);
  let next = 0;
  const scan = async () => {
    while (next < files.length && !signal?.aborted) {
      const index = next++;
      const filePath = files[index]!;
      results[index] = await scanSessionFile(filePath, previous.get(filePath), !!customDirectory, !!options.sessionCache, signal);
    }
  };
  await Promise.all(Array.from({ length: Math.min(files.length, SESSION_SCAN_CONCURRENCY) }, scan));
  if (signal?.aborted) return null;
  const dirty = previous.size !== files.length ||
    files.some((path, index) => !results[index] || results[index] !== previous.get(path));
  if (snapshot && !dirty) {
    if (cachePath && snapshot.retrySave) {
      snapshot.retrySave = false;
      options.sessionCache?.save(cachePath, previous);
    }
    return { records: snapshot.records, collectedAt: now.getTime() };
  }

  const current = new Map<string, CachedFileState>();
  const sessions = new Map<string, SessionUsage>();
  for (const [index, filePath] of files.entries()) {
    const result = results[index];
    if (!result) continue;
    if (result.validSessionMetadata !== false) sessions.set(sessionPath(resolve(filePath)), result);
    if ("mtimeMs" in result) current.set(filePath, result);
  }

  const records = dedupeUsageRecords(sessions);
  if (options.sessionCache) {
    // Never reuse a partial view when a file changed during its read.
    options.sessionCache.remember(current.size === files.length
      ? { sessionsDirectory, cachePath, files: current, records }
      : undefined);
    if (cachePath && dirty) options.sessionCache.save(cachePath, current);
  } else if (cachePath && dirty) {
    await saveUsageHistoryCache(cachePath, current).catch(() => {
      // Cache failures only make a later Dashboard open slower.
    });
    if (signal?.aborted) return null;
  }

  return { records, collectedAt: now.getTime() };
}
