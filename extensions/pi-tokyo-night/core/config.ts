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
const CONFIG_LOCK_STALE_MS = 30_000;

function isRetryableRenameError(error: unknown): boolean {
  if (!isRecord(error)) return false;
  return error.code === "EPERM" || error.code === "EACCES" || error.code === "EBUSY";
}

function wait(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

async function removeAbandonedLock(lockPath: string): Promise<void> {
  const lock = await fs.promises.stat(lockPath);
  if (Date.now() - lock.mtimeMs <= CONFIG_LOCK_STALE_MS) return;
  const owners = await fs.promises.readdir(lockPath);
  if (owners.length > 1) return;
  if (owners.length === 1) {
    const pid = /^([1-9]\d*)\.[a-z0-9]+$/.exec(owners[0])?.[1];
    if (!pid) return;
    try {
      // A suspended process can outlive the timeout. Signal 0 only tests existence.
      process.kill(Number(pid), 0);
      return;
    } catch (error) {
      if (!isRecord(error) || error.code !== "ESRCH") return;
    }
    await fs.promises.rmdir(path.join(lockPath, owners[0]));
  }
  await fs.promises.rmdir(lockPath);
}

// Atomic rename prevents partial files. Serialize the read/merge/rename cycle
// as well, so two Pi processes cannot both merge against the same old file.
async function acquireConfigLock(lockPath: string): Promise<string> {
  const token = `${process.pid}.${Math.random().toString(36).slice(2)}`;
  const owner = path.join(lockPath, token);
  for (let attempt = 0; ; attempt++) {
    try {
      await fs.promises.mkdir(lockPath);
      await fs.promises.mkdir(owner);
      // The process could have slept between creating the directory and claiming it.
      const owners = await fs.promises.readdir(lockPath);
      if (owners.length === 1 && owners[0] === token) return owner;
      await fs.promises.rmdir(owner);
      throw new Error("Tokyo Night settings lock changed while acquiring it");
    } catch (error) {
      if (!isRecord(error) || error.code !== "EEXIST" || attempt >= 7) throw error;
    }
    try {
      await removeAbandonedLock(lockPath);
    } catch (error) {
      if (!isMissingFileError(error) && !(isRecord(error) && error.code === "ENOTEMPTY")) throw error;
    }
    await wait(10 * 2 ** attempt);
  }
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

const STATUS_MODULE_KEYS = Object.keys(DEFAULT_STATUS_MODULES) as (keyof StatusModulesConfig)[];

function configChanges(
  previous: Readonly<TokyoConfig>,
  snapshot: Readonly<TokyoConfig>,
  explicitKey?: "panel",
) {
  return {
    settings: SETTINGS.filter(({ id }) => id === explicitKey || snapshot[id] !== previous[id]),
    modules: STATUS_MODULE_KEYS.filter((key) => snapshot.statusModules[key] !== previous.statusModules[key]),
  };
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

  get hasChanges(): boolean {
    const { settings, modules } = configChanges(this.lastSaved, this.config);
    return settings.length > 0 || modules.length > 0;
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

  /** Check session-only protection without reloading settings or creating a config file. */
  async validateForThemeSave(errorSink: ExtensionErrorSink = handleExtensionError): Promise<boolean> {
    await this.writeTail;
    if (this.unreadableFile) return false;
    try {
      await this.readDestination();
      return true;
    } catch (error) {
      errorSink(error, "readTokyoConfig");
      return false;
    }
  }

  /** An explicit /tokyo-night on|off applies even if the local value already matches. */
  write(errorSink: ExtensionErrorSink = handleExtensionError, explicitKey?: "panel"): Promise<boolean> {
    return this.writeWithErrorContext("writeTokyoConfig", errorSink, explicitKey);
  }

  private writeWithErrorContext(
    errorContext: string,
    errorSink: ExtensionErrorSink,
    explicitKey?: "panel",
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
      this.persistSnapshot(snapshot, configPath, errorContext, errorSink, explicitKey),
    );
    this.writeTail = save.then(() => {}, () => {});
    return save;
  }

  private async persistSnapshot(
    snapshot: Readonly<TokyoConfig>,
    configPath: string,
    errorContext: string,
    errorSink: ExtensionErrorSink,
    explicitKey?: "panel",
  ): Promise<boolean> {
    if (this.unreadableFile) return false;
    const lockPath = `${configPath}.lock`;
    let owner: string | undefined;
    let temporaryPath: string | undefined;
    try {
      await fs.promises.mkdir(path.dirname(configPath), { recursive: true });
      owner = await acquireConfigLock(lockPath);

      temporaryPath = `${configPath}.${process.pid}.${Date.now()}.${Math.random()
        .toString(36)
        .slice(2)}.tmp`;
      const { settings, modules } = configChanges(this.lastSaved, snapshot, explicitKey);
      for (let attempt = 0; ; attempt++) {
        const current = await this.readDestination(configPath);
        if (current && errorContext === "migrateLegacyTokyoConfig") {
          // Another window completed migration before this one acquired the lock.
          this.config = buildConfig(current.settings);
          return true;
        }
        if (current) {
          for (const { id } of settings) current.settings[id] = snapshot[id];
          if (modules.length > 0) {
            const status = isRecord(current.settings.statusModules) ? current.settings.statusModules : {};
            for (const key of modules) status[key] = snapshot.statusModules[key];
            current.settings.statusModules = status;
          }
        }
        await fs.promises.writeFile(temporaryPath, JSON.stringify(current?.settings ?? snapshot, null, 2), "utf-8");

        // A text editor does not participate in our lock. Recheck before replacing.
        if ((await this.readDestination(configPath))?.content !== current?.content) {
          if (attempt >= 4) throw new Error(`${TOKYO_CONFIG_FILE} changed repeatedly during save`);
          continue;
        }
        try {
          await fs.promises.rename(temporaryPath, configPath);
          break;
        } catch (error) {
          const delay = WINDOWS_RENAME_RETRY_DELAYS_MS[attempt];
          if (process.platform !== "win32" || delay === undefined || !isRetryableRenameError(error)) {
            throw error;
          }
          await wait(delay);
        }
      }
      temporaryPath = undefined;
      // Keep the local baseline in sync with local edits only. External settings
      // take effect on reload and must not look like edits on the next save.
      this.lastSaved = snapshot;
      return true;
    } catch (err) {
      errorSink(err, errorContext);
      return false;
    } finally {
      if (temporaryPath) {
        try {
          await fs.promises.unlink(temporaryPath);
        } catch {
          // Best-effort cleanup must not mask the persistence error.
        }
      }
      if (owner) {
        // Only release the directory if it still contains our own claim.
        await fs.promises.rmdir(owner).then(() => fs.promises.rmdir(lockPath)).catch(() => {});
      }
    }
  }

  private async readDestination(configPath?: string) {
    try {
      const content = await fs.promises.readFile(configPath ?? getTokyoConfigPath(), "utf8");
      return { content, settings: parseSettings(content, TOKYO_CONFIG_FILE) };
    } catch (error) {
      if (isMissingFileError(error)) return undefined;
      this.unreadableFile = TOKYO_CONFIG_FILE;
      throw error;
    }
  }

  /** Reset config to defaults (does NOT persist). */
  resetToDefaults(): void {
    this.config = freezeConfig({ ...DEFAULT_CONFIG });
  }
}
