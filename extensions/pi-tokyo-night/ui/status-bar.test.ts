import { describe, expect, it, vi } from "vitest";
import * as errors from "../core/errors";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { Theme, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import * as tui from "@earendil-works/pi-tui";
import { visibleWidth } from "@earendil-works/pi-tui";
import { buildStatusLine, buildStatusLines, getAssistantProgress, shortName, shortenPath } from "./status-bar";
import { getFrameContentWidth } from "./frame-layout";
import { createKimiUsageStore } from "../usage";
import type { UsageSnapshot } from "../usage";

vi.mock("@earendil-works/pi-tui", async (importOriginal) => ({
  ...await importOriginal<typeof import("@earendil-works/pi-tui")>(),
}));

const theme = {
  fg: (_color: string, text: string) => text,
} as unknown as Theme;

function makeStatusTheme(
  name: "tokyo-night-dark" | "tokyo-night-light",
): Theme {
  const dark = name === "tokyo-night-dark";
  return new Theme(
    {
      accent: dark ? "#bb9af7" : "#6636ba",
      borderMuted: dark ? "#3d3577" : "#b4aed6",
      error: dark ? "#f7768e" : "#c11f3d",
      warning: dark ? "#e0af68" : "#885e16",
      dim: "#697096",
      thinkingLow: dark ? "#7dcfff" : "#0979a5",
      thinkingXhigh: dark ? "#f7768e" : "#c11f3d",
      text: dark ? "#c0caf5" : "#24283b",
      success: dark ? "#9ece6a" : "#1c784d",
      muted: "#565f89",
    } as any,
    {
      selectedBg: dark ? "#292e42" : "#d8dae6",
      userMessageBg: dark ? "#1f2335" : "#e9eaf3",
      customMessageBg: dark ? "#26253c" : "#e7e2ee",
      toolPendingBg: dark ? "#24283b" : "#e2e5ee",
      toolSuccessBg: dark ? "#28303b" : "#e2eee8",
      toolErrorBg: dark ? "#3b2528" : "#eee2e4",
    } as any,
    "truecolor",
    { name },
  );
}

const config = {
  get: () => ({ codexQuota: false }),
} as any;

const allStatusModules = {
  model: true,
  thinking: true,
  path: true,
  git: true,
  quota: true,
  tokens: true,
  cost: true,
  context: true,
};

function makeStatusConfig(
  overrides: Partial<typeof allStatusModules> = {},
): any {
  return {
    get: () => ({
      codexQuota: false,
      kimiQuota: false,
      iconMode: "nerd",
      statusModules: { ...allStatusModules, ...overrides },
    }),
  };
}

function makeUsage(
  input: number,
  output: number,
  cacheRead = 0,
  cacheWrite = 0,
  totalCost = 1.25,
) {
  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    totalTokens: input + output + cacheRead + cacheWrite,
    cost: {
      input: 0,
      output: totalCost,
      cacheRead: 0,
      cacheWrite: 0,
      total: totalCost,
    },
  };
}

function makeAssistant(
  input: number,
  output: number,
  cacheRead = 0,
  cacheWrite = 0,
): unknown {
  return {
    type: "message",
    id: `${input}-${output}-${cacheRead}-${cacheWrite}`,
    parentId: null,
    timestamp: new Date().toISOString(),
    message: {
      role: "assistant",
      usage: makeUsage(input, output, cacheRead, cacheWrite),
    } as AssistantMessage,
  };
}

function makeContext(
  branch: unknown[],
  getContextUsage?: () => unknown,
  sessionManagerOverride?: unknown,
): ExtensionContext {
  const sessionManager = sessionManagerOverride ?? {
    getBranch: () => branch,
    getEntries: () => branch,
    getLeafId: () => "leaf-1",
    getSessionId: () => "session-1",
  };
  return {
    sessionManager,
    getContextUsage,
    model: { id: "test-model", contextWindow: 1000 },
    cwd: "/workspace/project",
  } as unknown as ExtensionContext;
}

describe("shortName", () => {
  it("keeps plain model labels within 30 columns without splitting a grapheme", () => {
    expect(shortName("a".repeat(31))).toBe("a".repeat(28) + "..");
    expect(shortName("a".repeat(27) + "😀xyz")).toBe("a".repeat(27) + "..");
    expect(shortName("界".repeat(16))).toBe("界".repeat(14) + "..");
  });

  it("preserves single emoji and non-emoji joiners", () => {
    const id = "模型-🚀-क्‍ष";
    expect(shortName(id)).toBe(id);
  });

  it("uses compact equivalents for sequences that break the Windows terminal frame", () => {
    const id = "🇨🇳🇯🇵🏳️‍⚧️❤️1️⃣";
    expect(shortName(id)).toBe(process.platform === "win32" ? "CNJP⚧❤1" : id);
  });

  it("measures joined emoji as separate glyphs before truncating the label", () => {
    expect(shortName("a".repeat(26) + "👩🏿‍💻")).toBe("a".repeat(26) + "👩💻");
    expect(shortName("a".repeat(27) + "👩🏿‍💻")).toBe("a".repeat(27) + "..");
  });

  it("keeps the wide parts of mixed-width joins on ConPTY", () => {
    expect(shortName("🏳️‍🌈".repeat(15))).toBe("🌈".repeat(15));
    expect(shortName("🚀🏴‍☠️🏃‍♂️‍➡️")).toBe("🚀🏴🏃");
    expect(shortName("👩🏿‍💻🏳️‍🌈👍🏿".repeat(9))).toBe("👩💻🌈👍".repeat(3) + "👩💻..");
  });

  it.each([35, 120])("keeps emoji model rows within %i terminal columns", (width) => {
    const ctx = makeContext([]);
    const id = "👨‍👩‍👧‍👦👍🏿".repeat(8);
    ctx.model = { ...ctx.model!, id };
    const [row] = buildStatusLines(width, theme, ctx, "main", "high", config);

    // xterm Unicode 11 advances for each pictograph and skin tone separately.
    const terminalRow = row.replaceAll("👨‍👩‍👧‍👦", "👨👩👧👦").replaceAll("👍🏿", "👍██");
    expect(visibleWidth(terminalRow)).toBeLessThanOrEqual(width);
    expect(row).toContain("👨👩👧👦👍");
    expect(ctx.model.id).toBe(id);
  });
});

