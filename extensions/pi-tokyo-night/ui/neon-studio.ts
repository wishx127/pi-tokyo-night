import type { Theme } from "@earendil-works/pi-coding-agent";
import {
  matchesKey,
  truncateToWidth,
  visibleWidth,
  type Component,
  type TUI,
} from "@earendil-works/pi-tui";
import {
  summarizeUsageHistory,
  type DashboardRange,
  type UsageDashboardSummary,
  type UsageHistory,
} from "../analytics/usage-history";
import {
  getTrendMaximum,
  renderDottedTrendChart,
  type TrendSeries,
} from "../analytics/trend-chart";
import { isFullscreenTui } from "../core/pi-compat";
import {
  NEON_STUDIO_QUOTA_SETTINGS,
  NEON_STUDIO_STATUS_SETTINGS,
  NeonStudioController,
  type NeonStudioSection,
  type NeonStudioThemeChoice,
} from "./neon-studio-controller";
import {
  composeFrameDock,
  getFrameContentWidth,
  getMainSurfaceFrameRole,
  renderFrameSegment,
} from "./frame-layout";
import {
  createTokyoNightPalette,
  type TokyoNightThemePalette,
} from "./theme-palette";

type StudioRow = {
  label: string;
  value: string;
  description: string;
};

export interface NeonStudioComponentOptions {
  renderFullscreenStatus?: (width: number) => string[];
  previewThemes?: Partial<Record<NeonStudioThemeChoice, Theme>>;
  getTheme?: () => Theme;
  getAutomaticTheme?: () => Theme | undefined;
  loadUsageHistory?: (signal: AbortSignal) => Promise<UsageHistory | null>;
}

const DASHBOARD_RANGES: readonly DashboardRange[] = [3, 7, 30, "all"];
const DASHBOARD_MODEL_LIMIT = 5;
const DASHBOARD_EXIT_HINT = " Tab section  Esc exit";
const DASHBOARD_RANGE_EXIT_HINT = " ←/→ range  Tab section  Esc exit";

const MODEL_COLOR_ROLES = [
  "thinkingLow",
  "syntaxFunction",
  "success",
  "warning",
  "thinkingXhigh",
] as const;
type ModelColorRole = (typeof MODEL_COLOR_ROLES)[number];
type DashboardSeriesColor = "dim" | ModelColorRole;

type DashboardState =
  | { kind: "idle" }
  | { kind: "loading" }
  | { kind: "ready"; history: UsageHistory }
  | { kind: "error"; message: string };

type DashboardSeries = TrendSeries & {
  label: string;
  compactLabel: string;
  total: number;
  color: DashboardSeriesColor;
};

const SECTIONS: ReadonlyArray<{
  id: NeonStudioSection;
  label: string;
}> = [
  { id: "appearance", label: "Appearance" },
  { id: "status", label: "Status" },
  { id: "usage", label: "Usage" },
  { id: "rain", label: "Rain" },
];

function fitLabel(width: number, ...labels: string[]): string {
  return labels.find((label) => visibleWidth(label) <= width) ?? labels[labels.length - 1]!;
}

/** Non-overlay settings surface hosted in Pi's standard custom UI slot. */
export class NeonStudioComponent implements Component {
  private sectionIndex = 0;
  private selectedIndex = 0;
  private dashboardRangeIndex = 0;
  private dashboardLegendIndex = 0;
  private readonly dashboardHiddenSeries = new Set<string>();
  private dashboardState: DashboardState = { kind: "idle" };
  private dashboardSummaryCache: {
    history: UsageHistory;
    range: DashboardRange;
    dayStart: number;
    summary: UsageDashboardSummary;
  } | undefined;
  private dashboardAbortController: AbortController | undefined;
  private measuredBody?: {
    width: number;
    config: object;
    summary: UsageDashboardSummary | undefined;
    rows: number;
  };
  private disposed = false;

  constructor(
    private readonly tui: TUI,
    private readonly theme: Theme,
    private readonly controller: NeonStudioController,
    private readonly options: NeonStudioComponentOptions = {},
  ) {}

