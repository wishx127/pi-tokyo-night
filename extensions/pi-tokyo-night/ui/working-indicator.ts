import type { ExtensionUIContext, Theme } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { handleExtensionError, isStaleExtensionContextError } from "../core/errors";
import { resolveWorkingIndicatorSetter } from "../core/pi-compat";
import type { RainActivity } from "../rain/rain-profile";
import type { RefreshScheduler } from "./refresh-scheduler";
import { createTokyoNightPalette } from "./theme-palette";
import { renderWorkingText } from "./working-shimmer";

type WorkingPhase = "waiting" | "thinking" | "streaming";
type WorkingTool = { name: string; startedAt: number };

interface WorkingIndicatorDependencies {
  ui: ExtensionUIContext;
  isCurrent(): boolean;
  getScheduler(): RefreshScheduler | undefined;
  applyRainProfile(): void;
}

const WORKING_ANIMATION_INTERVAL_MS = 100;
const TOKYO_WORKING_GLYPHS = Object.freeze([
  "⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏",
] as const);

function renderTokyoWorkingFrame(theme: Theme | undefined, frame: number): string {
  const palette = theme ? createTokyoNightPalette(theme) : undefined;
  const glyph = TOKYO_WORKING_GLYPHS[frame];
  return palette?.fg("workingText", glyph) ?? glyph;
}

function formatDuration(milliseconds: number): string {
  const quantizedMilliseconds = Math.floor(Math.max(0, milliseconds) / 100) * 100;
  const seconds = quantizedMilliseconds / 1000;
  if (seconds < 60) return `${seconds.toFixed(1)}s`;
  const minutes = Math.floor(seconds / 60);
  return `${minutes}:${Math.floor(seconds % 60).toString().padStart(2, "0")}`;
}

/** One session's working message, published on the shared UI clock. */
export class WorkingIndicator {
  private readonly dependencies: WorkingIndicatorDependencies;
  private readonly setIndicator: ReturnType<typeof resolveWorkingIndicatorSetter>;
  private readonly activeTools = new Map<string, WorkingTool>();
  private running = false;
  private phase: WorkingPhase = "waiting";
  private phaseStartedAt?: number;
  private stopAnimation?: () => void;
  private indicatorConfigured = false;
  private indicatorOwned = false;
  private indicatorThemeName?: string;
  private lastMessage?: string;
  private frame = 0;
  private pendingFrame?: number;
  private layout?: Text;
  private measuredMessage?: string;

  constructor(dependencies: WorkingIndicatorDependencies) {
    this.dependencies = dependencies;
    this.setIndicator = resolveWorkingIndicatorSetter(dependencies.ui);
  }

  get active(): boolean {
    return this.running;
  }

  get activity(): RainActivity {
    if (!this.running) return "idle";
    return this.activeTools.size > 0 ? "tools" : this.phase;
  }

  start(): void {
    this.running = true;
    this.setPhase("waiting", true);
    this.activeTools.clear();
    this.dependencies.applyRainProfile();
    this.dependencies.ui.setWorkingVisible(true);
    this.stop();
    this.lastMessage = undefined;
    this.frame = 0;
    this.update();
    this.dependencies.getScheduler()?.flushNow();
    this.stopAnimation = this.dependencies.getScheduler()?.repeat(WORKING_ANIMATION_INTERVAL_MS, () => {
      if (!this.dependencies.isCurrent()) {
        this.stop();
        return;
      }
      this.update(true);
    });
  }

  startTurn(): void {
    if (!this.running) return;
    this.setPhase("waiting", true);
    this.dependencies.applyRainProfile();
    this.update();
    this.dependencies.getScheduler()?.flushNow();
  }

  messageUpdate(type: string): void {
    if (!this.running) return;
    const phase = type.includes("thinking") || type.includes("toolcall") ? "thinking"
      : type.includes("text") ? "streaming" : undefined;
    if (phase && this.setPhase(phase)) {
      this.dependencies.applyRainProfile();
      this.update();
    }
  }

  startTool(id: string, name: string): void {
    if (!this.running || this.activeTools.has(id)) return;
    if (this.activeTools.size === 0) this.setPhase("waiting");
    this.activeTools.set(id, { name, startedAt: Date.now() });
    this.dependencies.applyRainProfile();
    this.update();
    this.dependencies.getScheduler()?.flushNow();
  }

  endTool(id: string): void {
    if (!this.running || !this.activeTools.delete(id)) return;
    if (this.activeTools.size === 0) this.dependencies.applyRainProfile();
    this.update();
    this.dependencies.getScheduler()?.flushNow();
  }

