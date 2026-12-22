# 研究与复用资料

这里保留仍用于维护、选型和待完成评估的依据。已交付功能的实施步骤与重复验收报告在 Git 历史中查阅；当前功能见[产品上下文](../../PRODUCT.md)，未结事项见[规划索引](../planning/README.md)。

## 解析与模块来源

| 资料 | 保留用途 |
| --- | --- |
| [1.0.0 发布前审核](whomi-1.0.0-release-review.md) | Windows 候选包的隐私复核、许可清单、未通过项及验收边界 |
| [ChatLab 解析复用](chatlab-parser-reuse.md) | 14 类格式的实际验证范围、受控读取及已知限制 |
| [自动追加](whomi-auto-import-reuse.md) | 稳定身份、连续消息重叠与冲突处理的来源和验收场景 |
| [Cherry 设置](cherry-settings-reuse.md) | 服务商、模型目录和设置的来源与适配 |
| [Cherry 对话](cherry-conversation-reuse.md) | 输入、统计和模型容量的来源与数据含义 |
| [Cherry 协议](cherry-protocol-reuse.md) | 文本协议映射及兼容边界 |
| [Cherry 目录选择](cherry-catalog-selection.md) | 模型目录勾选行为与来源 |
| [ChatLab 对话线程](chatlab-ai-thread-reuse.md) | 会话内多条人工智能对话的复用依据 |

例如新增一种聊天格式时，应对照解析矩阵补合成夹具；不能把某个导出器的一份样本通过，写成该平台所有版本均兼容。上述五份 Cherry 与对话线程来源说明仍随安装包分发。

## 人格研究与待执行评估

| 资料 | 回答的问题 |
| --- | --- |
| [研究定位](issue-49-research-positioning.md) · [理论基础](issue-49-theoretical-foundations.md) | 分析方法依据什么，哪些判断不能承诺 |
| [四篇论文使用方案](issue-49-paper-application.md) | 哪些方法可参考，如何区分解释质量与人格测量 |
| [洞察评阅标准](issue-49-insight-evaluation.md) · [读者校准](issue-49-reader-calibration.md) | 如何检查事件忠实、引文用途、反例与读者复述 |
| [材料清单](issue-49-reference-cases.md) | 哪些是已有回归示例，哪些仍是正式评测候选 |
| [PersonalityEvd 核查](issue-49-personalityevd-review.md) · [CaSiNo 核查](issue-49-casino-verification.md) | 数据身份、标签、许可与可用边界 |
| [心理支持参考](psychological-support-references.md) | 后续交流设计的资料来源与适用限制 |

正式分析方法固定在 [Personalysis 来源记录](../../electron/vendor/personalysis/UPSTREAM.md)，这里不维护第二套可加载技能。例如报告能点回原话，只证明引用可查；是否忠实解释经历、是否测得人格，需要分别验证。后续试验范围与投入仍按 [004](../planning/ideas/004-conversation-insights.md) 确认。

## 历史验证

[历史验证边界](verification-limits.md)保留首次失败及复跑的区别和必要证据。旧冻结源码、完整过程图及已结束的验收流水可从[整理前快照](https://github.com/StarryJia/whomi/tree/fb67913ad26e50bd99b2bb61664e181dc50a46c8/docs/research)恢复；它们不代表当前版本验证结果。