  handleInput(data: string): void {
    if (this.disposed) return;
    this.invalidate();
    if (matchesKey(data, "ctrl+c")) {
      this.controller.discardAndClose();
      return;
    }
    if (matchesKey(data, "tab")) {
      const previousSection = SECTIONS[this.sectionIndex].id;
      this.sectionIndex = (this.sectionIndex + 1) % SECTIONS.length;
      const nextSection = SECTIONS[this.sectionIndex].id;
      this.selectedIndex = 0;
      if (previousSection === "usage" && nextSection !== "usage") {
        this.cancelDashboardLoad();
      }
      if (nextSection === "usage") {
        this.refreshDashboard();
      }
      this.tui.requestRender();
      return;
    }

    const activeSection = SECTIONS[this.sectionIndex].id;
    if (activeSection === "usage") {
      if (matchesKey(data, "left") || matchesKey(data, "right")) {
        const direction = matchesKey(data, "left") ? -1 : 1;
        this.dashboardRangeIndex = (
          this.dashboardRangeIndex + direction + DASHBOARD_RANGES.length
        ) % DASHBOARD_RANGES.length;
        this.dashboardLegendIndex = 0;
        this.dashboardHiddenSeries.clear();
        this.tui.requestRender();
        return;
      }

      const summary = this.getDashboardSummary();
      const series = summary ? this.getDashboardSeries(summary) : [];
      const selectedIndex = Math.min(this.dashboardLegendIndex, series.length - 1);
      if (matchesKey(data, "up") || matchesKey(data, "down")) {
        if (series.length > 0) {
          const direction = matchesKey(data, "up") ? -1 : 1;
          this.dashboardLegendIndex = (
            selectedIndex + direction + series.length
          ) % series.length;
          this.tui.requestRender();
        }
        return;
      }
      if (matchesKey(data, "enter") || matchesKey(data, "space")) {
        const selected = series[selectedIndex];
        if (selected) {
          if (this.dashboardHiddenSeries.has(selected.id)) {
            this.dashboardHiddenSeries.delete(selected.id);
          } else {
            this.dashboardHiddenSeries.add(selected.id);
          }
          this.tui.requestRender();
        }
        return;
      }
      if (!matchesKey(data, "escape")) return;
      this.saveAndClose();
      return;
    }

    if (matchesKey(data, "up") || matchesKey(data, "down")) {
      const rows = this.getRows(activeSection);
      if (rows.length > 0) {
        const direction = matchesKey(data, "up") ? -1 : 1;
        this.selectedIndex =
          (this.selectedIndex + direction + rows.length) % rows.length;
        this.tui.requestRender();
      }
      return;
    }
    if (
      matchesKey(data, "enter") ||
      matchesKey(data, "left") ||
      matchesKey(data, "right")
    ) {
      const direction = matchesKey(data, "left") ? -1 : 1;
      if (this.controller.changeSetting(activeSection, this.selectedIndex, direction)) {
        this.tui.requestRender();
      }
      return;
    }
    if (!matchesKey(data, "escape")) return;
    this.saveAndClose();
  }

  private saveAndClose(): void {
    const redraw = (): void => {
      if (!this.disposed) this.tui.requestRender();
    };
    void this.controller.saveAndClose().then((saved) => {
      if (!saved) redraw();
    }, redraw);
  }

  /** Rain only needs the height. The fullscreen status can change independently. */
  measureRows(width: number): number {
    const cached = this.measuredBody;
    if (!cached || width !== cached.width || cached.config !== this.controller.config.get() ||
      (SECTIONS[this.sectionIndex].id === "usage" && cached.summary !== this.getDashboardSummary())) {
      return this.render(width).length;
    }
    return cached.rows + this.withFullscreenStatus([], width).length;
  }

