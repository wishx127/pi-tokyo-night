import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RefreshScheduler } from "./refresh-scheduler";
import { WorkingIndicator } from "./working-indicator";

function makeIndicator(withIndicator = true) {
  vi.useFakeTimers();
  const ui = {
    setWorkingMessage: vi.fn(),
    setWorkingVisible: vi.fn(),
    setWorkingIndicator: withIndicator ? vi.fn() : undefined,
  };
  const activities: string[] = [];
  let current = true;
  const scheduler: RefreshScheduler = new RefreshScheduler(() => working.publish());
  const working = new WorkingIndicator({
    ui: ui as unknown as ExtensionUIContext,
    isCurrent: () => current,
    getScheduler: () => scheduler,
    applyRainProfile: () => activities.push(working.activity),
  });
  return { ui, working, scheduler, activities, retire: () => { current = false; } };
}

afterEach(() => vi.useRealTimers());

describe("WorkingIndicator", () => {
  it("restarts on one clock and cancels stale work before publishing another frame", () => {
    const { ui, working, scheduler, retire } = makeIndicator();
    working.start();
    expect(ui.setWorkingIndicator).toHaveBeenCalledExactlyOnceWith({ frames: [""] });
    vi.advanceTimersByTime(50);
    working.start();
    vi.advanceTimersByTime(50);
    expect(ui.setWorkingMessage).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(50);
    expect(ui.setWorkingMessage).toHaveBeenLastCalledWith("⠙ Waiting 0.1s");

    working.messageUpdate("text_delta");
    retire();
    scheduler.flushNow();
    vi.advanceTimersByTime(500);
    expect(ui.setWorkingMessage).toHaveBeenCalledTimes(3);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps the oldest tool visible while phases change and ignores duplicate tool events", () => {
    const { ui, working, scheduler, activities } = makeIndicator(false);
    working.start();
    working.startTool("a", "read");
    working.startTool("a", "duplicate");
    working.startTool("b", "list");
    working.messageUpdate("thinking_delta");
    scheduler.hostWillRender();
    expect(ui.setWorkingMessage).toHaveBeenLastCalledWith("Using tools · read 0.0s +1");
    expect(working.measureRows(12)).toBeGreaterThan(working.measureRows(80));
    working.endTool("a");
    expect(ui.setWorkingMessage).toHaveBeenLastCalledWith("Using tools · list 0.0s");
    working.endTool("b");
    working.endTool("b");
    expect(ui.setWorkingMessage).toHaveBeenLastCalledWith("Thinking 0.0s");
    working.end();
    expect(activities).toEqual(["waiting", "tools", "tools", "tools", "thinking", "idle"]);
    expect(vi.getTimerCount()).toBe(0);
  });
});
