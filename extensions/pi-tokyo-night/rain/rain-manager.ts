import {
  handleExtensionError,
  isStaleExtensionContextError,
} from "../core/errors";
import { TokyoConfigManager } from "../core/config";
import type { RainRuntimeProfile } from "./rain-profile";
import { RainWetTraces, type RainWetTrace } from "./rain-wet-traces";
import { RAIN_CONTACT_LIFE, rainDrift, rainHorizon, rainLandingRow, rainMoonBounds, rainRippleLife, rainStarRows, rainVerticalScale, rainWind } from "./rain-geometry";

// ── Types ──────────────────────────────────────────────────────────────────

export interface RainFrameSnapshot {
  readonly drops: readonly {
    readonly col: number;
    readonly row: number;
    readonly depth?: number;
    readonly speed?: number;
    readonly seed?: number;
  }[];
  readonly stars: readonly RainStar[];
  readonly time?: number;
  readonly wind?: number;
  readonly splashes?: readonly RainSplash[];
  readonly waterMarks?: readonly RainWaterMark[];
  readonly wetTraces?: readonly RainWetTrace[];
}

export interface RainStar {
  readonly col: number;
  readonly row: number;
  readonly age?: number;
  readonly life?: number;
  readonly phase?: number;
  readonly period?: number;
}

export interface RainSplash {
  readonly col: number;
  readonly depth: number;
  readonly age: number;
  readonly seed?: number;
}

export interface RainWaterMark {
  readonly col: number;
  readonly depth: number;
  readonly age: number;
  readonly seed?: number;
}

type RainDrop = { col: number; row: number; depth: number; speed: number; seed: number };

export interface RainManagerDependencies {
  /** Called once per animation tick (no arguments). */
  requestRender(): void;
  /** Share the extension's UI clock; standalone users retain interval scheduling. */
  scheduleTick?(tick: () => void, intervalMs: number): () => void;
}

// ── Constants ─────────────────────────────────────────────────────────────

const LAYER_SPEEDS = [5, 9, 14];
const DEPTH_ORDER = [0, 1, 0, 2, 1, 0];
const AUTO_LAYER_SPEEDS = [4.2, 7.2, 10.5];
const AUTO_DEPTH_ORDER = [0, 1, 1, 2, 0, 1];
const AUTO_DENSITY_SCALE = 0.42 * 0.48;
const AUTO_SPEED_SCALE = 0.78;
const MAX_RENDER_FAILURES = 3;

// ── RainAnimationManager ───────────────────────────────────────────────────

/**
 * Pure animation-state manager for the rain/moon/stars animation.
 *
 * Responsibilities:
 *  - Raindrop positions, movement, and wind logic
 *  - Star positions
 *  - Last valid render width
 *  - Spawn, clip, and density calculation
 *  - Timer start, stop, restart, and idempotency guard
 *  - Config read at runtime (rainTickMs, rainRows, maxRainDrops)
 *  - Calling a no-arg requestRender callback every tick
 *  - Stale extension context error handling
 *
 * Does NOT own: rendering, TUI/UI/Theme imports, widget registration.
 */
export class RainAnimationManager {
  private config: TokyoConfigManager;
  private dependencies: RainManagerDependencies;
  private cancelTick: (() => void) | undefined;
  private active = false;
  private drops: RainDrop[] = [];
  private splashes: RainSplash[] = [];
  private waterMarks: RainWaterMark[] = [];
  private readonly wetTraces = new RainWetTraces();
  private lastWidth = 80;
  private lastHeight: number | undefined;
  private viewportCollapsed = false;
  private time = 0;
  private wind = rainWind(0);
  private fallSpeed = 1;
  private targetFallSpeed = 1;
  private speedTransition: { from: number; to: number; startedAt: number; durationMs: number } | undefined;
  private lastTickAt = 0;
  private spawnRemainder = 0;
  private dropSequence = 0;
  private stars: Array<Required<RainStar>> = [];
  private nextStarAt = 0;
  private consecutiveRenderFailures = 0;
  private profile: RainRuntimeProfile | undefined;
  private densityTransition: {
    from: number;
    to: number;
    startedAt: number;
    durationMs: number;
  } | undefined;
  private scheduledTickMs: number | undefined;
  private pendingTickMs: number | undefined;
  private revision = 0;

  constructor(
    config: TokyoConfigManager,
    dependencies: RainManagerDependencies,
  ) {
    this.config = config;
    this.dependencies = dependencies;
  }

