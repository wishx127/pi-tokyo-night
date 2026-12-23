import { getAgentDir } from "@earendil-works/pi-coding-agent";
import fs from "node:fs";
import path from "node:path";
import { format } from "node:util";
import type { ExtensionErrorSink } from "./errors";

export const EXT_PREFIX = "[pi-tokyo-night]";

export const TOKYO_NIGHT_LOG_FILE = "pi-tokyo-night.log";
export const TOKYO_NIGHT_LOG_MAX_BYTES = 1024 * 1024;

const TOKYO_NIGHT_LOG_RETAIN_BYTES = TOKYO_NIGHT_LOG_MAX_BYTES / 2;
const TOKYO_NIGHT_LOG_BATCH_BYTES = 64 * 1024;
// At most 1 MiB waits in memory and at most 1 MiB is being written. The
// record limit includes both queues; oversized records are written alone.
const TOKYO_NIGHT_LOG_MAX_PENDING_BYTES = TOKYO_NIGHT_LOG_MAX_BYTES;
const TOKYO_NIGHT_LOG_MAX_ENTRIES = 2_048;
const TOKYO_NIGHT_LOG_MAX_PATHS = 128;
const TOKYO_NIGHT_LOG_RETRY_MS = 60_000;
const GLOBAL_WRITER_KEY = Symbol.for("pi-tokyo-night.console-log-writer");
const CONSOLE_WRITER_KEY = Symbol.for("pi-tokyo-night.external-console-writer");

export interface TokyoNightErrorSinkOptions {
  logFilePath?: string;
  appendLine?: (filePath: string, line: string) => void;
  now?: () => Date;
}

interface PendingLogEntry {
  sequence: number;
  filePath: string;
  line: string;
  bytes: number;
}

interface LogFlushWaiter {
  sequence: number;
  resolve(): void;
}

interface DroppedLogEntries {
  filePath: string;
  firstSequence: number;
  count: number;
  crossFileCount?: number;
}

interface LogWriteBatch {
  entries: PendingLogEntry[];
  dropped?: DroppedLogEntries;
}

interface LogWriterState {
  pending: Map<number, PendingLogEntry>;
  pendingBytes: number;
  inFlight: LogWriteBatch | undefined;
  dropped: Map<string, DroppedLogEntries>;
  lastSequence: number;
  scheduled: ReturnType<typeof setImmediate> | undefined;
  draining: boolean;
  preparedDirectories: Set<string>;
  disabledFiles: Set<string>;
  // A writer retained across /reload may predate retry deadlines.
  retryAfter?: Map<string, number>;
  flushWaiters: Set<LogFlushWaiter>;
}

function getLogWriterState(key: typeof GLOBAL_WRITER_KEY | typeof CONSOLE_WRITER_KEY = GLOBAL_WRITER_KEY): LogWriterState {
  const globalObject = globalThis as typeof globalThis & {
    [GLOBAL_WRITER_KEY]?: LogWriterState;
    [CONSOLE_WRITER_KEY]?: LogWriterState;
  };
  return globalObject[key] ??= {
    pending: new Map(),
    pendingBytes: 0,
    inFlight: undefined,
    dropped: new Map(),
    lastSequence: 0,
    scheduled: undefined,
    draining: false,
    preparedDirectories: new Set(),
    disabledFiles: new Set(),
    flushWaiters: new Set(),
  };
}

export function getTokyoNightLogPath(agentDir = getAgentDir()): string {
  return path.join(agentDir, TOKYO_NIGHT_LOG_FILE);
}

function truncateUtf8ToBytes(value: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  const buffer = Buffer.from(value, "utf8");
  if (buffer.byteLength <= maxBytes) return value;

  let end = maxBytes;
  while (end > 0 && (buffer[end] & 0xc0) === 0x80) end -= 1;
  return buffer.subarray(0, end).toString("utf8");
}

function limitLogEntry(line: string, maxBytes: number): string {
  if (Buffer.byteLength(line, "utf8") <= maxBytes) return line;
  const marker = `\n${EXT_PREFIX} log entry truncated to fit the 1 MiB limit.\n`;
  const markerBytes = Buffer.byteLength(marker, "utf8");
  return `${truncateUtf8ToBytes(line, Math.max(0, maxBytes - markerBytes))}${marker}`;
}