  render(width: number): string[] {
    const outputWidth = Number.isFinite(width)
      ? Math.max(0, Math.floor(width))
      : 0;
    if (outputWidth === 0) return this.withFullscreenStatus([], outputWidth);

    const renderTheme = this.getRenderTheme();
    const palette = createTokyoNightPalette(renderTheme);
    const activeSection = SECTIONS[this.sectionIndex];
    const config = this.controller.config.get();
    const contentWidth = getFrameContentWidth(outputWidth, config.editorFrame);
    const fullTabs = SECTIONS.map((section, index) =>
      index === this.sectionIndex ? `[${section.label}]` : section.label
    ).join("  ");
    const tabs = visibleWidth(fullTabs) + 1 <= contentWidth
      ? fullTabs
      : `[${activeSection.label}]`;
    const content = activeSection.id === "usage"
      ? this.getDashboardLines(renderTheme, contentWidth, tabs)
      : this.getSettingsLines(renderTheme, activeSection.id, tabs, contentWidth);
    if (this.controller.canDiscard) {
      // Pi clips the bottom of a tall custom component in fullscreen mode.
      const row = isFullscreenTui(this.tui) ? 0 : content.length - 1;
      content[row] = renderTheme.fg("error", fitLabel(
        contentWidth,
        " Save failed  Esc retry  Ctrl+C discard unsaved changes",
        " Esc retry  Ctrl+C discard",
        " Esc retry Ctrl+C exit",
        " Esc retry  ^C exit",
        " ^C exit",
      ));
    }

    const lines = renderFrameSegment({
      width: outputWidth,
      lines: content,
      frameEnabled: config.editorFrame,
      role: getMainSurfaceFrameRole(config.panel),
      palette,
    });
    this.measuredBody = {
      width: outputWidth, config, rows: lines.length,
      summary: activeSection.id === "usage" && this.dashboardState.kind === "ready"
        ? this.dashboardSummaryCache?.summary : undefined,
    };
    return this.withFullscreenStatus(lines, outputWidth, palette);
  }

  invalidate(): void {
    this.measuredBody = undefined;
  }

  dispose(): void {
    this.cancelDashboardLoad();
    this.invalidate();
    this.dashboardSummaryCache = undefined;
    this.disposed = true;
  }

  private getSettingsLines(
    renderTheme: Theme,
    section: NeonStudioSection,
    tabs: string,
    contentWidth: number,
  ): string[] {
    const rows = this.getRows(section);
    const sessionOnly = this.controller.config.blockedFile;
    const hint = sessionOnly
      ? " Session only  Esc exit  ↑/↓ navigate  Tab section  Enter/←/→ change"
      : " ↑/↓ navigate  Tab section  Enter/←/→ change  Esc save";
    const compact = visibleWidth(hint) > contentWidth;
    const sessionHint = " Session only  Tab section  Esc exit";
    const tabInHeader = sessionOnly && visibleWidth(sessionHint) > contentWidth;
    const exit = !sessionOnly
      ? " Tab section  Esc save"
      : tabInHeader ? " Session only Esc exit" : sessionHint;
    return [
      renderTheme.fg("accent", " Neon Studio"),
      renderTheme.fg("muted", tabInHeader ? ` ${tabs}  Tab →` : ` ${tabs}`),
      "",
      ...rows.map((row, index) => {
        const cursor = index === this.selectedIndex ? "❯" : " ";
        const label = `${cursor} ${row.label}: `;
        const value = visibleWidth(label + row.value) > contentWidth
          ? row.value.replace(/^Tokyo Night /, "")
          : row.value;
        const text = label + value;
        return index === this.selectedIndex ? renderTheme.fg("accent", text) : text;
      }),
      renderTheme.fg("dim", ` ${rows[this.selectedIndex]?.description ?? ""}`),
      compact ? renderTheme.fg("dim", fitLabel(
        contentWidth, " ↑/↓ move  Enter/←/→ change", " ↑/↓ move  ←/→ change",
      )) : "",
      renderTheme.fg("dim", compact ? exit : hint),
    ];
  }

