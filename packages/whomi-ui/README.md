# Whomi UI

Whomi 暖白玻璃（桌面视觉基线第 2 版）的公共组件与样式。桌面端和官网可共用材质、颜色、层级和交互状态。组件包不引入桌面桥、账号、聊天数据、品牌图片或产品业务逻辑。

## 纯网页

将 `theme.css` 放入静态资源目录并引入。在根节点或小范围容器上添加 `whomi-ui`。样式仅在该范围生效。下面的例子无需 React。

```html
<link rel="stylesheet" href="theme.css">
<section class="whomi-ui w-canvas" style="padding:32px">
  <div class="w-toolbar" role="group" aria-label="阅读视图" style="display:inline-flex;padding:4px">
    <button type="button" class="w-button w-nav-item" aria-pressed="true">聊天原文</button>
    <button type="button" class="w-button w-nav-item" aria-pressed="false">会话洞察</button>
  </div>
  <article class="w-reading" style="margin-top:24px;padding:24px">在南岸走走。</article>
</section>
```

按钮行为、键盘操作与 ARIA 状态由宿主网页维护。完整可点击示例在 Whomi 仓库的 `src/dev/whomi-ui/web.html`，运行 `npm run ui:build` 会内嵌实际样式表和 Whomi 两张原始标志，生成独立的 `artifacts/whomi-ui/v2/demo/Website.html`。

## React 项目

在 Whomi 仓库根运行 `npm run ui:pack`。把生成的 `artifacts/whomi-ui/v2/whomi-ui-1.0.0-rc.2.tgz` 复制到目标项目，在已有 React 19、React DOM 19 和 Ant Design 6.7.4 或兼容的 6.x 项目执行 `npm install ./whomi-ui-1.0.0-rc.2.tgz`。这是本地 ESM 包，含类型声明，未发布到 npm。

```tsx
import { useState } from 'react'
import { Button, ReadingSurface, Toolbar, WhomiProvider } from '@whomi/ui'
import '@whomi/ui/theme.css'

export function Example() {
  const [reading, setReading] = useState(false)
  return <WhomiProvider>
    <main className="whomi-ui w-canvas" style={{ padding: 32 }}>
      <Toolbar style={{ padding: 4, width: 'fit-content' }}>
        <Button type="primary" onClick={() => setReading(!reading)}>
          {reading ? '返回' : '查看原文'}
        </Button>
      </Toolbar>
      {reading && <ReadingSurface style={{ marginTop: 16, padding: 24 }}>在南岸走走。</ReadingSurface>}
    </main>
  </WhomiProvider>
}
```

全站采用时把 `whomi-ui` 放在 `<html>`，让挂到 `body` 的菜单和对话框也能继承变量。局部引入时，弹层挂载点也应在带有 `whomi-ui` 的容器内。包内不包含样式重置、窗口拖动逻辑或布局断点。旧站迁移时可只在一个区块试用。

## 选择控件和材质

| 用途 | React 入口 | 独立 CSS |
| --- | --- | --- |
| 页面背景、导航 | `Sidebar` | `w-canvas`、`w-sidebar` |
| 悬浮操作和选择 | `Toolbar`、`GlassSurface`、`Tabs`、`Segmented`、`Menu` | `w-toolbar`、`w-glass`、`w-tabs` |
| 阅读与编辑 | `ReadingSurface`、`ReadingCard` | `w-reading` |
| 同组操作，窄屏自动换行 | `ActionRow` | `w-action-row` |
| 操作和表单 | `Button`、`IconButton`、`Input`、`Switch`、`Checkbox`、`Radio`、`Select` | `w-button`、`w-button-primary`、`w-icon-button`、`w-input`、`w-switch` |
| 浮层 | `Popover`、`Modal`、`Drawer`、`Dropdown`、`Tooltip` | `w-sheet` |
| 反馈与展示 | `Alert`、`Progress`、`Spin`、`Badge`、`Avatar`、`Divider` | 使用语义颜色和尺寸变量 |

`WhomiProvider` 提供中文环境与 Ant Design 主题。复合控件保留原有 API，例如 `Input.Search` 和 `Radio.Group`。`IconButton` 需要传入 `aria-label`。控件用于切换时保留 `aria-pressed`、`aria-selected` 或 `aria-expanded` 等实际状态。

在已有卡片里用 `ActionRow` 排列同一任务的操作，沿用卡片底色。图标按钮与文字按钮并排时可用 `IconButton type="default"`，两者等高。为图标提供完整的操作名称，并用 `Tooltip trigger={['hover', 'focus']}` 在悬停和键盘聚焦时显示名称。

### 选中态和主操作

| 用途 | 控件与状态 | 外观 |
| --- | --- | --- |
| 页面导航、视图 | 文本按钮加 `w-nav-item`，当前页用 `aria-current="page"`，视图切换用 `aria-pressed`。Tabs 和 Segmented 已内置样式 | 浅橙底、深棕字、橙色图标 |
| 会话或结果列表 | 文本按钮加 `w-list-item`，选中项用 `aria-current="true"` 或 `aria-pressed="true"` | 暖白底、细桃色描边 |
| 保存、继续等主操作 | React 用 `<Button type="primary">`，纯网页用 `w-button-primary` | 橙底白字 |

只在当前项标记 `aria-current`。同一行同时有头像和图钉时，图钉放在角上，避免挤动头像。桌面导航和网页导航都可直接使用同一组 `--whomi-nav-*`、`--whomi-list-*`、`--whomi-action-*` 变量。

窗口共享一幅环境底色。短操作组用玻璃，长文和表单用稳定浅底，正文上方的浮层要能遮住下方文字。各页自行决定内容宽度、留白和排列。通过 `--whomi-space-*`、`--whomi-radius-*`、`--whomi-text`、`--whomi-text-muted` 等变量取值，避免把页面尺寸写进公共主题。

在 `whomi-ui` 所在节点添加 `data-whomi-material="solid"` 可切换实色。系统偏好减少透明度、增强对比或浏览器缺少背景模糊能力时，材质提供降级样式。官网使用品牌渐变时仍需按具体背景和字号复查对比度。
