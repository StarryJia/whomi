# 历史验证边界

本页在 2026-12-03 文档整理时摘录已有记录，没有重新运行这些测试。保留未查明失败的原始证据及独立复跑结果；后续成功不能替首次失败补结论。当前任务的未完成验收见 [004](../planning/ideas/004-conversation-insights.md)。

## 2026-11-16 桌面失败

| 记录 | 已知结果与限制 | 保留证据 |
| --- | --- | --- |
| 有界记忆改动后的桌面全量 | 43 项通过、11 项失败、2 项跳过；其中 7 项在基线复现，另 4 项未确认原因。不能称为全量通过。 | [完整输出](assets/conversation-insights-bounded-memory-20261116/validation/memory-desktop-bounded.log)、[失败详情](assets/conversation-insights-bounded-memory-20261116/validation/memory-desktop-failures.json)、[正常用户环境基线](assets/conversation-insights-bounded-memory-20261116/validation/memory-desktop-baseline-unsandboxed.log)、[其余基线输出](assets/conversation-insights-bounded-memory-20261116/validation/baseline-remaining.log) |
| 容量对照后的专项桌面验证 | 首次 60 秒超时；正常用户环境复跑通过。启动诊断中至少一次 `0x80000003` 与读取运行资源失败有关，不能据此解释所有弹窗或缺少日志的超时。 | [首次输出](assets/conversation-insights-paired-capacity-20261116/validation/post-trial-desktop-final.log)、[超时上下文](assets/conversation-insights-paired-capacity-20261116/validation/post-trial-desktop-timeout-context.md)、[复跑输出](assets/conversation-insights-paired-capacity-20261116/validation/post-trial-desktop-diagnostic.log)、[原生启动诊断](assets/conversation-insights-paired-capacity-20261116/validation/memory-desktop-baseline-debug.log) |
| 同一构建的弹窗复查 | 正常用户环境首轮在 15 秒内未观察到预期请求，测试退出码 1；独立复跑 5 项通过、退出码 0。两次未复现原生错误弹窗，首次超时原因仍未查明。首轮没有生成截图。 | [首轮命令与环境](assets/conversation-insights-review-fixes-20261116/desktop-popup-recheck/first/run.json)、[首轮输出](assets/conversation-insights-review-fixes-20261116/desktop-popup-recheck/first/stdout.log)、[首轮启动诊断](assets/conversation-insights-review-fixes-20261116/desktop-popup-recheck/first/stderr.log)、[复跑报告](assets/conversation-insights-review-fixes-20261116/desktop-popup-recheck/followup/playwright-report.json) |

上述旧报告未提供的完整进程元数据或退出码保持缺失，本轮没有补写。弹窗复查目录保留各自已有的完整输出、报告、窗口监测及错误上下文。其余实验快照可从[整理前研究目录](https://github.com/StarryJia/whomi/tree/fb67913ad26e50bd99b2bb61664e181dc50a46c8/docs/research)追溯。

例如，定位以后出现的启动弹窗时，应对照新运行的时间、进程和原生错误；不能只因错误码相同，就引用旧记录认定根因一致。

## 后续本机验收

- 第 50 号工单的批量导入首轮超时、部分前后端首次失败，以及独立复跑结果，见[原验收记录](https://github.com/StarryJia/whomi/blob/fb67913ad26e50bd99b2bb61664e181dc50a46c8/docs/research/desktop-feedback-50.md)。原始日志位于本机 `artifacts/issue-35/`、`artifacts/issue-50/`；本次未删除。
- 第 56 号工单保留首轮退出码未取得、测试失败、后续修复与打包态验证的区别，见[整理前主记录](https://github.com/StarryJia/whomi/blob/fb67913ad26e50bd99b2bb61664e181dc50a46c8/docs/planning/ideas/004-conversation-insights.md)。完整记录在本机 `release/issue-56-verification/`；未公开的材料继续留在本机。
- 贾宝玉示例仍待内容与效果验收。[历史实测](../fixtures/hongloumeng/results/2026-11-05/README.md)保留首次连接失败原因未明、摘要失真和旧总览混入其他人物的限制，不把完成生成当作质量通过。

新一轮验证应按[桌面日志约定](../../AGENTS.md#桌面测试执行与日志)从启动前完整记录，使用独立目录，保留首次失败，再安排复跑。
