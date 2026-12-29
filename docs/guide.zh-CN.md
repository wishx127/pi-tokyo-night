# Tokyo Night for Pi 使用手册

[返回项目首页](../README.zh-CN.md) · [English](guide.md)

[Neon Studio](#neon-studio) · [只换配色](#只换配色) · [状态栏](#状态栏模块) · [配额](#提供商配额) · [用量](#token-用量趋势) · [配置](#扩展设置) · [日志](#交互会话日志)

## Neon Studio

安装后重启 Pi，输入 `/tokyo-night` 打开 Neon Studio。通过 `pi -e` 试用时无需重启。

试用时保存的设置会保留。如果换了主题又不打算安装，请在退出前用 `/settings` 切回原主题。

Neon Studio 在 Pi 的自定义界面区域内打开，与雨景面板和状态栏共用一个外框，方便实时预览。按 Tab 切换分组，用 ↑/↓ 选择设置项，按 Enter 或 ←/→ 修改，按 Esc 保存并退出。

如果保存失败后 Studio 仍然打开，可以按 `Esc` 重试，或按 `Ctrl+C` 放弃未保存的修改并退出。已保存的设置会保留。

| 分组   | 设置                                                     |
| ------ | -------------------------------------------------------- |
| 外观   | 自动/深色/浅色主题、顶部面板、界面边框、状态图标         |
| 状态   | 模型、思考、路径、Git 分支、提供商限额、Codex 限额、Kimi 限额、Tokens、费用、上下文 |
| 用量   | 最近 3/7/30 天或全部对话的本机 Token 趋势、Top 5 模型曲线与可筛选图例                    |
| 雨景   | 自动 / 手动 / 静态模式、行数。手动模式还包括刷新间隔和最大雨滴数                         |

### 主题和雨景

在 `/tokyo-night` → **Appearance → Theme** 中，用 ←/→ 预览 **Tokyo Night Dark**（深色）、**Tokyo Night Light**（浅色）或 **Automatic**（自动），按 Esc 保存。

- **跟随终端配色** · 选择 **Automatic**。如果首次打开时已经显示该选项，先切到其他选项，再切回来，按 Esc 保存。若提示需要重启，请重启 Pi。
- **雨景模式** · 在 **Rain → Rain Mode** 中选择 **Auto** 随 Pi 的活动调整雨势，选择 **Manual** 持续下雨，或选择 **Static** 保留静态夜景。

预览主题时，整个 Pi 界面都会实时换色。如果预览暂停了 Automatic 的自动跟随，退出 Studio 时会提示重启 Pi，以恢复跟随终端配色。

### 动图设置

预览使用示例数据，终端背景色与主题相匹配。若要复现首页动图的效果，打开 `/tokyo-night`，调整以下设置。

1. 在 **Appearance** 中选择 **Tokyo Night Dark**，并开启 **Top Panel**。
2. 在 **Rain → Rain Mode** 中选择 **Manual**，让雨持续落下。
3. 在 **Status** 中开启 **Provider Limit** 和 **Codex Limit**，按 Esc 保存。

Pi 收到 Codex 配额响应头后才会显示剩余额度。如果状态栏没有显示额度，请检查[提供商配额](#提供商配额)设置。

### 紧凑界面

输入 `/tokyo-night off` 隐藏顶部夜空和雨景，保留带边框的编辑器、工作指示器和 Powerline 状态栏。输入 `/tokyo-night on` 即可恢复顶部面板。

## 只换配色

扩展会替换 Pi 的编辑器和页脚，其他扩展在页脚显示的状态可能因此不可见。要保留现有界面，可以在安装后停用扩展。此时 `/tokyo-night` 命令也会停用。

1. 在终端运行 `pi config`。
2. 在 **Extensions** 下用空格键仅停用 `pi-tokyo-night/index.ts`，保留两个主题，按 Esc 退出。
3. 直接运行 `pi`（不加 `-e`），在 `/settings` → **Theme** 中选择 `tokyo-night-dark` 或 `tokyo-night-light`。

### 通过 settings.json 只启用主题

也可以跳过 `pi config`，直接编辑 `~/.pi/agent/settings.json`。在 `packages` 数组中，仅将 `npm:@wishx127/pi-tokyo-night` 这一项替换为下面的对象，保留其他所有条目。重启 Pi 后，在 `/settings` 中选择主题。

```json
{
  "source": "npm:@wishx127/pi-tokyo-night",
  "extensions": []
}
```

## 状态栏模块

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

## 提供商配额

打开 `/tokyo-night` → **Status**，开启 **Provider Limit**（`statusModules.quota`）。状态栏中 `LIMIT` 后的百分比表示各时间窗口的剩余额度。

使用 Codex 时，还需打开默认关闭的 **Codex Limit**（`codexQuota`）。Pi 收到 Codex 兼容模型返回的 `x-codex-*` 配额响应头时，状态栏会更新剩余额度。如果未收到这些响应头，可以尝试将 Pi 的 `transport` 设为 `sse`。

使用 Kimi Code 时，保持 **Kimi Limit**（`kimiQuota`）开启。只有当前 `kimi-coding` 模型使用 Kimi 官方 `https://api.kimi.com` 端点时，状态栏才会显示 5 小时和每周剩余额度。

配额窗口到期后，该窗口的百分比显示为 `?`，收到提供商的新数据后恢复。其他未到期的窗口继续显示有效值。

## Token 用量趋势

输入 `/tokyo-night`，按两次 Tab 切换到 **Usage**。用 ←/→ 切换时间范围，用 ↑/↓ 在图例中选择模型，按 Enter 或空格键显示或隐藏对应的曲线。

状态栏统计当前会话。每次切回「用量」页，Neon Studio 默认检查本机所有项目的会话。如果 Pi 使用自定义会话目录，则只统计该目录下的会话，不含子目录。两处均统计助手回复、工具、子代理、缓存预热和摘要等明确上报的用量。趋势图合计输入、输出和缓存写入，缓存读取在状态栏单列。无法确定模型的记录归入 `Others`。

导入副本和分叉会话中共有的历史用量只计一次。如果中间会话已删除，只有能确认唯一来源时才会合并重复记录。

## 扩展设置

Tokyo Night 将扩展设置保存在单独的文件中。

- **Windows** `%USERPROFILE%\.pi\agent\extensions\pi-tokyo-night.json`
- **macOS / Linux** `~/.pi/agent/extensions/pi-tokyo-night.json`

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

## 深浅配色自动切换

无论是否启用扩展，都可以在 Pi 的 `/settings` 中设置深浅两套主题。手动配置时，请在 Pi 的 `~/.pi/agent/settings.json` 中按「浅色主题/深色主题」的顺序填写 `theme`。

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
    "green": "#9ece6a"
  }
}
```

深色主题文件位于 npm 安装目录中。

- **Windows** `%USERPROFILE%\.pi\agent\npm\node_modules\@wishx127\pi-tokyo-night\themes\tokyo-night-dark.json`
- **macOS / Linux** `~/.pi/agent/npm/node_modules/@wishx127/pi-tokyo-night/themes/tokyo-night-dark.json`

## 交互会话日志

普通和全屏 TUI 会话都会自动拦截全局 `console` 输出，避免日志覆盖输入框或状态栏。日志分开保存在 Pi 的配置目录中，默认为 `~/.pi/agent`，可通过 `PI_CODING_AGENT_DIR` 指定。

- `pi-tokyo-night.log` 记录 Tokyo Night 自身的错误。
- `console.log` 记录拦截到的 Pi 和其他扩展的 Console 输出。

两个文件分别限制为 1 MiB。RPC、JSON 和打印模式不受影响。在 Node 允许访问默认 Console 输出流时，扩展也会拦截启动前保存的 Console 方法和从 `node:console` 直接导入的方法。直接写入 `process.stdout` 或 `process.stderr` 仍可能影响终端界面。

## 参与贡献

欢迎提交 [Pull Request](https://github.com/wishx127/pi-tokyo-night/pulls)。报告问题或提出功能建议，请提交 [Issue](https://github.com/wishx127/pi-tokyo-night/issues)。
