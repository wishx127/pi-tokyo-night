import { getAgentDir, type ExtensionUIContext, type Theme } from "@earendil-works/pi-coding-agent";
import fs from "node:fs";
import path from "node:path";
import { handleExtensionError, isStaleExtensionContextError } from "../core/errors";
import { detectTerminalTheme, type TerminalThemeQueryTarget } from "../core/terminal-theme";
import type { NeonStudioThemeChoice, NeonStudioThemeResult } from "./neon-studio-controller";

const THEME_NAMES = { dark: "tokyo-night-dark", light: "tokyo-night-light" } as const;
const AUTOMATIC_THEME_QUERY_TIMEOUT_MS = 100;

export const TOKYO_NIGHT_AUTOMATIC_THEME_SETTING =
  "tokyo-night-light/tokyo-night-dark";

export interface PiThemeSettingResult {
  success: boolean;
  error?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function readPiThemeSetting(agentDir = getAgentDir()): string | undefined {
  try {
    const parsed: unknown = JSON.parse(
      fs.readFileSync(path.join(agentDir, "settings.json"), "utf-8"),
    );
    return isRecord(parsed) && typeof parsed.theme === "string"
      ? parsed.theme
      : undefined;
  } catch {
    return undefined;
  }
}

export function writePiThemeSetting(
  themeSetting: string | undefined,
  agentDir = getAgentDir(),
): PiThemeSettingResult {
  const settingsPath = path.join(agentDir, "settings.json");
  let temporaryPath: string | undefined;
  try {
    let settings: Record<string, unknown> = {};
    try {
      const parsed: unknown = JSON.parse(
        fs.readFileSync(settingsPath, "utf-8"),
      );
      if (!isRecord(parsed)) {
        throw new Error("settings.json must contain an object");
      }
      settings = parsed;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }

    const nextSettings = { ...settings };
    if (themeSetting === undefined) delete nextSettings.theme;
    else nextSettings.theme = themeSetting;

    fs.mkdirSync(agentDir, { recursive: true });
    temporaryPath = `${settingsPath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(
      temporaryPath,
      JSON.stringify(nextSettings, null, 2),
      "utf-8",
    );
    fs.renameSync(temporaryPath, settingsPath);
    temporaryPath = undefined;
    return { success: true };
  } catch (error) {
    if (temporaryPath) {
      try {
        fs.unlinkSync(temporaryPath);
      } catch {
        // Best-effort cleanup.
      }
    }
    return {
      success: false,
      error: `Could not update ${settingsPath}: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

type ThemeTerminal = TerminalThemeQueryTarget & { requestRender(): void };

interface ThemeControllerDependencies {
  ui: Pick<ExtensionUIContext, "theme" | "getTheme" | "setTheme" | "notify">;
  readPiThemeSetting: typeof readPiThemeSetting;
  writePiThemeSetting: typeof writePiThemeSetting;
  isCurrent(): boolean;
  isAutomatic(): boolean;
}

function fixedChoice(name: string | undefined): "dark" | "light" | undefined {
  if (name === THEME_NAMES.dark) return "dark";
  if (name === THEME_NAMES.light) return "light";
  return undefined;
}

/** One Studio opening owns its saved setting, previews and pending terminal queries. */
export function createThemeController(dependencies: ThemeControllerDependencies) {
  const { ui, writePiThemeSetting: writeSetting, isCurrent, isAutomatic } = dependencies;
  const configuredTheme = dependencies.readPiThemeSetting();
  const openingThemeName = ui.theme.name;
  const openingTheme = openingThemeName ? ui.getTheme(openingThemeName) : undefined;
  const persistedThemeChoice: NeonStudioThemeChoice | undefined =
    configuredTheme === TOKYO_NIGHT_AUTOMATIC_THEME_SETTING ? "automatic" : fixedChoice(configuredTheme);
  const initialThemeChoice: NeonStudioThemeChoice = persistedThemeChoice === "automatic"
    ? "automatic"
    : fixedChoice(openingThemeName) ?? persistedThemeChoice ?? "automatic";
  const previewThemes = {
    dark: ui.getTheme(THEME_NAMES.dark),
    light: ui.getTheme(THEME_NAMES.light),
  };
  let terminal: ThemeTerminal | undefined;
  let automaticPreviewTheme: Theme | undefined;
  let automaticPreviewRevision = 0;
  let automaticPreviewPending = false;
  let automaticRestartNotice: string | undefined;

  const applyPreview = (preview: Theme): NeonStudioThemeResult => {
    // Applying even the same Theme instance disables Pi's terminal color tracking.
    if (ui.theme.name === preview.name) return { success: true };
    const result = ui.setTheme(preview);
    if (result.success && persistedThemeChoice === "automatic") {
      automaticRestartNotice = "Theme preview paused Automatic. Restart Pi to follow terminal theme changes again.";
    }
    return result;
  };

  const restoreOpeningTheme = (): NeonStudioThemeResult => {
    automaticPreviewRevision += 1;
    automaticPreviewPending = false;
    return openingTheme ? applyPreview(openingTheme) : { success: true };
  };

  const previewAutomaticTheme = (): void => {
    const tui = terminal;
    if (!tui) return;
    const revision = ++automaticPreviewRevision;
    automaticPreviewPending = true;
    automaticPreviewTheme = undefined;
    void detectTerminalTheme(tui, {
      timeoutMs: AUTOMATIC_THEME_QUERY_TIMEOUT_MS,
    }).then(({ scheme }) => {
      if (revision !== automaticPreviewRevision) return;
      automaticPreviewPending = false;
      if (!isCurrent() || !isAutomatic()) return;

      const preview = previewThemes[scheme];
      if (!preview) {
        ui.notify(
          `Theme ${THEME_NAMES[scheme]} is not available.`,
          "error",
        );
        return;
      }
      automaticPreviewTheme = preview;
      if (!openingTheme || ui.theme.name === preview.name) {
        tui.requestRender();
        return;
      }
      const result = applyPreview(preview);
      if (!result.success) {
        ui.notify(
          result.error ?? `Could not preview ${THEME_NAMES[scheme]}.`,
          "error",
        );
      }
    }).catch((error) => {
      if (revision !== automaticPreviewRevision) return;
      automaticPreviewPending = false;
      if (!isStaleExtensionContextError(error)) {
        handleExtensionError(error, "Automatic theme preview");
      }
    });
  };

  const previewTheme = (choice: NeonStudioThemeChoice): NeonStudioThemeResult => {
    if (choice === "automatic") {
      previewAutomaticTheme();
      return { success: true };
    }

    automaticPreviewRevision += 1;
    automaticPreviewPending = false;
    const preview = previewThemes[choice];
    if (!preview) {
      return { success: false, error: `Theme ${THEME_NAMES[choice]} is not available.` };
    }
    return openingTheme ? applyPreview(preview) : { success: true };
  };

  const rollbackFixedSetting = (applyError: string): NeonStudioThemeResult => {
    try {
      const rollback = writeSetting(configuredTheme);
      return {
        success: false,
        error: rollback.success
          ? applyError
          : `${applyError} ${rollback.error ?? "Could not restore the previous theme setting."}`,
      };
    } catch (error) {
      return {
        success: false,
        error: `${applyError} Could not restore the previous theme setting: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  };

  const saveTheme = (choice: NeonStudioThemeChoice): NeonStudioThemeResult => {
    if (choice !== "automatic") {
      const themeName = THEME_NAMES[choice];
      const persisted = writeSetting(themeName);
      if (!persisted.success) return persisted;

      let applied: NeonStudioThemeResult;
      try {
        applied = ui.setTheme(themeName);
      } catch (error) {
        return rollbackFixedSetting(
          error instanceof Error ? error.message : String(error),
        );
      }
      if (applied.success) automaticRestartNotice = undefined;
      return applied.success
        ? applied
        : rollbackFixedSetting(
            applied.error ?? `Could not apply ${themeName}.`,
          );
    }
    if (automaticPreviewPending) {
      const restored = restoreOpeningTheme();
      if (!restored.success) return restored;
    } else if (openingTheme && automaticPreviewTheme) {
      const applied = applyPreview(automaticPreviewTheme);
      if (!applied.success) return applied;
    }
    if (configuredTheme === TOKYO_NIGHT_AUTOMATIC_THEME_SETTING) {
      return { success: true };
    }
    const result = writeSetting(
      TOKYO_NIGHT_AUTOMATIC_THEME_SETTING,
    );
    if (result.success) {
      automaticRestartNotice = "Automatic Tokyo Night saved. Restart Pi to keep following terminal theme changes.";
    }
    return result;
  };

  return {
    initialThemeChoice,
    persistedThemeChoice,
    previewThemes,
    getTheme: openingTheme ? () => ui.theme : undefined,
    getAutomaticTheme: () => automaticPreviewTheme,
    previewTheme,
    saveTheme,
    restoreTheme: restoreOpeningTheme,
    attach(tui: ThemeTerminal): void {
      terminal = tui;
      if (persistedThemeChoice === "automatic" && isAutomatic()) previewAutomaticTheme();
    },
    notifyOnClose(): void {
      if (automaticRestartNotice && isCurrent()) {
        try {
          ui.notify(automaticRestartNotice, "info");
        } catch (error) {
          if (!isStaleExtensionContextError(error)) handleExtensionError(error, "Automatic theme notification");
        }
      }
    },
    dispose(): void {
      automaticPreviewRevision += 1;
      automaticPreviewPending = false;
      terminal = undefined;
    },
  };
}
