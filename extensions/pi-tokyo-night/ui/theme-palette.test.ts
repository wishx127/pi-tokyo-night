import { describe, expect, it } from "vitest";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { createTokyoNightPalette } from "./theme-palette";

function makeTheme(name = "tokyo-night-dark"): Theme {
  return {
    name,
    fg: (color: string, text: string) => `<fg:${color}>${text}</fg:${color}>`,
    bg: (color: string, text: string) => `<bg:${color}>${text}</bg:${color}>`,
  } as unknown as Theme;
}

describe("Tokyo Night theme palette", () => {
  it("shades rain ink toward the active background instead of changing glyphs to fake depth", () => {
    const palette = createTokyoNightPalette({
      name: "custom-theme",
      fg: () => "\x1b[38;2;200;100;50m\x1b[39m",
      bg: () => "\x1b[48;2;20;30;40m\x1b[49m",
    } as unknown as Theme);
    expect(palette.rainShade?.("rain", 0.5, "\\")).toBe(
      "\x1b[38;2;110;65;45m\x1b[1m\\\x1b[22m\x1b[39m",
    );
  });

  it("fades toward a light background for custom light themes using terminal default backgrounds", () => {
    const palette = createTokyoNightPalette({
      name: "custom-light", appearance: "light",
      fg: () => "\x1b[38;2;9;121;165m\x1b[39m",
      bg: () => "",
    } as unknown as Theme);
    expect(palette.rainShade?.("rain", 0.125, ".")).toBe("\x1b[38;2;198;213;223m.\x1b[39m");
  });

  it("derives extension foreground roles from the active Theme", () => {
    const palette = createTokyoNightPalette(makeTheme());

    expect(palette.fg("rain", "`")).toBe(
      "<fg:thinkingLow>`</fg:thinkingLow>",
    );
    expect(palette.fg("star", "✦")).toBe(
      "<fg:accent>✦</fg:accent>",
    );
    expect(palette.fg("moon", "🌙")).toBe(
      "<fg:warning>🌙</fg:warning>",
    );
    expect(palette.fg("prompt", "❯")).toBe(
      "<fg:accent>❯</fg:accent>",
    );
    expect(palette.fg("workingCyan", "⠋")).toBe(
      "<fg:thinkingLow>⠋</fg:thinkingLow>",
    );
    expect(palette.fg("workingPurple", "⠙")).toBe(
      "<fg:thinkingMedium>⠙</fg:thinkingMedium>",
    );
    expect(palette.fg("frame", "─")).toBe(
      "\x1b[38;2;61;53;119m─\x1b[39m",
    );
    expect(palette.fg("statusModel", "model")).toBe(
      "\x1b[38;2;200;200;255mmodel\x1b[39m",
    );
  });

  it("uses a subtle silver-to-pale shimmer for dark working text", () => {
    const palette = createTokyoNightPalette(makeTheme());

    expect(palette.fg("workingText", "Work")).toBe(
      "\x1b[38;2;169;177;214mWork\x1b[39m",
    );
    expect(palette.fg("workingTextShimmer", "ing")).toBe(
      "\x1b[38;2;210;214;232ming\x1b[39m",
    );
    expect(palette.workingPulse("Working", 0.25)).toBe(
      "\x1b[38;2;179;186;219mWorking\x1b[39m",
    );
  });

  it("uses a higher-contrast gray shimmer on the light theme", () => {
    const palette = createTokyoNightPalette(makeTheme("tokyo-night-light"));

    expect(palette.fg("workingText", "Work")).toBe(
      "\x1b[38;2;86;95;137mWork\x1b[39m",
    );
    expect(palette.fg("workingTextShimmer", "ing")).toBe(
      "\x1b[38;2;36;40;59ming\x1b[39m",
    );
  });

  it("uses the light working colors when a theme reports light appearance without it in the name", () => {
    const palette = createTokyoNightPalette(
      Object.assign(makeTheme("paper"), { appearance: "light" as const }),
    );
    const light = createTokyoNightPalette(makeTheme("tokyo-night-light"));

    expect(palette.fg("workingText", "Work")).toBe(light.fg("workingText", "Work"));
    expect(palette.workingPulse("Working", 0.5)).toBe(light.workingPulse("Working", 0.5));
  });

  it.each(["moonlight", "lightning", "studio-light"])("honors a dark appearance for %s", (name) => {
    const palette = createTokyoNightPalette(Object.assign(makeTheme(name), { appearance: "dark" as const }));
    const dark = createTokyoNightPalette(makeTheme());
    for (const role of ["workingText", "workingTextShimmer"] as const) {
      expect(palette.fg(role, "Waiting")).toBe(dark.fg(role, "Waiting"));
    }
    expect(palette.workingPulse("Using tools", 0.5)).toBe(dark.workingPulse("Using tools", 0.5));
  });

  it.each([
    ["custom-light", "\x1b[48;2;26;27;38m", "dark"],
    ["custom-light", "\x1b[48;5;234m", "dark"],
    ["paper", "\x1b[48;2;230;230;230m", "light"],
    ["paper", "\x1b[48;5;255m", "light"],
    ["paper", "\x1b[48;2;178;178;178m", "light"],
    ["paper", "\x1b[48;5;249m", "light"],
    ["custom-light", "\x1b[48;5;0m", "light"],
    ["paper", "\x1b[49m", "dark"],
  ])("uses the legacy %s background %j before the name", (name, ansi, appearance) => {
    const palette = createTokyoNightPalette(Object.assign(makeTheme(name), { getBgAnsi: () => ansi }));
    const expected = createTokyoNightPalette(makeTheme("tokyo-night-" + appearance));
    expect(palette.fg("workingText", "Working")).toBe(expected.fg("workingText", "Working"));
  });

  it("only reads the legacy background once and only for surface colors", () => {
    let reads = 0;
    const palette = createTokyoNightPalette(Object.assign(makeTheme("paper"), {
      getBgAnsi: () => { reads++; return "\x1b[48;2;234;234;234m"; },
      fg: () => "\x1b[38;2;9;121;165m\x1b[39m",
    }));
    palette.bg("tokens", "tokens");
    palette.fg("statusModel", "model");
    expect(reads).toBe(0);
    palette.fg("workingText", "Work");
    palette.workingPulse("Working", 0.25);
    palette.rainShade?.("rain", 0.5, ".");
    expect(reads).toBe(1);
  });

  it("can read the styled background if a legacy theme cannot return the ANSI token", () => {
    const palette = createTokyoNightPalette(Object.assign(makeTheme("paper"), {
      getBgAnsi: () => { throw new Error("Missing background token"); },
      bg: () => "\x1b[48;2;234;234;234m\x1b[49m",
    }));
    expect(palette.fg("workingText", "Work")).toBe("\x1b[38;2;86;95;137mWork\x1b[39m");
  });

  it("keeps working text and rain usable when the legacy background is unavailable", () => {
    const missing = () => { throw new Error("Missing background token"); };
    const palette = createTokyoNightPalette(Object.assign(makeTheme("custom-light"), {
      getBgAnsi: missing, bg: missing, fg: () => "\x1b[38;2;9;121;165m\x1b[39m",
    }));
    expect(palette.fg("workingText", "Work")).toBe("\x1b[38;2;86;95;137mWork\x1b[39m");
    expect(palette.rainShade?.("rain", 0.125, ".")).toBe("\x1b[38;2;198;213;223m.\x1b[39m");
  });

  it("does not infer a light surface from the middle of a legacy theme name", () => {
    const working = (name: string) => createTokyoNightPalette(makeTheme(name)).fg("workingText", "Working");
    expect(working("moonlight")).toBe(working("tokyo-night-dark"));
    expect(working("lightning")).toBe(working("tokyo-night-dark"));
    expect(working("custom-light")).toBe(working("tokyo-night-light"));
  });

  it("keeps the original Tokyo Night status chrome palette", () => {
    const palette = createTokyoNightPalette(makeTheme());

    expect(palette.bg("model", "model")).toBe(
      "\x1b[48;2;45;27;105mmodel\x1b[49m",
    );
    expect(palette.bg("tokens", "tokens")).toBe(
      "\x1b[48;2;109;91;170mtokens\x1b[49m",
    );
    expect(palette.fg("statusTokens", "tokens")).toBe(
      "\x1b[38;2;255;255;200mtokens\x1b[39m",
    );
    expect(palette.transition("model", "thinking", "")).toBe(
      "\x1b[48;2;61;43;122m\x1b[38;2;45;27;105m\x1b[49m\x1b[39m",
    );
  });
});
