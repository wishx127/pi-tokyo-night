import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_CONFIG } from "../core/config";
import { LiveUsageTracker } from "./live-usage";

function fixture() {
  const entries: unknown[] = [];
  const ctx = {
    sessionManager: { getLeafId: () => "leaf", getEntries: () => entries, getBranch: () => entries },
  } as unknown as ExtensionContext;
  const requestRender = vi.fn();
  const tracker = new LiveUsageTracker({
    getContext: () => ctx,
    getConfig: () => DEFAULT_CONFIG,
    requestRender,
    isCurrent: () => true,
  });
  return { tracker, entries, requestRender };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("LiveUsageTracker", () => {
  it("keeps the finished speed but drops provisional tokens when the matching reply is saved", () => {
    vi.useFakeTimers();
    const { tracker, entries } = fixture();
    tracker.startTurn();
    tracker.messageStart();
    vi.advanceTimersByTime(200);
    tracker.update({ output: 10 });
    expect(tracker.outputTps).toBe(50);
    const message = {
      role: "assistant", responseId: "reply", timestamp: 1, durationMs: 500, usage: { output: 20 },
    };
    tracker.messageEnd(message);
    expect(tracker.outputTps).toBe(40);
    expect(tracker.usage?.output).toBe(20);
    const revision = tracker.revision;
    entries.push({ type: "message", message: { ...message, usage: { output: 18 } } });
    vi.advanceTimersByTime(50);
    expect(tracker.usage).toBeUndefined();
    expect(tracker.revision).toBeGreaterThan(revision);
    expect(tracker.outputTps).toBe(40);
    tracker.modelChanged();
    expect(tracker.outputTps).toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("cancels both pending reply reconciliation and incomplete-read retries on disposal", () => {
    vi.useFakeTimers();
    const { tracker, requestRender } = fixture();
    tracker.messageEnd({ timestamp: 1, usage: { input: 10, output: 2 } });
    tracker.usageRead("leaf", true);
    expect(vi.getTimerCount()).toBe(2);
    tracker.dispose();
    requestRender.mockClear();
    vi.advanceTimersByTime(60_000);
    expect(requestRender).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
});
