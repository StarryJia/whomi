# Whomi 0.1.11 截图核验

2026-11-02，使用本地安装的 `D:\Chat\Whomi\Whomi.exe` 重新截取六张界面图。程序返回版本 0.1.11，并确认运行的是安装目录中的正式包。截图复用本地保留的虚构会话、五份记忆与用户选定的西门问答。[核验记录](verification.json)

| 界面 | 本轮核对 |
| --- | --- |
| [个人总览](../../../../readme/screenshots/personal-overview.png) | 新版「你的人格倾向」及「你在不同关系中的表现」显示 ?STP，貂蝉关系显示 ?SFP。[页面原文](overview.txt) |
| [引用原文提问](../../../../readme/screenshots/conversation-question.png) | 使用「从这段聊天看，我们相处的时候，有什么是我没留意到的？」这一问。回答与选定的原始记录逐字相同，八条引用定位到西门原文，完整回答同屏可读。 |
| [记忆仓库](../../../../readme/screenshots/memory-library.png) | 董卓、高顺各两份记忆，貂蝉一份，均保留原始生成时间与模型。 |
| [记忆文稿](../../../../readme/screenshots/memory-manuscript.png) | 新版逐维显示中文结论、字母和解释，并居中呈现未知维度。 |
| [导入结果](../../../../readme/screenshots/sample-import.png) | 重复导入貂蝉的 62 条记录，正式版显示新增 0 条、重复 62 条。 |
| [隐私设置](../../../../readme/screenshots/message-privacy.png) | 昵称匿名化、数据脱敏及当前选中的规则。 |

记忆和问答来自 0.1.10 中已完成的真实调用，本次核验新版对既有数据的呈现与引用定位。引用回答使用 GPT-6.1-Sol、默认思考强度。[原始问答](../west-gate-observation.json) · [原始生成记录](../2026-11-02.md)

使用已获授权的 Playwright 操作正式版并直接截图。文件选择器只提供了样本路径，解析、去重与保存均由正式版完成。结束后恢复普通启动。
