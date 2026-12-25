<p align="center">
  <img src="build/icon.png" width="112" height="112" alt="Whomi 的笑脸放大镜标志">
</p>
<h1 align="center">Whomi</h1>

<p align="center">
  <a href="package.json"><img src="https://img.shields.io/github/package-json/v/StarryJia/whomi?label=version&amp;style=classic" alt="主分支源码版本"></a>
  <a href="#快速开始"><img src="https://img.shields.io/badge/platform-Windows%20x64-0078D4?style=classic" alt="Windows x64"></a>
  <a href="#开源许可"><img src="https://img.shields.io/badge/license-AGPL--3.0-blue?style=classic" alt="License AGPL-3.0"></a>
</p>

<p align="center">
  <a href="https://whomi.fun/"><strong>官网</strong></a>
  &nbsp;·&nbsp;
  <a href="https://github.com/StarryJia/whomi/releases"><strong>下载安装包</strong></a>
  &nbsp;·&nbsp;
  <a href="https://whomi.fun/docs/quick-start"><strong>使用指南</strong></a>
</p>

**每个人都在生活中留下了大量关于自己的线索。**

它们散落在不同的对话里，不同的关系中，不同的人生阶段。有些记录了你的选择，有些藏着你的情绪，有些甚至保留了你已经忘记的自己。

**Whomi 希望将那些散落的经历联系起来，从你的表达、行为、关系与变化中，逐渐认识一个真实、立体、具有独特个性的你。**

Whomi 是一款本地优先的 Windows 桌面应用。导入聊天记录，选几句话和 AI 一起回看，或从多段对话中观察自己在不同关系里的表达习惯。

[Whomi 1.0.0](docs/releases/1.0.0.md) 采用暖白玻璃界面。聊天原文和 AI 对话可以并排阅读，报告中的引用也能带你回到当时的上下文。下方截图使用[虚构会话和示例回答](scripts/desktop-lab/stories.ts)。

## 支持的会话平台

<p align="center">
  <a href="docs/getting-started.md#微信"><img src="docs/readme/platforms/wechat.svg" alt="WeChat（微信）"></a>
  <a href="docs/getting-started.md#qq"><img src="docs/readme/platforms/tencentqq.svg" alt="QQ"></a>
  <a href="docs/getting-started.md#telegram"><img src="docs/readme/platforms/telegram.svg" alt="Telegram"></a>
  <a href="docs/getting-started.md#whatsapp"><img src="docs/readme/platforms/whatsapp.svg" alt="WhatsApp"></a>
  <a href="docs/getting-started.md#discord"><img src="docs/readme/platforms/discord.svg" alt="Discord"></a>
  <a href="docs/getting-started.md#google-chat"><img src="docs/readme/platforms/googlechat.svg" alt="Google Chat"></a>
  <a href="docs/getting-started.md#instagram"><img src="docs/readme/platforms/instagram.svg" alt="Instagram"></a>
  <a href="docs/getting-started.md#line"><img src="docs/readme/platforms/line.svg" alt="LINE"></a>
</p>

## 个人总览

汇总不同关系中的会话洞察，逐渐还原出一个真实、立体、独具特性的你。

![个人总览](docs/readme/screenshots/personal-overview.png)

## 会话洞察

从真实发生过的对话中，发现那些你习以为常、却未曾留意的表达与行为。

![会话洞察](docs/readme/screenshots/conversation-insights.png)

Whomi 的研究方向是[自动人格识别（APR）](https://eprints.gla.ac.uk/100498/)和可解释人格识别，参考[人格证据链（CoPE）](https://aclanthology.org/2024.emnlp-main.1115/)框架。报告中的人格线索仅供个人回顾。

## AI 对话

选中几句聊天，补上你当时的想法，与 AI 一起探讨。

![AI 对话](docs/readme/screenshots/conversation-question.png)

## 隐私

聊天记录保存在本机，导入和阅读无需连接模型。提问和生成洞察时，[相应内容](PRODUCT.md#数据边界)会发送给你选择的模型服务。默认用 `U1`、`U2` 等编号替换发送者昵称，并遮盖能识别的手机号、邮箱、证件号等。正文中的称呼仍可能保留，发送前可在「设置 → 消息处理」调整。

Whomi 只读取你主动导入的聊天文件，请仅导入你有权处理的数据。

## 快速开始

1. 在 Windows x64 上安装 Whomi。可在[发布页](https://github.com/StarryJia/whomi/releases)查看可用版本。
2. 点侧栏「会话」旁的 **＋**，先试一段[虚构聊天](docs/getting-started.md#先试一段虚构聊天)，或按[导入指引](https://whomi.fun/docs/import)准备自己的文件。
3. 打开会话，选择哪位是你。要提问或生成报告，再到「设置 → 模型服务」[配置文本模型](docs/getting-started.md#配置文本模型)。

## 路线图

见 [ROADMAP.md](ROADMAP.md)。

## 交流与反馈

- 问题反馈：[提交问题](https://github.com/StarryJia/whomi/issues/new?template=bug_report.md)（提交前请移除私人聊天、姓名和密钥）
- 功能建议：[提交建议](https://github.com/StarryJia/whomi/issues/new?template=feature_request.md)（提交前请先搜索[已有记录](https://github.com/StarryJia/whomi/issues)）
- 版本更新：[下载与发布说明](https://github.com/StarryJia/whomi/releases)

## 一起开发

提交代码前请阅读[项目约定](AGENTS.md)，较大的改动先在 [GitHub Issues](https://github.com/StarryJia/whomi/issues) 中讨论。

### 源码启动

请使用 Node.js 24.15.0 或更高的 24.x 版本，以满足原生模块构建工具 node-gyp 的要求。

更新依赖和锁文件时请使用项目指定的 npm 11.21.3。npm 11.6.2 在 Windows 上重算时可能移除可选的 WASM 依赖记录。更新后运行 `npm ls --package-lock-only --all` 和 `npm ci` 核对完整性。

```sh
git clone https://github.com/StarryJia/whomi.git
cd whomi
npm ci
npm run native:electron
npm run desktop:dev
```

PowerShell 禁止运行 `npm.ps1` 时，改用 `npm.cmd`。缺少编译工具时，安装 Python 和 Visual Studio Build Tools 的「使用 C++ 的桌面开发」组件。

## 开源许可

[AGPL-3.0](LICENSE)