  private getDashboardLines(
    renderTheme: Theme,
    contentWidth: number,
    tabs: string,
  ): string[] {
    const range = DASHBOARD_RANGES[this.dashboardRangeIndex]!;
    const ranges = (suffix: string) => DASHBOARD_RANGES.map((days) => {
      const label = days === "all" ? "All" : days + suffix;
      return days === range ? `[${label}]` : label;
    }).join("  ");
    const rangeTabs = fitLabel(
      contentWidth - 1, ranges(" Days"), ranges("d"), range === "all" ? "[All]" : `[${range}d]`,
    );
    const rangeHint = fitLabel(contentWidth, DASHBOARD_RANGE_EXIT_HINT, " ←→ range Tab Esc exit");
    const header = [
      renderTheme.fg("accent", " Neon Studio"),
      renderTheme.fg("muted", ` ${tabs}`),
      "",
      renderTheme.fg("accent", ` ${rangeTabs}`),
      "",
    ];

    if (this.dashboardState.kind === "idle" || this.dashboardState.kind === "loading") {
      return [
        ...header,
        renderTheme.fg("dim", fitLabel(contentWidth, " Loading historical usage…", " Loading usage…")),
        "",
        renderTheme.fg("dim", DASHBOARD_EXIT_HINT),
      ];
    }
    if (this.dashboardState.kind === "error") {
      return [
        ...header,
        renderTheme.fg("error", ` ${this.dashboardState.message}`),
        "",
        renderTheme.fg("dim", DASHBOARD_EXIT_HINT),
      ];
    }

    const summary = this.getDashboardSummary();
    if (!summary || summary.totalTokens <= 0) {
      return [
        ...header,
        renderTheme.fg("dim", fitLabel(contentWidth, " No usage data for this period", " No usage this period")),
        "",
        renderTheme.fg("dim", rangeHint),
      ];
    }

    const series = this.getDashboardSeries(summary);
    const legendIndex = Math.min(
      this.dashboardLegendIndex,
      Math.max(series.length - 1, 0),
    );
    const visibleSeries = series.filter(
      (entry) => !this.dashboardHiddenSeries.has(entry.id),
    );
    const chartMaximum = getTrendMaximum(series);
    const yLabelWidth = Math.max(
      this.formatTokens(chartMaximum).length,
      this.formatTokens(chartMaximum / 2).length,
      1,
    );
    const labeledAxisWidth = yLabelWidth + 3;
    const showYAxisLabels = contentWidth >= labeledAxisWidth + 4;
    const axisWidth = showYAxisLabels
      ? labeledAxisWidth
      : contentWidth >= 2
        ? 1
        : 0;
    const chartWidth = Math.max(1, contentWidth - axisWidth);
    const chartSeries = series.map((entry) => ({
      id: entry.id,
      values: entry.values,
      hidden: this.dashboardHiddenSeries.has(entry.id),
    }));
    const chart = renderDottedTrendChart(chartSeries, chartWidth);
    const colorBySeries = new Map(series.map((entry) => [entry.id, entry.color]));
    const chartLines = chart.rows.map((row) => {
      const label = row.value === undefined ? "" : this.formatTokens(row.value);
      const axis = showYAxisLabels
        ? ` ${label.padStart(yLabelWidth)} ${row.axis}`
        : axisWidth === 1
          ? row.axis
          : "";
      const plot = row.runs.map((run) => run.seriesId === undefined
        ? run.text
        : renderTheme.fg(colorBySeries.get(run.seriesId) ?? "dim", run.text)
      ).join("");
      return renderTheme.fg("dim", axis) + plot;
    });
    const chartBaseline = showYAxisLabels
      ? `${" ".repeat(yLabelWidth + 2)}└${"─".repeat(chartWidth)}`
      : axisWidth === 1
        ? `└${"─".repeat(chartWidth)}`
        : "─".repeat(chartWidth);
    const chartFooter = [renderTheme.fg("dim", chartBaseline)];
    const dateTicks = this.buildChartDateTicks(
      contentWidth,
      axisWidth,
      chartWidth,
      summary.daily,
    );
    if (dateTicks) chartFooter.push(renderTheme.fg("dim", dateTicks));
    const hint = " ↑/↓ select  Enter/Space toggle  ←/→ range  Tab section  Esc exit";
    const compact = visibleWidth(hint) > contentWidth;

    return [
      ...header,
      renderTheme.fg("accent", ` Total tokens  ${this.formatTokens(summary.totalTokens)}`),
      renderTheme.fg("dim", fitLabel(
        contentWidth, " Calculation: input + output + cache write", " input + output + cache write", " in+out+cache write",
      )),
      "",
      ...chartLines,
      ...chartFooter,
      ...(visibleSeries.length === 0
        ? [renderTheme.fg("dim", " No series selected")]
        : []),
      "",
      renderTheme.fg("thinkingMedium", " Model distribution"),
      ...this.getDashboardLegendRows(
        renderTheme,
        contentWidth,
        series,
        legendIndex,
        summary.totalTokens,
      ),
      compact ? renderTheme.fg("dim", fitLabel(
        contentWidth, " ↑/↓ select  Enter/Space toggle", " ↑↓ pick  Enter toggle",
      )) : "",
      renderTheme.fg("dim", compact ? rangeHint : hint),
    ];
  }

