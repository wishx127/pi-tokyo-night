/**
 * Codex usage quota tracking.
 *
 * Codex exposes quota via response headers on every request
 * (x-codex-primary-* / x-codex-secondary-*), parsed here into the shared
 * UsageSnapshot shape.
 */

import type { Model } from "@earendil-works/pi-ai";
import type { UsageSnapshot, UsageWindow } from "./types";

export interface CodexUsageStore {
  captureFromHeaders(headers: Record<string, string>): boolean;
  getSnapshot(): UsageSnapshot | undefined;
  clearSnapshot(): void;
}

export function isCodexModel(model: Model<any> | undefined): boolean {
  if (!model) return false;
  return model.api === "openai-codex-responses" || model.provider === "openai-codex";
}

function parseNumber(value: string | undefined): number | undefined {
  if (value == null || value === "") return undefined;
  const n = Number(value);
  return Number.isFinite(n) ? n : undefined;
}

function parseWindow(headers: Record<string, string>, name: "primary" | "secondary"): UsageWindow | undefined {
  const used = parseNumber(headers[`x-codex-${name}-used-percent`]);
  const win = parseNumber(headers[`x-codex-${name}-window-minutes`]);
  const rawReset = headers[`x-codex-${name}-reset-after-seconds`];
  const reset = parseNumber(rawReset);

  if (used == null || win == null || (rawReset != null && reset == null)) return undefined;
  return { usedPercent: used, windowMinutes: win, resetsInSeconds: reset };
}

export function parseHeaders(
  headers: Record<string, string>,
): UsageSnapshot | undefined {
  const lower: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) lower[k.toLowerCase()] = v;
  const primary = parseWindow(lower, "primary");
  const secondary = parseWindow(lower, "secondary");
  if (!primary && !secondary) return undefined;
  return { primary, secondary, capturedAt: Date.now() };
}

/**
 * Each extension composition root creates its own store so concurrent
 * sessions never share quota snapshots (see extension-lifecycle tests).
 */
export function createCodexUsageStore(): CodexUsageStore {
  let snapshot: UsageSnapshot | undefined;

  return {
    captureFromHeaders(headers: Record<string, string>): boolean {
      const parsed = parseHeaders(headers);
      if (!parsed) return false;
      snapshot = parsed;
      return true;
    },
    getSnapshot(): UsageSnapshot | undefined {
      return snapshot;
    },
    clearSnapshot(): void {
      snapshot = undefined;
    },
  };
}
