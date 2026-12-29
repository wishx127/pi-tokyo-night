# Tokyo Night for Pi · User guide

[Back to the README](../README.md) · [简体中文](guide.zh-CN.md)

[Neon Studio](#neon-studio) · [Themes only](#themes-only) · [Status bar](#status-bar-modules) · [Quotas](#provider-quotas) · [Usage](#token-usage-trends) · [Settings](#extension-settings) · [Logs](#interactive-session-logs)

## Neon Studio

After installing, restart Pi and run `/tokyo-night` to open Neon Studio. A trial started with `pi -e` needs no restart.

Saved settings persist after a trial. If you changed themes and decide not to install, switch back to your original theme in `/settings` before quitting.

Neon Studio opens in Pi's custom UI area. It shares a single frame with the rain panel and status bar, so you can preview changes in place. Use Tab to switch sections, ↑/↓ to select a setting, Enter or ←/→ to change it, and Esc to save and close.

If a save fails and Studio stays open, press `Esc` to retry or `Ctrl+C` to discard unsaved changes and exit. Settings already saved remain in effect.

| Section    | Settings                                                                 |
| ---------- | ------------------------------------------------------------------------ |
| Appearance | Automatic/Dark/Light Theme, Top Panel, Interface Frame, Status Icons    |
| Status     | Model, Thinking, Path, Git Branch, Provider Limit, Codex Limit, Kimi Limit, Tokens, Cost, Context |
| Usage      | 3/7/30-day or all-conversation local token trends, Top 5 model series, and filterable legend      |
| Rain       | Auto / Manual / Static, Rain Rows. Manual also exposes Rain Tick and Max Rain Drops                |

### Theme and rain settings

In `/tokyo-night` → **Appearance → Theme**, use ←/→ to preview **Tokyo Night Dark**, **Tokyo Night Light** or **Automatic**. Press Esc to save.

- **Terminal colors** · Select **Automatic**. If it already appears on first launch, switch to another option and back before pressing Esc. Restart Pi if prompted.
- **Rain** · Under **Rain → Rain Mode**, choose **Auto** to follow Pi activity, **Manual** for continuous rain or **Static** for a still night sky.

Theme previews recolor all of Pi. If a preview pauses Automatic, Studio prompts you to restart Pi on exit to resume following terminal colors.

### Demo settings

The previews use sample data and matching terminal backgrounds. To recreate the GIF, open `/tokyo-night` and adjust these settings.

1. Under **Appearance**, select **Tokyo Night Dark** and turn on **Top Panel**.
2. Under **Rain → Rain Mode**, select **Manual** for continuous rain.
3. Under **Status**, enable **Provider Limit** and **Codex Limit**. Press Esc to save.

Codex percentages appear once Pi receives quota headers. See [Provider quotas](#provider-quotas) if the status bar has no quota data.

### Compact interface

Run `/tokyo-night off` to hide the sky and rain. The framed editor, working indicator and Powerline status bar stay visible. Run `/tokyo-night on` to bring the panel back.

## Themes only

The extension replaces Pi's editor and footer, so other extensions' footer messages may be hidden. To keep your existing interface, disable the extension after installation. This also disables `/tokyo-night`.

1. Run `pi config` in your terminal.
2. Under **Extensions**, use Space to disable only `pi-tokyo-night/index.ts`. Leave both themes enabled and press Esc.
3. Start Pi without `-e`. In `/settings` → **Theme**, choose `tokyo-night-dark` or `tokyo-night-light`.

### Configure themes only in settings.json

As an alternative to `pi config`, replace only the `npm:@wishx127/pi-tokyo-night` entry in the `packages` array of `~/.pi/agent/settings.json` with this object. Keep all other entries. Restart Pi and select a theme in `/settings`.

```json
{
  "source": "npm:@wishx127/pi-tokyo-night",
  "extensions": []
}
```

## Status bar modules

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

## Provider quotas

Open `/tokyo-night` → **Status** and turn on **Provider Limit** (`statusModules.quota`). The percentages next to `LIMIT` show the quota remaining in each window.

For Codex, also turn on **Codex Limit** (`codexQuota`), which is off by default. The status bar updates when Pi receives `x-codex-*` quota headers from a Codex-compatible model. If those headers are missing, try setting Pi's `transport` to `sse`.

For Kimi Code, leave **Kimi Limit** (`kimiQuota`) on. The 5-hour and weekly limits appear only when the active `kimi-coding` model uses Kimi's official `https://api.kimi.com` endpoint.

If a quota window expires, its percentage changes to `?` until the next update from the provider. Other windows keep their own values.

## Token usage trends

Open `/tokyo-night` and press Tab twice to reach **Usage**. Use ←/→ to change the date range, ↑/↓ to select a model in the legend, and Enter or Space to show or hide its line.

The status bar shows the current session. Each time you return to Usage, Neon Studio checks sessions across all projects by default. With a custom Pi session directory, Usage only counts sessions directly in that directory. Both views include reported usage from assistant replies, tools, subagents, cache warmups and summaries. Usage adds input, output and cache writes. The status bar lists cache reads separately. Entries without a known model appear under `Others`.

Imported copies and forks share their earlier usage. If an intermediate session is missing, Neon Studio counts shared entries once only when it can identify a single source.

## Extension settings

Tokyo Night saves extension settings in a separate file.

- **Windows** `%USERPROFILE%\.pi\agent\extensions\pi-tokyo-night.json`
- **macOS / Linux** `~/.pi/agent/extensions/pi-tokyo-night.json`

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

## Automatic theme switching

With or without the extension, you can configure both themes in Pi's `/settings` screen. To configure them manually, set `theme` in Pi's `~/.pi/agent/settings.json` in `<light-theme>/<dark-theme>` order.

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
    "green": "#9ece6a"
  }
}
```

The dark theme file is in the npm installation directory.

- **Windows** `%USERPROFILE%\.pi\agent\npm\node_modules\@wishx127\pi-tokyo-night\themes\tokyo-night-dark.json`
- **macOS / Linux** `~/.pi/agent/npm/node_modules/@wishx127/pi-tokyo-night/themes/tokyo-night-dark.json`

## Interactive session logs

In both normal and fullscreen TUI sessions, Tokyo Night automatically redirects global `console` output so logs cannot overwrite the editor or status bar. Pi stores two separate files in its agent directory (`~/.pi/agent` by default, or `PI_CODING_AGENT_DIR`).

- `pi-tokyo-night.log` records Tokyo Night's own errors.
- `console.log` records intercepted Console output from Pi and other extensions.

Each file has its own 1 MiB limit. RPC, JSON and print modes are unaffected. When Node exposes the default Console streams, the extension also captures methods saved before startup and named imports from `node:console`. Direct writes to `process.stdout` or `process.stderr` can still reach the terminal.

## Contributing

Open an [issue](https://github.com/wishx127/pi-tokyo-night/issues) for bugs and feature requests. [Pull requests](https://github.com/wishx127/pi-tokyo-night/pulls) are welcome.
