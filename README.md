# pi-tokyo-night

An animated [Pi](https://github.com/earendil-works/pi) theme + extension that brings Tokyo Night to your terminal with dynamic rain, a Powerline status bar, switchable themes, and live customization.

[![npm version](https://img.shields.io/npm/v/%40wishx127%2Fpi-tokyo-night?logo=npm)](https://www.npmjs.com/package/@wishx127/pi-tokyo-night)
[![npm downloads](https://img.shields.io/npm/dm/%40wishx127%2Fpi-tokyo-night?logo=npm)](https://www.npmjs.com/package/@wishx127/pi-tokyo-night)
[![License](https://img.shields.io/npm/l/%40wishx127%2Fpi-tokyo-night)](LICENSE)

[简体中文](README.zh-CN.md) · [npm](https://www.npmjs.com/package/@wishx127/pi-tokyo-night)

<p>
  <img src="assets/rain-demo.gif" alt="pi-tokyo-night" width="1100">
</p>

## 📦 Install

Try it for one Pi run without installing it permanently:

```bash
pi -e npm:@wishx127/pi-tokyo-night
```

To install it permanently:

```bash
pi install npm:@wishx127/pi-tokyo-night
```

Restart Pi, then open `/tokyo-night` to choose Dark, Light, or Automatic and customize the interface.

## ✨ Highlights

**Tokyo Night theme + extension** — Complete dark/light colors for Pi plus a framed editor and an activity-aware working indicator.

**Animated rain panel** — Cyan raindrops drift beneath a crescent moon and purple stars, with speed and density responding to Pi activity.

**Powerline status bar** — See the model, thinking level, path, Git branch, provider limits, tokens, cost, and context progress at a glance.

**Neon Studio** — Open `/tokyo-night` to preview Dark and Light themes. Automatic immediately follows the current IDE terminal background and saves the light/dark pair for the next Pi start. You can also customize the frame, rain, quota, icons, and status modules live, and browse local token trends and model distribution.

## 🛠 Usage

After restarting Pi, the extension loads automatically. Use `/tokyo-night` to control it:

```
/tokyo-night          # open Neon Studio
/tokyo-night on       # enable the rain panel
/tokyo-night off      # disable the rain panel
```

Enable Provider Limit (`statusModules.quota`) and Codex Limit (`codexQuota`) to show Codex usage. The status bar updates when Pi receives `x-codex-*` quota headers from a Codex-compatible model. If those headers are missing, try setting Pi's `transport` to `sse`.

Kimi Code usage (5-hour rolling window + weekly quota) is shown only when `kimiQuota` is enabled and the active `kimi-coding` model uses Kimi's official `https://api.kimi.com` endpoint.

If a quota window expires, its percentage changes to `?` until the next update from the provider. Other windows keep their own values.

### Status bar modules


| Position | Module      | Description                                                                       |
| -------- | ----------- | --------------------------------------------------------------------------------- |
| Left     | Model       | Current AI model name                                                             |
| Left     | Thinking    | Thinking level (off / minimal / low / medium / high / xhigh / max)                |
| Left     | Path        | Shortened working directory                                                       |
| Left     | Branch      | Current Git branch (hidden when not in a repo)                                    |
| Right    | Codex Limit | Codex quota and reset time from response headers                                  |
| Right    | Kimi Limit  | Kimi Code 5h window + weekly quota with reset countdown (kimi-coding models only) |
| Right    | Tokens      | Session totals for `↑` input, `↓` output, `R` cache reads and `W` cache writes, plus the latest cache hit rate (`CH`) and output tokens per second (`TPS`) when available |
| Right    | Cost        | Session cost                                                                      |
| Right    | Progress    | Context window usage bar with percentage (`?` while Pi reports usage as unknown)  |


### Neon Studio

Open with `/tokyo-night`. Neon Studio uses Pi's standard custom UI area—not an overlay—so the Rain and Status widgets remain visible while settings are previewed. Rain, Neon Studio, and Status share one continuous outer frame instead of stacking nested cards.

| Section    | Settings                                                                 |
| ---------- | ------------------------------------------------------------------------ |
| Appearance | Automatic/Dark/Light Theme, Top Panel, Interface Frame, Status Icons    |
| Status     | Model, Thinking, Path, Git Branch, Provider Limit, Codex Limit, Kimi Limit, Tokens, Cost, Context |
| Usage      | 3/7/30-day or all-conversation local token trends, Top 5 model series, and filterable legend      |
| Rain       | Auto / Manual / Static, Rain Rows; Manual also exposes Rain Tick and Max Rain Drops                |

Theme previews recolor all of Pi. If a preview pauses Automatic, Studio prompts you to restart Pi on exit to resume following terminal colors.

If a save fails and Studio stays open, press `Esc` to retry or `Ctrl+C` to discard unsaved changes and exit. Settings already saved remain in effect.

The status bar shows the current session. Each time you return to Usage, Neon Studio checks sessions across all projects by default. With a custom Pi session directory, Usage only counts sessions directly in that directory. Both views include reported usage from assistant replies, tools, subagents, cache warmups and summaries. Usage adds input, output and cache writes. The status bar lists cache reads separately. Entries without a known model appear under `Others`.

Imported copies and forks share their earlier usage. If an intermediate session is missing, Neon Studio counts shared entries once only when it can identify a single source.

Extension settings are persisted in an extension-owned file:

- **Windows:** `%USERPROFILE%\.pi\agent\extensions\pi-tokyo-night.json`
- **macOS / Linux:** `~/.pi/agent/extensions/pi-tokyo-night.json`

On first run, the extension copies existing Tokyo Night settings from Pi's `settings.json` if present. Neon Studio applies changes live and saves only the settings you change. If two windows change the same setting, the last save wins. Pi loads manual edits to the extension file on the next start. Omitted status modules are enabled by default. Existing configurations without `rainMode` use Manual to preserve their rain settings.

If Tokyo Night cannot read a settings file, it warns you and leaves the file untouched. Changes apply only to the current session. Fix the file and run `/reload` to load it again and resume saving. Reloading discards temporary changes.

The example below shows the defaults for a fresh installation. Auto adjusts rain to Pi activity. Only Manual uses `rainTickMs` and `maxRainDrops`.

```json
{
  "panel": true,
  "editorFrame": true,
  "codexQuota": false,
  "kimiQuota": true,
  "iconMode": "nerd",
  "statusModules": {
    "model": true,
    "thinking": true,
    "path": true,
    "git": true,
    "quota": true,
    "tokens": true,
    "cost": true,
    "context": true
  },
  "rainMode": "auto",
  "rainRows": 8,
  "rainTickMs": 50,
  "maxRainDrops": 25
}
```

### Interactive session logs

In both normal and fullscreen TUI sessions, Tokyo Night automatically redirects global `console` output so logs cannot overwrite the editor or status bar. Pi stores two separate files in its agent directory (`~/.pi/agent` by default, or `PI_CODING_AGENT_DIR`).

- `pi-tokyo-night.log` records Tokyo Night's own errors.
- `console.log` records intercepted Console output from Pi and other extensions.

Each file has its own 1 MiB limit. RPC, JSON and print modes are unaffected. When Node exposes the default Console streams, the extension also captures methods saved before startup and named imports from `node:console`. Direct writes to `process.stdout` or `process.stderr` can still reach the terminal.

## 🌗 Light / Dark auto-switching

The package ships two themes: `tokyo-night-dark` and `tokyo-night-light`.

You can also configure both variants through Pi's `/settings` screen. For manual configuration, set Pi's own `theme` setting—not the Tokyo Night extension config—in `~/.pi/agent/settings.json` using `<light-theme>/<dark-theme>` order:

```json
{
  "theme": "tokyo-night-light/tokyo-night-dark"
}
```

The first name is used for light terminals and the second for dark terminals. Pi detects the terminal background on startup. Select either theme by itself in `/settings` if you prefer to pin one variant.

### Customizing colors

Edit shared colors in the theme's `vars` block. Some entries in `colors` use hex values directly. The following excerpt shows three variables from the dark theme.

```json
{
  "vars": {
    "cyan": "#7dcfff",
    "magenta": "#bb9af7",
    "green": "#9ece6a",
    ...
  }
}
```

Theme location:

- **Windows:** `%USERPROFILE%\.pi\agent\npm\node_modules\@wishx127\pi-tokyo-night\themes\tokyo-night-dark.json`
- **macOS / Linux:** `~/.pi/agent/npm/node_modules/@wishx127/pi-tokyo-night/themes/tokyo-night-dark.json`

## 📌 Requirements

- [Pi Coding Agent](https://github.com/earendil-works/pi) `>=0.80.5`
- Terminal with 24-bit true color support
- [Nerd Font](https://www.nerdfonts.com/) for icons (optional)

## 🤝 Contributing

Contributions are welcome! Please feel free to submit a Pull Request.

For bug reports and feature requests, open an issue.

## License

MIT
