// Run through the Windows evidence wrapper with [electron|edge] [gallery|chat|models|overview|web|orange|bc].
import { _electron as electron, chromium, expect } from '@playwright/test'
import { join, resolve } from 'node:path'
import { readFile, writeFile } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'

const directory = process.env.WHOMI_LAB_OUTPUT
const [host = 'electron', filter] = process.argv.slice(2)
const bc = filter === 'bc'
const orange = bc || filter === 'orange'
const tests = bc ? { compare: checkDrawer, chat: checkRail, overview: checkSelection, models: orangeModels } : orange
  ? { compare: orangeCompare, gallery: orangeGallery, chat: orangeChat, models: orangeModels, web: orangeWeb }
  : { gallery, chat, models, overview, web }
if (!directory || !['electron', 'edge'].includes(host) || filter && !orange && !Object.hasOwn(tests, filter)) {
  throw Error('需要独立证据目录，可选参数为 electron 或 edge 和页面名。')
}
const results = []
const errors = []
const requests = []
let app, browser, page, frame, entry
const role = (role, name, scope = frame) => scope.getByRole(role, { name, exact: true })
const button = (name, scope) => role('button', name, scope)
const textField = (name, scope) => role('textbox', name, scope)
const now = () => new Date().toISOString()
const report = () => writeFile(join(directory, 'report.json'), JSON.stringify({ host, results, errors, requests }, null, 2))

async function navigate(name) {
  await page.locator('button[data-page=' + name + ']').click()
  const id = ['web', 'gallery', 'compare'].includes(name) ? name : 'product'
  const visible = page.locator('iframe:visible')
  await expect(visible).toHaveCount(1)
  await expect(visible).toHaveAttribute('id', id)
  await expect(visible).toHaveAttribute('sandbox', /\ballow-scripts\b/)
  await expect(visible).not.toHaveAttribute('sandbox', /\ballow-same-origin\b/)
  frame = await (await visible.elementHandle()).contentFrame()
  const roots = { gallery: '.ui-gallery', web: '#site-example', product: '.app-shell', compare: '.ui-comparison' }
  await expect(frame.locator(roots[id])).toBeVisible({ timeout: 10000 })
  expect(await frame.evaluate(() => typeof window.require === 'undefined' && typeof window.process === 'undefined')).toBe(true)
  if (!orange) {
    await expect(page.locator('[data-variant], button[data-page=compare]')).toHaveCount(0)
    await expect(frame.locator('html[data-variant]')).toHaveCount(0)
  }
}

async function size(width, height = 800) {
  const viewport = { width, height: height + (width < 600 ? 84 : 56) }
  if (browser) await page.setViewportSize(viewport)
  else await app.evaluate(({ BrowserWindow }, { width, height }) => {
    const win = BrowserWindow.getAllWindows()[0]
    if (width < 960) win.setMinimumSize(320, 320)
    win.setSize(width, height)
  }, viewport)
  await expect.poll(() => frame.evaluate(() => [innerWidth, innerHeight])).toEqual([width, height])
  await expect(page.locator(orange ? 'button[data-variant=' + variants[0] + ']' : 'button[data-page=web]')).toBeInViewport({ ratio: 1 })
  entry.sizes.push([width, height])
}

async function fault() {
  await page.locator('#fail').click()
  await expect(page.locator('#fail')).toHaveAttribute('aria-pressed', 'true')
}

function step(description) {
  entry.steps.push(description)
  console.log(now(), entry.id, description)
}

async function shot(label) {
  const file = entry.id + '-' + label + '.png'
  // Include the 320 ms sidebar, panel and popover transitions before capturing.
  if (label !== 'error') await page.waitForTimeout(350)
  await page.screenshot({ path: join(directory, file), animations: 'disabled', timeout: 7000 })
  entry.screenshots.push(file)
  if ((orange && label !== 'error') || label.endsWith('-bc') || label === 'wide' || label === 'minimum' || label.startsWith('narrow')) {
    const overflow = await frame.evaluate(() => {
      const regions = ['html', '.ui-gallery', '.ui-comparison', '#site-example', '.app-shell', '.reader-scroll', '.ms-detail', '.personal-overview',
        '.has-ai-panel .conversation-ai-header', '.conversation-popover', '.ant-drawer-body', '.insight-reader']
      return regions.flatMap(selector => Array.from(document.querySelectorAll(selector))
        .filter(node => node.clientWidth && node.scrollWidth > node.clientWidth + 2)
        .map(node => ({ selector, width: node.clientWidth, scroll: node.scrollWidth })))
    })
    const bar = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)
    entry.layout[label] = { overflow, bar }
    expect(overflow, label + ' 横向溢出').toEqual([])
    expect(bar, label + ' 外层横向溢出').toBeLessThanOrEqual(2)
  }
}

const variants = !orange ? ['bc'] : bc ? ['b', 'c', 'bc'] : ['original', 'a', 'b', 'c', 'd']

async function variant(key) {
  const control = page.locator('footer button[data-variant=' + key + ']')
  await control.click()
  await expect(control).toHaveAttribute('aria-pressed', 'true')
  await expect(page.locator('footer button[data-variant][aria-pressed=true]')).toHaveCount(1)
  await expect(frame.locator('html')).toHaveAttribute('data-variant', key)
}

