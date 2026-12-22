# Whomi 文档

按要完成的任务查阅；当前行为以源码、测试及下列现行文档为准。

| 任务 | 入口 |
| --- | --- |
| 安装、准备聊天文件、导入和引用提问 | [使用指南](getting-started.md) |
| 了解已有能力、数据边界与后续功能 | [产品上下文](../PRODUCT.md) · [路线图](../ROADMAP.md) |
| 修改界面、核对交互与验收要求 | [设计原则](../DESIGN.md) |
| 理解导入、模型请求、洞察续跑与日志 | [架构与运行约定](architecture.md) · [用量与额度用语](../GLOSSARY.md) |
| 评估依赖告警和发布风险 | [漏洞修复原则](security.md) |
| 继续已有想法、确认范围和未完成验收 | [规划索引](planning/README.md) · [协作流程](planning/workflow.md) |
| 查找解析格式、复用来源和人格研究依据 | [研究资料](research/README.md) |
| 使用可重复导入的虚构聊天 | [吕布示例](fixtures/lvbu/README.md) · [贾宝玉示例](fixtures/hongloumeng/README.md) |
| 核对历史失败的证据和未解决原因 | [历史验证边界](research/verification-limits.md) |

例如，准备修改导入流程时，先读架构中的目标匹配规则，再按设计原则检查取消和部分保存；不要从已结束的旧实施计划重新推断当前行为。

## 第三方模块的来源与许可

| 来源 | 模块说明 |
| --- | --- |
| ChatLab | [聊天记录解析](../electron/vendor/chatlab-parser/UPSTREAM.md) |
| Cherry Studio | [对话界面](../src/vendor/cherry-chat/UPSTREAM.md)、[Markdown 排版](../src/vendor/cherry-markdown/UPSTREAM.md)、[模型服务商目录](../src/vendor/cherry-providers/UPSTREAM.md) |
| Personalysis | [内置会话分析方法](../electron/vendor/personalysis/UPSTREAM.md) |
| Virtua | [虚拟列表适配](../src/vendor/virtua-resize/UPSTREAM.md) |

各模块保留许可证、固定来源和修改说明；安装包需要的来源资料仍由 `electron-builder.yml` 收录。

## 保存规则

- 已完成的设计、实施步骤、重复截图和一次性实验快照从当前目录移除，按路径在 Git 历史中追溯。[整理前的文档快照](https://github.com/StarryJia/whomi/tree/fb67913ad26e50bd99b2bb61664e181dc50a46c8/docs)保留旧记录。
- 未完成事项归入原规划编号，写清范围、实际结果和下一步。代码合入不等于人工验收或效果验证完成。
- 文档图片只保留指南所需展示或尚有用途的验收证据；应用图片放在运行资源目录，测试输入放在 `tests/fixtures/`。例如桌面验收的窗口尺寸直接记在测试配置中，不靠保留一张旧设计图读取尺寸。
- 每次运行的完整日志和截图按[项目约定](../AGENTS.md)存入 Git 忽略的本地目录；公开资料只使用可追溯的合成或明确可公开材料。
