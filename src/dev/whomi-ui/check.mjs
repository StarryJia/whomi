// Run through the Windows evidence wrapper with [electron|edge] [gallery|web].
import { _electron as electron, chromium, expect } from '@playwright/test'
import { join, resolve } from 'node:path'
import { readFile, writeFile } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'

const directory = process.env.WHOMI_LAB_OUTPUT
const [host = 'electron', filter] = process.argv.slice(2)
const tests = { gallery, web }
if (!directory || !['electron', 'edge'].includes(host) || filter && !Object.hasOwn(tests, filter)) {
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
  await expect(page.locator('button[data-page=' + name + ']')).toHaveAttribute('aria-pressed', 'true')
  const visible = page.locator('iframe:visible')
  await expect(visible).toHaveCount(1)
  await expect(visible).toHaveAttribute('id', name)
  await expect(visible).toHaveAttribute('sandbox', /\ballow-scripts\b/)
  await expect(visible).not.toHaveAttribute('sandbox', /\ballow-same-origin\b/)
  frame = await (await visible.elementHandle()).contentFrame()
  const roots = { gallery: '.ui-gallery', web: '#site-example' }
  await expect(frame.locator(roots[name])).toBeVisible({ timeout: 10000 })
  expect(await frame.evaluate(() => typeof window.require === 'undefined' && typeof window.process === 'undefined')).toBe(true)
  await expect(page.locator('button[data-page]')).toHaveCount(2)
}

async function size(width, height = 800) {
  const viewport = { width, height: height + 56 }
  if (browser) await page.setViewportSize(viewport)
  else await app.evaluate(({ BrowserWindow }, { width, height }) => {
    const win = BrowserWindow.getAllWindows()[0]
    if (width < 960) win.setMinimumSize(320, 320)
    win.setSize(width, height)
  }, viewport)
  await expect.poll(() => frame.evaluate(() => [innerWidth, innerHeight])).toEqual([width, height])
  await expect(page.locator('button[data-page=web]')).toBeInViewport({ ratio: 1 })
  entry.sizes.push([width, height])
}

function step(description) {
  entry.steps.push(description)
  console.log(now(), entry.id, description)
}

async function shot(label) {
  const file = entry.id + '-' + label + '.png'
  // Include the 320 ms panel and popover transitions before capturing.
  if (label !== 'error') await page.waitForTimeout(350)
  await page.screenshot({ path: join(directory, file), animations: 'disabled', timeout: 7000 })
  entry.screenshots.push(file)
  if (label === 'wide' || label === 'minimum' || label.startsWith('narrow')) {
    const overflow = await frame.evaluate(() => {
      const regions = ['html', '.ui-gallery', '#site-example', '.ant-drawer-body']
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

async function warmFill(control, kind) {
  const gradient = {
    nav: /linear-gradient\(145deg, rgba\(255, 248, 238, .+rgba\(255, 221, 195,/,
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

async function gallery() {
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
  step('切换网页示例后，回到组件库保留保存状态')
  await navigate('web')
  await navigate('gallery')
  await expect(button('已保存')).toBeDisabled()
  step('输入筛选，清空后恢复完整列表')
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
  step('同步中取消，恢复开始按钮和空状态')
  await button('导航与反馈').click()
  const status = frame.getByRole('status')
  // 同一按钮在 1.35 秒后变为「重新同步」。固定示例计时，避免定位期间任务已结束。
  await page.clock.pauseAt(Date.now() + 60_000)
  try {
    await button('开始同步').press('Enter')
    await expect(status).toHaveText('正在同步')
    await button('取消同步').press('Enter')
    await expect(status).toBeEmpty()
    await expect(button('开始同步')).toBeEnabled()
  } finally {
    await page.clock.resume()
  }
  step('再次开始同步，等待自然完成')
  await button('开始同步').click()
  await expect(status).toHaveText('同步完成')
  await expect(button('重新同步')).toBeEnabled()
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

try {
  if (host === 'electron') {
    app = await electron.launch({ chromiumSandbox: true, args: [resolve('src/dev/whomi-ui/desktop.cjs')], env: { ...process.env } })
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
    if (!filter || filter === 'gallery') await page.clock.install()
  if (browser) await page.goto(pathToFileURL(join(directory, 'Whomi.html')).href)
  else await page.locator('button[data-page=gallery]').waitFor()
  expect(await page.evaluate(() => [typeof window.require, typeof window.process])).toEqual(['undefined', 'undefined'])
  for (const name of filter ? [filter] : Object.keys(tests)) {
    entry = { id: name, start: now(), sizes: [], steps: [], screenshots: [], layout: {} }
    results.push(entry)
    try {
      step('加载离线示例')
      frame = null
      if (results.length > 1 || !browser) await page.reload()
      await navigate(name)
      await size(1280)
      await tests[name]()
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
  expect(requests, '组件库与网页示例应完全离线').toEqual([])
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
