import { getAgentDir } from "@earendil-works/pi-coding-agent";
import fs from "node:fs";
import path from "node:path";
import { handleExtensionError, type ExtensionErrorSink } from "./errors";
import { DEFAULT_ICON_MODE, type IconMode } from "../ui/icons";

const TOKYO_CONFIG_DIRECTORY = "extensions";
const TOKYO_CONFIG_FILE = "pi-tokyo-night.json";

function getTokyoConfigPath(): string {
  return path.join(getAgentDir(), TOKYO_CONFIG_DIRECTORY, TOKYO_CONFIG_FILE);
}

// ── Tokyo Night User Config ────────────────────────────────────────────────
// Persisted user personalization for the Tokyo Night extension. The panel
// toggle and rain animation parameters can be changed at runtime through the
// /tokyo-night Neon Studio surface.
export interface StatusModulesConfig {
  model: boolean;
  thinking: boolean;
  path: boolean;
  git: boolean;
  quota: boolean;
  tokens: boolean;
  cost: boolean;
  context: boolean;
}

export type RainMode = "auto" | "manual" | "static";

export interface TokyoConfig {
  /** Show the top rain/moon/stars panel. */
  panel: boolean;
  /** Show one continuous frame around the Tokyo Night interface surfaces. */
  editorFrame: boolean;
  /** Show Codex quota captured from provider response headers. */
  codexQuota: boolean;
  /** Show Kimi Code 5h/weekly quota in the status bar (polls the usages API). */
  kimiQuota: boolean;
  /** Icon set used by the status bar. */
  iconMode: IconMode;
  /** Visibility of status bar modules, configured in pi-tokyo-night.json. */
  statusModules: Readonly<StatusModulesConfig>;
  /** Select automatic, manual, or a static scene without animation refreshes. */
  rainMode: RainMode;
  /** Height of the rain panel in rows. */
  rainRows: number;
  /** Milliseconds between rain animation frames. */
  rainTickMs: number;
  /** Maximum number of simultaneous rain drops. */
  maxRainDrops: number;
}

export const DEFAULT_STATUS_MODULES: Readonly<StatusModulesConfig> = Object.freeze({
  model: true,
  thinking: true,
  path: true,
  git: true,
  quota: true,
  tokens: true,
  cost: true,
  context: true,
});

export const DEFAULT_CONFIG: Readonly<TokyoConfig> = Object.freeze({
  panel: true,
  editorFrame: true,
  codexQuota: false,
  kimiQuota: true,
  iconMode: DEFAULT_ICON_MODE,
  statusModules: DEFAULT_STATUS_MODULES,
  rainMode: "auto",
  rainRows: 8,
  rainTickMs: 50,
  maxRainDrops: 25,
});

// ── Config Setting Schema ──────────────────────────────────────────────────

export type SettingKind = "toggle" | "number" | "choice";

export interface SettingOption {
  value: string;
  label: string;
}

export interface SettingDescriptor {
  id: keyof TokyoConfig;
  label: string;
  description: string;
  kind: SettingKind;
  options?: readonly SettingOption[];
  min?: number;
  max?: number;
  step?: number;
}

export const SETTINGS: SettingDescriptor[] = [
  {
    id: "panel",
    label: "Top Panel",
    description: "Show the rain/moon/stars panel above the editor",
    kind: "toggle",
  },
  {
    id: "editorFrame",
    label: "Interface Frame",
    description: "Frame Rain, the active surface, and Status as one card",
    kind: "toggle",
  },
  {
    id: "codexQuota",
    label: "Codex Limit",
    description: "Show Codex quota captured from provider response headers",
    kind: "toggle",
  },
  {
    id: "kimiQuota",
    label: "Kimi Limit",
    description: "Show Kimi Code 5h/weekly quota in status bar (polls usages API)",
    kind: "toggle",
  },
  {
    id: "iconMode",
    label: "Status Icons",
    description: "Use Nerd Font or ASCII icons in the status bar",
    kind: "choice",
    options: [
      { value: "nerd", label: "Nerd" },
      { value: "ascii", label: "ASCII" },
    ],
  },
  {
    id: "rainMode",
    label: "Rain Mode",
    description: "Follow Pi activity, use manual rain values, or keep a static scene",
    kind: "choice",
    options: [
      { value: "auto", label: "Auto" },
      { value: "manual", label: "Manual" },
      { value: "static", label: "Static" },
    ],
  },
  {
    id: "rainRows",
    label: "Rain Rows",
    description: "Height of the rain panel (1-10)",
    kind: "number",
    min: 1,
    max: 10,
    step: 1,
  },
  {
    id: "rainTickMs",
    label: "Rain Tick (ms)",
    description: "Milliseconds between rain frames (50-1000)",
    kind: "number",
    min: 50,
    max: 1000,
    step: 10,
  },
  {
    id: "maxRainDrops",
    label: "Max Rain Drops",
    description: "Maximum simultaneous drops (5-100)",
    kind: "number",
    min: 5,
    max: 100,
    step: 5,
  },
];