  private getDashboardSummary(): UsageDashboardSummary | undefined {
    if (this.dashboardState.kind !== "ready") return undefined;
    const history = this.dashboardState.history;
    const range = DASHBOARD_RANGES[this.dashboardRangeIndex]!;
    const collectedAt = history.collectedAt;
    const now = typeof collectedAt === "number" && Number.isFinite(collectedAt)
      ? new Date(collectedAt)
      : new Date();
    const dayStart = new Date(now).setHours(0, 0, 0, 0);
    const cached = this.dashboardSummaryCache;
    if (cached?.history === history && cached.range === range && cached.dayStart === dayStart) {
      return cached.summary;
    }
    const summary = summarizeUsageHistory(history, range, now);
    this.dashboardSummaryCache = { history, range, dayStart, summary };
    return summary;
  }

  private getDashboardSeries(summary: UsageDashboardSummary): DashboardSeries[] {
    const topModels = summary.models.slice(0, DASHBOARD_MODEL_LIMIT);
    const modelSeries = topModels.map((model, index): DashboardSeries => ({
      id: `model:${model.provider}\u0000${model.model}`,
      label: model.provider ? `${model.provider}/${model.model}` : model.model,
      compactLabel: model.provider && topModels.some((other) => other !== model && other.model === model.model)
        ? model.provider : model.model,
      total: model.tokens,
      values: model.dailyTokens,
      color: MODEL_COLOR_ROLES[index]!,
    }));
    return modelSeries;
  }

  private getDashboardLegendRows(
    renderTheme: Theme,
    contentWidth: number,
    series: readonly DashboardSeries[],
    selectedIndex: number,
    totalTokens: number,
  ): string[] {
    return series.map((entry, index) => {
      const hidden = this.dashboardHiddenSeries.has(entry.id);
      const cursor = index === selectedIndex
        ? renderTheme.fg("accent", "▸")
        : " ";
      const marker = hidden
        ? renderTheme.fg("dim", "○")
        : renderTheme.fg(entry.color, "●");
      const share = `${Math.round((entry.total / totalTokens) * 100)}%`;
      const value = ` ${this.formatTokens(entry.total)} ${share}`;
      const labelWidth = Math.max(1, contentWidth - visibleWidth(value) - 4);
      const label = truncateToWidth(fitLabel(labelWidth, entry.label, entry.compactLabel), labelWidth);
      const text = hidden
        ? renderTheme.fg("dim", label)
        : renderTheme.fg("muted", label);
      return truncateToWidth(
        `${cursor} ${marker} ${text}${renderTheme.fg("dim", value)}`,
        Math.max(contentWidth, 0),
      );
    });
  }