describe("shortenPath", () => {
  it("does not label a long path outside HOME as home", () => {
    vi.stubEnv("HOME", "/home/alice");
    try {
      expect(shortenPath("/opt/work/acme/team/repo")).toBe(
        "/…/team/repo",
      );
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("does not treat a sibling path with the same prefix as HOME", () => {
    vi.stubEnv("HOME", "/home/alice");
    try {
      expect(shortenPath("/home/alice-other/projects/acme/team/repo")).toBe(
        "/…/team/repo",
      );
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("matches Windows HOME paths case-insensitively", () => {
    vi.stubEnv("HOME", "");
    vi.stubEnv("USERPROFILE", "C:\\Users\\Alice");
    try {
      expect(
        shortenPath("c:\\users\\ALICE\\projects\\work\\acme\\repo"),
      ).toBe(
        "~/…/acme/repo",
      );
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("preserves the drive for long Windows paths outside HOME", () => {
    vi.stubEnv("HOME", "");
    vi.stubEnv("USERPROFILE", "C:\\Users\\Alice");
    try {
      expect(shortenPath("D:\\work\\acme\\team\\repo")).toBe(
        "D:/…/team/repo",
      );
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("preserves the server and share of UNC paths", () => {
    vi.stubEnv("HOME", "C:\\Users\\Alice");
    try {
      expect(shortenPath("\\\\server\\share\\project")).toBe(
        "//server/share/project",
      );
      expect(
        shortenPath("\\\\server\\share\\projects\\acme\\team\\repo"),
      ).toBe("//server/share/…/team/repo");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("recognizes the filesystem root when it is HOME", () => {
    vi.stubEnv("HOME", "/");
    try {
      expect(shortenPath("/projects/acme/team/repo")).toBe(
        "~/…/team/repo",
      );
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("buildStatusLine", () => {
  it("keeps status module chrome independent from the active theme", () => {
    const themed = {
      fg: vi.fn((_color: string, text: string) => `\x1b[38;5;1m${text}\x1b[39m`),
      bg: vi.fn((_color: string, text: string) => `\x1b[48;5;2m${text}\x1b[49m`),
    } as unknown as Theme;

    const line = buildStatusLine(
      500,
      themed,
      makeContext([]),
      "main",
      "high",
      makeStatusConfig(),
    );

    expect(line).toContain("\x1b[48;2;45;27;105m");
    expect(line).toContain("\x1b[48;2;109;91;170m");
    expect(themed.bg).not.toHaveBeenCalled();
  });

  it.each([
    [
      "tokyo-night-dark",
      {
        accent: "\x1b[38;2;187;154;247m",
        dim: "\x1b[38;2;105;112;150m",
      },
    ],
    [
      "tokyo-night-light",
      {
        accent: "\x1b[38;2;102;54;186m",
        dim: "\x1b[38;2;105;112;150m",
      },
    ],
  ] as const)(
    "renders the %s status palette",
    (name, expected) => {
      const lines = buildStatusLines(
        500,
        makeStatusTheme(name),
        makeContext([]),
        "main",
        "high",
        makeStatusConfig(),
      );

      expect(lines).toHaveLength(1);
      expect(visibleWidth(lines[0])).toBeLessThanOrEqual(500);
      expect(lines[0]).toContain(expected.accent);
      expect(lines[0]).toContain(expected.dim);
    },
  );

  it("keeps status chrome ANSI colors identical in dark and light themes", () => {
    const dark = buildStatusLine(
      500,
      makeStatusTheme("tokyo-night-dark"),
      makeContext([]),
      "main",
      "high",
      makeStatusConfig(),
    );
    const light = buildStatusLine(
      500,
      makeStatusTheme("tokyo-night-light"),
      makeContext([]),
      "main",
      "high",
      makeStatusConfig(),
    );
    const chromeCodes = [
      "\x1b[48;2;45;27;105m",
      "\x1b[48;2;61;43;122m",
      "\x1b[48;2;77;59;138m",
      "\x1b[48;2;93;75;154m",
      "\x1b[48;2;109;91;170m",
      "\x1b[48;2;93;93;93m",
      "\x1b[38;2;200;200;255m",
      "\x1b[38;2;220;220;255m",
      "\x1b[38;2;240;240;255m",
      "\x1b[38;2;255;255;255m",
      "\x1b[38;2;255;255;200m",
      "\x1b[38;2;200;255;200m",
      "\x1b[38;2;255;200;200m",
    ];
    const count = (value: string, code: string) =>
      value.split(code).length - 1;

    for (const code of chromeCodes) {
      expect(dark, code).toContain(code);
      expect(light, code).toContain(code);
      expect(count(light, code), code).toBe(count(dark, code));
    }
  });

  it("hides file-configured modules and repacks the visible modules", () => {
    const line = buildStatusLines(
      60,
      theme,
      makeContext([]),
      "main",
      "high",
      makeStatusConfig({ thinking: false, path: false, git: false }),
    );
    const plain = line[0].replace(/\u001b\[[0-9;]*m/g, "");

    expect(line).toHaveLength(1);
    expect(plain).toContain("test-model");
    expect(plain).toContain("Σ 0 tokens");
    expect(plain).toContain("$0.000");
    expect(plain).toContain("0%/1.0k");
    expect(plain).not.toContain("high");
    expect(plain).not.toContain("/workspace/project");
    expect(plain).not.toContain("main");
  });

  it("moves the end arrow to the last visible module when context is hidden", () => {
    const lines = buildStatusLines(
      75,
      theme,
      makeContext([]),
      "main",
      "high",
      makeStatusConfig({ context: false }),
    );
    const plainLines = lines.map((line) => line.replace(/\u001b\[[0-9;]*m/g, ""));

    expect(plainLines.at(-1)).toContain("$0.000");
    expect(plainLines.at(-1)).toMatch(/\uE0B0$/);
    expect(plainLines.join("\n")).not.toContain("0%/1.0k");
  });

  it("keeps wide rows filled when only one side remains", () => {
    const leftOnly = buildStatusLines(
      100,
      theme,
      makeContext([]),
      "main",
      "high",
      makeStatusConfig({
        thinking: false,
        path: false,
        git: false,
        quota: false,
        tokens: false,
        cost: false,
        context: false,
      }),
    );
    const rightOnly = buildStatusLines(
      100,
      theme,
      makeContext([]),
      "main",
      "high",
      makeStatusConfig({
        model: false,
        thinking: false,
        path: false,
        git: false,
        quota: false,
        cost: false,
        context: false,
      }),
    );
    const allHidden = buildStatusLines(
      100,
      theme,
      makeContext([]),
      "main",
      "high",
      makeStatusConfig({
        model: false,
        thinking: false,
        path: false,
        git: false,
        quota: false,
        tokens: false,
        cost: false,
        context: false,
      }),
    );

    expect(leftOnly).toHaveLength(1);
    expect(rightOnly).toHaveLength(1);
    expect(visibleWidth(leftOnly[0])).toBe(98);
    expect(visibleWidth(rightOnly[0])).toBe(98);
    expect(allHidden).toEqual([""]);
  });

  it("uses the full row for status modules when there is no room for background fill", () => {
    const width = 24;
    const lines = buildStatusLines(
      width,
      theme,
      makeContext([]),
      "main",
      "high",
      makeStatusConfig({ path: false, git: false, quota: false, tokens: false, cost: false, context: false }),
    );

    expect(lines).toHaveLength(1);
    expect(visibleWidth(lines[0])).toBe(width);
    expect(lines[0]).toContain("test-model");
    expect(lines[0]).toContain("high");
  });

  it.each([
    [122, 1],
    [119, 1],
    [118, 2],
    [96, 2],
  ])("fits status content in %i terminal columns using %i rows", (columns, rows) => {
    const width = getFrameContentWidth(columns, true);
    const lines = buildStatusLines(
      width,
      theme,
      makeContext([makeAssistant(99, 99, 99, 99)]),
      "main",
      "high",
      makeStatusConfig(),
      undefined,
      undefined,
      undefined,
      99,
    );

    expect(lines).toHaveLength(rows);
    expect(lines.every((line) => visibleWidth(line) <= width)).toBe(true);
    const plain = lines.join("\n").replace(/\u001b\[[0-9;]*m/g, "");
    for (const label of [
      "test-model", "high", "/workspace/project", "main",
      "↑99 ↓99 R99 W99 CH33.3% TPS 99", "$1.25", "20%/1.0k",
    ]) {
      expect(plain).toContain(label);
    }
    expect(lines[0]).toContain("TPS 99");
  });

  it("wraps status rows without measuring a module again or measuring a discarded wide line", () => {
    const measure = vi.spyOn(tui, "visibleWidth");
    try {
      const rows = buildStatusLines(25, theme, makeContext([]), "main", "high", makeStatusConfig());
      expect(rows[0].replace(/\x1b\[[0-9;]*m/g, "")).toBe(" \uE795 test-model \uE0B0 ⚡ high \uE0B0");
      expect(rows[0]).toMatch(/\x1b\[49m\x1b\[38;2;61;43;122m\uE0B0\x1b\[49m\x1b\[39m$/);
      expect(measure.mock.calls.filter(([text]) => text.includes("test-model"))).toHaveLength(1);
    } finally {
      measure.mockRestore();
    }
  });

  it("packs complete modules into the first row before wrapping", () => {
    const lines = buildStatusLines(
      75,
      theme,
      makeContext([]),
      "main",
      "high",
      config,
    );
    const stripAnsi = (value: string) => value.replace(/\u001b\[[0-9;]*m/g, "");
    const plainLines = lines.map(stripAnsi);

    expect(lines).toHaveLength(2);
    expect(plainLines[0]).toContain("tokens");
    expect(plainLines[0]).toContain("main");
    expect(plainLines[1]).toContain("$0.000");
    expect(lines.every((line) => visibleWidth(line) <= 75)).toBe(true);
    expect(plainLines.slice(0, -1).every((line) => line.endsWith("\uE0B0"))).toBe(true);
    expect(plainLines.at(-1)).toContain("0%/1.0k");
    expect(plainLines.at(-1)).not.toMatch(/\uE0B0$/);
  });

  it("truncates an oversized module while preserving its end arrow", () => {
    const lines = buildStatusLines(
      12,
      theme,
      makeContext([]),
      "main",
      "high",
      config,
    );
    const stripAnsi = (value: string) => value.replace(/\u001b\[[0-9;]*m/g, "");
    const plainLines = lines.map(stripAnsi);

    expect(lines.length).toBeGreaterThan(2);
    expect(lines.every((line) => visibleWidth(line) <= 12)).toBe(true);
    expect(plainLines.slice(0, -1).every((line) => line.endsWith("\uE0B0"))).toBe(true);
    expect(plainLines.at(-1)).not.toMatch(/\uE0B0$/);
  });

  it.each([1, 2, 3])("avoids duplicate empty rows at impossible width %i", (width) => {
    const lines = buildStatusLines(width, theme, makeContext([]), "main", "high", config);
    const stripAnsi = (value: string) => value.replace(/\u001b\[[0-9;]*m/g, "");

    expect(lines).toHaveLength(1);
    expect(visibleWidth(lines[0])).toBeLessThanOrEqual(width);
    expect(stripAnsi(lines[0])).toMatch(/\uE0B0$/);
  });

  it("returns no content rows when the available width is zero", () => {
    const lines = buildStatusLines(0, theme, makeContext([]), "main", "high", config);

    expect(lines).toEqual([]);
  });

  it("renders Nerd and ASCII status bar icon variants", () => {
    const ctx = makeContext([]);
    const nerdConfig = {
      get: () => ({ codexQuota: false, kimiQuota: false, iconMode: "nerd" }),
    } as any;
    const asciiConfig = {
      get: () => ({ codexQuota: false, kimiQuota: false, iconMode: "ascii" }),
    } as any;
    const stripAnsi = (value: string) => value.replace(/\u001b\[[0-9;]*m/g, "");
    const nerd = stripAnsi(buildStatusLine(500, theme, ctx, "main", "high", nerdConfig));
    const ascii = stripAnsi(buildStatusLine(500, theme, ctx, "main", "high", asciiConfig));
    const asciiRows = buildStatusLines(75, theme, ctx, "main", "high", asciiConfig)
      .map(stripAnsi);

    expect(nerd).toContain("\uE795");
    expect(nerd).toContain("\uF07B");
    expect(nerd).toContain("\uE0A0");
    expect(nerd).toContain("\uE0B0");
    expect(ascii).toContain("test-model");
    expect(ascii).toContain("~ /workspace/project");
    expect(ascii).toContain("* main");
    expect(ascii).toContain("Σ 0 tokens");
    expect(ascii).toContain("\uE0B0");
    expect(ascii).toContain("@ test-model");
    expect(ascii).toContain("\uE0B0 high \uE0B0");
    expect(ascii).not.toContain("\uE0B0  high");
    expect(ascii).not.toContain("! high");
    expect(ascii).not.toContain("\uE795");
    expect(ascii).not.toContain("\uF07B");
    expect(ascii).not.toContain("\uE0A0");
    expect(asciiRows.slice(0, -1).every((line) => line.endsWith("\uE0B0"))).toBe(true);
    expect(asciiRows.at(-1)).not.toMatch(/\uE0B0$/);

  });

  it("shows Pi-native usage buckets, units, and latest cache hit rate", () => {
    const entries = [makeAssistant(1_500_000, 198_000, 120_000_000, 500_000)];
    const ctx = makeContext(entries);

    const line = buildStatusLine(500, theme, ctx, "", "high", config);

    expect(line).toContain("↑1.5M ↓198k R120M W500k CH98.4%");
    expect(line).not.toContain("Σ 122198.0k tokens");
  });

  it("places rounded TPS after cache details in the Tokens module", () => {
    const line = buildStatusLine(
      500,
      theme,
      makeContext([makeAssistant(120, 34, 40, 6)]),
      "",
      "high",
      makeStatusConfig(),
      undefined,
      undefined,
      undefined,
      44.4,
    );
    const plain = line.replace(/\u001b\[[0-9;]*m/g, "");

    expect(plain).toContain("↑120 ↓34 R40 W6 CH24.1% TPS 44");
    expect(plain).not.toContain("test-model TPS 44");
  });

  it("fits status content whether TPS has two or three digits", () => {
    const ctx = makeContext([]);
    for (let width = 40; width <= 160; width++) {
      const render = (tps: number) => buildStatusLines(
        width, theme, ctx, "main", "high", config,
        undefined, undefined, undefined, tps,
      );
      for (const tps of [99, 100]) {
        const lines = render(tps);
        const plain = lines.join("\n").replace(/\u001b\[[0-9;]*m/g, "");
        for (const label of ["test-model", "high", "project", "main", "tokens", `TPS ${tps}`, "$0.000", "0%/1.0k"]) {
          expect(plain, `width ${width}: ${label}`).toContain(label);
        }
        expect(lines.every((line) => visibleWidth(line) <= width)).toBe(true);
      }
    }
  });

  it("keeps token details visible across digit and unit boundaries", () => {
    for (const value of [99, 100, 999, 1000, 9999, 10000]) {
      for (let bucket = 0; bucket < 4; bucket++) {
        const counts: [number, number, number, number] = [99, 99, 99, 99];
        counts[bucket] = value;
        const ctx = makeContext([makeAssistant(...counts)]);
        for (let width = 40; width <= 160; width++) {
          const lines = buildStatusLines(width, theme, ctx, "main", "high", config);
          expect(lines.every((line) => visibleWidth(line) <= width)).toBe(true);
          const plain = lines.join("\n").replace(/\u001b\[[0-9;]*m/g, "");
          for (const label of ["test-model", "high", "project", "main", "↑", "↓", "R", "W", "CH", "$1.25", "/1.0k"]) {
            expect(plain, `width ${width}: ${label}`).toContain(label);
          }
        }
      }
    }
  });

  it("keeps context usage visible across percentage boundaries", () => {
    for (const percent of [9, 10, 99, 100]) {
      const ctx = makeContext([], () => ({ tokens: percent * 10, contextWindow: 1000, percent }));
      for (let width = 40; width <= 160; width++) {
        const lines = buildStatusLines(width, theme, ctx, "main", "high", config);
        expect(lines.every((line) => visibleWidth(line) <= width)).toBe(true);
        expect(lines.join("\n")).toContain(`${percent}%/1.0k`);
      }
    }
  });

  it("fits the cache hit rate when it rounds to 100.0%", () => {
    for (let width = 40; width <= 160; width++) {
      const render = (cacheRead: number) => buildStatusLines(
        width, theme, makeContext([makeAssistant(1, 99, cacheRead)]),
        "main", "high", config,
      );
      const first = render(999);
      const second = render(1999);
      expect(first.join("\n")).toContain("CH99.9%");
      expect(second.join("\n")).toContain("CH100.0%");
      expect(first.every((line) => visibleWidth(line) <= width)).toBe(true);
      expect(second.every((line) => visibleWidth(line) <= width)).toBe(true);
    }
  });

  it("fits cost across precision and digit boundaries", () => {
    const ctx = makeContext([]);
    for (const [cost, label] of [
      [0.009, "$0.009"], [0.01, "$0.01"], [9.99, "$9.99"],
      [10, "$10.00"], [99.99, "$99.99"], [100, "$100.00"],
    ] as const) {
      for (let width = 40; width <= 160; width++) {
        const lines = buildStatusLines(
          width, theme, ctx, "main", "high", config, undefined, undefined,
          { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost },
        );
        expect(lines.join("\n")).toContain(label);
        expect(lines.every((line) => visibleWidth(line) <= width)).toBe(true);
      }
    }
  });

  it("fits large usage values in Nerd and ASCII modes", () => {
    for (const iconMode of ["nerd", "ascii"] as const) {
      const ctx = makeContext([makeAssistant(1_000_000_000_000, 99)]);
      const wideConfig = { get: () => ({ codexQuota: false, iconMode }) } as any;
      for (const width of [80, 160, 500]) {
        const lines = buildStatusLines(
          width, theme, ctx, "main", "high", wideConfig, undefined, undefined,
          { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 10_000 }, 12345,
        );
        const plain = lines.join("\n").replace(/\u001b\[[0-9;]*m/g, "");
        expect(plain).toContain("↑1000000M ↓99 TPS 12345");
        expect(plain).toContain("$10001.25");
        expect(lines.every((line) => visibleWidth(line) <= width)).toBe(true);
      }
    }
  });

  it("keeps TPS when the complete token module fits on a narrow row", () => {
    const width = 35;
    const lines = buildStatusLines(
      width, theme, makeContext([makeAssistant(10, 5, 2, 3)]),
      "main", "high", config, undefined, undefined, undefined, 99,
    );
    const plain = lines.join("\n").replace(/\u001b\[[0-9;]*m/g, "");

    expect(plain).toContain("↑10 ↓5 R2 W3 CH13.3% TPS 99");
    for (const label of ["test-model", "high", "project", "main", "$1.25", "/1.0k"]) {
      expect(plain).toContain(label);
    }
    expect(lines.every((line) => visibleWidth(line) <= width)).toBe(true);
  });

  it("keeps token and cache usage instead of TPS on narrow status rows", () => {
    const lines = buildStatusLines(
      40,
      theme,
      makeContext([makeAssistant(1_500_000, 198_000, 120_000_000, 500_000)]),
      "",
      "high",
      makeStatusConfig({
        thinking: false,
        path: false,
        git: false,
        quota: false,
        cost: false,
        context: false,
      }),
      undefined,
      undefined,
      undefined,
      40,
    );
    const plain = lines.map((line) =>
      line.replace(/\u001b\[[0-9;]*m/g, "")
    ).join("\n");

    expect(plain).toContain("↑1.5M ↓198k R120M W500k CH98.4%");
    expect(plain).not.toContain("TPS");
    expect(lines.every((line) => visibleWidth(line) <= 40)).toBe(true);
  });

  it("wraps detailed Token buckets instead of replacing them with a total", () => {
    const entries = [makeAssistant(1_500_000, 198_000, 120_000_000, 500_000)];
    const lines = buildStatusLines(
      45,
      theme,
      makeContext(entries),
      "",
      "high",
      makeStatusConfig({
        thinking: false,
        path: false,
        git: false,
        quota: false,
        cost: false,
        context: false,
      }),
    );
    const plain = lines.map((line) =>
      line.replace(/\u001b\[[0-9;]*m/g, "")
    ).join("\n");

    expect(lines).toHaveLength(2);
    expect(plain).toContain("test-model");
    expect(plain).toContain("↑1.5M ↓198k R120M W500k CH98.4%");
    expect(plain).not.toContain("Σ 122M");
  });

  it("hides cache hit rate until Pi reports cache activity", () => {
    const entries = [makeAssistant(100, 10)];
    const line = buildStatusLine(
      500,
      theme,
      makeContext(entries),
      "",
      "high",
      config,
    );

    expect(line).not.toContain("CH");
  });

  it("uses the latest Assistant request after cache activity was reported", () => {
    const entries = [
      makeAssistant(100, 10, 100, 0),
      makeAssistant(200, 10, 0, 0),
    ];
    const line = buildStatusLine(
      500,
      theme,
      makeContext(entries),
      "",
      "high",
      config,
    );

    expect(line).toContain("↑300 ↓20 R100 CH0.0%");
  });

  it("hides cache hit rate when legacy usage omits cache fields", () => {
    const legacyAssistant = {
      type: "message",
      id: "legacy",
      parentId: null,
      timestamp: new Date().toISOString(),
      message: {
        role: "assistant",
        usage: {
          input: 200,
          output: 10,
          cost: { total: 0 },
        },
      },
    };
    const entries = [makeAssistant(100, 10, 100, 0), legacyAssistant];
    const line = buildStatusLine(
      500,
      theme,
      makeContext(entries),
      "",
      "high",
      config,
    );

    expect(line).toContain("↑300 ↓20 R100");
    expect(line).not.toContain("CH");
  });

  it("reads cache hit rate from all session entries rather than the active branch", () => {
    const branch = [makeAssistant(10, 10)];
    const entries = [makeAssistant(100, 10, 100, 0)];
    const sessionManager = {
      getBranch: () => branch,
      getEntries: () => entries,
      getLeafId: () => "leaf-cache",
      getSessionId: () => "session-cache",
    };
    const line = buildStatusLine(
      500,
      theme,
      makeContext(branch, undefined, sessionManager),
      "",
      "high",
      config,
    );

    expect(line).toContain("↑100 ↓10 R100 CH50.0%");
  });

  it("hides cache hit rate when the latest prompt has no tokens", () => {
    const entries = [
      makeAssistant(100, 10, 100, 0),
      makeAssistant(0, 0, 0, 0),
    ];
    const line = buildStatusLine(
      500,
      theme,
      makeContext(entries),
      "",
      "high",
      config,
    );

    expect(line).not.toContain("CH");
  });

  it("keeps latest Assistant CH when nested legacy usage omits cache fields", () => {
    const entries = [
      makeAssistant(100, 10, 100, 0),
      {
        type: "compaction",
        usage: { input: 10, output: 5, cost: { total: 0 } },
      },
      makeAssistant(100, 10, 100, 0),
    ];
    const line = buildStatusLine(
      500,
      theme,
      makeContext(entries),
      "",
      "high",
      config,
    );

    expect(line).toContain("↑210 ↓25 R200 CH50.0%");
  });

  it("uses one snapshot for totals and cache rate without a cacheable leaf", () => {
    const getEntries = vi.fn(() => [makeAssistant(100, 10, 100)]);
    const ctx = makeContext([], undefined, {
      getBranch: () => [],
      getEntries,
      getLeafId: () => null,
    });

    const line = buildStatusLine(500, theme, ctx, "", "high", config);

    expect(line).toContain("↑100 ↓10 R100 CH50.0%");
    expect(getEntries).toHaveBeenCalledOnce();
  });

  it("retries failed session reads without waiting for the leaf to change", () => {
    const error = vi.spyOn(errors, "handleExtensionError").mockImplementation(() => {});
    const getEntries = vi.fn(() => [makeAssistant(100, 10, 100)])
      .mockImplementationOnce(() => { throw new Error("temporary read failure"); });
    const ctx = makeContext([], undefined, {
      getBranch: () => [],
      getEntries,
      getLeafId: () => "same-leaf",
    });
    const render = () => buildStatusLine(500, theme, ctx, "", "high", config);

    try {
      expect(render()).toContain("? tokens");
      expect(render()).toContain("↑100 ↓10 R100 CH50.0%");
      expect(render()).toContain("$1.25");
      expect(getEntries).toHaveBeenCalledTimes(2);
    } finally {
      error.mockRestore();
    }
  });

  it("shares one session scan when the Tokens module is hidden", () => {
    const getEntries = vi.fn(() => [makeAssistant(100, 10, 100, 0)]);
    const sessionManager = {
      getBranch: () => [],
      getEntries,
      getLeafId: () => "leaf-hidden",
      getSessionId: () => "session-hidden",
    };

    buildStatusLine(
      500,
      theme,
      makeContext([], undefined, sessionManager),
      "",
      "high",
      makeStatusConfig({ tokens: false }),
    );

    expect(getEntries).toHaveBeenCalledOnce();
  });

  it("caches cache hit rate until the session leaf changes", () => {
    let leafId = "leaf-cache-1";
    const getEntries = vi.fn(() => [makeAssistant(100, 10, 100, 0)]);
    const sessionManager = {
      getBranch: () => [],
      getEntries,
      getLeafId: () => leafId,
      getSessionId: () => "session-cache",
    };
    const ctx = makeContext([], undefined, sessionManager);

    buildStatusLine(500, theme, ctx, "", "high", config);
    buildStatusLine(500, theme, ctx, "", "high", config);
    expect(getEntries).toHaveBeenCalledOnce();

    leafId = "leaf-cache-2";
    buildStatusLine(500, theme, ctx, "", "high", config);
    expect(getEntries).toHaveBeenCalledTimes(2);
  });

  it("keeps the latest persisted cache rate while live usage is streaming", () => {
    const entries = [makeAssistant(100, 10, 100, 0)];
    const line = buildStatusLine(
      500,
      theme,
      makeContext(entries),
      "",
      "high",
      config,
      undefined,
      undefined,
      { input: 10, output: 5, cacheRead: 20, cacheWrite: 5, cost: 0.01 },
    );

    expect(line).toContain("↑110 ↓15 R120 W5 CH50.0%");
  });

  it("keeps the cache suffix within narrow terminal rows", () => {
    const entries = [makeAssistant(100, 10, 100, 0)];
    const width = 40;
    const lines = buildStatusLines(
      width,
      theme,
      makeContext(entries),
      "main",
      "high",
      config,
    );
    const plain = lines.map((line) =>
      line.replace(/\u001b\[[0-9;]*m/g, "")
    ).join("\n");

    expect(plain).toContain("CH50.0%");
    expect(lines.every((line) => visibleWidth(line) <= width)).toBe(true);
  });

  it("does not substitute branch totals when getEntries is unavailable", () => {
    const sessionManager = {
      getBranch: () => [makeAssistant(100, 10, 100, 0)],
      getLeafId: () => "leaf-no-entries",
      getSessionId: () => "session-no-entries",
    };
    const line = buildStatusLine(
      500,
      theme,
      makeContext([], undefined, sessionManager),
      "",
      "high",
      config,
    );

    expect(line).toContain("Σ 0 tokens");
    expect(line).not.toContain("CH");
  });

  it("does not recount Compaction retainedTail usage", () => {
    const entries = [
      makeAssistant(10, 1),
      {
        type: "compaction",
        usage: makeUsage(5, 1, 10, 1, 0.2),
        retainedTail: [{
          role: "assistant",
          usage: makeUsage(1000, 1000, 1000, 1000, 10),
        }],
      },
    ];
    const line = buildStatusLine(
      500,
      theme,
      makeContext(entries),
      "",
      "high",
      config,
    );

    expect(line).toContain("↑15 ↓2 R10 W1 CH0.0%");
    expect(line).not.toContain("↑1.0k");
  });

  it("matches Pi full-session totals across every usage-bearing entry type", () => {
    const assistant = makeAssistant(100, 10, 200, 20);
    const entries = [
      assistant,
      {
        type: "message",
        message: {
          role: "toolResult",
          usage: makeUsage(10, 1, 20, 2, 0.1),
        },
      },
      {
        type: "compaction",
        usage: makeUsage(5, 1, 10, 1, 0.2),
      },
      {
        type: "branch_summary",
        usage: makeUsage(4, 1, 5, 1, 0.3),
      },
    ];
    const sessionManager = {
      getBranch: () => [assistant],
      getEntries: () => entries,
      getLeafId: () => "leaf-full-session",
      getSessionId: () => "session-full-session",
    };
    const line = buildStatusLine(
      500,
      theme,
      makeContext([assistant], undefined, sessionManager),
      "",
      "high",
      config,
    );

    expect(line).toContain("↑119 ↓13 R235 W24 CH62.5%");
    expect(line).toContain("$1.85");
  });

  it("counts standalone usage without changing the latest assistant cache rate", () => {
    const ctx = makeContext([
      makeAssistant(100, 20, 100),
      { type: "usage", kind: "cache_warm", usage: makeUsage(10, 0, 200, 0, 0.01) },
      { type: "usage", kind: "subagent", usage: makeUsage(40, 10, 0, 5, 0.04) },
    ]);
    const line = buildStatusLine(500, theme, ctx, "", "high", config);
    expect(line).toContain("↑150 ↓30 R300 W5 CH50.0%");
    expect(line).toContain("$1.30");
  });

  it.each([
    { input: false, output: "err", cacheRead: 2000, cacheWrite: 0 },
    { input: -5, output: 5, cacheRead: 10, cacheWrite: 0 },
    { input: 5, output: "bad", cacheRead: 10, cacheWrite: 0 },
  ])("does not finalize malformed assistant usage %o", (usage) => {
    const ctx = makeContext([{
      type: "message", message: { role: "assistant", usage: { ...usage, cost: { total: 5 } } },
    }]);
    const line = buildStatusLine(500, theme, ctx, "", "high", config);
    expect(getAssistantProgress(ctx).count).toBe(0);
    expect(line).toContain("Σ 0 tokens");
    expect(line).not.toContain("CH");
    expect(line).not.toContain("$5");
  });

  it("keeps valid token counts without displaying a negative cache hit rate", () => {
    const ctx = makeContext([makeAssistant(5, 3, -1, 2)]);
    const line = buildStatusLine(500, theme, ctx, "", "high", config);
    expect(line).toContain("↑5 ↓3 W2");
    expect(line).not.toContain("CH");
  });

  it("counts arbitrary usage kinds without inventing an assistant cache rate", () => {
    const ctx = makeContext([
      { type: "usage", kind: "classifier", usage: makeUsage(50, 1, 20, 0, 0.03) },
    ]);
    const line = buildStatusLine(500, theme, ctx, "", "high", config);
    expect(line).toContain("↑50 ↓1 R20");
    expect(line).toContain("$0.03");
    expect(line).not.toContain("CH");
  });

  it("uses the active branch rather than full-session totals for context fallback", () => {
    const branch = [makeAssistant(100, 0)];
    const entries = [makeAssistant(1000, 0, 1000, 0)];
    const sessionManager = {
      getBranch: () => branch,
      getEntries: () => entries,
      getLeafId: () => "leaf-context-fallback",
      getSessionId: () => "session-context-fallback",
    };
    const line = buildStatusLine(
      500,
      theme,
      makeContext(branch, undefined, sessionManager),
      "",
      "high",
      config,
    );

    expect(line).toContain("↑1.0k R1.0k CH50.0%");
    expect(line).toContain("10%/1.0k");
    expect(line).not.toContain("100%/1.0k");
  });

  it("skips Session and Context reads when their modules are hidden", () => {
    const getEntries = vi.fn(() => [makeAssistant(100, 0)]);
    const getContextUsage = vi.fn(() => ({
      tokens: 100,
      contextWindow: 1000,
      percent: 10,
    }));
    const sessionManager = {
      getBranch: () => [],
      getEntries,
      getLeafId: () => "leaf-hidden-usage",
      getSessionId: () => "session-hidden-usage",
    };

    buildStatusLine(
      500,
      theme,
      makeContext([], getContextUsage, sessionManager),
      "",
      "high",
      makeStatusConfig({ tokens: false, cost: false, context: false }),
    );

    expect(getEntries).not.toHaveBeenCalled();
    expect(getContextUsage).not.toHaveBeenCalled();
  });

  it("keeps cumulative tokens separate from current context usage", () => {
    const ctx = makeContext(
      [makeAssistant(1000, 500)],
      () => ({ tokens: 100, contextWindow: 1000, percent: 10 }),
    );

    const line = buildStatusLine(500, theme, ctx, "", "high", config);

    expect(line).toContain("↑1.0k ↓500");
    expect(line).toContain("10%/1.0k");
    expect(line).not.toContain("100%/1.0k");
  });

  it.each([
    { percent: 70, expectedColor: "accent" },
    { percent: 71, expectedColor: "warning" },
    { percent: 90, expectedColor: "warning" },
    { percent: 91, expectedColor: "error" },
  ] as const)("colors $percent% context usage with $expectedColor", ({
    percent,
    expectedColor,
  }) => {
    const fg = vi.fn((_color: string, text: string) => text);
    const thresholdTheme = { fg } as unknown as Theme;
    const ctx = makeContext(
      [],
      () => ({ tokens: percent * 10, contextWindow: 1000, percent }),
    );

    buildStatusLine(500, thresholdTheme, ctx, "", "high", config);

    expect(fg).toHaveBeenCalledWith(
      expectedColor,
      expect.stringMatching(/^█+$/),
    );
  });

  it("shows unknown context usage instead of treating it as zero", () => {
    const ctx = makeContext(
      [],
      () => ({ tokens: null, contextWindow: 1000, percent: null }),
    );

    const line = buildStatusLine(500, theme, ctx, "", "high", config);

    expect(line).toContain("?/1.0k");
    expect(line).not.toContain("0%/1.0k");
  });

  it("keeps context unknown when the host returns no measurement", () => {
    const ctx = makeContext([makeAssistant(100, 0)], () => undefined);
    const line = buildStatusLine(500, theme, ctx, "", "high", config);

    expect(line).toContain("?/1.0k");
  });

  it("falls back to cumulative usage when the context API is unavailable", () => {
    const ctx = makeContext([makeAssistant(1000, 0)]);

    const line = buildStatusLine(500, theme, ctx, "", "high", config);

    expect(line).toContain("100%/1.0k");
  });

  it("caches context usage briefly and refreshes after the cache window", () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    try {
      let tokens = 100;
      const getContextUsage = vi.fn(() => ({
        tokens,
        contextWindow: 1000,
        percent: tokens / 10,
      }));
      const ctx = makeContext([], getContextUsage);

      const first = buildStatusLine(500, theme, ctx, "", "high", config);
      const second = buildStatusLine(500, theme, ctx, "", "high", config);

      expect(first).toContain("10%/1.0k");
      expect(second).toContain("10%/1.0k");
      expect(getContextUsage).toHaveBeenCalledTimes(1);

      tokens = 200;
      vi.setSystemTime(999);
      expect(buildStatusLine(500, theme, ctx, "", "high", config)).toContain(
        "10%/1.0k",
      );
      expect(getContextUsage).toHaveBeenCalledTimes(1);

      vi.setSystemTime(1000);
      const refreshed = buildStatusLine(500, theme, ctx, "", "high", config);
      expect(getContextUsage).toHaveBeenCalledTimes(2);
      expect(refreshed).toContain("20%/1.0k");
    } finally {
      vi.useRealTimers();
    }
  });

  it("refreshes context usage when the active leaf changes", () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    try {
      let leaf = "leaf-a";
      let tokens = 100;
      const getContextUsage = vi.fn(() => ({
        tokens,
        contextWindow: 1000,
        percent: tokens / 10,
      }));
      const ctx = makeContext([], getContextUsage, {
        getBranch: () => [],
        getLeafId: () => leaf,
        getSessionId: () => "session-a",
      });

      expect(buildStatusLine(500, theme, ctx, "", "high", config)).toContain(
        "10%/1.0k",
      );
      tokens = 200;
      leaf = "leaf-b";

      expect(buildStatusLine(500, theme, ctx, "", "high", config)).toContain(
        "20%/1.0k",
      );
      expect(getContextUsage).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("refreshes context usage when the model changes", () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    try {
      let tokens = 100;
      const getContextUsage = vi.fn(() => ({
        tokens,
        contextWindow: 1000,
        percent: tokens / 10,
      }));
      const ctx = makeContext([], getContextUsage);

      expect(buildStatusLine(500, theme, ctx, "", "high", config)).toContain(
        "10%/1.0k",
      );
      tokens = 200;
      ctx.model = {
        id: "other-model",
        provider: "other-provider",
        api: "other-api",
        contextWindow: 1000,
      } as any;

      expect(buildStatusLine(500, theme, ctx, "", "high", config)).toContain(
        "20%/1.0k",
      );
      expect(getContextUsage).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("reuses stats for one leaf, invalidates on leaf changes, and isolates sessions", () => {
    const getEntries = vi.fn(() => [makeAssistant(10, 20)]);
    let leaf = "leaf-a";
    const manager = {
      getBranch: () => [],
      getEntries,
      getLeafId: () => leaf,
      getSessionId: () => "session-a",
    };
    const ctx = makeContext([], undefined, manager);

    buildStatusLine(500, theme, ctx, "", "high", config);
    buildStatusLine(500, theme, ctx, "", "high", config);
    expect(getEntries).toHaveBeenCalledTimes(1);

    leaf = "leaf-b";
    getEntries.mockReturnValue([makeAssistant(200, 0)]);
    const changedLine = buildStatusLine(500, theme, ctx, "", "high", config);
    expect(getEntries).toHaveBeenCalledTimes(2);
    expect(changedLine).toContain("↑200");

    const otherEntries = vi.fn(() => [makeAssistant(3, 4)]);
    const otherCtx = makeContext([], undefined, {
      getBranch: () => [],
      getEntries: otherEntries,
      getLeafId: () => "leaf-a",
      getSessionId: () => "session-a",
    });
    buildStatusLine(500, theme, otherCtx, "", "high", config);
    expect(otherEntries).toHaveBeenCalledTimes(1);
  });
});

describe("buildStatusLine provider quota modules", () => {
  const quotaSnapshot: UsageSnapshot = {
    primary: { usedPercent: 25, windowMinutes: 300, resetsInSeconds: 1800 },
    capturedAt: Date.now(),
  };

  const quotaConfig = (flags: { codexQuota?: boolean; kimiQuota?: boolean }) => ({
    get: () => ({ codexQuota: false, kimiQuota: false, ...flags }),
  }) as any;

  const ctxWithModel = (
    provider: string,
    baseUrl = provider === "kimi-coding"
      ? "https://api.kimi.com/coding"
      : "https://api.example.com",
  ): ExtensionContext => ({
    ...makeContext([]),
    model: { id: "quota-model", provider, baseUrl, contextWindow: 1000 },
  } as unknown as ExtensionContext);

  it("fits quota details across percentage and countdown boundaries", () => {
    const quotaCases = [
      [0, 3600], [1, 3600], [91, 3600], [90, 3600],
      [25, 3600], [25, 3540], [25, 36000], [25, 35940],
    ];
    for (const [usedPercent, resetsInSeconds] of quotaCases) {
      for (let width = 40; width <= 180; width++) {
        const lines = buildStatusLines(
          width, theme, ctxWithModel("openai-codex"), "main", "high",
          quotaConfig({ codexQuota: true }),
          { getSnapshot: () => ({
            primary: { usedPercent, windowMinutes: 300, resetsInSeconds },
            secondary: { usedPercent, windowMinutes: 10080 },
            capturedAt: Date.now(),
          }) },
        );
        expect(lines.every((line) => visibleWidth(line) <= width)).toBe(true);
        const plain = lines.join("\n").replace(/\u001b\[[0-9;]*m/g, "");
        expect(plain).toContain(`LIMIT 5h ${100 - usedPercent}%`);
        expect(plain).toContain(`wk ${100 - usedPercent}%`);
      }
    }
  });

  it.each(["openai-codex", "kimi-coding"])("skips %s snapshots when quota is hidden", (provider) => {
    const store = { getSnapshot: vi.fn(() => quotaSnapshot) };
    const hidden = {
      get: () => ({ codexQuota: true, kimiQuota: true, statusModules: { quota: false } }),
    } as any;

    buildStatusLine(500, theme, ctxWithModel(provider), "", "high", hidden, store, store);

    expect(store.getSnapshot).not.toHaveBeenCalled();
  });

  it("renders the Codex limit module from the injected store", () => {
    const line = buildStatusLine(
      500,
      theme,
      ctxWithModel("openai-codex"),
      "",
      "high",
      quotaConfig({ codexQuota: true }),
      { getSnapshot: () => quotaSnapshot },
    );

    expect(line).toContain("LIMIT 5h 75%");
  });

  it("hides the Codex module without a snapshot or with the toggle off", () => {
    const noSnapshot = buildStatusLine(
      500,
      theme,
      ctxWithModel("openai-codex"),
      "",
      "high",
      quotaConfig({ codexQuota: true }),
      { getSnapshot: () => undefined },
    );
    const toggleOff = buildStatusLine(
      500,
      theme,
      ctxWithModel("openai-codex"),
      "",
      "high",
      quotaConfig({}),
      { getSnapshot: () => quotaSnapshot },
    );

    expect(noSnapshot).not.toContain("LIMIT");
    expect(toggleOff).not.toContain("LIMIT");
  });

  it("renders the Kimi limit module from the session store snapshot", () => {
    const kimiStore = createKimiUsageStore();
    kimiStore.setSnapshot(quotaSnapshot);

    const line = buildStatusLine(
      500,
      theme,
      ctxWithModel("kimi-coding"),
      "",
      "high",
      quotaConfig({ kimiQuota: true }),
      undefined,
      kimiStore,
    );

    expect(line).toContain("LIMIT 5h 75%");
  });

  it("hides Kimi quota snapshots for custom gateways", () => {
    const kimiStore = createKimiUsageStore();
    kimiStore.setSnapshot(quotaSnapshot);

    const line = buildStatusLine(
      500,
      theme,
      ctxWithModel("kimi-coding", "https://proxy.example.com/coding"),
      "",
      "high",
      quotaConfig({ kimiQuota: true }),
      undefined,
      kimiStore,
    );

    expect(line).not.toContain("LIMIT");
  });

  it("hides the Kimi module when the model switches away or the snapshot is absent", () => {
    const kimiStore = createKimiUsageStore();
    kimiStore.setSnapshot(quotaSnapshot);

    const otherProvider = buildStatusLine(
      500,
      theme,
      ctxWithModel("openai-codex"),
      "",
      "high",
      quotaConfig({ kimiQuota: true }),
      undefined,
      kimiStore,
    );
    const noStore = buildStatusLine(
      500,
      theme,
      ctxWithModel("kimi-coding"),
      "",
      "high",
      quotaConfig({ kimiQuota: true }),
      undefined,
    );

    expect(otherProvider).not.toContain("LIMIT");
    expect(noStore).not.toContain("LIMIT");
  });
});

