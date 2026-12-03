# ChatLab 会话内 AI 历史对话接入

2026-10-31。范围：同一个导入会话内新建、列出、选择和重新打开独立 AI 对话。AI 指人工智能。本文记录已核对的上游行为与 Whomi 后台适配，不代表上游完整桌面应用已迁入。

## 固定来源与采用边界

采用 [ChatLab/ChatLab 提交 bf8d5ac77443512b9973ff3a236f258424202bbc](https://github.com/ChatLab/ChatLab/tree/bf8d5ac77443512b9973ff3a236f258424202bbc)，通过 GitHub 连接器读取以下原文件：

| 文件 | 实际核查结果 | Whomi 接入方式 |
| --- | --- | --- |
| [packages/node-runtime/src/ai/chats.ts](https://github.com/ChatLab/ChatLab/blob/bf8d5ac77443512b9973ff3a236f258424202bbc/packages/node-runtime/src/ai/chats.ts) | `ai_chat` 通过 `session_id` 归属导入会话，多个 AI 对话可属于一个会话；`getAIChats` 按更新时间倒序查询；消息通过 AI 对话编号归属，读取历史限定该编号 | 采用会话内多对话、稳定编号和更新时间排序；接入已有 Whomi SQLite 资料库、写入队列、模型任务和用量记录 |
| [src/components/AIChat/chat/ConversationList.vue](https://github.com/ChatLab/ChatLab/blob/bf8d5ac77443512b9973ff3a236f258424202bbc/src/components/AIChat/chat/ConversationList.vue) | 左侧列表具有新建、选中项、空状态、加载状态，支持传入受控列表；按最近七天、三十天及月份分组；完整上游还含重命名、复制编号、删除与收起 | 本轮采用左侧历史列表的新建、选择和恢复流程；重命名、单条删除与复制编号不在本轮授权范围 |
| [LICENSE](https://github.com/ChatLab/ChatLab/blob/bf8d5ac77443512b9973ff3a236f258424202bbc/LICENSE) | GNU Affero General Public License v3 | 沿用项目已有 ChatLab 来源与许可记录；本轮不改变公开分发授权 |

没有将上游的第二份 `conversations.db`、全局跨会话工具、消息分支树或助手市场引入 Whomi。已有 Whomi 任务、引用、用量和删除逻辑都指向现有资料库，因此复用上游多对话关系与操作流程，并在现有存储中迁移，可保留用户已保存的问答编号。ChatLab 原组件采用 Vue；Whomi 界面采用 React，界面的适配与实际截图验收另见本轮设计记录。

示例：用户在同一份示例聊天记录中分别建立“我怎样表达关心？”和“怎样解释这次分歧？”两个 AI 对话。重新打开第一条时，只恢复第一条的提问与回答；第二条的提问不会进入第一条模型请求的历史上下文。此为合成测试场景，不是用户真实记录。

## 已接入的后台行为

- `listThreads(conversationId)` 只读取当前导入会话的摘要，按 `updatedAtMs`、编号倒序返回，不创建空对话。`createThread(conversationId)` 新建独立对话，初始标题为新对话。
- `getThread(threadId)` 返回该对话的摘要与轮次。原有 `openThread(conversationId)` 保留兼容：返回最近更新的对话，没有历史时创建一条；并发首次打开不会重复创建。
- 首次提交成功入库时，以首条提问生成标题：合并空白，最多保留四十个 Unicode 码点，超长加省略号。后续提问与重试不会覆盖标题，不额外调用模型。新提问、回答保存和重试更新对话时间。
- 正式界面适配器接收明确的 `threadId`，恢复、监听和发送前核对它属于当前导入会话。按线程编号过滤流式事件；关闭观察使用 `detach` 原因时不停止后台回答。
- 当前会话引用、已完成轮次与运行断点继续由后台读取。每个 AI 对话分别保持历史与断点。同一段原文下新建第二条 AI 对话，不会复制已有生成任务或成稿；最新设计中的《我们的记忆》仍按生成任务归属于原始会话。全局模型调度队列继续执行各独立轮次。

示例：在第二条对话提交问题后切回第一条，第二条可以继续在后台排队或回答；第一条的显示不会接收第二条的回答片段。再切回第二条时，按其固定编号读取已保存状态。直接传入另一导入会话的线程编号时，适配器拒绝该操作；跨会话原文引用也由存储层拒绝。

## 资料库迁移与保留范围

资料库版本从四升到五，重建 `ai_threads`，移除 `conversation_id` 的唯一限制，增加标题、创建时间和更新时间。迁移保留线程编号、问答编号、原文、引用、模型版本、断点与用量，保留自动增长编号的历史最高值，避免复用已删除编号。

旧库没有线程时间，因此迁移后的旧线程时间为 `0`，表示未知，不伪造历史创建日期。旧标题从第一条已有提问生成，没有提问时使用新对话。迁移在事务中执行，提交前检查外键，完成或失败后都恢复外键约束。

删除整个导入会话时，清理其所有 AI 线程、轮次和用量，其他导入会话不受影响。示例测试建立两条属于会话甲的对话与一条属于会话乙的对话；删除甲后乙的回答与用量仍保留，外键检查无错误。

## 验证与限制

新增测试先确认缺少列表、标题和迁移行为时失败，再接入实现；删除多线程会话的用例先复现外键错误，再修复旧的单线程删除假设。

- `tests/backend/ai-repository.test.ts`：独立历史和断点、不同会话隔离、重启恢复、旧编号及用量保留、首条标题与长 Unicode 文本、兼容打开的并发去重、全部线程删除。
- `src/data/conversation-ai-client.test.ts`：指定线程恢复与发送、跨会话线程拒绝、流式事件隔离、停止观察不停止回答。
- 首轮定向验证：数据库及仓库二十六项、适配器九项通过；新增删除回归用例也在后续完整后台运行中通过。
- 桌面脚本 `tests/desktop/ai.spec.mjs` 已通过实际 Pi 请求、本机合成模型服务、创建两条对话、切换草稿与重启恢复。截图保存在 `release/conversation-threads-20261031/`。测试使用隔离数据库与合成内容，未读取用户真实对话或密钥，也未调用公网模型。完整验收见[会话与模型交互补正](https://github.com/StarryJia/whomi/blob/fb67913ad26e50bd99b2bb61664e181dc50a46c8/docs/designs/whomi-conversation-model-refinements.md)。
