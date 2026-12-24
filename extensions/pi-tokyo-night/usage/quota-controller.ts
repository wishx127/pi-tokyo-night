import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { TokyoConfig } from "../core/config";
import { isStaleExtensionContextError, type ExtensionErrorSink } from "../core/errors";
import {
  createCodexUsageStore,
  createKimiUsageStore,
  fetchKimiUsage,
  isCodexModel,
  isKimiUsageOriginAllowed,
  nextQuotaRefreshMs,
  resolveKimiApiKey,
} from "./index";

const KIMI_POLL_INTERVAL_MS = 60_000;
const KIMI_RETRY_DELAYS_MS = [60_000, 120_000, 300_000, 900_000] as const;
const KIMI_SNAPSHOT_MAX_AGE_MS = 10 * 60_000;

type SessionModel = ExtensionContext["model"];

interface QuotaOptions {
  getContext(): ExtensionContext;
  getConfig(): Readonly<TokyoConfig>;
  isCurrent(): boolean;
  requestRender(): void;
  errorSink: ExtensionErrorSink;
}

/** Owns quota snapshots, reset notifications and polling for one Pi session. */
export class QuotaController {
  readonly codex = createCodexUsageStore();
  readonly kimi = createKimiUsageStore();
  private readonly options: QuotaOptions;
  private interactive = false;
  private activeModel: SessionModel;
  private modelRegistry?: ExtensionContext["modelRegistry"];
  private quotaRefreshTimeout?: ReturnType<typeof setTimeout>;
  private kimiPollTimer?: ReturnType<typeof setInterval>;
  private kimiPollController?: AbortController;
  private kimiPollGeneration = 0;
  private kimiPollModel: SessionModel;
  private kimiPollFailures = 0;
  private kimiNextPollAt = 0;
  private kimiFailureLogged = false;

  constructor(options: QuotaOptions) {
    this.options = options;
  }

  initialize(ctx: ExtensionContext): void {
    this.interactive = ctx.mode === "tui" && ctx.hasUI;
    this.activeModel = ctx.model;
    this.modelRegistry = ctx.modelRegistry;
    this.codex.clearSnapshot();
  }

  modelChanged(model: SessionModel): void {
    this.activeModel = model;
    this.codex.clearSnapshot();
    this.scheduleRefresh();
    this.refreshKimi();
  }

  capture(model: SessionModel, headers: Record<string, string>): void {
    const config = this.options.getConfig();
    if (!config.codexQuota || !isCodexModel(model)) return;
    if (this.codex.captureFromHeaders(headers)) {
      this.scheduleRefresh();
      if (config.statusModules.quota) this.options.requestRender();
    }
  }

  dispose(): void {
    if (this.quotaRefreshTimeout !== undefined) clearTimeout(this.quotaRefreshTimeout);
    this.quotaRefreshTimeout = undefined;
    this.stopKimiPolling();
  }

  private stopKimiPolling(): void {
    if (this.kimiPollTimer !== undefined) clearInterval(this.kimiPollTimer);
    this.kimiPollTimer = undefined;
    this.kimiPollController?.abort();
    this.kimiPollController = undefined;
    this.kimiPollModel = undefined;
    this.kimiPollFailures = 0;
    this.kimiNextPollAt = 0;
    this.kimiFailureLogged = false;
    this.kimiPollGeneration += 1;
  }

  private currentKimiModel(): SessionModel {
    if (!this.interactive || !this.options.isCurrent()) return undefined;
    const config = this.options.getConfig();
    if (!config.kimiQuota || !config.statusModules.quota) return undefined;
    try {
      const model = this.options.getContext().model;
      return isKimiUsageOriginAllowed(model) ? model : undefined;
    } catch (error) {
      // Pi can invalidate its context before the shutdown event reaches us.
      if (!isStaleExtensionContextError(error)) throw error;
      this.dispose();
      return undefined;
    }
  }