async function readRecentLogTail(filePath: string): Promise<string> {
  let file: fs.promises.FileHandle | undefined;
  try {
    const stats = await fs.promises.stat(filePath);
    const bytesToRead = Math.min(stats.size, TOKYO_NIGHT_LOG_RETAIN_BYTES);
    if (bytesToRead === 0) return "";

    const tailStart = stats.size - bytesToRead;
    const boundaryProbeBytes = tailStart > 0 ? 1 : 0;
    const buffer = Buffer.allocUnsafe(bytesToRead + boundaryProbeBytes);
    file = await fs.promises.open(filePath, "r");
    const { bytesRead } = await file.read(
      buffer,
      0,
      buffer.byteLength,
      tailStart - boundaryProbeBytes,
    );
    let retainedBytes = buffer.subarray(boundaryProbeBytes, bytesRead);
    if (boundaryProbeBytes > 0 && buffer[0] !== 0x0a) {
      const firstCompleteLine = retainedBytes.indexOf(0x0a);
      retainedBytes = firstCompleteLine >= 0
        ? retainedBytes.subarray(firstCompleteLine + 1)
        : Buffer.alloc(0);
    }
    return truncateUtf8ToBytes(
      retainedBytes.toString("utf8"),
      TOKYO_NIGHT_LOG_RETAIN_BYTES,
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw error;
  } finally {
    await file?.close();
  }
}

async function replaceLogFile(filePath: string, content: string): Promise<void> {
  const temporaryPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  try {
    await fs.promises.writeFile(temporaryPath, content, "utf8");
    await fs.promises.rename(temporaryPath, filePath);
  } finally {
    try {
      await fs.promises.unlink(temporaryPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
}

async function appendBoundedLogLine(filePath: string, line: string): Promise<void> {
  let currentSize = 0;
  try {
    currentSize = (await fs.promises.stat(filePath)).size;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }

  if (currentSize + Buffer.byteLength(line, "utf8") <= TOKYO_NIGHT_LOG_MAX_BYTES) {
    await fs.promises.appendFile(filePath, line, "utf8");
    return;
  }

  let retained = await readRecentLogTail(filePath);
  if (retained && !retained.endsWith("\n")) retained += "\n";
  const trimMarker = `[${new Date().toISOString()}] WARN ${EXT_PREFIX} log limit reached; discarded oldest log entries.\n`;
  const availableEntryBytes = Math.max(
    0,
    TOKYO_NIGHT_LOG_MAX_BYTES -
      Buffer.byteLength(retained, "utf8") -
      Buffer.byteLength(trimMarker, "utf8"),
  );
  const boundedLine = limitLogEntry(line, availableEntryBytes);
  await replaceLogFile(filePath, `${retained}${trimMarker}${boundedLine}`);
}

function rememberRecentPath(paths: Set<string>, value: string): string | undefined {
  paths.delete(value);
  paths.add(value);
  if (paths.size <= TOKYO_NIGHT_LOG_MAX_PATHS) return;
  const evicted = paths.values().next().value!;
  paths.delete(evicted);
  return evicted;
}

function hasRecentPath(paths: Set<string>, value: string): boolean {
  if (!paths.has(value)) return false;
  rememberRecentPath(paths, value);
  return true;
}

function isLogCoolingDown(state: LogWriterState, filePath: string): boolean {
  if (!hasRecentPath(state.disabledFiles, filePath)) return false;
  if (Date.now() < (state.retryAfter?.get(filePath) ?? 0)) return true;
  state.disabledFiles.delete(filePath);
  state.retryAfter?.delete(filePath);
  // A writer from before /reload may still have the deleted directory cached.
  state.preparedDirectories.delete(path.dirname(filePath));
  return false;
}

function appendLogLine(filePath: string, line: string, state = getLogWriterState()): void {
  if (isLogCoolingDown(state, filePath)) return;
  const sequence = ++state.lastSequence;
  const boundedLine = limitLogEntry(line, TOKYO_NIGHT_LOG_MAX_PENDING_BYTES);
  const bytes = Buffer.byteLength(boundedLine, "utf8");
  const entry = { sequence, filePath, line: boundedLine, bytes };
  while (
    state.pendingBytes + bytes > TOKYO_NIGHT_LOG_MAX_PENDING_BYTES ||
    state.pending.size + (state.inFlight?.entries.length ?? 0) >= TOKYO_NIGHT_LOG_MAX_ENTRIES
  ) {
    const oldest = state.pending.values().next().value;
    if (!oldest) {
      recordDroppedLogEntry(state, entry);
      scheduleLogDrain(state);
      return;
    }
    state.pending.delete(oldest.sequence);
    state.pendingBytes -= oldest.bytes;
    recordDroppedLogEntry(state, oldest);
  }
  state.pending.set(sequence, entry);
  state.pendingBytes += bytes;
  scheduleLogDrain(state);
}

function recordDroppedLogEntry(state: LogWriterState, entry: PendingLogEntry): void {
  const dropped = state.dropped.get(entry.filePath);
  if (dropped) {
    dropped.count++;
    dropped.firstSequence = Math.min(dropped.firstSequence, entry.sequence);
  } else if (state.dropped.size >= TOKYO_NIGHT_LOG_MAX_PATHS) {
    let oldest: DroppedLogEntries | undefined;
    for (const existing of state.dropped.values()) {
      if (!oldest || existing.firstSequence < oldest.firstSequence) oldest = existing;
    }
    // Keep the total loss count without retaining every overflow file path.
    oldest!.count++;
    oldest!.crossFileCount = (oldest!.crossFileCount ?? 0) + 1;
    oldest!.firstSequence = Math.min(oldest!.firstSequence, entry.sequence);
  } else {
    state.dropped.set(entry.filePath, {
      filePath: entry.filePath,
      firstSequence: entry.sequence,
      count: 1,
    });
  }
}

function settleLogFlushWaiters(state: LogWriterState): void {
  const firstPending = state.pending.values().next().value;
  for (const waiter of state.flushWaiters) {
    if (
      (firstPending && firstPending.sequence <= waiter.sequence) ||
      (state.inFlight?.entries[0] && state.inFlight.entries[0].sequence <= waiter.sequence) ||
      (state.inFlight?.dropped && state.inFlight.dropped.firstSequence <= waiter.sequence) ||
      Array.from(state.dropped.values()).some((entry) => entry.firstSequence <= waiter.sequence)
    ) continue;
    state.flushWaiters.delete(waiter);
    waiter.resolve();
  }
}

function takeNextLogWrite(state: LogWriterState): LogWriteBatch | undefined {
  const firstPending = state.pending.values().next().value;
  let firstDropped: DroppedLogEntries | undefined;
  for (const dropped of state.dropped.values()) {
    if (!firstDropped || dropped.firstSequence < firstDropped.firstSequence) firstDropped = dropped;
  }
  if (firstDropped && (!firstPending || firstDropped.firstSequence < firstPending.sequence)) {
    state.dropped.delete(firstDropped.filePath);
    return { entries: [], dropped: firstDropped };
  }
  return firstPending ? { entries: takeLogBatch(state) } : undefined;
}

function takeLogBatch(state: LogWriterState): PendingLogEntry[] {
  const first = state.pending.values().next().value;
  if (!first) return [];
  let flushBoundary = Infinity;
  for (const waiter of state.flushWaiters) {
    if (waiter.sequence >= first.sequence) flushBoundary = Math.min(flushBoundary, waiter.sequence);
  }
  const entries: PendingLogEntry[] = [];
  let bytes = 0;
  for (const entry of state.pending.values()) {
    if (
      entry.filePath !== first.filePath ||
      entry.sequence > flushBoundary ||
      (entries.length > 0 && bytes + entry.bytes > TOKYO_NIGHT_LOG_BATCH_BYTES)
    ) break;
    entries.push(entry);
    bytes += entry.bytes;
    state.pending.delete(entry.sequence);
    state.pendingBytes -= entry.bytes;
    if (bytes >= TOKYO_NIGHT_LOG_BATCH_BYTES) break;
  }
  return entries;
}

function discardPendingLogFile(state: LogWriterState, filePath: string): void {
  let crossFileCount = 0;
  let firstSequence = Infinity;
  for (const dropped of [state.inFlight?.dropped, state.dropped.get(filePath)]) {
    if (dropped?.filePath !== filePath || !dropped.crossFileCount) continue;
    crossFileCount += dropped.crossFileCount;
    firstSequence = Math.min(firstSequence, dropped.firstSequence);
  }
  for (const entry of state.pending.values()) {
    if (entry.filePath !== filePath) continue;
    state.pending.delete(entry.sequence);
    state.pendingBytes -= entry.bytes;
  }
  state.dropped.delete(filePath);
  if (crossFileCount === 0) return;

  let recipient: DroppedLogEntries | undefined;
  for (const dropped of state.dropped.values()) {
    if (state.disabledFiles.has(dropped.filePath)) continue;
    if (!recipient || dropped.firstSequence < recipient.firstSequence) recipient = dropped;
  }
  if (!recipient && state.dropped.size < TOKYO_NIGHT_LOG_MAX_PATHS) {
    for (const entry of state.pending.values()) {
      if (state.disabledFiles.has(entry.filePath)) continue;
      recipient = { filePath: entry.filePath, firstSequence, count: 0 };
      state.dropped.set(entry.filePath, recipient);
      break;
    }
  }
  if (!recipient) return;
  // A failed anchor owns only its local losses; other files still need a notice.
  recipient.count += crossFileCount;
  recipient.crossFileCount = (recipient.crossFileCount ?? 0) + crossFileCount;
  recipient.firstSequence = Math.min(recipient.firstSequence, firstSequence);
}

async function drainLogWrites(state: LogWriterState): Promise<void> {
  while (state.pending.size > 0 || state.dropped.size > 0) {
    const batch = takeNextLogWrite(state)!;
    const filePath = batch.dropped?.filePath ?? batch.entries[0]!.filePath;
    state.inFlight = batch;
    try {
      if (isLogCoolingDown(state, filePath)) {
        discardPendingLogFile(state, filePath);
        continue;
      }
      const directory = path.dirname(filePath);
      if (!hasRecentPath(state.preparedDirectories, directory)) {
        await fs.promises.mkdir(directory, { recursive: true });
        rememberRecentPath(state.preparedDirectories, directory);
      }
      // Ordinary batches fit below the retained half-file. A larger entry is
      // written alone so the file limiter never truncates later batch entries.
      const droppedScope = batch.dropped?.crossFileCount
        ? ` across log files (${batch.dropped.crossFileCount} from other log files)`
        : "";
      const content = batch.dropped
        ? `[${new Date().toISOString()}] WARN ${EXT_PREFIX} dropped ${batch.dropped.count} oldest pending log entries${droppedScope} due to queue limit.\n`
        : batch.entries.length === 1
          ? batch.entries[0]!.line
          : batch.entries.map((entry) => entry.line).join("");
      await appendBoundedLogLine(filePath, content);
    } catch {
      // Never fall back to console: that would reintroduce raw TUI output.
      state.preparedDirectories.delete(path.dirname(filePath));
      const evicted = rememberRecentPath(state.disabledFiles, filePath);
      const retryAfter = state.retryAfter ??= new Map();
      if (evicted !== undefined) retryAfter.delete(evicted);
      retryAfter.set(filePath, Date.now() + TOKYO_NIGHT_LOG_RETRY_MS);
      discardPendingLogFile(state, filePath);
    } finally {
      state.inFlight = undefined;
      settleLogFlushWaiters(state);
    }
  }
}

function scheduleLogDrain(state: LogWriterState): void {
  if (state.scheduled || state.draining) return;
  state.scheduled = setImmediate(() => {
    state.scheduled = undefined;
    state.draining = true;
    void drainLogWrites(state).finally(() => {
      state.draining = false;
      settleLogFlushWaiters(state);
      if (state.pending.size > 0 || state.dropped.size > 0) scheduleLogDrain(state);
    });
  });
}

function flushWriter(state: LogWriterState): Promise<void> {
  return new Promise<void>((resolve) => {
    state.flushWaiters.add({ sequence: state.lastSequence, resolve });
    settleLogFlushWaiters(state);
  });
}

export function flushErrorLogWrites(): Promise<void> {
  return flushWriter(getLogWriterState());
}

// A noisy extension must not evict pending Tokyo Night errors.
export function appendConsoleLog(level: string, message: string): void {
  appendLogLine(
    path.join(getAgentDir(), "console.log"),
    `[${new Date().toISOString()}] ${level} ${message}\n`,
    getLogWriterState(CONSOLE_WRITER_KEY),
  );
}

export function flushConsoleLogWrites(): Promise<void> {
  return flushWriter(getLogWriterState(CONSOLE_WRITER_KEY));
}

export function createTokyoNightErrorSink(
  options: TokyoNightErrorSinkOptions = {},
): ExtensionErrorSink {
  const writeLine = options.appendLine ?? appendLogLine;
  const now = options.now ?? (() => new Date());

  return (err, context): void => {
    try {
      let message: string;
      try {
        message = format(err);
      } catch {
        message = String(err);
      }
      writeLine(
        options.logFilePath ?? getTokyoNightLogPath(),
        `[${now().toISOString()}] ERROR ${EXT_PREFIX} ${context}: ${message}\n`,
      );
    } catch {
      // Error reporting must never reintroduce terminal output or break the TUI.
    }
  };
}