  end(): void {
    this.running = false;
    this.activeTools.clear();
    this.dependencies.applyRainProfile();
    this.stop();
  }

  stop(): void {
    this.stopAnimation?.();
    this.stopAnimation = undefined;
    this.pendingFrame = undefined;
  }

  reset(): void {
    this.stop();
    this.running = false;
    this.phase = "waiting";
    this.phaseStartedAt = undefined;
    this.activeTools.clear();
    this.indicatorConfigured = false;
    this.indicatorOwned = false;
    this.indicatorThemeName = undefined;
    this.lastMessage = undefined;
  }

  restore(): void {
    try { this.setIndicator?.(); }
    catch (error) { if (!isStaleExtensionContextError(error)) handleExtensionError(error, "working indicator restore"); }
    try { this.dependencies.ui.setWorkingMessage(); }
    catch (error) { if (!isStaleExtensionContextError(error)) handleExtensionError(error, "working message restore"); }
  }

  recover(): void {
    if (this.phaseStartedAt === undefined) return;
    this.pendingFrame = this.frame;
    this.publish();
  }

  publish(): void {
    if (!this.dependencies.isCurrent()) return;
    const frame = this.pendingFrame;
    if (frame === undefined) return;
    this.pendingFrame = undefined;
    this.syncIndicator();
    const { ui } = this.dependencies;
    const message = this.indicatorOwned
      ? `${renderTokyoWorkingFrame(ui.theme, frame)} ${this.workingMessage()}`
      : this.workingMessage();
    try {
      if (this.lastMessage !== message) {
        ui.setWorkingMessage(message);
        this.lastMessage = message;
        this.frame = frame;
      }
    } catch (error) {
      if (!isStaleExtensionContextError(error)) handleExtensionError(error, "working message update");
    }
  }

  measureRows(width: number): number {
    this.layout ??= new Text("", 1, 0);
    const message = this.lastMessage === undefined
      ? undefined
      : this.indicatorOwned ? this.lastMessage : `⠋ ${this.lastMessage}`;
    if (message !== this.measuredMessage) {
      this.layout.setText(message ?? "");
      this.measuredMessage = message;
    }
    return Math.max(2, 1 + this.layout.render(width).length);
  }

  private setPhase(phase: WorkingPhase, restart = false): boolean {
    if (!restart && this.phase === phase && this.phaseStartedAt !== undefined) return false;
    this.phase = phase;
    this.phaseStartedAt = Date.now();
    return true;
  }

  private update(advance = false): void {
    if (!this.dependencies.isCurrent()) return;
    // Advance from the last successful publication, even if several ticks coalesce.
    this.pendingFrame = advance && this.lastMessage !== undefined
      ? (this.frame + 1) % TOKYO_WORKING_GLYPHS.length
      : this.pendingFrame ?? this.frame;
    this.dependencies.getScheduler()?.requestRender();
  }

  private syncIndicator(): void {
    const themeName = this.dependencies.ui.theme?.name;
    if (this.indicatorConfigured && this.indicatorThemeName === themeName) return;
    try {
      // A single empty frame stops Pi's independent Loader animation clock.
      this.setIndicator?.({ frames: [""] });
      this.indicatorOwned = this.setIndicator !== undefined;
    } catch (error) {
      if (!isStaleExtensionContextError(error)) handleExtensionError(error, "working indicator update");
    } finally {
      this.indicatorConfigured = true;
      this.indicatorThemeName = themeName;
    }
  }

  private workingMessage(): string {
    const theme = this.dependencies.ui.theme;
    const palette = theme ? createTokyoNightPalette(theme) : undefined;
    const tool = this.activeTools.values().next().value;
    if (tool) {
      const elapsedMs = Date.now() - tool.startedAt;
      const extra = this.activeTools.size > 1 ? ` +${this.activeTools.size - 1}` : "";
      const message = `Using tools · ${tool.name} ${formatDuration(elapsedMs)}${extra}`;
      return palette ? renderWorkingText(message, "pulse", elapsedMs, palette) : message;
    }
    const label = this.phase[0].toUpperCase() + this.phase.slice(1);
    const elapsedMs = this.phaseStartedAt === undefined ? 0 : Date.now() - this.phaseStartedAt;
    const message = `${label} ${formatDuration(elapsedMs)}`;
    if (!palette) return message;
    const animation = this.phase === "waiting" ? "forward" : "reverse";
    return renderWorkingText(message, animation, elapsedMs, palette);
  }
}