  scheduleRefresh(): void {
    if (this.quotaRefreshTimeout !== undefined) clearTimeout(this.quotaRefreshTimeout);
    this.quotaRefreshTimeout = undefined;
    const config = this.options.getConfig();
    if (!this.interactive || !this.options.isCurrent() || !config.statusModules.quota) return;
    const snapshot = config.codexQuota && isCodexModel(this.activeModel)
      ? this.codex.getSnapshot()
      : this.currentKimiModel() ? this.kimi.getSnapshot() : undefined;
    const delay = nextQuotaRefreshMs(snapshot);
    if (!Number.isFinite(delay)) return;
    this.quotaRefreshTimeout = setTimeout(() => {
      this.quotaRefreshTimeout = undefined;
      this.options.requestRender();
      this.scheduleRefresh();
    }, Math.min(delay, 2_147_483_647));
    this.quotaRefreshTimeout.unref?.();
  }

  expireKimiSnapshot(): void {
    const snapshot = this.kimi.getSnapshot();
    if (!snapshot || Date.now() - snapshot.capturedAt < KIMI_SNAPSHOT_MAX_AGE_MS) return;
    this.kimi.clearSnapshot();
    this.scheduleRefresh();
    this.options.requestRender();
  }

  private recordKimiFailure(error: unknown): void {
    const retryDelay = KIMI_RETRY_DELAYS_MS[
      Math.min(this.kimiPollFailures, KIMI_RETRY_DELAYS_MS.length - 1)
    ];
    this.kimiPollFailures += 1;
    this.kimiNextPollAt = Date.now() + retryDelay;
    this.expireKimiSnapshot();
    if (!this.kimiFailureLogged) {
      this.kimiFailureLogged = true;
      try {
        this.options.errorSink(error, "kimi usage poll");
      } catch {
        // Error reporting must not turn a recoverable poll failure into an
        // unhandled rejection from the detached polling task.
      }
    }
  }

  private async pollKimi(model: NonNullable<SessionModel>, pollGeneration: number): Promise<void> {
    if (pollGeneration !== this.kimiPollGeneration || this.kimiPollController !== undefined) return;
    if (this.currentKimiModel() !== model) {
      if (this.options.isCurrent()) this.refreshKimi();
      return;
    }
    if (Date.now() < this.kimiNextPollAt) {
      this.expireKimiSnapshot();
      return;
    }
    const controller = new AbortController();
    this.kimiPollController = controller;
    try {
      const key = await resolveKimiApiKey((provider) => this.modelRegistry?.getApiKeyForProvider(provider) ?? Promise.resolve(undefined));
      if (controller.signal.aborted || this.currentKimiModel() !== model || pollGeneration !== this.kimiPollGeneration) return;
      if (!key) {
        this.recordKimiFailure(new Error("Kimi credential unavailable"));
        return;
      }
      const result = await fetchKimiUsage(key, controller.signal);
      if (controller.signal.aborted || this.currentKimiModel() !== model || pollGeneration !== this.kimiPollGeneration) return;
      if (result.ok) {
        this.kimiPollFailures = 0;
        this.kimiNextPollAt = 0;
        this.kimiFailureLogged = false;
        this.kimi.setSnapshot(result.snapshot);
        this.scheduleRefresh();
        this.options.requestRender();
      } else {
        this.recordKimiFailure(new Error(result.error));
      }
    } catch (error) {
      if (!controller.signal.aborted && this.currentKimiModel() === model && pollGeneration === this.kimiPollGeneration) {
        this.recordKimiFailure(error);
      }
    } finally {
      if (this.kimiPollController === controller) this.kimiPollController = undefined;
    }
  }

  refreshKimi(): void {
    const model = this.currentKimiModel();
    if (!model) {
      this.stopKimiPolling();
      if (this.kimi.getSnapshot()) {
        this.kimi.clearSnapshot();
        this.scheduleRefresh();
      }
      return;
    }
    if (this.kimiPollTimer !== undefined && this.kimiPollModel === model) return;
    this.stopKimiPolling();
    const pollGeneration = this.kimiPollGeneration;
    this.kimiPollModel = model;
    void this.pollKimi(model, pollGeneration);
    this.kimiPollTimer = setInterval(() => void this.pollKimi(model, pollGeneration), KIMI_POLL_INTERVAL_MS);
    this.kimiPollTimer.unref?.();
  }
}