  // ── Public lifecycle API ─────────────────────────────────────────────────

  /**
   * Start the animation timer.
   *
   * Idempotent: clears any existing interval first so repeated calls never
   * create multiple timers. Reads rainTickMs at call time.
   */
  start(profile?: RainRuntimeProfile): void {
    // Clear any previously running timer first (idempotency).
    this.cancelTick?.();
    this.cancelTick = undefined;
    this.active = true;

    // Reset animation state only for a new animation lifecycle.
    this.drops = [];
    this.splashes = [];
    this.waterMarks = [];
    this.wetTraces.clear();
    this.time = 0;
    this.wind = rainWind(0);
    this.targetFallSpeed = this.profileFallSpeed(profile);
    this.fallSpeed = this.targetFallSpeed;
    this.speedTransition = undefined;
    this.spawnRemainder = 0;
    this.dropSequence = 0;
    this.stars = [];
    this.seedStars();
    this.nextStarAt = 0.7 + Math.random() * 1.1;
    this.consecutiveRenderFailures = 0;
    const config = this.config.get();
    this.profile = profile;
    this.densityTransition = undefined;
    this.revision += 1;
    this.schedule(profile?.tickMs ?? config.rainTickMs);
  }

  /** Apply speed and density without resetting the visible rain frame. */
  applyProfile(profile: RainRuntimeProfile): void {
    const currentDensity = this.getDensity();
    const wasStatic = this.active && this.scheduledTickMs === 0;
    if (!wasStatic) this.fallSpeed = this.getFallSpeed(Date.now());
    const targetFallSpeed = this.profileFallSpeed(profile);
    const sameSpeedTarget = !wasStatic && this.targetFallSpeed === targetFallSpeed &&
      this.profile?.fallSpeedTransitionMs === profile.fallSpeedTransitionMs;
    const sameDensityTarget = this.profile?.maxDrops === profile.maxDrops &&
      this.profile?.densityTransitionMs === profile.densityTransitionMs;
    this.profile = profile;
    this.targetFallSpeed = targetFallSpeed;
    if (profile.tickMs === 0) this.speedTransition = undefined;
    else if (!sameSpeedTarget) {
      this.speedTransition = {
        from: this.fallSpeed, to: targetFallSpeed,
        startedAt: Date.now(), durationMs: profile.fallSpeedTransitionMs ?? 1000,
      };
    }
    if (profile.maxDrops === 0) this.spawnRemainder = 0;
    else if (currentDensity === 0 && this.config.get().rainMode === "auto") {
      // Start a new burst promptly even when the steady-state rain is sparse.
      this.spawnRemainder = 1;
    }
    if (!sameDensityTarget) {
      this.densityTransition = this.active && profile.densityTransitionMs && currentDensity !== profile.maxDrops
        ? {
            from: currentDensity,
            to: profile.maxDrops,
            startedAt: Date.now(),
            durationMs: profile.densityTransitionMs,
          }
        : undefined;
    }
    if (!this.active) return;
    if (profile.tickMs === 0 && this.stars.some((star) => star.age < 0.7)) {
      this.stars = this.stars.map((star) => star.age < 0.7 ? { ...star, age: 0.7 } : star);
      this.revision += 1;
    }
    if (this.scheduledTickMs === profile.tickMs) {
      this.pendingTickMs = undefined;
      return;
    }
    if (profile.tickMs === 0 || this.scheduledTickMs === 0) {
      this.cancelTick?.();
      this.cancelTick = undefined;
      this.schedule(profile.tickMs);
      return;
    }
    // Keep the current interval until its next tick. Replacing it here can
    // indefinitely postpone animation when tool events arrive quickly.
    this.pendingTickMs = profile.tickMs;
  }

  /**
   * Stop the animation timer and clear animation state. Safe to call
   * repeatedly (idempotent).
   */
  stop(): void {
    this.active = false;
    this.cancelTick?.();
    this.cancelTick = undefined;
    this.drops = [];
    this.splashes = [];
    this.waterMarks = [];
    this.wetTraces.clear();
    this.stars = [];
    this.consecutiveRenderFailures = 0;
    this.profile = undefined;
    this.densityTransition = undefined;
    this.speedTransition = undefined;
    this.scheduledTickMs = undefined;
    this.pendingTickMs = undefined;
    this.revision += 1;
  }

