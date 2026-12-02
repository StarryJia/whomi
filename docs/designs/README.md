# Whomi 设计文档索引

当前桌面导入实现与验证见[导入验收](../research/conversation-import-validation.md)、[14 格式能力矩阵](../research/chatlab-parser-reuse.md)和[实施裁定](../research/conversation-import-decisions.md)。2026-10-30 已有本地保存和分页阅读；总览与解惑的模型及持久化业务仍未实现。早期只显示文件名的导入描述属于历史前端阶段。

更新日期为 2026-10-31。设计约定、已实现行为与历史验证分开记录。示例人物、会话和指标均为虚构。

## 当前产品与功能设计

| 文档 | 用途与状态 |
|---|---|
| [当前开发交接清单与新窗口提示词](../superpowers/plans/2026-10-31-whomi-development-handoff.md) | 从已验证的本地改动继续开发；含会话交互、记忆仓库、人格汇总的实现顺序与验收场景 |
| [整理成记忆与记忆仓库](whomi-memory-library.md) | 当前会话生成入口、仓库导航及图标、文稿开头声明与三个固定标题。0.1.6 桌面已接入 |
| [产品上下文](../../PRODUCT.md) | 产品目的、已有能力和当前约束 |
| [全局设计原则](../../DESIGN.md) | 品牌、易用性、被理解的体验与反馈准则 |
| [桌面后端与会话导入设计](../superpowers/specs/2026-10-29-conversation-import-design.md) | Electron、SQLite 共享消息表、解析器集合复用、增量追加与单会话事务已实施；验证范围与限制见[导入验收](../research/conversation-import-validation.md) |
| [桌面后端与会话导入实施计划](../superpowers/plans/2026-10-29-conversation-import.md) | 桌面运行、格式转换、事务恢复与前端接入已实施；实际结果见[导入验收](../research/conversation-import-validation.md)，勾选项本身不作为验证证据 |
| [总览入口与透视封面](whomi-overview-entry.md) | 个人总览菜单及 Hello 悬停透视、主区点击及渐隐；110 项测试、类型与构建通过，正式入口保持空状态 |
| [自我理解体验](whomi-self-understanding-design.md) | 整理成记忆、记忆仓库、个人总览、Spark、解惑和 AI 对话；同步本轮总览视觉、解惑独立入口及前端与业务边界 |
| [个人总览实现](whomi-personal-overview-implementation.md) | 2026-10-28 总览前端、来源范围、反馈接口及开发预览；75 项测试、类型与构建通过，真实数据与完整解惑未接入 |
| [解惑视觉提案与会话调整](whomi-clarification-visual-proposal.md) | 会话菜单与自然示例已调整；B 轻扇形修订稿已确认，互斥作答与情景回顾已实现前端 |
| [解惑前端实现](whomi-clarification-implementation.md) | 卡牌、自行回答、模型选择、提交撤回状态与原文往返；103 项测试及构建通过，六种开发场景，未接入后台和真实数据 |
| [会话选择与 AI 对话前端实现](whomi-conversation-ai-implementation.md) | 最初方案 A 的底部提问、连续引用和侧窗实现及历史 154 项测试；后续真实 Pi 接入见后端记录 |
| [会话界面设计审查与修订](whomi-conversation-review-20261030.md) | 2026-10-30 的历史验收，保留当时的选择、确认和导航行为 |
| [会话 AI 后端实现与验证](../research/conversation-ai-backend-validation.md) | 历史后台与接口验收。现有程序可暂停、继续生成任务；新版文稿及仓库的验收以当前专项设计为准 |
| [会话页面后端设计草案](../superpowers/specs/2026-10-30-conversation-ai-backend-design.md) | 用户已授权本轮实施；保存原讨论依据，当前 Pi 后台、任务报告、用量和恢复的实际范围见后端记录 |
| [功能基线](whomi-functional-baseline-v0.2.md) | 导入、模型与数据边界、各功能范围及未定事项；已同步本轮决定 |
| [页面设计](whomi-page-design-v0.1.md) | 8 类页面的职责、入口和状态；编号不代表一级菜单，总览第二轮视觉已确认，其余页面分别推进 |
| [内置技能方案](whomi-skills-loading-v0.1.md) | 计划中的模型指令、上下文职责与加载边界，加载器和技能正文未实现 |
| [产品特色与介绍文案](whomi-product-highlights.md) | 面向用户解释为什么这些设计值得期待；未上线能力必须保留设计阶段说明 |