function freezeConfig(config: TokyoConfig): Readonly<TokyoConfig> {
  return Object.freeze(config);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isMissingFileError(error: unknown): boolean {
  return (
    isRecord(error) &&
    error.code === "ENOENT"
  );
}

const WINDOWS_RENAME_RETRY_DELAYS_MS = [50, 100, 200, 400] as const;

function isRetryableRenameError(error: unknown): boolean {
  if (!isRecord(error)) return false;
  return error.code === "EPERM" || error.code === "EACCES" || error.code === "EBUSY";
}

function wait(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function parseSettings(content: string, file: string): Record<string, unknown> {
  const saved: unknown = JSON.parse(content);
  if (!isRecord(saved)) throw new Error(`${file} must contain an object`);
  return saved;
}

function readStatusModules(value: unknown): Readonly<StatusModulesConfig> {
  const saved = isRecord(value) ? value : {};
  return Object.freeze({
    model: typeof saved.model === "boolean"
      ? saved.model
      : DEFAULT_STATUS_MODULES.model,
    thinking: typeof saved.thinking === "boolean"
      ? saved.thinking
      : DEFAULT_STATUS_MODULES.thinking,
    path: typeof saved.path === "boolean"
      ? saved.path
      : DEFAULT_STATUS_MODULES.path,
    git: typeof saved.git === "boolean"
      ? saved.git
      : DEFAULT_STATUS_MODULES.git,
    quota: typeof saved.quota === "boolean"
      ? saved.quota
      : DEFAULT_STATUS_MODULES.quota,
    tokens: typeof saved.tokens === "boolean"
      ? saved.tokens
      : DEFAULT_STATUS_MODULES.tokens,
    cost: typeof saved.cost === "boolean"
      ? saved.cost
      : DEFAULT_STATUS_MODULES.cost,
    context: typeof saved.context === "boolean"
      ? saved.context
      : DEFAULT_STATUS_MODULES.context,
  });
}

function isValidSettingValue(key: keyof TokyoConfig, value: unknown): boolean {
  const setting = SETTINGS.find((candidate) => candidate.id === key);
  if (!setting) return false;

  if (setting.kind === "toggle") return typeof value === "boolean";
  if (setting.kind === "choice") {
    return setting.options?.some((option) => option.value === value) ?? false;
  }
  return (
    typeof value === "number" &&
    Number.isFinite(value) &&
    Number.isInteger(value) &&
    value >= setting.min! &&
    value <= setting.max!
  );
}

function validatedValue<K extends keyof TokyoConfig>(
  key: K,
  value: unknown,
): TokyoConfig[K] {
  return isValidSettingValue(key, value)
    ? (value as TokyoConfig[K])
    : DEFAULT_CONFIG[key];
}

function buildConfig(saved: Record<string, unknown>): Readonly<TokyoConfig> {
  const nextConfig = { ...DEFAULT_CONFIG };
  nextConfig.panel = validatedValue("panel", saved.panel);
  nextConfig.editorFrame = validatedValue("editorFrame", saved.editorFrame);
  nextConfig.codexQuota = validatedValue("codexQuota", saved.codexQuota);
  nextConfig.kimiQuota = validatedValue("kimiQuota", saved.kimiQuota);
  nextConfig.iconMode = validatedValue("iconMode", saved.iconMode);
  nextConfig.statusModules = readStatusModules(saved.statusModules);
  nextConfig.rainMode = Object.hasOwn(saved, "rainMode")
    ? validatedValue("rainMode", saved.rainMode)
    : "manual";
  nextConfig.rainRows = validatedValue("rainRows", saved.rainRows);
  nextConfig.rainTickMs = validatedValue("rainTickMs", saved.rainTickMs);
  nextConfig.maxRainDrops = validatedValue("maxRainDrops", saved.maxRainDrops);
  return freezeConfig(nextConfig);
}

/**
 * Manages Tokyo Night user configuration in an extension-owned file.
 */
export class TokyoConfigManager {
  private config: Readonly<TokyoConfig> = freezeConfig({ ...DEFAULT_CONFIG });
  private lastSaved = this.config;
  private unreadableFile: typeof TOKYO_CONFIG_FILE | "settings.json" | undefined;
  private writeTail: Promise<void> = Promise.resolve();

  /** Changes stay in memory until a reload can safely read the file again. */
  get blockedFile() {
    return this.unreadableFile;
  }

  /** Get the immutable config snapshot. Callers may read properties directly. */
  get(): Readonly<TokyoConfig> {
    return this.config;
  }

  /** Replace one setting using the same validation as file-based config. */
  set<K extends keyof TokyoConfig>(key: K, value: TokyoConfig[K]): void {
    if (!Object.hasOwn(DEFAULT_CONFIG, key)) return;

    // Invalid runtime values are reset rather than allowed into the live config.
    const safeValue = key === "statusModules" ? readStatusModules(value) : validatedValue(key, value);
    this.config = freezeConfig({
      ...this.config,
      [key]: safeValue,
    });
  }

  /** Update one status module while preserving an immutable config snapshot. */
  setStatusModule(key: keyof StatusModulesConfig, value: boolean): void {
    if (!Object.hasOwn(DEFAULT_STATUS_MODULES, key) || typeof value !== "boolean") {
      return;
    }
    this.config = freezeConfig({
      ...this.config,
      statusModules: Object.freeze({
        ...this.config.statusModules,
        [key]: value,
      }),
    });
  }

  /** Reload from disk, discarding any previous session-only changes. */
  async read(errorSink: ExtensionErrorSink = handleExtensionError): Promise<void> {
    await this.writeTail;
    this.unreadableFile = undefined;
    try {
      const content = fs.readFileSync(getTokyoConfigPath(), "utf-8");
      this.config = buildConfig(parseSettings(content, TOKYO_CONFIG_FILE));
    } catch (err) {
      if (isMissingFileError(err)) {
        await this.readLegacyAndMigrate(errorSink);
      } else {
        this.unreadableFile = TOKYO_CONFIG_FILE;
        errorSink(err, "readTokyoConfig");
      }
    }
    if (this.unreadableFile) this.config = this.lastSaved;
    else this.lastSaved = this.config;
  }

  private async readLegacyAndMigrate(errorSink: ExtensionErrorSink): Promise<void> {
    try {
      const settingsPath = path.join(getAgentDir(), "settings.json");
      const content = fs.readFileSync(settingsPath, "utf-8");
      const saved = parseSettings(content, "settings.json")["pi-tokyo-night"];
      if (saved === undefined) {
        this.config = freezeConfig({ ...DEFAULT_CONFIG });
        return;
      }
      if (!isRecord(saved)) throw new Error("pi-tokyo-night settings must contain an object");

      this.config = buildConfig(saved);
      if (
        !await this.writeWithErrorContext("migrateLegacyTokyoConfig", errorSink)
      ) return;
    } catch (err) {
      if (isMissingFileError(err)) {
        this.config = freezeConfig({ ...DEFAULT_CONFIG });
      } else {
        this.unreadableFile = "settings.json";
        errorSink(err, "migrateLegacyTokyoConfig");
      }
    }
  }

  /** Persist current config to the extension-owned config file. */
  write(errorSink: ExtensionErrorSink = handleExtensionError): Promise<boolean> {
    return this.writeWithErrorContext("writeTokyoConfig", errorSink);
  }

  private writeWithErrorContext(
    errorContext: string,
    errorSink: ExtensionErrorSink,
  ): Promise<boolean> {
    const snapshot = this.config;
    let configPath: string;
    try {
      configPath = getTokyoConfigPath();
    } catch (error) {
      errorSink(error, errorContext);
      return Promise.resolve(false);
    }
    const save = this.writeTail.then(() =>
      this.persistSnapshot(snapshot, configPath, errorContext, errorSink),
    );
    this.writeTail = save.then(() => {}, () => {});
    return save;
  }

  private async persistSnapshot(
    snapshot: Readonly<TokyoConfig>,
    configPath: string,
    errorContext: string,
    errorSink: ExtensionErrorSink,
  ): Promise<boolean> {
    if (this.unreadableFile) return false;
    let temporaryPath: string | undefined;
    try {
      const content = JSON.stringify(snapshot, null, 2);
      await fs.promises.mkdir(path.dirname(configPath), { recursive: true });

      temporaryPath = `${configPath}.${process.pid}.${Date.now()}.${Math.random()
        .toString(36)
        .slice(2)}.tmp`;
      await fs.promises.writeFile(
        temporaryPath,
        content,
        "utf-8",
      );
      await this.renameConfigFile(temporaryPath, configPath);
      temporaryPath = undefined;
      this.lastSaved = snapshot;
      return true;
    } catch (err) {
      if (temporaryPath) {
        try {
          await fs.promises.unlink(temporaryPath);
        } catch {
          // Best-effort cleanup must not mask the persistence error.
        }
      }
      errorSink(err, errorContext);
      return false;
    }
  }

  private async renameConfigFile(source: string, destination: string): Promise<void> {
    for (let attempt = 0; ; attempt++) {
      // The user may be editing the file while Pi is running, even between retries.
      try {
        parseSettings(await fs.promises.readFile(destination, "utf8"), TOKYO_CONFIG_FILE);
      } catch (error) {
        if (!isMissingFileError(error)) {
          this.unreadableFile = TOKYO_CONFIG_FILE;
          throw error;
        }
      }
      try {
        await fs.promises.rename(source, destination);
        return;
      } catch (error) {
        const delay = WINDOWS_RENAME_RETRY_DELAYS_MS[attempt];
        if (process.platform !== "win32" || delay === undefined || !isRetryableRenameError(error)) {
          throw error;
        }
        await wait(delay);
      }
    }
  }

  /** Reset config to defaults (does NOT persist). */
  resetToDefaults(): void {
    this.config = freezeConfig({ ...DEFAULT_CONFIG });
  }
}