  /** True while the scene is active, including a static scene without a timer. */
  get isRunning(): boolean {
    return this.active;
  }

  /** Monotonic identity of the current animation frame. */
  get frameRevision(): number {
    return this.revision;
  }

  /**
   * Update the width used for spawn range and clipping.
   * Should be called by the renderer with the current inner width before or
   * after each render.
   */
  setRenderWidth(innerWidth: number, rows?: number): void {
    const width = Number.isFinite(innerWidth) ? Math.max(0, Math.floor(innerWidth)) : 0;
    const height = rows === undefined ? undefined
      : Number.isFinite(rows) ? Math.max(0, Math.floor(rows)) : 0;
    // A collapsed viewport has no coordinate space to scale into. Keep the last
    // valid simulation so expanding it doesn't pile every drop into the corner.
    const collapsed = width === 0 || height === 0;
    if (this.viewportCollapsed !== collapsed) this.lastTickAt = Date.now();
    this.viewportCollapsed = collapsed;
    if (collapsed) return;
    if (width === this.lastWidth && height === this.lastHeight) return;
    const oldHeight = this.lastHeight ?? this.config.get().rainRows;
    const oldWidth = this.lastWidth;
    if (width !== oldWidth || (height ?? this.config.get().rainRows) !== oldHeight) {
      this.wetTraces.clear();
    }
    const previousStars = this.stars;
    for (const drop of this.drops) {
      drop.col *= width / Math.max(1, this.lastWidth);
      drop.row *= rainLandingRow(height ?? this.config.get().rainRows, drop.depth) /
        Math.max(1, rainLandingRow(oldHeight, drop.depth));
    }
    this.splashes = this.splashes.map((splash) => ({
      ...splash, col: splash.col * width / Math.max(1, this.lastWidth),
    }));
    this.waterMarks = this.waterMarks.map((mark) => ({
      ...mark, col: mark.col * width / Math.max(1, this.lastWidth),
    }));
    this.lastWidth = width;
    this.lastHeight = height;
    this.stars = [];
    for (const star of previousStars) {
      const col = Math.floor(star.col * width / Math.max(1, oldWidth));
      const row = star.row;
      if (this.stars.length < this.starTarget() && this.starPositionAvailable(col, row)) {
        this.stars.push({ ...star, col, row });
      }
    }
    const target = this.starTarget();
    this.seedStars(
      !this.active || this.scheduledTickMs === 0,
      Math.max(Math.min(previousStars.length, target), Math.ceil(target * 0.6)),
    );
    this.revision += 1;
  }

  /**
   * Return a deep copy of the current animation frame.
   * The returned arrays and point objects are independent copies — external
   * code cannot mutate manager internals through the snapshot.
   */
  getSnapshot(): RainFrameSnapshot {
    return {
      drops: this.drops.map((d) => ({ ...d })),
      stars: this.stars.map((s) => ({ ...s })),
      time: this.time,
      wind: this.wind,
      splashes: this.splashes.map((splash) => ({ ...splash })),
      waterMarks: this.waterMarks.map((mark) => ({ ...mark })),
      wetTraces: this.wetTraces.get(this.time),
    };
  }

  // ── Private tick ─────────────────────────────────────────────────────────

  private starTarget(): number {
    return Math.max(1, Math.min(4, Math.round(this.lastWidth / 40)));
  }

  private starPositionAvailable(col: number, row: number): boolean {
    const rows = this.lastHeight ?? this.config.get().rainRows;
    if (col < 0 || col >= this.lastWidth || row < 0 || row >= rainStarRows(rows)) return false;
    const moon = rainMoonBounds(this.lastWidth, rows);
    if (col >= moon.col && col < moon.col + moon.columns && row >= moon.row && row < moon.row + moon.reservedHeight) return false;
    const gap = Math.max(3, this.lastWidth / (this.starTarget() + 1) * 0.55);
    return this.stars.every((star) => Math.hypot(col - star.col, (row - star.row) * 2) >= gap);
  }

  private spawnStar(initial = false): boolean {
    const candidates: Array<{ col: number; row: number }> = [];
    const starRows = rainStarRows(this.lastHeight ?? this.config.get().rainRows);
    for (let row = 0; row < starRows; row++) for (let col = 0; col < this.lastWidth; col++) {
      if (this.starPositionAvailable(col, row)) candidates.push({ col, row });
    }
    if (candidates.length === 0) return false;
    const point = candidates[Math.floor(Math.random() * candidates.length)];
    this.stars.push({
      ...point, age: initial ? 0.7 + Math.random() * 1.8 : 0,
      life: 6 + Math.random() * 6, phase: Math.random(), period: 5 + Math.random() * 2,
    });
    return true;
  }