  private buildChartDateTicks(
    contentWidth: number,
    axisWidth: number,
    chartWidth: number,
    days: readonly { dayStart: number }[],
  ): string | undefined {
    const first = days[0]?.dayStart;
    const last = days.at(-1)?.dayStart;
    if (first === undefined || last === undefined || chartWidth < 2) {
      return undefined;
    }

    if (first === last) {
      const label = this.formatDay(first);
      const width = visibleWidth(label);
      if (width > chartWidth) return undefined;
      const line = " ".repeat(axisWidth + Math.floor((chartWidth - width) / 2)) + label;
      return truncateToWidth(line, Math.max(contentWidth, 0));
    }

    const crossYear = new Date(first).getFullYear() !== new Date(last).getFullYear();
    let start = this.formatDay(first, crossYear);
    let end = this.formatDay(last, crossYear);
    if (crossYear && chartWidth <= visibleWidth(start + end)) {
      const compact: Intl.DateTimeFormatOptions = { month: "numeric", day: "numeric", year: "2-digit" };
      start = new Date(first).toLocaleDateString("en-US", compact);
      end = new Date(last).toLocaleDateString("en-US", compact);
    }
    const startWidth = visibleWidth(start);
    const endWidth = visibleWidth(end);
    if (chartWidth <= startWidth + endWidth) {
      // The row below the chart can borrow the empty space below the Y axis.
      const gap = contentWidth - startWidth - endWidth;
      return gap > 0 ? start + " ".repeat(gap) + end : undefined;
    }

    const ticks: Array<{ position: number; label: string }> = [
      { position: 0, label: start },
      { position: chartWidth - endWidth, label: end },
    ];
    const index = Math.floor((days.length - 1) / 2);
    const middle = this.formatDay(days[index]!.dayStart, crossYear);
    const middleWidth = visibleWidth(middle);
    // Match the sample's Braille dot column, including on even-length ranges.
    const dot = Math.round(index / (days.length - 1) * (2 * chartWidth - 1));
    const middlePosition = Math.floor(dot / 2) - Math.floor(middleWidth / 2);
    if (
      days.length > 2 &&
      middlePosition >= startWidth + 3 &&
      middlePosition + middleWidth + 3 <= chartWidth - endWidth
    ) {
      ticks.splice(1, 0, { position: middlePosition, label: middle });
    }

    let line = " ".repeat(axisWidth);
    let cursor = 0;
    for (const tick of ticks) {
      line += " ".repeat(Math.max(0, tick.position - cursor)) + tick.label;
      cursor = tick.position + visibleWidth(tick.label);
    }
    return truncateToWidth(line, Math.max(contentWidth, 0));
  }

  private formatDay(dayStart: number, includeYear = false): string {
    return new Date(dayStart).toLocaleDateString("en-US", {
      month: "short",
      day: "numeric",
      year: includeYear ? "numeric" : undefined,
    });
  }

  private formatTokens(tokens: number): string {
    const rounded = Math.round(tokens);
    if (rounded < 1000) return String(rounded);
    if (rounded < 10_000) return `${(rounded / 1000).toFixed(1)}k`;
    if (rounded < 1_000_000) return `${Math.round(rounded / 1000)}k`;
    if (rounded < 10_000_000) return `${(rounded / 1_000_000).toFixed(1)}M`;
    return `${Math.round(rounded / 1_000_000)}M`;
  }

  private refreshDashboard(): void {
    if (!this.options.loadUsageHistory || this.disposed) {
      this.dashboardState = {
        kind: "error",
        message: "Historical usage is unavailable.",
      };
      return;
    }
    const controller = new AbortController();
    this.dashboardAbortController = controller;
    // Keep the last chart on screen while the scanner checks for file changes.
    if (this.dashboardState.kind !== "ready") this.dashboardState = { kind: "loading" };
    void this.options.loadUsageHistory(controller.signal).then((history) => {
      if (this.disposed || controller.signal.aborted || this.dashboardAbortController !== controller) {
        return;
      }
      this.dashboardAbortController = undefined;
      this.dashboardState = history
        ? { kind: "ready", history }
        : { kind: "error", message: "Historical usage scan was cancelled." };
      this.tui.requestRender();
    }).catch(() => {
      if (this.disposed || controller.signal.aborted || this.dashboardAbortController !== controller) {
        return;
      }
      this.dashboardAbortController = undefined;
      this.dashboardState = {
        kind: "error",
        message: "Could not read historical usage.",
      };
      this.tui.requestRender();
    });
  }

