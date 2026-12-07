<p align="center">
  <img src="build/icon.png" width="112" height="112" alt="Whomi 的笑脸放大镜标志">
</p>
<h1 align="center">Whomi</h1>
<p align="center"><strong>言为心声　见微知著</strong></p>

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

在大模型眼中，每一个字、每一个词，都带着各自的含义与情感。人亦是如此，我们意识到的念头只是冰山一角，水面之下，那些看不见、说不清的部分一直都在刻画着我们。Whomi 以[自动人格识别（Automatic Personality Recognition，APR）](https://eprints.gla.ac.uk/100498/)和可解释人格识别为研究方向，参考[人格证据链（Chain-of-Personality-Evidence，CoPE）](https://aclanthology.org/2024.emnlp-main.1115/)框架，按「具体情境 → 当场表现 → 长期特质」的思路分析聊天，并整理成可以描述的人格线索。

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

同一张面孔下往往藏着不同的你——汇总多份报告，让评估更加全面。

![个人总览](docs/readme/screenshots/personal-overview.png)

## 会话洞察

不靠问卷贴标签，直接从真实聊天里读出你平时没留意的说话习惯与深层动因。

![会话洞察](docs/readme/screenshots/conversation-insights.png)

## AI 对话

选中几句聊天，补上你当时的想法，与 AI 一起探讨。

![AI 对话](docs/readme/screenshots/conversation-question.png)

示例演示与虚构聊天文件见[使用指南](https://whomi.fun/docs/quick-start)。

## 隐私

聊天记录保存在本机，阅读原文不连接模型。提问和生成洞察时，相关内容会发送给你选择的模型服务；发送前默认将昵称替换为 `U1`、`U2` 等编号，并遮盖手机号、邮箱、证件号等信息，可在「设置 → 消息处理」调整。

Whomi 只读取你主动导入的聊天文件，请仅导入你有权处理的数据。

## 快速开始

从[发布页](https://github.com/StarryJia/whomi/releases)下载 Windows 安装包。安装后点侧栏「会话」旁的 **＋** 导入聊天文件，在「设置 → 模型服务」添加模型即可开始。各平台导出方法见[导入指引](https://whomi.fun/docs/import)。

## 路线图

见 [ROADMAP.md](ROADMAP.md)。

## 交流与反馈

- 问题反馈：[提交问题](https://github.com/StarryJia/whomi/issues/new?template=bug_report.md)（提交前请移除私人聊天、姓名和密钥）
- 功能建议：[提交建议](https://github.com/StarryJia/whomi/issues/new?template=feature_request.md)（提交前请先搜索[已有记录](https://github.com/StarryJia/whomi/issues)）
- 版本更新：[下载与发布说明](https://github.com/StarryJia/whomi/releases)

## 一起开发

提交代码前请阅读[项目约定](AGENTS.md)，较大的改动先在 [GitHub Issues](https://github.com/StarryJia/whomi/issues) 中讨论。

### 源码启动

需要 Node.js 24.x：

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
