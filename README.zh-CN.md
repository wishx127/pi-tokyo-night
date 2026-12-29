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

主题设置、状态栏、配额和用量统计的详细说明见[使用手册](docs/guide.zh-CN.md)。

## 📌 环境要求

- [Pi Coding Agent](https://github.com/earendil-works/pi) `>=0.80.5`
- 支持 24-bit 真彩色的终端
- [Nerd Font](https://www.nerdfonts.com/)，用于显示图标（可选）

## 🤝 参与贡献

欢迎贡献！你可以提交 Pull Request。

如需报告问题或提出功能请求，请提交 issue。

## 许可证

MIT