  private cancelDashboardLoad(): void {
    const controller = this.dashboardAbortController;
    this.dashboardAbortController = undefined;
    controller?.abort();
    if (this.dashboardState.kind === "loading") {
      this.dashboardState = { kind: "idle" };
    }
  }

  private withFullscreenStatus(
    lines: string[],
    width: number,
    palette?: TokyoNightThemePalette,
  ): string[] {
    if (!isFullscreenTui(this.tui)) return lines;
    return composeFrameDock({
      width,
      lines,
      frameEnabled: this.controller.config.get().editorFrame,
      palette: palette ?? createTokyoNightPalette(this.getRenderTheme()),
      renderBottom: () => this.options.renderFullscreenStatus?.(width) ?? [],
    });
  }

  private getRenderTheme(): Theme {
    const choice = this.controller.themeChoice;
    const activeTheme = this.options.getTheme?.();
    if (activeTheme) return activeTheme;

    if (choice === "automatic") {
      const automaticTheme = this.options.getAutomaticTheme?.();
      if (automaticTheme) return automaticTheme;
    }
    return choice === "automatic"
      ? this.theme
      : this.options.previewThemes?.[choice] ?? this.theme;
  }

  private getRows(section: NeonStudioSection): StudioRow[] {
    const config = this.controller.config.get();
    if (section === "appearance") {
      const themeLabel = this.controller.themeChoice === "automatic"
        ? "Automatic"
        : this.controller.themeChoice === "dark"
          ? "Tokyo Night Dark"
          : "Tokyo Night Light";
      return [
        {
          label: "Theme",
          value: themeLabel,
          description: this.controller.config.blockedFile
            ? "Preview the theme for this session only"
            : this.controller.themeChoice === "automatic"
              ? "Detect current terminal colors now; restart Pi to keep Automatic"
              : "Preview the full interface; Esc saves the selected theme",
        },
        {
          label: "Top Panel",
          value: config.panel ? "On" : "Off",
          description: "Show the rain, moon, and stars above the editor",
        },
        {
          label: "Interface Frame",
          value: config.editorFrame ? "On" : "Off",
          description: "Frame Rain, the active surface, and Status as one card",
        },
        {
          label: "Status Icons",
          value: config.iconMode === "nerd" ? "Nerd" : "ASCII",
          description: "Choose the icon set used by the status bar",
        },
      ];
    }
    if (section === "status") {
      return [
        ...NEON_STUDIO_STATUS_SETTINGS.map(({ key, label }) => ({
          label,
          value: config.statusModules[key] ? "On" : "Off",
          description: `Show ${label.toLowerCase()} in the status bar`,
        })),
        ...NEON_STUDIO_QUOTA_SETTINGS.map(({ key, label, description }) => ({
          label,
          value: config[key] ? "On" : "Off",
          description,
        })),
      ];
    }
    if (section !== "rain") return [];
    const rainRows: StudioRow[] = [
      {
        label: "Rain Mode",
        value: config.rainMode === "auto" ? "Auto" : config.rainMode === "static" ? "Static" : "Manual",
        description: config.rainMode === "auto"
          ? "Dry while idle; waiting, thinking, output and tools shape the rain"
          : config.rainMode === "static"
            ? "Keep the scene visible without rain animation"
            : "Use the saved Rain Tick and Max Rain Drops values",
      },
      {
        label: "Rain Rows",
        value: String(config.rainRows),
        description: "Set the visible height of the rain panel",
      },
    ];
    if (config.rainMode === "manual") {
      rainRows.push(
        {
          label: "Rain Tick (ms)",
          value: String(config.rainTickMs),
          description: "Set the interval between rain animation frames",
        },
        {
          label: "Max Rain Drops",
          value: String(config.maxRainDrops),
          description: "Limit the number of simultaneous rain drops",
        },
      );
    }
    return rainRows;
  }
}
