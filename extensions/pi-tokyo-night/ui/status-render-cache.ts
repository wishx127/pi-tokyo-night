import { nextQuotaRefreshMs } from "../usage/format";
import type { UsageSnapshot } from "../usage/types";

interface StatusRenderCacheKey {
  width: number;
  theme: object;
  config: object;
  cwd: string;
  branch: string;
  thinkingLevel: string;
  model: unknown;
  leafId: string | null | undefined;
  codexUsage: UsageSnapshot | undefined;
  kimiUsage: UsageSnapshot | undefined;
  liveUsageRevision?: number;
}

type StatusRenderCacheEntry = {
  key: StatusRenderCacheKey;
  capturedAt: number;
  expiresAt: number;
  lines: string[];
};

function keysEqual(
  left: StatusRenderCacheKey,
  right: StatusRenderCacheKey,
): boolean {
  return left.width === right.width &&
    left.theme === right.theme &&
    left.config === right.config &&
    left.cwd === right.cwd &&
    left.branch === right.branch &&
    left.thinkingLevel === right.thinkingLevel &&
    left.model === right.model &&
    left.leafId === right.leafId &&
    left.codexUsage === right.codexUsage &&
    left.kimiUsage === right.kimiUsage &&
    (left.liveUsageRevision ?? 0) === (right.liveUsageRevision ?? 0);
}

/** Single-entry cache for the fully rendered status frame segment of one live session. */
export class StatusRenderCache {
  private entry: StatusRenderCacheEntry | undefined;

  constructor(
    private readonly maxAgeMs = 1000,
    private readonly now: () => number = Date.now,
  ) {}

  render(key: StatusRenderCacheKey, build: () => string[]): string[] {
    const now = this.now();
    const cached = this.entry;
    if (
      cached &&
      keysEqual(cached.key, key) &&
      now >= cached.capturedAt &&
      now < cached.expiresAt
    ) {
      return cached.lines;
    }

    const lines = build();
    const expiresAt = now + Math.min(
      this.maxAgeMs,
      nextQuotaRefreshMs(key.codexUsage, now),
      nextQuotaRefreshMs(key.kimiUsage, now),
    );
    this.entry = { key, capturedAt: now, expiresAt, lines };
    return lines;
  }

  invalidate(): void {
    this.entry = undefined;
  }
}