  private seedStars(initial = true, target = Math.ceil(this.starTarget() * 0.6)): void {
    while (this.stars.length < target && this.spawnStar(initial)) { /* bounded by the star target */ }
  }

  private getDensity(): number {
    const transition = this.densityTransition;
    if (!transition) return this.profile?.maxDrops ?? this.config.get().maxRainDrops;
    const progress = Math.max(0, Math.min(1, (Date.now() - transition.startedAt) / transition.durationMs));
    return transition.from + (transition.to - transition.from) * progress;
  }

  private getFallSpeed(at: number): number {
    const transition = this.speedTransition;
    if (!transition) return this.fallSpeed;
    if (transition.durationMs <= 0) return transition.to;
    const elapsed = Math.max(0, at - transition.startedAt);
    return transition.to + (transition.from - transition.to) * Math.exp(-3 * elapsed / transition.durationMs);
  }

  private profileFallSpeed(profile?: RainRuntimeProfile): number {
    const speed = profile?.fallSpeed ?? 1;
    return profile && this.config.get().rainMode === "auto" ? speed * AUTO_SPEED_SCALE : speed;
  }

  private autoSpawnColumn(): number {
    let col = 0;
    for (let attempt = 0; attempt < 24; attempt++) {
      const x = Math.random();
      col = x * this.lastWidth;
      const ridge = 0.5 + 0.5 * Math.sin(x * Math.PI * 4.1 - this.time * 0.52 + 0.7 * Math.sin(this.time * 0.21));
      const detail = 0.5 + 0.5 * Math.sin(x * Math.PI * 8.6 - this.time * 0.31 + 1.3);
      if (Math.random() < 0.1 + 0.9 * ridge * ridge * (0.55 + detail * 0.45)) break;
    }
    return col;
  }

  private schedule(tickMs: number): void {
    this.scheduledTickMs = tickMs;
    this.pendingTickMs = undefined;
    this.lastTickAt = Date.now();
    if (tickMs === 0) return;
    if (this.dependencies.scheduleTick) {
      this.cancelTick = this.dependencies.scheduleTick(() => this.tick(), tickMs);
    } else {
      const interval = setInterval(() => this.tick(), tickMs);
      interval.unref?.();
      this.cancelTick = () => clearInterval(interval);
    }
  }

  private applyPendingCadence(): void {
    const pending = this.pendingTickMs;
    if (pending === undefined || pending === this.scheduledTickMs) return;
    this.cancelTick?.();
    this.cancelTick = undefined;
    this.schedule(pending);
  }

