# Whomi 想法与规划

每个事项只维护一份主记录：保存用户原意、当前状态、已确认范围、验收边界和下一步。开始或继续工作时，先读对应编号，再核对本次指令；执行方式见[产品工作流程](workflow.md)，新想法使用[模板](idea-template.md)。

| 编号 | 主记录 | 当前状态 |
|---|---|---|
| 001 | [不同关系中的对照](ideas/001-cross-relationship-comparison.md) | 待评估，未排期 |
| 002 | [大众熟知人物的白话示例剧本](ideas/002-familiar-character-demo.md) | 红楼梦样本与历史实测已完成，全文及分析质量待验收 |
| 003 | [人工智能对话模块对齐 Cherry](ideas/003-cherry-chat-alignment.md) | 基础文本模块已合入，真实输入法、完整应用对照等验收未完成 |
| 004 | [对话洞察](ideas/004-conversation-insights.md) | 首期及后续改进已合入，模型切换、写作效果与部分桌面验收仍待维护者复核 |
| 005 | [问一问](ideas/005-ask.md) | 独立后续计划，需求与选型尚未开展 |
| 006 | [心事屋](ideas/006-heart-room.md) | 独立后续计划，需求与选型尚未开展 |
| 007 | [封面随机双语短句](ideas/007-bilingual-cover.md) | 待验收，十组同色双语题词已替代问候，返回封面时重新抽取 |
| 008 | [桌面组件库改造](ideas/008-desktop-experience.md) | [PR #72](https://github.com/StarryJia/whomi/pull/72) 更新了 [parse5](../research/production-dependency-audit.md#parse5-复查与修复)，[plist](../research/development-dependency-audit.md#plist-暂缓修复) 暂缓，待复核。 |

[产品上下文](../../PRODUCT.md)说明已有能力，[产品路线](../../ROADMAP.md)说明先后顺序，[界面约定](../../DESIGN.md)说明当前交互规则。主记录保存尚未解决的事项，不以代码合入、设计确认或工单发布代替验收。

例如收到「继续 003」，先核对主记录中的基础文本范围与剩余验收；收到「评估 001」，先讨论关系对照的材料和现成方案，不直接实现新页面。

2026-12-03 整理：已完成的设计、重复工单正文和逐轮测试流水移出当前目录；必要结果与未结事项并入主记录。历史内容仍可从[清理前版本](https://github.com/StarryJia/whomi/tree/fb67913ad26e50bd99b2bb61664e181dc50a46c8/docs)核对。整理没有新增功能授权，也没有关闭待验收事项。
