# Whomi 1.0.0 生产依赖审计

2026-12-21 在 Windows x64 上以 `main@22114cf` 为基线，使用 Node 24.12.0、npm 11.6.2 和 npm 官方仓库。按 `npm audit --omit=dev --json` 的包名计数，21 项中有 10 个包直接命中 24 份安全公告，11 个包因依赖关系被列入。严重度沿用审计结果，触发条件按 Whomi 现有调用路径判断。未发现触发路径的组件也随依赖链修复或移除。

## 逐项处理

| # | 包及原版本 | 等级 | Whomi 中的使用情况和处理 |
| --- | --- | --- | --- |
| 1 | stream-json 1.9.1 | 中 | [导入器](../../electron/vendor/chatlab-parser/src/formats)处理外部文件，使用[路径过滤](https://github.com/advisories/GHSA-528h-pc64-c93x)和[对象组装](https://github.com/advisories/GHSA-mjw6-4jj6-33hc)，不使用[带注释的 JSON](https://github.com/advisories/GHSA-hqr4-qq8f-hg3x)。升级到 3.9.0，配套 stream-chain 4.4.2，迁移七个格式。保留深度、危险键和文件大小预检。 |
| 2 | @tiptap/core 3.26.1 | 高 | [编辑器](../../src/vendor/cherry-chat/composer/composerSchema.ts)使用[属性合并](https://github.com/advisories/GHSA-cp6q-959q-f8rh)，输入限定为纯文本，未注册[Markdown 属性解析](https://github.com/advisories/GHSA-j95f-988m-3j2f)。升级到 [3.30.5](https://github.com/ueberdosis/tiptap/releases/tag/v3.30.5)。 |
| 3 | @tiptap/extension-bubble-menu 3.26.1 | 高 | 由 core 传递，未启用气泡菜单。同步升级到 3.30.5。 |
| 4 | @tiptap/extension-floating-menu 3.26.1 | 高 | 由 core 传递，未启用浮动菜单。同步升级到 3.30.5。 |
| 5 | @tiptap/react 3.26.1 | 高 | 输入框使用 React 适配层，受 core 和两个菜单包影响。连同配套的 @tiptap/pm 对齐 3.30.5。 |
| 6 | streamdown 2.5.0 | 中 | [回答渲染](../../src/components/conversation-ai/answer-content.tsx)使用分块功能。升级到 [2.6.0](https://github.com/vercel/streamdown/releases/tag/streamdown%402.6.0)，配套 remend 1.3.1，移除 Mermaid 依赖链。 |
| 7 | mermaid 11.17.2 | 中 | 图表插件未启用。移除该包及下列三个传递依赖。 |
| 8 | dompurify 3.4.17 | 高 | 当前回答路径未用该库的模板清理模式。随图表链移除，覆盖[模板重解析](https://github.com/advisories/GHSA-qm7q-q8h9-jg8q)及其[后续公告](https://github.com/advisories/GHSA-hrxw-jjj6-2g2j)。 |
| 9 | katex 0.16.47 | 低 | 未启用公式渲染。移除后不再携带[已有原型污染影响信任判断](https://github.com/advisories/GHSA-238p-pmpm-9mq7)的版本。 |
| 10 | uuid 13.0.0 | 中 | Mermaid 使用 v4，未发现调用方传入缓冲区的[v3、v5 或 v6 路径](https://github.com/advisories/GHSA-w5hq-g745-h8pq)。随图表链移除。 |
| 11 | cross-spawn 7.0.6 | 严重 | Windows 下涉及[批处理文件](https://github.com/advisories/GHSA-ghv9-86vm-4v8m)、[参数转义](https://github.com/advisories/GHSA-m6qr-m48x-3xhh)和[命令名处理](https://github.com/advisories/GHSA-w3gc-668g-rf8f)。Whomi 限制工具，未发现聊天内容可直接启动命令。Pi 及其 MCP 依赖均解析到 7.1.2。 |
| 12 | minimatch 10.2.6 | 中 | Pi 使用模式匹配筛选模型和管理包。Whomi 指定具体模型。升级 Pi 路径到 11.0.13，修复[模式放大](https://github.com/advisories/GHSA-g3hv-75wg-m249)和[转义匹配](https://github.com/advisories/GHSA-c859-jr93-m5j4)，避开中间候选 11.0.9 的[缓存公告](https://github.com/advisories/GHSA-3924-r96c-gp9w)。 |
| 13 | semver 7.8.5 | 中 | Pi 版本检查及包管理使用。未发现聊天数据被用作[版本范围](https://github.com/advisories/GHSA-rfgr-cjwv-66j6)。升级到 7.8.6。 |
| 14 | undici 8.10.2 | 高 | Pi 的命令行调度器初始化不在 Whomi 的 SDK 入口。升级到 8.12.4，覆盖[事件流](https://github.com/advisories/GHSA-4qv8-2p9j-2685)、[完整性校验](https://github.com/advisories/GHSA-f72v-6w45-q472)、[多重编码](https://github.com/advisories/GHSA-xjj6-f33q-929c)、[重定向缓存](https://github.com/advisories/GHSA-4w7w-5xrc-9h26)、[TLS 选项](https://github.com/advisories/GHSA-2m5v-pch6-74hx)、[TLS 重协商](https://github.com/advisories/GHSA-qrxm-fqhp-jwvm)、[WebSocket](https://github.com/advisories/GHSA-9fm3-97px-rjf6)和[响应解压](https://github.com/advisories/GHSA-55wc-3pg8-jfw6)。 |
| 15 | ws 8.22.0 | 高 | 模型请求使用 HTTP 流，未发现实时 WebSocket 会话入口。按兼容范围锁到 8.23.4，修复[自动应答缓冲累积](https://github.com/advisories/GHSA-37g9-w4hg-h9qr)。 |
| 16 | @google/genai 2.21.0 | 高 | Google 模型 SDK 加载 ws。沿用当前 SDK，更新其 ws。 |
| 17 | openai 7.19.0 | 高 | Responses 和 Chat Completions 客户端的可选同伴依赖为 ws。沿用当前 SDK，共用修复版。 |
| 18 | @earendil-works/pi-ai 1.4.0 | 高 | 模型适配层通过上述两个 SDK 引入 ws。沿用当前协议适配，随 ws 修复。 |
| 19 | @earendil-works/pi-agent-core 1.4.0 | 高 | 会话运行时依赖 pi-ai，随模型依赖链修复。 |
| 20 | @earendil-works/pi-mcp 1.4.0 | 严重 | 标准输入输出传输使用 cross-spawn。未发现 Whomi 启用外部 MCP 进程的入口，沿父包使用 7.1.2。 |
| 21 | @earendil-works/pi-coding-agent 1.4.0 | 严重 | [会话](../../electron/agent/runtime.ts)和[洞察](../../electron/agent/insight-session.ts)运行 SDK。保留其版本，限定该父包覆盖第 11 至 14 项，同时修复模型链，排除预构建的 CLI 和 RPC 代码。 |

## 打包及维护

[Pi 的 SDK 入口和命令行入口](https://github.com/earendil-works/pi/blob/v1.4.0/packages/coding-agent/package.json)分开。命令行目录自带编译进 JavaScript 的依赖副本，npm 的版本覆盖无法更新它们。[打包配置](../../electron-builder.yml)排除该目录，[安装包检查](../../scripts/verify-release.mjs)在发现该目录内的文件时阻止交付。后续[开发依赖审计](development-dependency-audit.md)将 Pi 父包级覆盖改为按共享依赖版本范围约束，未改变生产包版本。升级 Pi 时需复审入口和依赖约束，重跑生产审计和归档检查。

## 验证范围

- npm 官方仓库的生产审计由 3 项严重、11 项高危、6 项中危、1 项低危降至 0。锁文件和安装后的生产树各自核对，`npm ls --omit=dev --all` 通过。首次锁文件解析遇到 Tiptap 同伴依赖冲突，整组对齐后解决。两次安装检查提示可选 WASM 包锁记录不一致，恢复主分支这部分记录后，`npm ci` 和独立空目录离线安装均通过。
- 本轮全量审计从 55 项降至 30 项，剩余的 7 项严重、4 项高危、19 项中危均属于开发依赖，已在[开发依赖审计](development-dependency-audit.md)中处理。
- [解析回归](../../tests/backend/parsers.test.ts)新增 ChatLab 和 Telegram 单聊跨块样例。[打包检查回归](../../tests/quality/release-verification.test.mjs)验证 SDK 入口可保留、内嵌依赖副本会被拒绝。实测结果及正式安装包验收边界见 [008](../planning/ideas/008-desktop-experience.md)。

## parse5 复查与修复

2026-12-22 在 `8d3009a` 复查时，生产审计命中 [GHSA-wp8c-jm64-5g84](https://github.com/advisories/GHSA-wp8c-jm64-5g84) 的 `parse5` 和关联包 `hast-util-raw`。公告涉及解析异常导致的拒绝服务。Windows 候选包包含 `parse5@7.3.0`，AI 回答的 [Markdown 渲染](../../src/vendor/cherry-markdown/internal.tsx)通过 Streamdown 和 `rehype-raw` 先解析内联 HTML 再清理内容。按[漏洞修复原则](../security.md)优先更新这条实际使用的依赖链。

在 `rehype-raw` 允许的 9.x 范围内将 `hast-util-raw` 从 9.1.0 升到 9.2.2。生产渲染和测试工具 `jsdom` 共用修复版 `parse5@8.1.1`，移除原来的 7.3.0、8.0.1 两份依赖。保留现有依赖声明和覆盖规则。[回答回归](../../src/components/conversation-ai/reading-polish.test.tsx)核对 Markdown 与内联 HTML 混排、中文、表情、实体解码和危险内容过滤。开发工具链剩余告警见 [plist 暂缓依据](development-dependency-audit.md#plist-暂缓修复)。
