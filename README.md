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

See the [user guide](docs/guide.md) for theme settings, status bar options, provider quotas, and token usage.

## 📌 Requirements

- [Pi Coding Agent](https://github.com/earendil-works/pi) `>=0.80.5`
- Terminal with 24-bit true color support
- [Nerd Font](https://www.nerdfonts.com/) for icons (optional)

## 🤝 Contributing

Contributions are welcome! Please feel free to submit a Pull Request.

For bug reports and feature requests, open an issue.

## License

MIT
