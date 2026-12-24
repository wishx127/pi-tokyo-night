import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { TokyoConfig } from "../core/config";
import { getAssistantProgress, invalidateSessionStats, type LiveSessionUsage } from "../ui/status-bar";

const MIN_OUTPUT_TPS_INTERVAL_MS = 100;
const MAX_OUTPUT_TPS = 10_000;
const LIVE_USAGE_RECONCILE_BASE_DELAY_MS = 50;
const LIVE_USAGE_RECONCILE_MAX_DELAY_MS = 800;
const LIVE_USAGE_RECONCILE_MAX_ATTEMPTS = 20;
const USAGE_READ_RETRY_DELAYS_MS = [250, 1000, 3000] as const;

type Reply = { responseId?: string; timestamp: number };

interface LiveUsageOptions {
  getContext(): ExtensionContext;
  getConfig(): Readonly<TokyoConfig>;
  isCurrent(): boolean;
  requestRender(): void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function finiteNonNegative(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : undefined;
}

function normalizeLiveUsage(value: unknown): LiveSessionUsage | undefined {
  if (!isRecord(value)) return undefined;
  const cost = isRecord(value.cost) ? finiteNonNegative(value.cost.total) : undefined;
  const input = finiteNonNegative(value.input);
  const output = finiteNonNegative(value.output);
  const cacheRead = finiteNonNegative(value.cacheRead);
  const cacheWrite = finiteNonNegative(value.cacheWrite);
  if (
    input === undefined &&
    output === undefined &&
    cacheRead === undefined &&
    cacheWrite === undefined &&
    cost === undefined
  ) {
    return undefined;
  }
  return {
    input: input ?? 0,
    output: output ?? 0,
    cacheRead: cacheRead ?? 0,
    cacheWrite: cacheWrite ?? 0,
    cost: cost ?? 0,
  };
}

function sameLiveUsage(
  left: LiveSessionUsage | undefined,
  right: LiveSessionUsage | undefined,
): boolean {
  return left?.input === right?.input &&
    left?.output === right?.output &&
    left?.cacheRead === right?.cacheRead &&
    left?.cacheWrite === right?.cacheWrite &&
    left?.cost === right?.cost;
}

/** One session's provisional usage, output speed and reconciliation with Pi. */
export class LiveUsageTracker {
  private readonly options: LiveUsageOptions;
  private liveUsage?: LiveSessionUsage;
  private pendingAssistant?: { previousCount: number; message?: Reply };
  private liveUsageFinalizing = false;
  private liveUsageRevision = 0;
  private liveUsageReconcileTimeout?: ReturnType<typeof setTimeout>;
  private liveUsageReconcileAttempts = 0;
  private outputTpsStartedAt?: number;
  private outputTpsTokens?: number;
  private speed?: number;
  private outputTpsLast?: number;
  private usageRetryTimer?: ReturnType<typeof setTimeout>;
  private retryLeaf?: string | null;
  private retryCount = 0;

  constructor(options: LiveUsageOptions) {
    this.options = options;
  }

  get usage(): LiveSessionUsage | undefined {
    return this.replyPersisted() ? undefined : this.liveUsage;
  }

  get revision(): number {
    return this.liveUsageRevision;
  }

  get outputTps(): number | undefined {
    return this.speed ?? this.outputTpsLast;
  }

  startTurn(): void {
    this.resetOutputTps();
    this.outputTpsStartedAt = performance.now();
    this.finalize();
  }

  messageStart(): void {
    this.outputTpsStartedAt ??= performance.now();
  }

  update(usage: unknown): void {
    this.updateLiveUsage(usage);
    this.updateOutputTps(usage);
  }

  messageEnd(message: Reply & { usage?: unknown; durationMs?: unknown }): void {
    this.updateLiveUsage(message.usage);
    if (isRecord(message.usage) && typeof message.usage.output === "number" && message.usage.output > 0) {
      this.updateOutputTps(message.usage, true, message.durationMs);
    }
    if (this.speed !== undefined) this.outputTpsLast = this.speed;
    this.resetOutputTps();
    if (this.pendingAssistant) {
      // Pi applies later extensions' corrections to this object in place.
      this.pendingAssistant.message = message;
      this.liveUsageFinalizing = true;
      this.scheduleLiveUsageReconcile();
      this.options.requestRender();
    }
  }

  finalize(message?: Reply): void {
    // message_end may see an intermediate copy when hooks replace a reply.
    if (message && this.pendingAssistant) this.pendingAssistant.message = message;
    invalidateSessionStats(this.options.getContext());
    if (!this.liveUsage) return;
    this.liveUsageFinalizing = true;
    if (!this.reconcileLiveUsage()) this.scheduleLiveUsageReconcile();
  }

  modelChanged(): void {
    this.outputTpsLast = undefined;
    this.resetOutputTps();
  }

  usageRead(leafId: string | null | undefined, incomplete: boolean): void {
    // A static panel may not get another frame after a failed read.
    if (!incomplete || this.retryLeaf !== leafId) {
      if (this.usageRetryTimer !== undefined) clearTimeout(this.usageRetryTimer);
      this.usageRetryTimer = undefined;
      this.retryLeaf = leafId;
      this.retryCount = 0;
    }
    const delay = USAGE_READ_RETRY_DELAYS_MS[this.retryCount];
    if (!incomplete || delay === undefined || this.usageRetryTimer !== undefined) return;
    this.usageRetryTimer = setTimeout(() => {
      this.usageRetryTimer = undefined;
      this.retryCount++;
      this.options.requestRender();
    }, delay);
    this.usageRetryTimer.unref?.();
  }

