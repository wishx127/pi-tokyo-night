import type { Theme } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import { createThemeController, TOKYO_NIGHT_AUTOMATIC_THEME_SETTING } from "./theme-controller";

function setup() {
  const ui = {
    theme: { name: "tokyo-night-dark" } as Theme,
    getTheme: (name: string) => ({ name }) as Theme,
    setTheme: vi.fn((_theme: Theme | string) => ({ success: true })),
    notify: vi.fn(),
  };
  const write = vi.fn(() => ({ success: true }));
  const queries: Array<(scheme: "light" | "dark") => void> = [];
  const tui = {
    queryTerminalColorScheme: () => new Promise<"light" | "dark">(resolve => queries.push(resolve)),
    requestRender: vi.fn(),
  };
  const controller = createThemeController({
    ui,
    readPiThemeSetting: () => TOKYO_NIGHT_AUTOMATIC_THEME_SETTING,
    writePiThemeSetting: write,
    isCurrent: () => true,
    isAutomatic: () => true,
  });
  controller.attach(tui);
  return { controller, queries, ui, write };
}

describe("Neon Studio theme controller", () => {
  it("accepts only the latest Automatic result, even after cycling back to Automatic", async () => {
    const { controller, queries, ui } = setup();
    controller.previewTheme("dark");
    controller.previewTheme("automatic");
    queries[1]!("light");
    queries[0]!("dark");
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(controller.getAutomaticTheme()?.name).toBe("tokyo-night-light");
    expect(ui.setTheme).toHaveBeenCalledExactlyOnceWith(controller.previewThemes.light);
    controller.notifyOnClose();
    expect(ui.notify).toHaveBeenCalledExactlyOnceWith(
      "Theme preview paused Automatic. Restart Pi to follow terminal theme changes again.",
      "info",
    );
  });

  it("discards a terminal reply after closing but can still restore the opening theme", async () => {
    const { controller, queries, ui } = setup();
    controller.dispose();
    queries[0]!("light");
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(ui.setTheme).not.toHaveBeenCalled();
    expect(controller.getAutomaticTheme()).toBeUndefined();
    ui.theme = controller.previewThemes.light!;
    controller.restoreTheme();
    expect(ui.setTheme).toHaveBeenCalledExactlyOnceWith(controller.previewThemes.dark);
  });

  it("rolls back the saved theme if Pi rejects the fixed choice", () => {
    const { controller, write, ui } = setup();
    ui.setTheme.mockReturnValueOnce({ success: false });
    expect(controller.saveTheme("light").success).toBe(false);
    expect(write.mock.calls).toEqual([["tokyo-night-light"], [TOKYO_NIGHT_AUTOMATIC_THEME_SETTING]]);
  });
});
