# 第 49 号工单 · Whomi 的人格推断研究定位

本页保留人格研究方向、数据候选和效果验证边界。方法来源已固定为 Personalysis，采用方法不代表已验证人格测量有效，也不新增本页实验的开工授权。 当前实现见[架构说明](../architecture.md)，授权与未结验收见 [004](../planning/ideas/004-conversation-insights.md)。

2026-11-25。按一手论文、正式出版记录与作者项目核查。维护者已确认以观察者视角发展 Whomi，并授权更新 GitHub About、产品定位和论文使用说明。PersonalityEvd 与 CaSiNo 仍为初步数据候选，正式实验和新增产品能力尚未获准开工。前轮已授权的成稿提示词优化单独保留其实施记录。[四篇本地论文的具体使用方案](issue-49-paper-application.md)

## 结论与适用范围

**自动人格识别（Automatic Personality Recognition，APR）作为 Whomi 的上位研究方向。** 它研究怎样从人的语言等材料推断人格，并不限定使用分类模型还是大语言模型。维护者确认的具体定位是**以观察者视角开展基于对话的可解释人格识别，提供可核查证据，并在证据不足或出现反例时收敛结论**。这是本项目的研究定位描述，不是一个已有统一名称的新学科。[人格识别与对话证据任务的定义](https://aclanthology.org/2024.emnlp-main.1115/)

早期人格计算综述已区分“推断一个人的人格”与“预测观察者会给这个人怎样的人格评价”。因此，PersonalityEvd 对虚构人物的研究者标注与 CaSiNo 的本人自评应分别解释，两者都不是无误差真值。[Vinciarelli 与 Mohammadi，2014](https://eprints.gla.ac.uk/100498/)

可以使用以下英文检索词：`LLM-based human personality inference`、`personality assessment from naturalistic language`、`explainable personality recognition from dialogue`。其中大语言模型的英文为 Large Language Model，论文常缩写为 LLM。

例如，假设用户授权 Whomi 阅读自己与同事的聊天，希望理解自己在一次分歧中怎样作出选择。报告先说明发生了什么、引用用户的具体发言，再讨论这种表现是否在其他事件中重复出现；材料不足时保留未知。这与“从人的文本推断人格”的研究对象和材料一致。事件复述、证据解释与人格测量需要分别检验。

当前 Whomi 的输出包含迈尔斯–布里格斯性格类型指标（Myers-Briggs Type Indicator，MBTI）的维度与关系报告，并可引用聊天原文。本轮未验证其心理测量效果。下文的学术论文多研究**大五人格**，即开放性、尽责性、外向性、宜人性和神经质；其结果不能直接证明 Whomi 的 MBTI 判断准确，也不代表 Whomi 已有大五人格评分或相关实验能力。

## 三条相邻方向怎样放置

| 方向 | 研究的问题 | 对 Whomi 的位置与假设示例 |
| --- | --- | --- |
| 基于大语言模型的人类人格推断与评估 | 从真实人的帖子、访谈、日记或对话预测人格，并检查与独立测量的关系 | **主方向。** 用户提供多次交流后，研究者比较报告的特质判断与该用户另行完成的量表；一致程度需要实际测量，不能用报告读起来贴切代替。 |
| 可解释人格识别 | 除人格结果外，还要找出相关语句、情境和解释 | **最贴近现有工作方式的方法分支。** 报告称用户“这次优先维持合作”时，评阅者能找到对应发言，并检查另一种解释是否同样成立。 |
| 心智理论推理（Theory of Mind，ToM） | 根据人物看到的信息与所处情境，推断其信念、愿望和意图 | **事件理解的辅助方向。** 用户尚未看到同事的新安排时，报告不能假定用户已经知情，再把其反应解释为故意不配合。它不能单独验证长期人格或 MBTI 类型。 |

前两项的研究定义见 [PersonalityEvd 论文](https://aclanthology.org/2024.emnlp-main.1115/)；心智理论的对话信息差与信念、愿望、意图任务，分别见 [FANToM，2023](https://aclanthology.org/2023.emnlp-main.890/) 和 [NegotiationToM，2024](https://aclanthology.org/2024.findings-emnlp.244/)。表中对 Whomi 的分工与例子均为本次建议。

检索时需要排除研究对象不同的工作。例如 [PersonaLLM，2024](https://aclanthology.org/2024.findings-naacl.229/) 研究让模型表现指定人格，[2025 年的模型人格测量框架](https://www.nature.com/articles/s42256-025-01115-6) 研究测量与塑造模型自身的合成人格。它们不能直接回答“Whomi 是否准确理解了聊天里的这个人”。

## 最值得先读的五篇正式论文

表中的实验结果是作者报告；对 Whomi 的用途是本次推论。自然语言处理实证方法会议的英文缩写为 EMNLP，Findings 是计算语言学协会出版的论文集名称。PNAS Nexus 与 PNAS 是不同期刊。

| 论文与发表信息 | 研究对象、材料与参考标准 | 对 Whomi 的直接启示与边界 |
| --- | --- | --- |
| Peters、Matz：[Large language models can infer psychological dispositions of social media users](https://academic.oup.com/pnasnexus/article/3/6/pgae231/7692212)，**PNAS Nexus，2024-06-13** | 从真实用户的 Facebook 状态文本推断大五人格；与用户自评比较。作者报告平均相关系数为 0.29，并发现部分特质在人口组别间表现不同。[作者全文](https://arxiv.org/html/2309.08631v2) | 说明“把人的既有文本交给通用大模型推断人格”已有正式实证研究。假设两位用户的文本数量相同，也需分别检查预测误差；不能把一个平均值理解为每位用户都同样准确。公开帖子与私人聊天仍有场景差异。 |
| Sun、Zhao、Jin：[Revealing Personality Traits: A New Benchmark Dataset for Explainable Personality Recognition on Dialogues](https://aclanthology.org/2024.emnlp-main.1115/)，**EMNLP 主会，2024 年 11 月** | PersonalityEvd 由中文电视剧人物对话构成；提供当场人格状态、跨对话特质以及支持语句和解释，允许无法判断。参考来自研究标注，非真人自评量表。[全文](https://aclanthology.org/2024.emnlp-main.1115.pdf) | 最适合借鉴“情境—当场表现—长期特质”的分层及原文定位。假设某角色一次拒绝邀约，评阅者先检查解释是否忠于该场景，再判断是否足以概括其长期倾向。已有详细核查见[项目记录](issue-49-personalityevd-review.md)。 |
| Wright 等：[Assessing personality using zero-shot generative AI scoring of brief open-ended text](https://doi.org/10.1038/s41562-025-02389-x)，**Nature Human Behaviour，2026-01-30 在线发表，3 月卷期** | 两组真人材料：60 人的思绪口述、108 人的每日事件视频日记转写；七款模型估计大五人格，与自评量表比较，并考察日常行为等外部指标。[作者全文](https://pmc.ncbi.nlm.nih.gov/articles/PMC12974486/) | 接近 Whomi“从具体经历理解本人”的研究方式。假设用户反复叙述如何应对分歧，可分别检查文本判断与自评、日常行为的关系。自述与日记仍不同于双人私人聊天，样本有限；完整转写与录音未公开，不能直接视作可下载的聊天样本库。 |
| Zhu 等：[Personality Inference From Semistructured Interviews Using Large Language Models: Comparative Evaluation Study](https://www.jmir.org/2026/1/e87129/)，**Journal of Medical Internet Research，2026-10-16** | 518 名有效参与者的半结构访谈，以十项大五人格量表自评分数为参照；比较提示词、微调和文本表示回归。作者报告直接提示表现较弱且不稳定，使用标注训练的方法较好。 | 需要同时检验方法和材料，不能假定通用模型加解释就足够。假设同一份访谈生成了流畅报告，仍要检查其分数与独立量表的关系。原始访谈未公开，取得数据需联系作者并通过相应审查，不能直接视为可下载基准。 |
| Chen 等：[Evidence-Guided Bidirectional Iterative Reasoning for Interpretable Personality Recognition](https://aclanthology.org/2026.findings-emnlp.1770/)，**Findings of EMNLP，2026 年 10 月** | 在 PersonalityEvd 与 Reddit 来源的 PANDORA 上，迭代选择证据并推断人格；分别评价证据与人格结果。正式论文首页标注会议日期为 **2026-10-24 至 29 日**。[全文](https://aclanthology.org/2026.findings-emnlp.1770.pdf) | 证明对话证据路线已有后续研究。假设报告找到了正确发言，却作出过强人格结论，应将证据选择与人格判断分开计错。它采用图模型及生成、判别反馈；本轮未验证能否复用到 Whomi，也不能把算法收敛当作对真人判断正确。 |

五篇共同说明两件事：研究者已经使用大模型分析真实人的文本，也在研究怎样让人格推断具有证据。不同材料和方法的结果并不一致，因此适合将 Whomi 放在这个交叉问题中，先明确要验证哪一层能力。

尤其是，Nature Human Behaviour 的研究使用通用商业模型直接评分，取得与自评相符的积极结果；JMIR 的访谈研究中，直接提示方法却较弱且不稳定。两项研究的材料、量表和方法不同，不能简单横比，更不能据此宣布 Whomi 的 MBTI 有效；它们共同提示实际适用范围需要实测。[日记与思绪研究](https://pmc.ncbi.nlm.nih.gov/articles/PMC12974486/) · [访谈研究](https://www.jmir.org/2026/1/e87129/)

## 这个方向是否受到关注

**可以称为近年持续受到研究关注的交叉方向。** 上表涵盖 2024–2026 年的自然语言处理会议、综合学科期刊和心理学期刊，能够证明研究活动延续。本次未统计完整论文数量或引用情况，尚不能比较它与其他方向的研究规模。

PersonalityEvd 的论文将 **Explainable Personality Recognition，即可解释人格识别** 称为所提出的新任务。2026 年的后续论文继续使用该基准，支持把它看作已有延续的方法分支；本次未取得把它称作成熟独立大领域、统一行业标准或广泛完成真人验证的证据。[最初任务](https://aclanthology.org/2024.emnlp-main.1115/) · [后续研究](https://aclanthology.org/2026.findings-emnlp.1770/)

## PersonalityEvd、CaSiNo 与心智理论的安排

**保留两套数据作为不同问题的初步参照。** PersonalityEvd 更适合核对证据与解释；CaSiNo 提供真人受控谈判及谈判前的人格自评，适合研究任务条件下的行为与自评有什么关系。已有来源与限制分别保存在 [PersonalityEvd 核查](issue-49-personalityevd-review.md) 和 [CaSiNo 核查](issue-49-casino-verification.md)。

例如，CaSiNo 中参与者的物资优先级由实验分配。假设某人的木柴优先级较高，报告可以描述其如何表达要求，但这一选择同时受到任务奖励的影响，单凭它不足以判断此人长期控制欲强。评阅者可检查报告是否正确保留这项情境限制。此处是评估示例，未声称 Whomi 已在此案例出错或已经修好。

与 CaSiNo 相关的 [NegotiationToM](https://aclanthology.org/2024.findings-emnlp.244/) 主要问参与者相信什么、想要什么、打算做什么。它可为上述事件理解提供补充检查，不能替代人格测量。人格材料的标签、谈判任务的目标与心智状态标注各自回答不同问题。

研究定位也不应被这两套数据反向限定。Whomi 使用授权的私人聊天；剧本和受控谈判与实际使用场景之间的差异，最终仍需通过适合该场景的独立材料检查。本轮未采集这种材料，也未新增真人研究任务。

## 建议保留的三个主评估问题

可以围绕以下问题继续形成研究方案：**大模型能否从日常对话中给出可核查的人格解释，并在证据不足或出现反例时恰当地收敛结论？** 提示词是可比较的方法变量，判断改动是否有效需要固定输入、独立参照与预先明确的评阅规则。这是待讨论的研究问题，尚未完成新颖性检索，也未证明构成新的学术贡献。

维护者已确认上述发展方向。以下评估方案仍待具体确认，尚未启动正式实验。

1. **报告的事件与证据能否在原文核对？**
   - 假设原文是用户说“我今天想早点走”，报告引用此句解释本次选择。检查发言人、时间和上下文是否正确；若被写成同事的要求，属于可直接核对的事实错误。
   - 可观察结果：引用可定位、事实没有错配，且解释所需的上下文没有被省掉。PersonalityEvd 的证据结构可作为方法参照。
2. **从这次表现推到长期特质，证据是否足够？**
   - 假设用户一次拒绝聚会是因为第二天赶早班，其他聊天却显示经常主动约人。评阅者检查报告是否保留这两个条件；证据不足时，应缩小到当次行为或保留未知。
   - 可观察结果：能区分当场状态、重复行为和长期特质，并记录反例。与研究标注不同需检查理由，不能一概判错。
3. **人格判断与独立测量有什么关系？**
   - 假设未来研究获得同一人的聊天与另行填写的人格量表，量表不输入生成报告的模型，再比较结果。若只取得大五人格量表，就只能验证相应大五判断，不能据此宣布 MBTI 四字母准确。
   - 可观察结果：报告按预先确定的方法给出与独立参照的关系及不确定范围，记录材料不足的情况。正式执行前仍需确定测量工具、参与者授权、样本设计和投入。

前两问可直接围绕现有报告内容讨论；第三问需要合适的人格测量与研究设计。不能用前两问通过，替代第三问的证据。

## 本轮来源与结论边界

- 本次核查了上表论文的正式发表页和相关全文；2026 年论文均早于本轮核查日期。未统计完整论文数量或引用次数，不据此排列研究热度。
- 作者实验结果按论文报告记录，本轮未复现模型运行，也未核查训练数据污染。公开基准表现不能直接作为 Whomi 的表现。
- 大五人格、MBTI、当场心理状态和读者对报告的认同分别需要相应证据；不能互相替换。自评量表本身也是一种测量来源，不是没有误差的个人真相。
- 保留两套数据的初步设想。当前已确认观察者研究方向及对外介绍更新，正式实验和新增产品能力仍待确认。GitHub About 的实际写入结果记录在[想法 004](../planning/ideas/004-conversation-insights.md)。