  dispose(): void {
    if (this.usageRetryTimer !== undefined) clearTimeout(this.usageRetryTimer);
    this.usageRetryTimer = undefined;
    this.clearLiveUsageReconcile();
  }

  private resetOutputTps(): void {
    this.outputTpsStartedAt = undefined;
    this.outputTpsTokens = undefined;
    if (this.speed === undefined) return;
    this.speed = undefined;
    if (this.options.getConfig().statusModules.tokens) this.options.requestRender();
  }

  private updateOutputTps(value: unknown, final = false, durationMs?: unknown): void {
    // Final usage replaces provisional samples, even when its timing is unusable.
    if (final && this.speed !== undefined) {
      this.speed = undefined;
      if (this.options.getConfig().statusModules.tokens) this.options.requestRender();
    }
    const output = isRecord(value) ? finiteNonNegative(value.output) : undefined;
    const startedAt = this.outputTpsStartedAt;
    if (output === undefined || output === 0) return;
    if (!final && output === this.outputTpsTokens) return;
    const elapsedMs = (final ? finiteNonNegative(durationMs) : undefined) ??
      (startedAt === undefined ? undefined : performance.now() - startedAt);
    if (elapsedMs === undefined || !Number.isFinite(elapsedMs) || elapsedMs < MIN_OUTPUT_TPS_INTERVAL_MS) return;
    const next = output * 1000 / elapsedMs;
    if (!Number.isFinite(next) || Math.round(next) >= MAX_OUTPUT_TPS) return;
    this.outputTpsTokens = output;
    if (next === this.speed) return;
    this.speed = next;
    if (this.options.getConfig().statusModules.tokens) this.options.requestRender();
  }

  // Later message_end hooks can correct tokens and cost downwards. Match the
  // saved reply, not its estimates. Older hosts may omit the response ID.
  private replyPersisted(): boolean {
    const pending = this.pendingAssistant;
    if (!this.liveUsageFinalizing || !pending) return false;
    const saved = getAssistantProgress(this.options.getContext());
    if (saved.count <= pending.previousCount) return false;
    const message = pending.message;
    if (message?.responseId && saved.responseId) return saved.responseId === message.responseId;
    return message?.timestamp === undefined || saved.timestamp === undefined || saved.timestamp === message.timestamp;
  }

  private clearLiveUsageReconcile(): void {
    if (this.liveUsageReconcileTimeout !== undefined) {
      clearTimeout(this.liveUsageReconcileTimeout);
    }
    this.liveUsageReconcileTimeout = undefined;
    this.liveUsageReconcileAttempts = 0;
  }

  private updateLiveUsage(value: unknown): void {
    const modules = this.options.getConfig().statusModules;
    // SAFETY: getContextUsage is an optional newer-host capability absent from current ExtensionContext typings.
    const getContextUsage = (
      this.options.getContext() as unknown as { getContextUsage?: () => unknown }
    ).getContextUsage;
    const needsLiveUsage = modules.tokens || modules.cost ||
      (modules.context && typeof getContextUsage !== "function");
    if (!needsLiveUsage) return;

    const next = normalizeLiveUsage(value);
    if (!next) return;
    this.clearLiveUsageReconcile();
    if (!this.liveUsage) {
      this.pendingAssistant = { previousCount: getAssistantProgress(this.options.getContext()).count };
    }
    this.liveUsageFinalizing = false;
    if (sameLiveUsage(this.liveUsage, next)) return;
    this.liveUsage = next;
    this.liveUsageRevision += 1;
    this.options.requestRender();
  }

  private reconcileLiveUsage(): boolean {
    if (!this.liveUsageFinalizing || !this.liveUsage) return false;

    // Pi may persist the finalized message without changing the current leaf.
    // Only lifecycle events and bounded retries may re-scan; never animation renders.
    invalidateSessionStats(this.options.getContext());
    if (!this.replyPersisted()) return false;

    this.clearLiveUsageReconcile();
    this.liveUsage = undefined;
    this.pendingAssistant = undefined;
    this.liveUsageFinalizing = false;
    this.liveUsageRevision += 1;
    this.options.requestRender();
    return true;
  }

  private scheduleLiveUsageReconcile(): void {
    if (
      this.liveUsageReconcileTimeout !== undefined ||
      this.liveUsageReconcileAttempts >= LIVE_USAGE_RECONCILE_MAX_ATTEMPTS
    ) return;

    const delay = Math.min(
      LIVE_USAGE_RECONCILE_BASE_DELAY_MS *
        2 ** Math.floor(this.liveUsageReconcileAttempts / 4),
      LIVE_USAGE_RECONCILE_MAX_DELAY_MS,
    );
    this.liveUsageReconcileTimeout = setTimeout(() => {
      this.liveUsageReconcileTimeout = undefined;
      if (!this.options.isCurrent() || !this.liveUsageFinalizing) {
        this.liveUsageReconcileAttempts = 0;
        return;
      }
      this.liveUsageReconcileAttempts += 1;
      if (!this.reconcileLiveUsage()) {
        this.scheduleLiveUsageReconcile();
      }
    }, delay);
    this.liveUsageReconcileTimeout.unref?.();
  }
}
