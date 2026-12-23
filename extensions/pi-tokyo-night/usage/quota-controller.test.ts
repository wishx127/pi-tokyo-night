import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_CONFIG } from "../core/config";
import { QuotaController } from "./quota-controller";

function fixture(provider: string) {
  const requestRender = vi.fn();
  const getApiKeyForProvider = vi.fn(async () => "test-key");
  const ctx = {
    mode: "tui",
    hasUI: true,
    model: { id: "test", provider, baseUrl: "https://api.kimi.com/coding/v1" },
    modelRegistry: { getApiKeyForProvider },
  } as unknown as ExtensionContext;
  const controller = new QuotaController({
    getContext: () => ctx,
    getConfig: () => ({ ...DEFAULT_CONFIG, codexQuota: true }),
    isCurrent: () => true,
    requestRender,
    errorSink: vi.fn(),
  });
  controller.initialize(ctx);
  return { controller, ctx, requestRender, getApiKeyForProvider };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("QuotaController", () => {
  it("keeps quota windows and refresh timers local to one session", () => {
    vi.useFakeTimers();
    const first = fixture("openai-codex");
    const next = fixture("openai-codex");
    first.controller.capture(first.ctx.model, {
      "x-codex-primary-used-percent": "100",
      "x-codex-primary-window-minutes": "300",
      "x-codex-primary-reset-after-seconds": "5",
    });
    expect(first.controller.codex.getSnapshot()).toBeDefined();
    expect(next.controller.codex.getSnapshot()).toBeUndefined();
    expect(vi.getTimerCount()).toBe(1);
    first.controller.dispose();
    expect(vi.getTimerCount()).toBe(0);
    next.controller.dispose();
  });

  it("refreshes the Codex countdown without reading stale Pi context getters", () => {
    vi.useFakeTimers();
    const { controller, ctx, requestRender } = fixture("openai-codex");
    controller.capture(ctx.model, {
      "x-codex-primary-used-percent": "100",
      "x-codex-primary-window-minutes": "300",
      "x-codex-primary-reset-after-seconds": "5",
    });
    requestRender.mockClear();
    const stale = () => { throw new Error("This extension ctx is stale"); };
    for (const key of ["mode", "hasUI", "model"]) Object.defineProperty(ctx, key, { get: stale });
    vi.advanceTimersByTime(5_000);
    expect(requestRender).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
    controller.dispose();
  });

  it("stops Kimi polling if Pi invalidates the context before shutdown", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("fetch", vi.fn());
    const { controller, ctx, getApiKeyForProvider } = fixture("kimi-coding");
    controller.refreshKimi();
    Object.defineProperty(ctx, "model", {
      get() { throw new Error("This extension ctx is stale"); },
    });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(getApiKeyForProvider).toHaveBeenCalledOnce();
    expect(fetch).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    controller.dispose();
  });

  it("ignores a late Kimi lookup when the session is retired", async () => {
    vi.useFakeTimers();
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const { controller, getApiKeyForProvider, requestRender } = fixture("kimi-coding");
    controller.refreshKimi();
    expect(getApiKeyForProvider).toHaveBeenCalledOnce();
    controller.dispose();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetch).not.toHaveBeenCalled();
    expect(requestRender).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
});
