# Whomi 设计原则

让人能安静地读一段对话、看懂判断的依据，并随时回到原文。新页面先看[产品范围](PRODUCT.md)和对应任务，按内容决定布局、密度和节奏。

## 桌面视觉基线第 2 版

**Whomi 暖白玻璃**由 [008](docs/planning/ideas/008-desktop-experience.md) 定稿。沿用[图形标志](assets/branding/whomi-symbol.png)、[文字标志](assets/branding/whomi-wordmark.png)和品牌橙。一个窗口共用暖桃、浅蓝紫、暖白的环境底色。侧栏、工具栏和短操作组使用玻璃，正文、编辑区和报告保持清晰稳定。浮层足以遮住下层文字。

| 用户要辨认的内容 | 视觉表达 | 参考 |
| --- | --- | --- |
| 我在哪一页 | 浅橙选中底、细橙边、深棕字和橙色图标 | [导航与悬停](docs/design/warm-glass-v2/overview-hover.png) · [设置分类](docs/design/warm-glass-v2/models-wide.png) |
| 我在看哪一项 | 暖白底、细桃色描边，折叠后头像与选框同心 | [会话](docs/design/warm-glass-v2/chat-wide.png) · [折叠](docs/design/warm-glass-v2/chat-collapsed.png) |
| 下一步能做什么 | 主操作用橙底白字，辅助操作贴近主体，工具按钮用清晰图标和可访问名称 | [编辑抽屉](docs/design/warm-glass-v2/models-configure.png) |
| 当前操作影响什么 | 本人气泡浅桃色，选中原文有轮廓，草稿和引用归属可辨 | [引用](docs/design/warm-glass-v2/chat-references.png) · [窄窗](docs/design/warm-glass-v2/chat-minimum.png) |

优先复用 [Whomi UI](packages/whomi-ui/README.md)。颜色、材质、字号、间距和圆角取自[主题](packages/whomi-ui/theme.css)，桌面适配从[样式入口](src/desktop-ui.css)加载。网页可以单独引用公共样式。能跨场景复用的控件和交互状态在[组件展台](src/dev/whomi-ui/Gallery.tsx)中演示。使用第三方模块须保留[来源和许可](docs/README.md#第三方模块的来源与许可)。

## 文案与信息只出现一次

把连续步骤安排在同一处。一个步骤突出一个主要动作。只在用户需要同时参照两份内容时分栏。用间距和对齐组织内容，避免层层套卡。删掉只复述标题、按钮或布局的说明及占位，保留操作范围、风险、错误和恢复方法。未知数据保持未知。

## 品牌、导航与动效

品牌返回封面。侧栏收展保留阅读位置，收起时标志可通过悬停或键盘显示展开入口。设置在侧栏底部。沿用[封面交互](docs/planning/ideas/007-bilingual-cover.md)和[开场逻辑](src/components/startup-intro.tsx)，遮挡期间背景不可操作。悬停提亮、按下加深，焦点、选中、禁用和处理中须可区分。支持减少动态效果、减少透明度和增强对比。

## 主要页面约定

| 任务 | 必须保留的操作和状态 |
| --- | --- |
| 导入与身份 | 同一区域从选择、解析进入确认和结果。防重复选择，取消恢复起点，部分保存展示真实结果。选择本人可暂缓。 |
| 原文与 AI | 选择消息和普通复制各自独立。切换对话保留各自的草稿、引用和位置。迟到的回复或失败重试不能覆盖新输入。 |
| 洞察与总览 | 区分排队、生成、暂停、失败和保存完成。报告可回查原文，关闭和返回恢复焦点与位置。导出只在阅读页提供，取消保留原文件。总览只汇总有效报告。 |
| 设置 | 分类在顶部，模型列表与详情并列。保留未保存提醒、返回目的地和原草稿。目录直接打开，单次日志导出后在资源管理器中选中。 |

## 异常与恢复

字段错误贴近字段。全局提醒避开窗口按钮，关闭提醒后保留恢复入口。失败保留输入、进度和重试所需信息，错误详情与日志遵循隐私规则。参考[统一提醒](src/components/ui/exception-notices.tsx)和[洞察任务](src/components/insights/insight-task.tsx)。

## 验收证据

用[合成资料](scripts/desktop-lab/stories.ts)对照同一状态的基准图，忽略旧图底部的试验工具栏。实际桌面检查 1280×800 和 960×640，覆盖完成、取消、失败重试与窄窗。涉及浮层时验证键盘打开、退出和焦点恢复，涉及异步操作时检查迟到结果。验证真实点击、可读性、遮挡与系统窗口边界。按 [AGENTS.md](AGENTS.md) 留档并在对应记录中写明版本、证据与遗留问题。

<a id="桌面视觉基线第-1-版"></a>

历史对照见[首版基准图](docs/design/liquid-glass-v1)与定稿提交 `5a44c67`。
