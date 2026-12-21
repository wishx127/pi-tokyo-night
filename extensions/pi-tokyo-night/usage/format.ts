/**
 * Shared rendering of usage snapshots — provider-agnostic, so the status bar
 * can display Codex and Kimi quotas through the same formatStatus().
 */

import type { UsageSnapshot, UsageWindow } from "./types";

const MINUTE_MS = 60_000;

function windowLabel(minutes: number): string {
  if (minutes === 300) return "5h";
  if (minutes === 10080) return "wk";
  return `${Math.round(minutes / 60)}h`;
}

function formatCountdown(ms: number): string {
  if (ms < MINUTE_MS) return "<1m";
  const minutes = Math.floor(ms / MINUTE_MS);
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return h > 0 ? `${h}h${m}m` : `${m}m`;
}

function formatRemainingPercent(usedPercent: number): string {
  return `${Math.max(0, Math.min(100, 100 - Math.round(usedPercent)))}%`;
}

function remainingMs(window: UsageWindow | undefined, elapsedMs: number): number {
  if (window?.resetsInSeconds === undefined) return Infinity;
  return Math.round(window.resetsInSeconds * 1000) - elapsedMs;
}

/** Only the primary window counts down. Both percentages expire independently. */
export function nextQuotaRefreshMs(snap: UsageSnapshot | undefined, now = Date.now()): number {
  if (!snap) return Infinity;
  const elapsed = Math.max(0, now - snap.capturedAt);
  const primary = remainingMs(snap.primary, elapsed);
  const secondary = remainingMs(snap.secondary, elapsed);
  // A displayed whole minute changes just after its boundary.
  const countdown = Number.isFinite(primary) && primary >= MINUTE_MS ? primary % MINUTE_MS + 1 : primary;
  const next = Math.min(countdown > 0 ? countdown : Infinity, secondary > 0 ? secondary : Infinity);
  return Math.max(0, snap.capturedAt - now) + next;
}

export function formatStatus(snap: UsageSnapshot): string {
  const elapsed = Math.max(0, Date.now() - snap.capturedAt);
  const parts: string[] = [];
  for (const key of ["primary", "secondary"] as const) {
    const window = snap[key];
    if (!window) continue;
    const remaining = remainingMs(window, elapsed);
    const percent = remaining <= 0 ? "?" : formatRemainingPercent(window.usedPercent);
    const countdown = key === "primary" && remaining > 0 && Number.isFinite(remaining)
      ? ` (${formatCountdown(remaining)})` : "";
    parts.push(`${windowLabel(window.windowMinutes)} ${percent}${countdown}`);
  }
  return parts.join(" · ");
}
