# Whomi 1.0.0 发布前审核

2026-12-22，Windows x64，目标为合并 PR #72 后的 [`b1417bb`](https://github.com/StarryJia/whomi/commit/b1417bb895cb0882a449bd09f8046845c7f5cb11)。本次检查产品、源代码及候选安装包。结论只适用于该提交。**暂缓公开分发。** 动态验证使用隔离空库、合成记录和环回模拟服务，其余发现注明静态依据。隐私实验未使用真实用户资料或连接真实模型。审计发现不代表已经发生真实用户泄露。

## 数据边界与清理

### 1. 收紧隐私设置后换模型接续，旧任务仍发送原始内容

**发布前修复。** 在关闭昵称匿名化和邮箱脱敏时开始洞察。分别在暂停、请求失败后开启两项保护，再换服务商继续。两个场景中第二个模拟服务都收到了合成原始邮箱与昵称。用同一新服务新建洞察，对照请求的邮箱和昵称均被替换。

[接续流程](../../electron/main/ai-service.ts#L697)优先使用任务的[旧设置](../../electron/main/ai-service.ts#L327)，[签名检查](../../electron/data/settings/repository.ts#L106)只校验任务前后一致。[换模确认](../../src/components/insights/insight-resume-model.tsx#L45)说明会向新服务发送材料，未说明会沿用更宽松的规则。保留任务快照有助于保持分析一致性，但不能让新启用的保护在切换接收方时静默失效。

建议在发送前比较当前规则与快照。不能保证符合现行保护时停止接续，提示按新规则重建。验收需覆盖暂停和失败、重启、同服务及换服务，检查新读取的正文和断点已有材料。相同规则下的正常接续也要保留。

### 2. 删除 AI 对话和所属会话后，普通问答副本仍在磁盘

**发布前修复。** 在解包的 Windows 客户端用模拟 API 建立一个有洞察和两条独立 AI 对话的合成会话。先删除一条对话，确认列表已不包含该项，再删除所属会话并重启。Pi 会话 JSONL 文件数依次为 3、3、2、2。最后两份文件合计仍能直接匹配两个模拟提问、回答和引用文字。这是应用可读文件中的副本，未做磁盘恢复或凭据解密。

[确认文案](../../src/components/ui/managed-row.tsx#L61)承诺删除相关提问和回答。[普通问答](../../electron/main/ai-service.ts#L490)通过 [Pi 会话目录](../../electron/agent/runtime.ts#L40)持久化。[对话删除](../../electron/main/ai-service.ts#L727)和[会话删除](../../electron/main/ai-service.ts#L772)没有覆盖这些普通问答文件，[现有清理](../../electron/main/insight-session-cleanup.ts#L11)按洞察任务处理。

建议普通问答优先使用内存会话，或按线程记录并清除所有模型版本、重试与中断副本。为既有资料提供清理方案。验收覆盖逐条删除、整会话删除和重启，确保其他线程不受影响，清理失败可重试且不把部分完成显示为全部删除。

### 3. 取消、未选和删除的候选身份资料仍在导入任务内

**发布前修复。** 以 ChatLab 合成文件在四个独立空库中分别执行解析后取消、仅保存另一候选、同一批次删一个会话、删除最后一个会话，关闭后重开。四组的 `import_jobs.metadata` 均保留目标标题、成员名、稳定账号标识和文件名。前三组通过 `getImport` 仍能读到目标候选。两个删除场景另有无成员引用的账号记录。目标会话、成员、消息主表和暂存登记已清空，候选元数据中未发现目标消息正文，同批其他选中消息保留正常。

[候选写入](../../electron/data/service.ts#L134)、[结果读取](../../electron/data/import/state.ts#L38)和[删除事务](../../electron/data/db/purge.ts#L61)涉及不同副本。建议仅在操作仍可继续时保留完整候选。终态保留必要计数和非敏感状态，删除时清理相应副本和确认无引用的账号，覆盖历史库。以同样四组场景核对数据库、接口返回、重启及未删除的同批数据。

### 4. 清除密钥或删除服务商，旧模型记录仍保留凭据字段

**建议发布前处理。** 真实设置仓储使用合成字段替身。关联一个模型后清除密钥，重开库发现历史版本仍有一个非空凭据字段。删除关联过模型的服务商后，仍有一个禁用模型和两个版本保留该字段。未关联模型的两组对照都清空。设置页已显示清除或移除。这里只统计字段，未解密，也没有发现这些旧凭据仍可调用服务的证据。

[服务商操作](../../electron/data/settings/repository.ts#L125)与[模型版本写入](../../electron/data/ai/repository.ts#L90)需要一起处理。建议保留历史报告与非秘密配置，显式清除时在同一事务清空相应模型和版本的凭据。复核替换、清除、删除、旧库和失败回滚，保证其他服务商不受影响。[系统凭据封装](../../electron/main/ai-credentials.ts)使用 [Electron safeStorage](https://www.electronjs.org/docs/latest/api/safe-storage)。Windows 保护有其账户边界，不应依赖它替代删除。

## 许可和交付材料

### 发行前确认 GSAP 组合分发条件

项目[根许可证](../../LICENSE)为 AGPL-3.0。[启动组件](../../src/components/startup-intro.tsx#L2)直接引入 `gsap@3.15.0` 和 `@gsap/react@2.1.2`。现有 [ChatLab 来源说明](../../electron/vendor/chatlab-parser/UPSTREAM.md#L5)也保留待确认事项。[GSAP 标准许可](https://gsap.com/community/standard-license/)第 II、III 节允许数字界面中的常规使用，并对特定竞争产品等设置限制。未发现 Whomi 提供该类动画制作工具。仍需确认同一应用整体向下游分发和再许可时，能否同时满足 [AGPL 第 5、7、10 条](https://opensource.org/license/agpl-3.0)与这些限制。

请记录适用条款及有依据的兼容结论，必要时取得额外授权。无法确认时改用兼容的动画实现，并从交付归档及渲染产物核实移除。这里列出需确认的授权范围，不判定已侵权。

### 随安装程序交付的第三方声明

**发布前补齐。** 按模块目录统计，`app.asar` 内有 440 个 npm 包实例，另有 3 个在 `app.asar.unpacked`。443 个包名与版本均能在锁文件对应。对照模块根目录的 LICENSE、LICENCE、NOTICE、COPYING、COPYRIGHT 等文件，421 个有独立文本，其余 22 个需要另查。此清点不涵盖所有内联片段、原生二进制内部组件或美术素材。

| 核查范围 | 发现和处理 |
| --- | --- |
| Pi 1.4.0 的 7 个 `@earendil-works` 模块 | 包中有作者字段，未检出 [Pi 1.4.0 上游 MIT 版权及许可原文](https://github.com/earendil-works/pi/blob/v1.4.0/LICENSE)。随包补齐并明确覆盖 agent-core、ai、codemode、coding-agent、mcp、telemetry、tui。 |
| `is-mobile@5.0.0`、`data-uri-to-buffer@4.0.1` | 本地依赖 README 有对应的 2013、2014 年版权文字。交付包未包含这两个 README，也未匹配对应年份和作者的声明。其他包的同名作者声明不能代替逐项核查。补齐对应 [MIT 声明](https://opensource.org/license/mit)。 |
| 另 6 个 MIT 包 | `@radix-ui/react-compose-refs@1.1.2`、`proxy-agent-negotiate@1.1.0`、`react-remove-scroll-bar@2.3.8`、`remark-github-blockquote-alert@2.0.0`、`remark-mark-highlight@0.1.1`、`standardwebhooks@1.1.1`。从锁定版本的上游核对权利人和完整声明，建立交付对应关系。 |
| 3 个 AWS SDK 子包 | credential-provider-http、credential-provider-login、nested-clients。归档中有其他 Apache-2.0 许可副本。按[第 4 节](https://www.apache.org/licenses/LICENSE-2.0)复核适用的许可、NOTICE 和修改要求，避免只看 SPDX 字段。 |
| 其他 4 个 | `saxes` 有外置许可。其他 Ant Design 包带有 Ant UED 声明，需明确其对 `@ant-design/icons-svg` 的覆盖。GSAP 和 React 集成包各带 README 和包信息，组合分发问题见上。 |

交付物还包含 Electron、Chromium、Whomi、ChatLab、Cherry 等声明。外置 Lucide 文件只有 ISC，但 `app.asar/node_modules/lucide-react/LICENSE` 包含 [Feather MIT 部分](https://lucide.dev/license)，未按缺失处理。建议在[打包配置](../../electron-builder.yml#L22)中随附完整第三方清单，将版本、上游来源、完整版权和许可文本关联起来。验收直接从最终安装程序解包核对。

### 对应源码、修改说明和素材

- [当前发行说明](../releases/1.0.0.md)与应用内[项目入口](../../src/components/settings/about-whomi.tsx#L41)尚未形成可验收的最终版本源码交付。按 [AGPL 第 5、6 条](https://opensource.org/license/agpl-3.0)，拟通过网络分发时，在安装文件旁给出同一提交可匿名取得的对应源码和构建指引，包含所需脚本、补丁、锁文件及修改说明。用干净目录试构建，核对版本、提交与资源。核对适用的界面法律声明、版权及担保说明。当前尚未发布，不能据此认定已违反条款。
- [Cherry 清单](../../src/vendor/cherry-chat/messages/source-manifest.json#L153)记录了修改，但个别修改缺日期，需同[上游说明](../../src/vendor/cherry-chat/UPSTREAM.md)逐项核对。[ChatLab 格式适配](../../electron/vendor/chatlab-parser/UPSTREAM.md#L15)已有日期，另需将[自动追加的来源与修改](whomi-auto-import-reuse.md)纳入对应交付材料。核实 63 个[服务商图形](../../src/vendor/cherry-providers/UPSTREAM.md#L9)及图标字体的适用范围。
- [十组中英题词](../../src/components/cover-epigraphs.ts)有[版本与来源记录](../planning/ideas/007-bilingual-cover.md#L18)。需逐项核实原文和译本的可用依据、署名或适用引用例外，特别是现代译文。参见[《伯尔尼公约》第 2(3)、10 条](https://www.wipo.int/edocs/pubdocs/en/wipo_pub_287-accessible1.pdf)。有疑问的题词可替换为权属明确的文本。

## 其他需要复核的事项

- 自定义模型[地址校验](../../src/shared/model-protocol.ts#L20)允许非本机 HTTP。建议对远端默认要求 HTTPS，保留本机服务能力，并给现有配置明确的迁移提示。未向真实 HTTP 服务发送资料。
- [反馈模板](../../.github/ISSUE_TEMPLATE/bug_report.md#L17)提醒上传前检查内容。建议明确列出任务编号、消息数和用量等也须移除，优先提供合成复现步骤。未发现自动上传诊断的证据。
- [内部断点恢复](../../electron/agent/runtime.ts#L49)与[前端重建判定](../../src/shared/conversation-insights.ts#L16)对缺失文件的错误分类可能不一致。补测数据库完整但 Pi 断点文件缺失时，换模、重启和重新生成的提示。该项仅为静态复核。
- [安装配置](../../electron-builder.yml)关闭签名，卸载保留用户数据。发布前定下签名安排，在隔离 Windows 系统验证空库安装、运行、卸载和用户数据保护。按 [008](../planning/ideas/008-desktop-experience.md) 本次不要求旧版迁移。不要将空库验收理解为重装一定会清空已有资料。独立交互桌面的真实鼠标拖动仍待验收。

## 检查证据与边界

- Windows x64，Node.js 24.24.0、npm 11.21.3。严格安装、实际全量及生产依赖树、锁文件树、Cherry 来源校验、类型、桌面与 Web 构建、组件库打包和构建、Vite 本机监听检查通过。前端 1,078 项、后端 1,317 项、质量检查 16 项均通过。
- 生产审计 0 项，全量及锁文件审计各 7 项高危包，原始退出码均为 1，唯一公告仍是 [plist](development-dependency-audit.md#plist-暂缓修复)。此次安装包未检出独立的 plist 或打包工具，`parse5` 只有 8.1.1。依照[项目安全原则](../security.md)保留 Windows 目标暂缓判断。
- [渲染器](../../electron/main/index.ts#L229)启用上下文隔离及沙箱，关闭 Node 集成，限制跳转、权限和生产页网络请求。外发仍须审核主进程和模型服务。普通提问按[当前设置](../../electron/main/ai-service.ts#L477)处理问题与引用，正文中的人名不保证自动遮盖。该行为与[数据边界](../../PRODUCT.md#数据边界)一致。
- 对提交中 956 个跟踪文件做扩展名和文本模式筛查，复核命中项为合成测试或运行时占位符。27 张文档 PNG 通过本地中英文 OCR 筛查，未命中所选路径、邮箱、手机号或密钥格式。规则和 OCR 会漏检，不覆盖历史提交、其他附件或图片人物身份。
- 选定 Electron 桌面回归 49/49，新增范围 13/14，合计 62/63。Electron 与 Edge 的组件和网页检查共 4 组通过。首次及单独复跑均在[复制诊断](../../tests/desktop/settings.spec.mjs#L153)处超时。页面提示已复制，但 15 秒内未读回诊断数据。另做对照，提交给系统的合成内容格式及敏感字段断言通过，原生写入固定字符串也无法稳定读回。该对照可继续验证后续的普通提问脱敏和目录迁移，不能算原用例通过。需在独立交互式 Windows 桌面核实复制与粘贴，原因未定。
- 从干净目标提交执行 `npm run desktop:dist`，禁止发布。直接解开最终候选安装文件，核对版本、提交号、校验清单、归档、外置依赖、Pi SDK、图标和原生预编译件。未发现打包规则禁止的运行日志、资料库或调试产物。安装程序 SHA-256 为 `6a97dc3dd68956d54eab849ce3e7a89f9a0a137973000a99a066ccfefa39ecfa`，仅用于识别本地样本。
- 解包运行的两项功能验证通过，覆盖导入后重启、AI 回答渲染及持久化。此次程序运行日志未匹配选定的合成密钥、问题、答案或引用标记。独立的删除后检查仍检出会话副本。上述功能测试通过不表示隐私验收通过。
- 额外隐私验证使用本地临时审计脚本，未改动产品或已有测试。接续两组均复现，导入四组均未满足清理预期，凭据两组未满足预期、两组对照通过。原始日志、测试资料及截图留在本机。修复时应将这些场景转为仓库回归，并对新的目标提交重新构建、复验和核对许可材料。