// Compare the painted selection (including its decorative pseudo-elements), not just the theme flag.
async function selections(selectors, verifyState) {
  const measure = () => frame.evaluate(selectors => Object.fromEntries(selectors.map(selector => {
    const node = document.querySelector(selector)
    const paint = [null, '::before', '::after'].map(pseudo => {
      const s = getComputedStyle(node, pseudo)
      return [s.backgroundColor, s.backgroundImage, s.color, s.borderColor, s.boxShadow, s.opacity]
    })
    return [selector, { size: [node.offsetWidth, node.offsetHeight], paint }]
  })), selectors)
  entry.styles = {}
  for (const selector of selectors) await expect(frame.locator(selector)).toBeInViewport()
  for (const key of variants) {
    await variant(key)
    await verifyState()
    await shot('wide-' + key)
    entry.styles[key] = await measure()
  }
  await variant(variants[0])
  await verifyState()
  await shot('restored')
  expect(await measure(), '切回首项还原').toEqual(entry.styles[variants[0]])
  for (const selector of selectors) {
    const readings = Object.values(entry.styles).map(style => style[selector])
    expect(new Set(readings.map(item => item.size.join('x'))).size, selector + ' 尺寸一致').toBe(1)
    expect(new Set(readings.map(item => JSON.stringify(item.paint))).size, selector + ' 各方案选中态').toBe(variants.length)
  }
}