  /** Animation tick: advance drops, spawn new ones, then notify the renderer. */
  private tick(): void {
    const cfg = this.config.get();
    const density = this.getDensity();
    const auto = cfg.rainMode === "auto" && this.profile !== undefined;
    const depthOrder = auto ? AUTO_DEPTH_ORDER : DEPTH_ORDER;
    const layerSpeeds = auto ? AUTO_LAYER_SPEEDS : LAYER_SPEEDS;
    const rows = this.lastHeight ?? cfg.rainRows;
    const verticalScale = rainVerticalScale(rows);
    const widthFactor = Math.max(0.4, Math.min(1.4, this.lastWidth / 60));
    const now = Date.now();
    // A stalled terminal must not replay seconds of missed simulation.
    let remaining = this.viewportCollapsed ? 0 : Math.max(0, Math.min(
      Math.max(0.18, (this.scheduledTickMs ?? cfg.rainTickMs) / 1000),
      (now - this.lastTickAt) / 1000,
    ));
    this.lastTickAt = now;
    const landings: Array<{ col: number; row: number; time: number }> = [];
    while (remaining > 0.000001) {
      const dt = Math.min(auto ? 0.01 : 0.05, remaining);
      remaining -= dt;
      this.fallSpeed = this.getFallSpeed(now - remaining * 1000);
      this.time += dt;
      this.wind = rainWind(this.time);
      const pulse = 0.82 + 0.12 * Math.sin(this.time * 0.67) + 0.06 * Math.sin(this.time * 1.13 + 0.8);
      const maxDrops = auto && density > 0
        ? Math.max(1, Math.round(density * AUTO_DENSITY_SCALE * widthFactor * pulse))
        : Math.round(density);
      this.stars = this.stars.map((star) => ({ ...star, age: star.age + dt }))
        .filter((star) => star.age < star.life && star.row < rainStarRows(rows));
      if (this.time >= this.nextStarAt) {
        if (this.stars.length < this.starTarget()) this.spawnStar();
        this.nextStarAt = this.time + 0.7 + Math.random() * 1.1;
      }
      this.splashes = this.splashes
        .map((splash) => ({ ...splash, age: splash.age + dt }))
        .filter((splash) => splash.age < rainRippleLife(splash.depth));
      this.waterMarks = this.waterMarks
        .map((mark) => ({ ...mark, age: mark.age + dt }))
        .filter((mark) => mark.age < RAIN_CONTACT_LIFE);

      const falling: RainDrop[] = [];
      for (const drop of this.drops) {
        const oldRow = drop.row;
        const speed = drop.speed * this.fallSpeed * verticalScale;
        const vx = rainDrift(this.wind, drop.depth) * speed;
        drop.row += speed * dt;
        drop.col += vx * dt;
        const landingRow = rainLandingRow(rows, drop.depth);
        if (drop.row >= landingRow) {
          const contactCol = drop.col - vx * (drop.row - landingRow) / speed;
          if (rainHorizon(rows) < rows && oldRow < landingRow && contactCol >= 0 && contactCol < this.lastWidth) {
            const impact = {
              col: contactCol,
              depth: drop.depth,
              age: (drop.row - landingRow) / speed,
              seed: drop.seed,
            };
            // Half the drops disturb the reflected moonlight.
            if (impact.seed < 0x80000000) this.splashes.push(impact);
            this.waterMarks.push({ ...impact });
            landings.push({ col: contactCol, row: Math.floor(landingRow), time: this.time - impact.age });
          }
        } else if (drop.col >= (auto ? 0 : -4) && drop.col < this.lastWidth + (auto ? 0 : 4)) {
          falling.push(drop);
        }
      }
      this.drops = falling;
      this.splashes = this.splashes.slice(-256);
      this.waterMarks = this.waterMarks.slice(-1024);

      // Births depend on elapsed time and travel distance, independently of FPS.
      if (rows > 0 && this.lastWidth > 0 && this.drops.length < maxDrops) {
        this.spawnRemainder += maxDrops * dt * (auto ? 6.4 : 9) * this.fallSpeed * verticalScale / Math.max(1, rows);
        const spawnCount = Math.min(
          Math.floor(this.spawnRemainder),
          maxDrops - this.drops.length,
        );
        this.spawnRemainder -= spawnCount;
        for (let i = 0; i < spawnCount; i++) {
          const depth = depthOrder[this.dropSequence++ % depthOrder.length];
          this.drops.push({
            seed: Math.floor(Math.random() * 2 ** 32),
            col: auto ? this.autoSpawnColumn() : Math.random() * (this.lastWidth + 4) - 2,
            row: auto ? -0.15 - Math.random() * 0.65 * verticalScale : -Math.random() * 1.5 * verticalScale,
            depth,
            speed: layerSpeeds[depth] * (auto ? 0.91 + Math.random() * 0.18 : 0.85 + Math.random() * 0.3),
          });
        }
      } else {
        this.spawnRemainder = 0;
      }
      }
      landings.sort((a, b) => a.time - b.time);
      for (const landing of landings) this.wetTraces.record(landing.col, landing.row, landing.time);

      if (!this.viewportCollapsed) this.revision += 1;

      // Notify the renderer. Stale-context errors are expected during shutdown
      // and silently discarded; all other errors are logged with the extension prefix.
      try {
        this.dependencies.requestRender();
        this.consecutiveRenderFailures = 0;
      } catch (err) {
        if (isStaleExtensionContextError(err)) {
          // A stale context means this manager no longer belongs to a live
          // session. Stop the interval here as a safety net even if the host
          // does not deliver session_shutdown.
          this.stop();
          return;
        }
        this.consecutiveRenderFailures += 1;
        handleExtensionError(err, "rain animation render request failed");
        if (this.consecutiveRenderFailures >= MAX_RENDER_FAILURES) {
          this.stop();
          return;
        }
      }
      this.applyPendingCadence();
    }
  }
