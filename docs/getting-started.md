# Whomi 使用指南

## 从安装包启动

在 64 位 Windows 上使用[发布页](https://github.com/StarryJia/whomi/releases)提供的安装程序；暂无下载时请[从源码启动](../README.md#源码启动)。打开 Whomi 后，点侧栏「会话」旁的 **＋**。从 0.1.12 起，点「选择文件夹」下方的「导入指引」即可在系统默认浏览器打开[官网导入指引](https://whomi.fun/docs/import)。准备好聊天文件后，切回 Whomi 的导入页选择文件或文件夹。

## 从源码启动

环境准备与启动命令见 [README 的源码启动章节](../README.md#源码启动)。

## 先试一段虚构聊天

这些示例采用 ChatLab 聊天记录交换格式，下载后可将 `.json` 文件直接导入，完整说明见[贾宝玉虚构示例](fixtures/hongloumeng/README.md)。点侧栏「会话」旁的 **＋**，选择[林黛玉的虚构聊天文件](fixtures/hongloumeng/conversations/lindaiyu.json)。看到「已保存 195 条消息」后点「打开会话」，选「贾宝玉」为本人。

再次导入同一份文件时，已有的消息会被识别为重复，不会重复保存。

要看贾宝玉在不同关系里的表现，再导入[薛宝钗](fixtures/hongloumeng/conversations/xuebaochai.json)（155 条）和[袭人](fixtures/hongloumeng/conversations/xiren.json)（210 条）的会话（三段合计 560 条），同样选「贾宝玉」为本人。在每段聊天的工具栏点「会话洞察」，选定范围和模型后点「开始洞察」。完成后到侧栏「对话洞察」打开报告，点击带引用的文字回看原文，最后在「个人总览」查看跨关系汇总。

## 试一次引用提问

阅读原文无需连接模型。想提问或分析会话，先在「设置 → 模型服务」添加可用的服务和文本模型。

打开林黛玉会话并选「贾宝玉」为本人。找到「那道没开的门」这一段，点「选择消息」，从贾宝玉的「我不是这个意思。从前有什么好的，我哪一回不是先想着你？如今有了事，你倒一句也不问我。」选到林黛玉的「又来了。说没有就是没有，好好的起什么誓。」，共八条，再打开「AI 对话」。

选中的八条原文会成为一组引用。再点一次指针图标退出选择，引用会保留。发送前可从输入框上方的「1 组引用」核对原文，然后问：

> 从这段聊天看，我们相处时有哪些容易被我忽略的细节？请结合此前的一件事，区分原话能确认的内容和你的推测。

回答会指出：你急着证明自己一贯先想着对方，而对方先想确认昨晚没开门到底是不是你的意思；她拦住你回去查问，是不想把事情闹到与传话人对质。点问题下的「8 条引用」，可以回到左侧原话，看看你是否也这样读。

提问时，模型服务会收到问题、所选引用和相关对话历史。如果这个会话已有对当前本人有效的洞察报告，也会附上一份。生成洞察时单独选择分析范围。例如，即使提问时只选了八句原文，在「会话洞察」里选「全部记录」，分析范围仍是这份示例文件的 195 条消息。

昵称匿名化和数据脱敏默认开启，可在「设置 → 消息处理」调整。具体发送范围与限制见[产品上下文的数据边界](../PRODUCT.md#数据边界)及[架构的模型材料与隐私章节](architecture.md#模型材料与隐私)。

## 按平台准备聊天文件

先从原平台导出聊天记录，再点 Whomi 侧栏「会话」旁的 **＋** 导入。下载的是压缩包时，先解压。下文的 JSON 是一种结构化数据格式，在导出菜单里选它，会得到以 `.json` 结尾的文件。

### 微信

在微信导出工具 [SIWX（Stories in WeChat）](https://github.com/ImUpXuu/SIWX) 中选择目标会话，勾选消息内容并导出为 JSON。在 Whomi 里选择该会话的文件；同目录的 `manifest.json` 是导出清单。

### QQ

用 [QQ Chat Exporter](https://shuakami.github.io/qq-chat-exporter/docs/guide.html) 将好友或群聊导出为 JSON，选择解压后的会话文件。如果手上已有旧版 QQ 消息管理器导出的聊天文本，也可以直接选择那份 `.txt` 文件。

### Telegram

在 Telegram 桌面版打开目标会话，点右上角「⋮」→「Export chat history」（导出聊天记录），格式选 JSON。在 Whomi 中选择导出的会话文件。

### WhatsApp

在手机上打开目标聊天，选择「导出聊天」→「不附加媒体」。把导出的聊天文本传到电脑，在 Whomi 中选择 `.txt` 文件。

### Discord

用 [DiscordChatExporter](https://github.com/Tyrrrz/DiscordChatExporter) 选择目标频道，格式选 JSON。在 Whomi 中选择导出的频道文件。

### Google Chat

在 [Google Takeout](https://takeout.google.com/) 中只勾选 Google Chat，下载并解压。保留 `Groups` 和 `Users` 两个子目录，在 Whomi 点「选择文件夹」，选择包含它们的 `Google Chat` 文件夹。

### Instagram

在账户中心将「消息」导出到设备，格式选 JSON。解压后打开目标私信的目录，在 Whomi 中选择 `message_1.json`；同一段聊天分成多个消息文件时可以多选。

### LINE

在手机的聊天菜单中选择「设置」→「导出聊天记录」。把保存的 `.txt` 文件传到电脑，再拖入 Whomi。

更多格式及验证范围见[导入格式清单](research/chatlab-parser-reuse.md#实际验证范围)。