// Check the actual paint as well as the shared token. Cherry buttons have their own data-variant.
async function warmFill(control, kind) {
  const gradient = {
    nav: /linear-gradient\(145deg, rgba\(255, 248, 238, .+rgba\(255, 221, 195,/,
    list: /linear-gradient\(150deg, rgba\(255, 255, 255, .+rgba\(255, 248, 242,/,
    action: /linear-gradient\(170deg, rgb\(201, 75, 25\), rgb\(189, 64, 21\)\)/,
  }
  await expect(control).toHaveCSS('background-image', gradient[kind])
  await expect(control).toHaveCSS('color', kind === 'action' ? 'rgb(255, 255, 255)' : 'rgb(73, 41, 25)')
  const paint = await control.evaluate((node, kind) => {
    const css = getComputedStyle(node)
    return { kind, token: css.getPropertyValue('--whomi-' + kind + '-bg'), background: css.backgroundImage, color: css.color }
  }, kind)
  entry.paint ??= []
  entry.paint.push(paint)
  expect(paint.token).toContain('linear-gradient')
}

async function measureDrawer(top) {
  const wrapper = frame.locator('.ant-drawer-content-wrapper:visible')
  const surface = wrapper.locator('.ant-drawer-section')
  const parts = await wrapper.evaluate(node => [node, node.querySelector('.ant-drawer-section')].map(el => {
    const style = getComputedStyle(el)
    return { radius:style.borderRadius, shadow:style.boxShadow, top:el.getBoundingClientRect().top }
  }))
  for (const part of [wrapper,surface]) {
    await expect(part).toHaveCSS('border-top-left-radius', '24px')
    await expect(part).toHaveCSS('border-bottom-left-radius', '24px')
    await expect(part).toHaveCSS('border-top-right-radius', '0px')
    await expect(part).toHaveCSS('border-bottom-right-radius', '0px')
  }
  expect(parts[0].shadow).not.toContain('inset')
  expect(parts[0].top).toBe(top)
  return parts
}

async function checkDrawer() {
  step('检查配置服务商的遮罩、圆角和保存按钮')
  await expect(frame.locator('html')).toHaveAttribute('data-variant', 'bc')
  await shot('wide')
  await button('配置服务商').click()
  const drawer = frame.getByRole('dialog')
  const field = textField('服务商名称', drawer)
  await expect(field).toHaveValue('智谱开放平台')
  await field.fill('云汀工作室示例')
  entry.drawer = await measureDrawer(36)
  for (const key of variants) {
    await variant(key)
    await expect(field).toHaveValue('云汀工作室示例')
    await expect(button('保存', drawer)).toBeInViewport()
    await shot('drawer-' + key)
  }
  await expect(button('保存', drawer)).toHaveCSS('color', 'rgb(255, 255, 255)')
  if (browser) { await size(1920,948); await shot('desktop') }
  await size(960,640)
  await shot('minimum')
  await button('取消', drawer).click()
  await expect(drawer).toBeHidden()
  await button('配置服务商').click()
  await expect(field).toHaveValue('智谱开放平台')
  await button('取消', drawer).click()
}

async function checkRail() {
  step('收起侧栏、选择许棠，量取图标和头像的中心点')
  await button('收起侧栏').click()
  await expect(button('展开侧栏')).toBeVisible()
  await expect(frame.locator('.sidebar')).toHaveCSS('width','80px')
  const row = frame.locator('.conversation-item[title="许棠"]')
  await row.click()
  await expect(row).toHaveAttribute('aria-current','true')
  await expect(frame.locator('.conversation-ai-panel')).toBeHidden()
  await expect(frame.locator('.conversation-ai-panel')).toHaveAttribute('aria-hidden','true')
  await page.mouse.move(320,300)
  entry.centers = {}
  for (const key of variants) {
    if (bc) await variant(key)
    await shot('collapsed-' + key)
    if (!orange) await warmFill(row, 'list')
    const centers = await frame.locator('.sidebar').evaluate(rail => {
      const middle = node => {
        const r = node.getBoundingClientRect()
        return [r.x+r.width/2, r.y+r.height/2]
      }
      const x = middle(rail)[0]
      return [...rail.querySelectorAll('.control-icon, .conversation-avatar, .brand-symbol')].map(node => {
        const a = middle(node), b = middle(node.closest('button'))
        return { item:node.closest('button').getAttribute('aria-label'), dx:a[0]-x, dy:a[1]-b[1] }
      })
    })
    entry.centers[key] = centers
    expect(centers.length).toBeGreaterThanOrEqual(10)
    for (const point of centers) {
      expect(Math.abs(point.dx),point.item).toBeLessThanOrEqual(.5)
      expect(Math.abs(point.dy),point.item).toBeLessThanOrEqual(.5)
    }
  }
  await row.click({button:'right'})
  await role('menuitem','置顶').click()
  await expect(row).toHaveAttribute('data-pinned','true')
  await expect(row.locator('.list-item-pin')).toBeVisible()
  await size(400)
  await shot('pinned')
  expect(await row.evaluate(el => {
    const icon = el.querySelector('.conversation-avatar').getBoundingClientRect()
    const r = el.getBoundingClientRect()
    return Math.abs((r.left+r.right-icon.left-icon.right)/2)
  })).toBeLessThanOrEqual(.5)
  await size(1280)
  await button('展开侧栏').click()
  await expect(row).toHaveAttribute('aria-current','true')
  await expect(row.locator('.conversation-name')).toBeVisible()
  await button('AI 对话').click()
  await expect(frame.locator('.has-ai-panel .conversation-ai-header')).toBeInViewport()
  await shot('reopened')
}

async function checkSelection() {
  step('白色背景中的当前项、相邻悬停、键盘焦点')
  const selected = button('个人总览')
  const hover = button('会话洞察列表')
  await expect(selected).toHaveAttribute('aria-current','page')
  await expect(frame.locator('.overview-type')).toHaveText('ISFJ')
  for (const key of variants) {
    if (bc) await variant(key)
    await hover.hover()
    await shot('hover-' + key)
    await expect(selected).toHaveAttribute('aria-current','page')
    if (!orange) {
      await warmFill(selected, 'nav')
      await expect(hover).toHaveCSS('background-image', 'none')
      await expect(hover).toHaveCSS('background-color', /rgba\(255, 255, 255, 0\.52/)
    }
  }
  await hover.press('Shift+Tab')
  await selected.focus()
  await expect(selected).toBeFocused()
  await expect(selected).toHaveCSS('outline-style', 'solid')
  await shot('focus')
  if (!bc) return
  await size(960,640)
  await shot('minimum')
  if (browser) await detailSheet()
}

async function detailSheet() {
  const sheet = await browser.newPage({ offline:true, viewport:{ width:784, height:278 } })
  const columns = await Promise.all(variants.map(async (key, i) => {
    const crop = async (name,x,y,w,h) => {
      const data = await readFile(join(directory, 'bc-' + name + '-' + key + '.png'))
      return '<img src="data:image/png;base64,' + data.toString('base64') + '" style="width:' + w +
        'px;height:' + h + 'px;object-position:-' + x + 'px -' + y + 'px">'
    }
    return '<section><b>' + ['B　浅橙色玻璃','C　白色透明玻璃','B+C　暖白玻璃'][i] + '</b>' +
      await crop('overview-hover',0,89,240,116) + '<div>' + await crop('chat-collapsed',0,463,80,56) +
      await crop('compare-drawer',1128,728,152,56) + '</div></section>'
  }))
  await sheet.setContent(`<!doctype html><meta charset="utf-8"><style>
    body{margin:0;background:#faf9fb;color:#302b36;font:15px "Microsoft YaHei UI",sans-serif;display:flex;gap:16px;padding:16px}
    section{text-align:center}b{display:block;line-height:52px}div{margin-top:16px;display:flex;gap:8px}
    img{object-fit:none;border-radius:10px;display:block}
  </style>` + columns.join(''))
  await sheet.screenshot({ path:join(directory, 'details.png') })
  entry.screenshots.push('details.png')
  await sheet.close()
}

async function orangeCompare() {
  step('同屏对照 · 四种角色同时可见且尺寸一致')
  const configure = button('配置服务商')
  await selections(['.sidebar-footer .nav-control[aria-current=page]', '.conversation-item[data-sample-current]',
    '.sp-navigation .ant-tabs-tab-active', '.ms-detail .ant-btn-primary'], () => expect(configure).toBeEnabled())
  await configure.click()
  const dialog = frame.getByRole('dialog')
  await expect(dialog).toBeVisible()
  await button('取消', dialog).focus()
  await page.keyboard.press('Alt+4')
  await expect(frame.locator('html')).toHaveAttribute('data-variant', 'c')
  await expect(button('取消', dialog)).toBeFocused()
  await shot('focus-c')
  await button('取消', dialog).click()
  await expect(dialog).toBeHidden()
  for (const [width, height] of [[960, 640], [400, 800]]) {
    step('同屏对照 ' + width + '×' + height)
    await size(width, height)
    for (const key of variants) {
      await variant(key)
      await expect(frame.locator('.ui-comparison')).toBeVisible()
      await shot(width + '-' + key)
    }
  }
  await size(1280)
  await frame.locator('.conversation-item[title="周屿"]').click()
  await expect(frame.locator('.conversation-item[aria-current=true]')).toHaveAttribute('title', '周屿')
  await button('设置').click()
  await expect(frame.locator('.conversation-item[data-sample-current]')).toHaveAttribute('title', '周屿')
  await navigate('compare')
  await expect(configure).toBeVisible()
}

async function orangeGallery() {
  step('组件库初始画面，五种导航选中态及原版还原')
  await selections(['.ui-nav[aria-current=page]'], () => expect(button('设计基础')).toHaveAttribute('aria-current', 'page'))
  await variant('b')
  const foundation = button('设计基础')
  await foundation.hover()
  await expect(foundation).toHaveCSS('filter', 'brightness(0.97)')
  await page.mouse.down()
  await expect(foundation).toHaveCSS('filter', 'brightness(0.91)')
  await shot('pressed-b')
  await page.mouse.up()
  await frame.getByText('实色', { exact: true }).click()
  await variant('d')
  await expect(foundation).toHaveCSS('background-image', 'none')
  await frame.getByText('玻璃', { exact: true }).click()
  await expect(foundation).not.toHaveCSS('background-image', 'none')
  await size(400)
  await variant('d')
  await button('下一条').press('Enter')
  await expect(frame.locator('.ui-messages')).toContainText('最近修路')
  await shot('narrow-d')
  await size(1280)
}

async function orangeChat() {
  step('选中会话，跨方案保留消息引用和提问草稿')
  const editor = textField('向 AI 提问').and(frame.locator('.composer-tiptap'))
  await expect(editor).toBeInViewport()
  await button('选择消息').click()
  await frame.locator('.message[role=option][data-message-id="103"]').click()
  await button('选择消息').click()
  const draft = '我们在哪里碰头？'
  await editor.fill(draft)
  await selections(['.conversation-item[aria-current=true]'], async () => {
    await expect(editor).toHaveText(draft)
    await expect(button('1 组引用')).toBeVisible()
  })
  await variant('c')
  await size(960, 640)
  await button('1 组引用').click()
  await expect(role('region', '引用预览')).toContainText('最近修路')
  await variant('d')
  await expect(role('region', '引用预览')).toContainText('最近修路')
  await variant('c')
  await shot('minimum-c')
  await page.keyboard.press('Escape')
  await expect(role('region', '引用预览')).toBeHidden()
  await size(1280)
  await button('发送给 AI').click()
  await variant('b')
  await expect(frame.getByRole('log')).toContainText('你想从哪一句开始', { timeout:10000 })
  await shot('reply-b')
}

async function orangeModels() {
  step('模型服务侧栏和分类，逐个切换后还原')
  const provider = button('云汀工作室')
  await expect(provider).toBeInViewport()
  await selections(['.sidebar-footer .nav-control[aria-current=page]', '.sp-navigation .ant-tabs-tab-active'],
    () => expect(button('编辑Cove 3')).toBeVisible())
  step('抽屉编辑草稿跨方案保留，取消后重开恢复原名')
  const drawer = role('dialog', '编辑服务商')
  const field = textField('服务商名称', drawer)
  const edit = async () => {
    await provider.click({ button: 'right' })
    await role('menuitem', '编辑').click()
    await expect(field).toHaveValue('云汀工作室')
  }
  await edit()
  await field.fill('未保存的改动')
  for (const key of variants) {
    await variant(key)
    await expect(field).toHaveValue('未保存的改动')
    await shot('edit-' + key)
  }
  await button('取消', drawer).click()
  await expect(drawer).toBeHidden()
  await edit()
  step('模拟保存失败，切换方案后重试')
  await field.fill('云汀试用')
  await fault()
  await button('保存', drawer).click()
  await expect(frame.getByText('无法保存服务商', { exact: true })).toBeVisible()
  await variant(bc ? 'bc' : 'a')
  await expect(field).toHaveValue('云汀试用')
  await shot(bc ? 'failed-bc' : 'failed-a')
  await button('保存', drawer).click()
  await expect(drawer).toBeHidden()
  await expect(button('云汀试用')).toBeVisible()
  await shot(bc ? 'saved-bc' : 'saved-a')
}

async function orangeWeb() {
  step('网页示例同步方案并保留洞察视图')
  await frame.locator('#read').click()
  for (const key of variants) {
    await variant(key)
    await expect(frame.locator('#insight')).toBeVisible()
  }
  await shot('wide-d')
  await navigate('overview')
  await expect(frame.locator('.overview-type')).toHaveText('ISFJ')
  await expect(frame.locator('html')).toHaveAttribute('data-variant', 'd')
  await variant('c')
  await expect(button('个人总览')).toHaveAttribute('aria-current','page')
  await shot('overview-c')
  if (browser) await comparisonSheet()
}

// Show the same regions from the saved desktop screenshots at their native pixel size.
async function comparisonSheet() {
  const sheet = await browser.newPage({ offline:true, viewport:{ width:1280, height:510 } })
  const labels = ['原版', 'A　柔和品牌橙', 'B　浅橙色玻璃', 'C　白色透明玻璃', 'D　橙色液态玻璃']
  const columns = await Promise.all(variants.map(async (key, i) => {
    const source = async name => 'data:image/png;base64,' +
      (await readFile(join(directory, 'orange-' + name + '-wide-' + key + '.png'))).toString('base64')
    const gallery = await source('gallery')
    const compare = await source('compare')
    const crop = (src, x, y, w = 220, h = 68) =>
      '<div><img src="' + src + '" style="width:' + w + 'px;height:' + h + 'px;object-position:-' + x + 'px -' + y + 'px"></div>'
    return '<section><b>' + labels[i] + '</b>' + crop(gallery,10,99,222) + crop(compare,10,353) +
      crop(compare,10,722) + crop(compare,336,92,222) + crop(compare,1130,165,150,56) + '</section>'
  }))
  await sheet.setContent(`<!doctype html><meta charset="utf-8"><style>
    body{margin:0;background:#faf9fb;color:#302b36;font:15px "Microsoft YaHei UI",sans-serif;display:flex;padding:10px}
    section{width:232px;text-align:center}section:first-child{width:100px;color:#655d6d;font-size:14px}
    b{display:block;line-height:60px;font-size:16px}div{height:86px;display:grid;place-items:center}
    img{object-fit:none;border-radius:12px}
  </style><section><b>Whomi</b><div>组件目录</div><div>会话列表</div><div>侧栏导航</div><div>设置分类</div><div>主操作</div></section>` + columns.join(''))
  await sheet.screenshot({ path:join(directory, 'comparison.png') })
  entry.screenshots.push('comparison.png')
  await sheet.close()
}

async function gallery() {
  await expect(page.locator('#fail')).toBeHidden()
  await shot('wide')
  const current = button('设计基础')
  await warmFill(current, 'nav')
  step('切换消息、选中引用，检查实色与玻璃材质')
  await button('下一条').press('Enter')
  await expect(frame.locator('.ui-gallery')).toContainText('四点半吧。最近修路，怕赶不上你们那班船。')
  await button('引用').press('Enter')
  await expect(button('已引用')).toHaveAttribute('aria-pressed', 'true')
  const toolbar = frame.locator('.ui-reader-tools')
  const material = await toolbar.evaluate(el => getComputedStyle(el).backdropFilter)
  await frame.getByText('实色', { exact: true }).click()
  await expect(frame.locator('html')).toHaveAttribute('data-whomi-material', 'solid')
  await expect(toolbar).toHaveCSS('backdrop-filter', 'none')
  await expect(current).toHaveCSS('background-image', 'none')
  await expect(current).toHaveCSS('background-color', 'rgb(183, 57, 12)')
  await expect(current).toHaveCSS('color', 'rgb(255, 255, 255)')
  await shot('solid')
  await frame.getByText('玻璃', { exact: true }).click()
  await expect(frame.locator('html')).not.toHaveAttribute('data-whomi-material', 'solid')
  await expect(toolbar).toHaveCSS('backdrop-filter', material)
  await warmFill(current, 'nav')
  step('工具栏悬停和保存完成后的禁用状态')
  await button('按钮与工具栏').click()
  const save = button('保存示例')
  await save.hover()
  await shot('hover')
  await save.click()
  await expect(button('已保存')).toBeDisabled()
  step('输入筛选，清空后恢复完整列表，同步取消和完成')
  await button('输入与选择').click()
  const search = role('searchbox', '搜索会话')
  const matches = frame.locator('.ui-results')
  await expect(matches).toContainText('林夏')
  await search.fill('周')
  await expect(matches).toContainText('周屿')
  await expect(matches).not.toContainText('林夏')
  await shot('filter')
  await search.fill('')
  await expect(matches).toContainText('林夏')
  await button('导航与反馈').click()
  await button('开始同步').click()
  await button('取消同步').click()
  await button('开始同步').click()
  await expect(frame.locator('.ui-gallery')).toContainText('同步完成')
  await shot('synced')
  step('编辑抽屉取消后重开，原值不变')
  await button('菜单与浮层').click()
  const drawer = role('dialog', '编辑服务商')
  const field = textField('服务商名称', drawer)
  const edit = button('编辑服务商')
  await edit.click()
  await expect(field).toHaveValue('云汀工作室')
  await field.fill('未保存的改动')
  await shot('edit')
  entry.providerDrawer = await measureDrawer(0)
  await warmFill(button('保存', drawer), 'action')
  await button('取消', drawer).click()
  await expect(drawer).toBeHidden()
  step('窄窗保存失败保留输入，重试成功')
  await size(960, 640)
  const fail = role('switch', '模拟保存失败')
  await fail.click()
  await expect(fail).toBeChecked()
  await edit.click()
  await expect(field).toHaveValue('云汀工作室')
  await field.fill('云汀试用')
  await button('保存', drawer).click()
  await expect(button('重试保存')).toBeVisible()
  await expect(field).toHaveValue('云汀试用')
  await shot('minimum')
  await button('重试保存').click()
  await expect(drawer).toBeHidden()
  await edit.click()
  await expect(field).toHaveValue('云汀试用')
  await button('取消', drawer).click()
  await expect(drawer).toBeHidden()
  step('下拉菜单打开确认窗，Escape 取消重置')
  await button('更多操作').click()
  await role('menuitem', '重置名称').click()
  const reset = role('dialog', '重置名称')
  await expect(reset).toBeVisible()
  await shot('narrow-confirm')
  await page.keyboard.press('Escape')
  await expect(reset).toBeHidden()
  await expect(frame.locator('.ui-gallery')).toContainText('云汀试用')
  step('组合示例预览并移除引用，保留提问后发送')
  await button('组合示例').click()
  const prompt = textField('向 AI 提问')
  await prompt.fill('我们在哪里碰头？')
  await button('1 组引用').click()
  await shot('narrow-references')
  await button('移除引用').click()
  await expect(button('1 组引用')).toBeHidden()
  await expect(prompt).toHaveValue('我们在哪里碰头？')
  await button('发送给 AI').click()
  await expect(frame.locator('.ui-gallery')).toContainText('已发送')
  await expect(prompt).toHaveValue('')
  await shot('narrow-sent')
  step('400 像素窗口切换横向目录，键盘操作阅读工具栏')
  await size(400)
  await button('设计基础').click()
  await expect(button('设计基础')).toHaveAttribute('aria-current', 'page')
  await button('下一条').press('Enter')
  await expect(frame.locator('.ui-messages')).toContainText('最近修路')
  await shot('narrow')
  await button('组合示例').click()
  await expect(button('组合示例')).toBeInViewport()
  await button('新建对话').press('Enter')
  await expect(prompt).toHaveValue('')
  await expect(button('发送给 AI')).toBeDisabled()
  await shot('narrow-compose')
}

async function web() {
  await expect(page.locator('#fail')).toBeHidden()
  const original = frame.locator('#original')
  const insight = frame.locator('#insight')
  const read = frame.locator('#read')
  const back = frame.locator('[data-view=original]')
  await expect(original).toBeVisible()
  await expect(insight).toBeHidden()
  await shot('wide')
  await warmFill(read, 'action')
  await warmFill(back, 'nav')
  step('官网示例阅读洞察，键盘回到原文')
  await read.click()
  await expect(insight).toBeVisible()
  await expect(original).toBeHidden()
  await shot('insight')
  await warmFill(frame.locator('[data-view=insight]'), 'nav')
  await back.press('Enter')
  await expect(original).toBeVisible()
  await expect(insight).toBeHidden()
  step('最小窗口与窄窗来回切换原文、洞察')
  await size(960, 640)
  await shot('minimum')
  await size(400)
  await frame.locator('[data-view=insight]').click()
  await expect(insight).toBeVisible()
  await expect(original).toBeHidden()
  await shot('narrow')
  await back.click()
  await expect(original).toBeVisible()
  await expect(insight).toBeHidden()
  await shot('narrow-original')
  if (!browser) return
  step('离开体验外壳，验证网页单文件和直接引用主题的静态站点')
  const standalone = await browser.newPage({ offline: true, viewport: { width: 1280, height: 800 } })
  standalone.on('pageerror', error => errors.push(error.message))
  standalone.on('request', request => {
    if (/^https?:/i.test(request.url())) requests.push(request.url())
  })
  for (const file of ['Website.html', 'web-kit/index.html']) {
    await standalone.goto(pathToFileURL(join(directory, file)).href)
    expect(await standalone.locator('script[src], iframe').count()).toBe(0)
    expect(await standalone.evaluate(() => Array.from(document.images).every(image => image.naturalWidth > 0))).toBe(true)
    await expect(standalone.locator('.w-toolbar')).toHaveCSS('border-radius', '28px')
    await expect(standalone.locator('html[data-variant], button[data-variant]')).toHaveCount(0)
    await warmFill(standalone.locator('#read'), 'action')
    await warmFill(standalone.locator('.w-toolbar .w-nav-item[aria-pressed=true]'), 'nav')
    await standalone.locator('#read').click()
    await expect(standalone.locator('#insight')).toBeVisible()
    await standalone.locator('[data-view=original]').click()
    await expect(standalone.locator('#original')).toBeVisible()
  }
  await standalone.screenshot({ path: join(directory, 'web-standalone.png') })
  entry.screenshots.push('web-standalone.png')
  step('模拟浏览器缺少背景模糊，检查实色导航与主按钮')
  const theme = await readFile(join(directory, 'web-kit/theme.css'), 'utf8')
  await standalone.addStyleTag({ content: theme.replace('@supports not (backdrop-filter: blur(1px))', '@media all') })
  await expect(standalone.locator('.w-toolbar')).toHaveCSS('backdrop-filter', 'none')
  for (const selector of ['.w-nav-item[aria-pressed=true]', '#read']) {
    await expect(standalone.locator(selector)).toHaveCSS('background-color', 'rgb(183, 57, 12)')
    await expect(standalone.locator(selector)).toHaveCSS('color', 'rgb(255, 255, 255)')
  }
  await standalone.close()
}

async function chat() {
  const editor = textField('向 AI 提问').and(frame.locator('.composer-tiptap'))
  const draft = '这次见面，我们是怎么定下来的？'
  const following = '那江边的灯呢？'
  const preview = role('region', '引用预览')
  const log = frame.getByRole('log')
  const send = button('发送给 AI')
  const stop = button('停止回答')
  await expect(log).toContainText('一起计划周六')
  await expect(editor).toBeInViewport()
  await expect(button('会话洞察')).toBeInViewport()
  await shot('wide')
  step('方向键在编辑区移动光标，不切换页面')
  await editor.click()
  await page.keyboard.type('abc')
  await page.keyboard.press('ArrowLeft')
  await page.keyboard.type('x')
  await expect(editor).toHaveText('abxc')
  await editor.fill('')
  step('模型菜单和消息多选')
  const model = role('combobox', '对话模型')
  await model.click()
  await role('option', 'Cove 3 Mini').click()
  await expect(model).toContainText('Cove 3 Mini')
  await button('选择消息').click()
  for (const id of [101, 102, 104]) await frame.locator('.message[role=option][data-message-id="' + id + '"]').click()
  await expect(frame.locator('.reader-scroll .message-selected')).toHaveCount(3)
  await button('选择消息').click()
  await editor.fill(draft)
  step('切到网页示例后返回，保留草稿和引用，移除第二组')
  await navigate('web')
  await navigate('chat')
  await expect(editor).toHaveText(draft)
  await expect(button('2 组引用')).toBeVisible()
  await button('2 组引用').click()
  await expect(preview).toContainText('共 2 条消息')
  await expect(preview).toContainText('共 1 条消息')
  await shot('references')
  await button('移除第 2 组引用').click()
  await expect(button('1 组引用')).toBeVisible()
  await expect(editor).toHaveText(draft)
  await page.keyboard.press('Escape')
  await expect(preview).toBeHidden()
  step('发送失败，重试原问题，保留下一条草稿')
  await fault()
  await send.click()
  const retry = button('重试回答')
  await expect(retry).toBeVisible()
  await expect(log).toContainText(draft)
  await expect(editor).toHaveText('')
  await expect(button('1 组引用')).toBeHidden()
  await editor.fill(following)
  await shot('failed')
  await retry.click()
  await expect(log).toContainText('你想从哪一句开始', { timeout: 10000 })
  await expect(stop).toBeHidden()
  await expect(retry).toBeHidden()
  await expect(editor).toHaveText(following)
  await shot('reply')
  step('停止回答')
  await send.click()
  await stop.click()
  await expect(log).toContainText('已停止回答')
  step('最小窗口的对话列表，窄窗原文和引用')
  await size(960, 640)
  await button('显示对话列表').click()
  await expect(role('navigation', 'AI 对话列表')).toBeInViewport()
  await shot('minimum')
  await button('收起对话列表').click()
  await size(400)
  await button('关闭 AI 对话').click()
  await button('选择消息').click()
  await frame.locator('.message[role=option][data-message-id="103"]').click()
  await shot('narrow-selection')
  await button('AI 对话').click()
  await button('1 组引用').click()
  await expect(preview).toContainText('最近修路')
  await shot('narrow')
  await button('移除第 1 组引用').click()
  await expect(preview).toBeHidden()
  await expect(page.locator('#fail')).toHaveAttribute('aria-pressed', 'false')
  await size(1280)
  await page.reload()
  await navigate('chat')
  await expect(frame.getByRole('log')).toContainText('一起计划周六')
  await checkRail()
}

async function models() {
  const name = '云汀工作室'
  const provider = button(name)
  const drawer = role('dialog', '编辑服务商')
  const field = textField('服务商名称', drawer)
  const openEditor = async (captureMenu = false) => {
    await provider.click({ button: 'right' })
    const edit = role('menuitem', '编辑')
    if (captureMenu) {
      await edit.hover()
      await shot('provider-menu')
    }
    await edit.click()
    await expect(field).toHaveValue(name)
  }
  await expect(provider).toBeInViewport()
  await expect(button('编辑Cove 3')).toBeVisible()
  await shot('wide')
  await warmFill(button('设置'), 'nav')
  await warmFill(frame.locator('.sp-navigation .ant-tabs-tab-active'), 'nav')
  step('切换服务商，编辑后取消')
  await button('南岸笔记').click()
  await expect(button('编辑Reed Pro')).toBeVisible()
  await provider.click()
  await openEditor(true)
  await field.fill('未保存的改动')
  await expect(field).toHaveValue('未保存的改动')
  await shot('edit-bc')
  entry.providerDrawer = await measureDrawer(36)
  await warmFill(button('保存', drawer), 'action')
  await button('取消', drawer).click()
  await expect(drawer).toBeHidden()
  await openEditor()
  step('保存失败后核对内容并重试')
  await field.fill('云汀试用')
  await shot('edit')
  await fault()
  await button('保存', drawer).click()
  await expect(frame.getByText('无法保存服务商', { exact: true })).toBeVisible()
  await expect(field).toHaveValue('云汀试用')
  await shot('failed')
  await button('保存', drawer).click()
  await expect(drawer).toBeHidden()
  await expect(button('云汀试用')).toBeVisible()
  step('模型检测、编辑与失焦保存')
  await button('检测Cove 3').click()
  await expect(frame.getByText('连接成功', { exact: true })).toBeVisible()
  const trigger = button('编辑Cove 3')
  await trigger.click()
  const model = role('dialog', '编辑模型')
  await textField('显示名称', model).fill('Cove 夜景')
  await textField('显示名称', model).press('Tab')
  await expect(textField('分组', model)).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(model).toBeHidden()
  await expect(button('编辑Cove 夜景')).toBeFocused()
  await expect(button('编辑Cove 夜景')).toBeVisible()
  step('最小窗口的模型列表和窄窗手动添加取消')
  await size(960, 640)
  await button('同步模型').click()
  const catalog = role('dialog', '云汀试用 模型')
  await role('checkbox', '选择Cove 4', catalog).check()
  await expect(button('添加 1 项', catalog)).toBeEnabled()
  await shot('minimum')
  await button('取消', catalog).click()
  await expect(catalog).toBeHidden()
  await expect(button('编辑Cove 4')).toHaveCount(0)
  await size(400)
  if (await button('返回服务商').isVisible()) await button('返回服务商').click()
  await button('云汀试用').click()
  await expect(button('返回服务商')).toBeVisible()
  await shot('narrow')
  await button('手动添加').click()
  const manual = role('dialog', '手动添加模型')
  await textField('模型标识', manual).fill('test-model')
  await shot('narrow-add')
  // Portal content must inherit the UI library's metrics outside the main tree.
  const toggle = role('switch', '启用模型', manual)
  const submit = button('添加模型', manual)
  const dimensions = await toggle.boundingBox()
  entry.drawer = { switchWidth: dimensions.width, switchHeight: dimensions.height, submitHeight: (await submit.boundingBox()).height }
  expect(entry.drawer.switchWidth).toBeGreaterThanOrEqual(20)
  expect(entry.drawer.switchHeight).toBeGreaterThanOrEqual(14)
  expect(entry.drawer.submitHeight).toBeGreaterThanOrEqual(24)
  await expect(toggle).toBeChecked()
  await toggle.click()
  await expect(toggle).not.toBeChecked()
  await button('取消', manual).click()
  await expect(manual).toBeHidden()
  await expect(button('编辑test-model')).toHaveCount(0)
  step('从预置目录配置服务商，检查边角、保存按钮和取消后恢复')
  await size(1280)
  await frame.locator('.ms-provider').filter({ hasText: '智谱开放平台' }).click()
  await button('配置服务商').click()
  const preset = frame.getByRole('dialog')
  const title = textField('服务商名称', preset)
  await expect(title).toHaveValue('智谱开放平台')
  await shot('configure')
  entry.presetDrawer = await measureDrawer(36)
  await warmFill(button('保存', preset), 'action')
  if (browser) {
    await size(1920, 948)
    await shot('configure-desktop')
    await expect(button('保存', preset)).toBeInViewport()
  }
  await title.fill('未保存的改动')
  await button('取消', preset).click()
  await expect(preset).toBeHidden()
  await button('配置服务商').click()
  await expect(title).toHaveValue('智谱开放平台')
  await button('取消', preset).click()
  await expect(preset).toBeHidden()
}

async function overview() {
  const type = frame.locator('.overview-type')
  const relation = frame.locator('.overview-memory-link').filter({ hasText: '林夏' })
  await expect(type).toHaveText('ISFJ')
  await expect(frame.locator('.overview-preference-row')).toHaveCount(4)
  await expect(frame.locator('.overview-memory-link')).toHaveCount(3)
  await shot('wide')
  await checkSelection()
  step('关系详情、引用原文与返回')
  await relation.click()
  await expect(role('heading', '给迟到的人留一盏灯')).toBeVisible()
  await button('等人到齐再出发').click()
  await expect(role('region', '引用聊天记录')).toContainText('周六还去江边拍日落')
  await button('下一条').click()
  await expect(frame.locator('.insight-source-navigation-controls')).toContainText('2 / 4')
  await shot('citation')
  await button('关闭原文').click()
  await button('返回').click()
  await expect(type).toHaveText('ISFJ')
  step('Spark 查看原文，定位后回总览')
  await frame.locator('.overview-source-row').filter({ hasText: '许棠' }).click()
  await expect(frame.locator('.reader-scroll .message-source')).toHaveCount(4)
  await button('返回个人总览').click()
  step('反馈失败后重试')
  await button('赞同').click()
  const comment = textField('我的补充')
  await comment.fill('我会先问她想不想试一次。')
  await expect(comment).toHaveValue('我会先问她想不想试一次。')
  await fault()
  await button('提交反馈').click()
  await expect(button('重试上次提交')).toBeVisible()
  await shot('failed')
  await button('重试上次提交').click()
  await expect(frame.locator('.overview-feedback-state')).toContainText('模拟完成')
  await shot('feedback')
  step('最小窗口和窄窗查看来源报告')
  await size(960, 640)
  await frame.locator('.overview-header').scrollIntoViewIfNeeded()
  await shot('minimum')
  await size(400)
  await expect(type).toBeInViewport()
  await shot('narrow')
  await frame.locator('.overview-insight-sources').getByText(/第一次一起策展/).click()
  await expect(role('heading', '第一次一起策展')).toBeVisible()
  await shot('narrow-report')
  await button('返回').click()
  await expect(type).toHaveText('ISFJ')
}

try {
  if (host === 'electron') {
    app = await electron.launch({ args: [resolve('src/dev/whomi-ui/desktop.cjs')], env: { ...process.env } })
    page = await app.firstWindow()
    const persistent = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.session.isPersistent())
    expect(persistent, 'Electron 使用临时会话').toBe(false)
  } else {
    browser = await chromium.launch({ channel: 'msedge', chromiumSandbox: true, headless: true, args: ['--crash-dumps-dir=' + directory] })
    page = await browser.newPage({ offline: true, serviceWorkers: 'block', viewport: { width: 1280, height: 856 } })
  }
  page.setDefaultTimeout(6000)
  page.setDefaultNavigationTimeout(15000)
  page.on('console', message => console.log('console', message.type(), message.text()))
  page.on('pageerror', error => { errors.push(error.stack || error.message); console.error(error) })
  page.on('request', request => {
    if (/^https?:/i.test(request.url())) requests.push(request.url())
  })
  page.on('websocket', socket => requests.push(socket.url()))
  if (browser) await page.goto(pathToFileURL(join(directory, 'Whomi.html')).href)
  else await page.locator('button[data-page=gallery]').waitFor()
  expect(await page.evaluate(() => [typeof window.require, typeof window.process])).toEqual(['undefined', 'undefined'])
  for (const name of filter && !orange ? [filter] : Object.keys(tests)) {
    entry = { id: (orange ? filter + '-' : 'C-') + name, start: now(), sizes: [], steps: [], screenshots: [], layout: {} }
    results.push(entry)
    try {
      step('加载合成资料')
      frame = null
      if (results.length > 1 || !browser) await page.reload()
      await navigate(name)
      await size(1280)
      await tests[name]()
      if (['chat', 'models', 'overview'].includes(name)) await expect(page.locator('#fail')).toHaveAttribute('aria-pressed', 'false')
      entry.status = 'passed'
    } catch (error) {
      entry.status = 'failed'
      entry.error = error.stack || error.message
      console.error(entry.id, error)
      await shot('error').catch(console.error)
      await (frame ?? page).locator('body').ariaSnapshot({ timeout: 2500 })
        .then(body => writeFile(join(directory, entry.id + '-context.yml'), body)).catch(console.error)
    }
    entry.end = now()
    console.log(entry.id, entry.status, entry.end)
    await report()
  }
  expect(requests, '原型应完全离线').toEqual([])
} catch (error) {
  errors.push(error.stack || error.message)
  console.error(error)
  await page?.screenshot({ path: join(directory, 'failure.png'), timeout: 7000 }).catch(console.error)
} finally {
  await report()
  await app?.close()
  await browser?.close()
}
if (errors.length || requests.length || results.some(item => item.status !== 'passed')) process.exitCode = 1