现行名称为「整理成记忆」（原会话的生成入口）、「记忆仓库」（侧栏收纳盒入口）、「问一问」、「AI 对话」和「个人总览」。旧版本使用过「会话分析」和「分析管理」，历史截图和验收记录保留原名。「问一问」原称「解惑」或「每日三问」，「AI 对话」原称「心事屋」，「个人总览」原称「个人仪表台」。Spark 是「不一样的自己」的呈现名称。

## 已有前端与历史实现记录

| 文档 | 证据边界 |
|---|---|
| [首页实现](whomi-home-implementation.md) | 首页、侧栏和品牌交互的历史版本及验证 |
| [隐私封面与启动动效](whomi-private-cover-motion.md) | Hello、总览入口与最终约 3.8 秒开场；历史动画迭代单列 |
| [导入与会话视觉方案](whomi-file-import-visual-proposal.md) | 已选前端图稿与当时的实现范围，不代表真实解析服务 |
| [导入与会话实现](whomi-file-import-implementation.md) | 文件选择、会话抽屉和只读布局；无持久化会话、模型或来源索引业务 |
| [封面与动画历史计划](../superpowers/plans/2026-10-27-private-cover-motion.md) | 保留当时实现步骤与验证要求，不需重新执行 |

例如，旧版截图可用于核对当时按钮的布局；新版从「查看记忆」进入对应成稿的验收应使用实际接入后的版本。

## 研究和来源

[心理支持参考](../research/psychological-support-references.md)保留实际资料核查日期，并区分研究内容与新产品决定。研究、静态源码阅读和产品设想不等于 Whomi 模型效果已验证。

### 第三方模块的来源与许可

| 来源 | Whomi 使用的模块 |
| --- | --- |
| ChatLab | [聊天记录解析](../../electron/vendor/chatlab-parser/UPSTREAM.md) |
| Cherry Studio | [对话界面](../../src/vendor/cherry-chat/UPSTREAM.md)、[Markdown 排版](../../src/vendor/cherry-markdown/UPSTREAM.md)、[模型服务商目录](../../src/vendor/cherry-providers/UPSTREAM.md) |
| Personalysis | [内置会话分析方法](../../electron/vendor/personalysis/UPSTREAM.md) |

各模块目录保留了对应的许可证和修改记录。Windows 安装后的 `resources/licenses/` 目录也包含随包分发的许可文件。

## 暂缓与后续工作

- 荣格八维、日历、趋势热力图、每日人格分数只保留想法，不放占位界面。
- 解惑前端已实现并提供独立开发预览；正式入口保持真实空状态。问题生成、每日额度、持久化与模型处理，以及 AI 对话业务另行安排。
- AI 对话与旧版固定提示词已接入桌面 Pi 后台，独立开发预览使用虚构材料。新建记忆任务使用独立版本的事件归并与文稿模板，结果从记忆仓库打开。用户技能只作用于主动对话。
- 偏好计分和判断门槛、解惑跨日额度、索引与存储、原文权限、反馈处理与删除影响仍需明确。
- 总览第二轮视觉与前端范围已确认；开发预览展示显著标注的虚构材料。真实分析仍需验证气话误读、部分认同及情境限定，不能以预览代替模型效果验证。

维护时以用户最新明确决定为准，在主设计记录原因与边界，再同步摘要。历史记录只增加适用范围说明，不把旧测试数量、旧图稿或旧授权改写成当前能力。
