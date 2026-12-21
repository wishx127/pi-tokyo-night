import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { flushErrorLogWrites, getTokyoNightLogPath } from "./error-log";
import { handleExtensionError, isStaleExtensionContextError } from "./errors";

vi.mock("@earendil-works/pi-coding-agent", () => ({ getAgentDir: vi.fn() }));

it("writes extension errors to its own log without printing or recording stale contexts", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tokyo-night-errors-"));
  vi.mocked(getAgentDir).mockReturnValue(dir);
  const terminal = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    handleExtensionError(new Error("This extension ctx is stale"), "old session");
    handleExtensionError(new Error("render failed"), "rain panel");
    await flushErrorLogWrites();
    expect(terminal).not.toHaveBeenCalled();
    const log = await readFile(getTokyoNightLogPath(dir), "utf8");
    expect(log).toContain("ERROR [pi-tokyo-night] rain panel: Error: render failed");
    expect(log).not.toContain("old session");
  } finally {
    terminal.mockRestore();
    await rm(dir, { recursive: true, force: true });
  }
});

describe("isStaleExtensionContextError", () => {
  it("recognizes the current Pi stale-context message", () => {
    expect(
      isStaleExtensionContextError(
        new Error("This extension ctx is stale after session replacement"),
      ),
    ).toBe(true);
  });

  it("keeps compatibility with the previous stale-context message", () => {
    expect(
      isStaleExtensionContextError(
        new Error("This extension instance is stale"),
      ),
    ).toBe(true);
  });

  it("does not classify unrelated errors as stale", () => {
    expect(isStaleExtensionContextError(new Error("network failure"))).toBe(
      false,
    );
  });
});
