# pi-tokyo-night

一个为 [Pi](https://github.com/earendil-works/pi) 打造的动态 Tokyo Night 主题与扩展，通过动态雨景、Powerline 状态栏、可切换的主题和实时设置，把东京夜色带进终端。

[![npm 版本](https://img.shields.io/npm/v/%40wishx127%2Fpi-tokyo-night?logo=npm)](https://www.npmjs.com/package/@wishx127/pi-tokyo-night)
[![npm 下载量](https://img.shields.io/npm/dm/%40wishx127%2Fpi-tokyo-night?logo=npm)](https://www.npmjs.com/package/@wishx127/pi-tokyo-night)
[![许可证](https://img.shields.io/npm/l/%40wishx127%2Fpi-tokyo-night)](LICENSE)

[English](README.md) · [npm](https://www.npmjs.com/package/@wishx127/pi-tokyo-night)

<p>
  <img src="assets/rain-demo.gif" alt="pi-tokyo-night" width="1100">
</p>

## 📦 安装

无需永久安装，即可在本次 Pi 运行中临时试用：

```bash
pi -e npm:@wishx127/pi-tokyo-night
```

如需永久安装：

```bash
pi install npm:@wishx127/pi-tokyo-night
```

重启 Pi，然后打开 `/tokyo-night` 选择深色、浅色或自动主题，并自定义界面。

## ✨ 亮点

**Tokyo Night 主题与扩展** —— 为 Pi 提供完整深浅色配色，并加入带外框编辑器和随活动变化的工作指示器。

**动态雨景面板** —— 青色雨滴在新月和紫色星星下飘落，雨速与密度会随 Pi 活动变化。

**Powerline 状态栏** —— 一眼查看模型、思考等级、路径、Git 分支、提供商限额、Tokens、费用和上下文进度。

**Neon Studio** —— 使用 `/tokyo-night` 实时预览深色和浅色主题；Automatic 会根据当前 IDE 终端背景即时选择对应配色，并保存下次启动使用的自动组合。你还可以调整外框、雨景、配额、图标和状态模块，并查看本机 Token 趋势和模型分布。

## 🛠 使用

重启 Pi 后扩展会自动加载。使用 `/tokyo-night` 控制扩展：

```
/tokyo-night          # 打开 Neon Studio
/tokyo-night on       # 启用雨景面板
/tokyo-night off      # 禁用雨景面板
```

启用提供商限额（`statusModules.quota`）和 Codex 限额（`codexQuota`）后，Pi 收到 Codex 兼容模型返回的 `x-codex-*` 配额响应头时，状态栏会更新 Codex 用量。如果未收到这些响应头，可以尝试将 Pi 的 `transport` 设为 `sse`。

只有在启用 `kimiQuota`，且当前 `kimi-coding` 模型使用 Kimi 官方 `https://api.kimi.com` 端点时，状态栏才会显示 Kimi Code 用量（5 小时滚动窗口和每周配额）。

配额窗口到期后，该窗口的百分比显示为 `?`，收到提供商的新数据后恢复。其他未到期的窗口继续显示有效值。

### 状态栏模块

| 位置 | 模块       | 说明                                                                  |
| ---- | ---------- | --------------------------------------------------------------------- |
| 左侧 | 模型       | 当前 AI 模型名称                                                      |
| 左侧 | 思考       | 思考等级（off / minimal / low / medium / high / xhigh / max）         |
| 左侧 | 路径       | 缩短后的工作目录                                                      |
| 左侧 | 分支       | 当前 Git 分支（非 Git 仓库时隐藏）                                   |
| 右侧 | Codex 限额 | 从响应头读取的 Codex 配额和重置时间                                  |
| 右侧 | Kimi 限额  | Kimi Code 5 小时窗口、每周配额与重置倒计时（仅限 `kimi-coding`）       |
| 右侧 | Tokens     | 会话累计的 `↑` 输入、`↓` 输出、`R` 缓存读取和 `W` 缓存写入量，以及可用时显示的最近一次缓存命中率（`CH`）和每秒输出 Token 数（`TPS`） |
| 右侧 | 费用       | 会话费用                                                              |
| 右侧 | 进度       | 带百分比的上下文窗口使用进度条（Pi 报告用量未知时显示 `?`）            |

### Neon Studio

使用 `/tokyo-night` 打开 Neon Studio。Neon Studio 使用 Pi 的标准自定义 UI 区域，而不是覆盖层，因此在预览设置时，Rain 和 Status 小组件仍会保持可见。Rain、Neon Studio 和 Status 共用一个连续的外框，不会堆叠嵌套卡片。

| 分组   | 设置                                                     |
| ------ | -------------------------------------------------------- |
| 外观   | 自动/深色/浅色主题、顶部面板、界面边框、状态图标         |
| 状态   | 模型、思考、路径、Git 分支、提供商限额、Codex 限额、Kimi 限额、Tokens、费用、上下文 |
| 用量   | 最近 3/7/30 天或全部对话的本机 Token 趋势、Top 5 模型曲线与可筛选图例                    |
| 雨景   | 自动 / 手动 / 静态模式、行数；手动模式还包括刷新间隔和最大雨滴数                         |

预览主题时，整个 Pi 界面都会实时换色。如果预览暂停了 Automatic 的自动跟随，退出 Studio 时会提示重启 Pi，以恢复跟随终端配色。

如果保存失败后 Studio 仍然打开，可以按 `Esc` 重试，或按 `Ctrl+C` 放弃未保存的修改并退出。已保存的设置会保留。

状态栏统计当前会话。每次切回「用量」页，Neon Studio 默认检查本机所有项目的会话。如果 Pi 使用自定义会话目录，则只统计该目录下的会话，不含子目录。两处均统计助手回复、工具、子代理、缓存预热和摘要等明确上报的用量。趋势图合计输入、输出和缓存写入，缓存读取在状态栏单列。无法确定模型的记录归入 `Others`。

导入副本和分叉会话中共有的历史用量只计一次。如果中间会话已删除，只有能确认唯一来源时才会合并重复记录。

扩展设置会持久化到扩展专属文件中：

- **Windows：** `%USERPROFILE%\.pi\agent\extensions\pi-tokyo-night.json`
- **macOS / Linux：** `~/.pi/agent/extensions/pi-tokyo-night.json`

首次运行时，如果 Pi 的 `settings.json` 中已有 Tokyo Night 设置，扩展会自动将其复制到此文件。Neon Studio 中的修改实时生效，保存时只更新本窗口修改的设置。如果多个窗口修改了同一项，以最后一次保存为准。手动编辑文件的修改在下次启动 Pi 时加载。未指定的状态模块默认启用。已有配置如果未指定 `rainMode`，会使用手动模式以保留原有雨景设置。

如果无法读取配置，Tokyo Night 会提示一次，保留原文件，后续修改仅在当前会话生效。修复文件后执行 `/reload`，扩展会重新读取文件并恢复保存。重新加载会丢弃临时修改。

下方示例展示全新安装时的默认设置。自动模式会根据 Pi 的活动调整雨景，只有手动模式使用 `rainTickMs` 和 `maxRainDrops`。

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

### 交互会话日志

普通和全屏 TUI 会话都会自动拦截全局 `console` 输出，避免日志覆盖输入框或状态栏。日志分开保存在 Pi 的配置目录中，默认为 `~/.pi/agent`，可通过 `PI_CODING_AGENT_DIR` 指定。

- `pi-tokyo-night.log` 记录 Tokyo Night 自身的错误。
- `console.log` 记录拦截到的 Pi 和其他扩展的 Console 输出。

两个文件分别限制为 1 MiB。RPC、JSON 和打印模式不受影响。在 Node 允许访问默认 Console 输出流时，扩展也会拦截启动前保存的 Console 方法和从 `node:console` 直接导入的方法。直接写入 `process.stdout` 或 `process.stderr` 仍可能影响终端界面。

## 🌗 浅色 / 深色自动切换

此软件包包含两个主题：`tokyo-night-dark` 和 `tokyo-night-light`。

你也可以通过 Pi 的 `/settings` 界面配置这两个主题变体。手动配置时，请在 `~/.pi/agent/settings.json` 中设置 Pi 自身的 `theme` 配置，而不是 Tokyo Night 扩展配置，并按 `<light-theme>/<dark-theme>` 的顺序填写：

```json
{
  "theme": "tokyo-night-light/tokyo-night-dark"
}
```

第一个名称用于浅色终端，第二个名称用于深色终端。Pi 会在启动时检测终端背景。若希望固定使用某个变体，也可以在 `/settings` 中单独选择该主题。

### 自定义颜色

可在主题文件的 `vars` 中修改共用颜色。`colors` 中的部分条目直接使用十六进制色值。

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

主题位置：

- **Windows：** `%USERPROFILE%\.pi\agent\npm\node_modules\@wishx127\pi-tokyo-night\themes\tokyo-night-dark.json`
- **macOS / Linux：** `~/.pi/agent/npm/node_modules/@wishx127/pi-tokyo-night/themes/tokyo-night-dark.json`

## 📌 环境要求

- [Pi Coding Agent](https://github.com/earendil-works/pi) `>=0.80.5`
- 支持 24-bit 真彩色的终端
- [Nerd Font](https://www.nerdfonts.com/)，用于显示图标（可选）

## 🤝 参与贡献

欢迎贡献！你可以提交 Pull Request。

如需报告问题或提出功能请求，请提交 issue。

## 许可证

MIT
