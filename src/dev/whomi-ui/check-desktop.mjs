// Run via run.mjs so launch diagnostics and the exact preview travel with each report.
import { chromium, _electron as electron, expect } from '@playwright/test'
import { writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { checkInsights } from './check-journey.mjs'
import { checkSettings } from './check-settings.mjs'

const [host, ...only] = process.argv.slice(2)
const dir = process.env.WHOMI_LAB_OUTPUT
const results = []
const errors = []
let app, browser, page, current
const button = name => page.getByRole('button', { name, exact: true })
const fault = () => page.keyboard.press('Alt+Shift+f')
const save = () => writeFile(join(dir, 'report.json'), JSON.stringify({ results, errors }, null, 2))

async function size([width, height]) {
  if (app) await app.evaluate(({ BrowserWindow }, dims) => BrowserWindow.getAllWindows()[0].setSize(...dims), [width, height])
  else await page.setViewportSize({ width, height })
  await expect.poll(() => page.evaluate(() => [innerWidth, innerHeight])).toEqual([width, height])
}
async function shot(id, dimensions) {
  if (dimensions) await size(dimensions)
  await page.waitForTimeout(320)
  await page.screenshot({ path: join(dir, id + '.png'), animations: 'disabled' })
  current.screenshots.push(id)
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
}

async function home() {
  await shot('cover')
  await button('进入个人总览').hover()
  await shot('cover-peek')
  await button('进入个人总览').click()
  await expect(page.locator('.overview-type')).toHaveText('ISFJ')
  await shot('overview')
  const relation = page.locator('.overview-memory-link').filter({ hasText:'林夏' })
  await relation.click()
  await expect(page.getByRole('heading', { name:'给迟到的人留一盏灯' })).toBeVisible()
  await button('返回').click()
  await expect(page.locator('.overview-type')).toHaveText('ISFJ')
  await expect(relation).toBeFocused()
  const source = page.locator('.overview-source-row').filter({ hasText: '许棠' })
  await source.scrollIntoViewIfNeeded()
  const sourceY = (await source.boundingBox()).y
  await source.click()
  await expect(page.locator('.reader-scroll .message-source')).toHaveCount(4)
  await button('返回个人总览').click()
  await expect(source).toBeFocused()
  await expect.poll(async () => Math.abs((await source.boundingBox()).y - sourceY)).toBeLessThan(2)
  await button('赞同').click()
  await page.getByRole('textbox', { name:'我的补充' }).fill('先听她讲一遍。')
  await expect(button('赞同')).toHaveCSS('color', 'rgb(73, 41, 25)')
  await expect(button('提交反馈')).toHaveCSS('color', 'rgb(255, 255, 255)')
  await fault()
  await button('提交反馈').click()
  await button('重试上次提交').click()
  await expect(page.locator('.overview-feedback-state')).toContainText('模拟完成')
  await shot('overview-spark')
  await button('问一问').click()
  await expect(button('先听她讲')).toBeEnabled()
  await shot('question')
  await fault()
  await button('先听她讲').click()
  await expect(button('重试提交')).toBeVisible()
  await button('陪她一会儿').hover()
  await expect(button('先听她讲')).toHaveAttribute('aria-current', 'true')
  await expect(button('陪她一会儿')).not.toHaveCSS('color', 'rgb(73, 41, 25)')
  await shot('question-error', [960, 640])
  await button('重试提交').click()
  await button('撤回回答').click()
  await expect(button('先听她讲')).toBeEnabled()
}
async function chat() {
  await button('林夏').click()
  await button('AI 对话').click()
  const editor = page.getByRole('textbox', { name:'向 AI 提问' }).and(page.locator('.composer-tiptap'))
  await expect(page.getByRole('log')).toContainText('一起计划周六')
  await expect(button('AI 对话')).toHaveCSS('color', 'rgb(73, 41, 25)')
  await shot('chat')
  const composer = page.locator('[data-composer-inputbar]')
  const composerY = (await composer.boundingBox()).y
  await button('显示对话列表').click()
  await expect(page.getByRole('navigation', { name:'AI 对话列表' })).toBeVisible()
  await shot('chat-threads')
  expect((await composer.boundingBox()).y).toBeCloseTo(composerY, 0)
  await button('收起对话列表').click()
  await expect.poll(async () => (await composer.boundingBox()).y).toBeCloseTo(composerY, 0)
  await button('选择消息').click()
  for (const id of [101,102,104]) await page.locator('.message[role=option][data-message-id="' + id + '"]').click()
  await button('选择消息').click()
  const draft = '这次见面是怎么定下来的？'
  await editor.fill(draft)
  await button('2 组引用').click()
  await expect(page.getByRole('region',{name:'引用预览'})).toContainText('共 2 条消息')
  await shot('references')
  await button('移除第 2 组引用').click()
  await page.keyboard.press('Escape')
  await expect(button('1 组引用')).toBeVisible()
  await expect(editor).toHaveText(draft)
  await fault()
  await button('发送给 AI').click()
  await expect(button('重试回答')).toBeVisible()
  await editor.fill('那江边的灯呢？')
  await button('收起侧栏').click()
  await shot('chat-error', [960,640])
  await button('重试回答').click()
  await expect(page.getByRole('log')).toContainText('你想从哪一句开始', {timeout:10000})
  await expect(editor).toHaveText('那江边的灯呢？')
  await shot('chat-recovered')
}
async function importing() {
  await button('导入会话').click()
  await expect(button('选择文件')).toBeVisible()
  await shot('import')
  const sample = page.getByRole('checkbox', { name:/沈遥/ })
  await button('选择文件').click()
  await sample.check()
  await shot('import-choices', [960,640])
  await button('取消导入').click()
  await button('选择文件夹').click()
  await expect(sample).not.toBeChecked()
  await sample.check()
  await button('导入所选会话').click()
  await expect(page.getByText('导入完成', {exact:true})).toBeVisible()
  await shot('import-result')
  if (await button('查看导入结果').isVisible()) await button('查看导入结果').click()
  await button('打开会话').click()
  const dialog = page.getByRole('dialog', {name:'选择本人'})
  await expect(dialog).toBeVisible()
  await shot('identity')
  await button('取消').click()
  await button('选择本人').click()
  await dialog.getByRole('radio', {name:'我', exact:true}).check()
  await fault()
  await button('设为本人').click()
  await expect(page.getByText('无法保存本人设置', {exact:true})).toBeVisible()
  await expect(dialog.getByRole('radio', {name:'我', exact:true})).toBeChecked()
  await shot('identity-error')
  await button('设为本人').click()
  await expect(dialog).toBeHidden()
  await shot('imported-chat')
  await page.reload()
  await button('导入会话').click()
  await button('选择文件').click()
  await sample.check()
  await page.getByRole('checkbox', { name:/陈思/ }).check()
  await button('导入所选会话').click()
  await button('查看导入结果').click()
  await button('打开会话').last().click()
  await dialog.getByRole('button', {name:'取消'}).click()
  await button('展开会话列表').click()
  await expect(page.locator('.conversation-item[aria-current=true]')).toBeInViewport({ ratio:1 })
  await button('返回导入结果').click()
  await expect(button('查看导入结果')).toBeFocused()
}

try {
  if (host === 'electron') {
    app = await electron.launch({args:[resolve('src/dev/style-lab/desktop.cjs'), '--whomi-desktop-preview'], chromiumSandbox:true})
    page = await app.firstWindow()
  } else {
    browser = await chromium.launch({channel:'msedge', chromiumSandbox:true, args:['--crash-dumps-dir=' + dir]})
    page = await browser.newPage({ offline:true })
  }
  page.setDefaultTimeout(6000)
  page.on('pageerror', error => errors.push(error.message))
  page.on('request', request => { if (/^(http|ws)s?:/.test(request.url())) errors.push(request.url()) })
  if (browser) await page.goto(pathToFileURL(join(dir,'Whomi.html')).href)
  for (const [name, check] of Object.entries({home, importing, chat, insights:checkInsights, settings:checkSettings})) {
    if (only.length && !only.includes(name)) continue
    current = {name, screenshots:[], status:'running'}
    results.push(current)
    try {
      await size([1280,800])
      if (results.length > 1) {
        await page.emulateMedia({reducedMotion:'reduce'})
        await page.reload()
      }
      await expect(page.locator('.startup-intro')).toHaveCount(0, {timeout:10000})
      await expect(button('进入个人总览')).toBeVisible()
      if (await button('展开侧栏').isVisible()) await button('展开侧栏').click()
      if (name !== 'home' && await button('展开会话列表').isVisible()) await button('展开会话列表').click()
      await check(page, shot)
      current.status = 'passed'
    } catch (error) {
      current.status = 'failed'
      current.error = error.stack
      console.error(error)
      if (!page.isClosed()) {
        await page.screenshot({path:join(dir, name + '-failure.png')})
        await writeFile(join(dir, name + '-context.txt'), await page.locator('body').ariaSnapshot())
      }
      process.exitCode = 1
    }
    console.log(name, current.status, current.screenshots)
    await save()
  }
  expect(results.length).toBeGreaterThan(0)
  expect(errors).toEqual([])
} catch (error) {
  errors.push(error.stack)
  throw error
} finally {
  await save()
  await app?.close()
  await browser?.close()
}
