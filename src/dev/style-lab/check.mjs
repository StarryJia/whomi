// Run via the Windows evidence wrapper, e.g. check.mjs DE models.
import { _electron as electron, expect } from '@playwright/test'
import { join, resolve } from 'node:path'
import { writeFile } from 'node:fs/promises'

const directory = process.env.WHOMI_LAB_OUTPUT
const [variants = 'ABCDE', filter] = process.argv.slice(2)
const tests = { chat, models, overview }
if (!directory || !/^[A-E]+$/.test(variants) || filter && !Object.hasOwn(tests, filter)) throw Error('需要独立证据目录，可选参数为 ABCDE 及 chat、models 或 overview。')
const results = []
const errors = []
let app, page, frame, entry
const role = (role, name, scope = frame) => scope.getByRole(role, { name, exact: true })
const button = (name, scope) => role('button', name, scope)
const textField = (name, scope) => role('textbox', name, scope)
const next = key => 'BCDEA'['ABCDE'.indexOf(key)]
const now = () => new Date().toISOString()
const report = () => writeFile(join(directory, 'report.json'), JSON.stringify({ results, errors }, null, 2))

async function size(width, height = 800) {
  await app.evaluate(({ BrowserWindow }, [w, h]) => {
    const win = BrowserWindow.getAllWindows()[0]
    if (w < 960) win.setMinimumSize(320, 320)
    win.setSize(w, h + (w <= 760 ? 84 : 56))
  }, [width, height])
  await expect.poll(() => frame.locator('html').evaluate(el => [el.ownerDocument.defaultView.innerWidth, el.ownerDocument.defaultView.innerHeight])).toEqual([width, height])
  await expect(page.locator('#fault')).toBeInViewport({ ratio: 1 })
  entry.sizes.push([width, height])
}

async function style(key) {
  await page.locator('#styles button[value=' + key + ']').click()
  await expect(frame.locator('html')).toHaveAttribute('data-variant', key)
}

async function fault() {
  await page.locator('#fault').click()
  await expect(page.locator('#fault')).toHaveAttribute('aria-pressed', 'true')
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
  if (label === 'wide' || label.startsWith('narrow')) {
    const overflow = await frame.evaluate(() => {
      const regions = ['html', '.app-shell', '.reader-scroll', '.ms-detail', '.personal-overview',
        '.conversation-ai-header', '.conversation-popover', '.ant-drawer-body', '.insight-reader']
      return regions.flatMap(selector => Array.from(document.querySelectorAll(selector))
        .filter(node => node.clientWidth && node.scrollWidth > node.clientWidth + 2)
        .map(node => ({ selector, width: node.clientWidth, scroll: node.scrollWidth })))
    })
    const bar = await page.locator('footer').evaluate(el => el.scrollWidth - el.clientWidth)
    entry.layout[label] = { overflow, bar }
    expect(overflow, label + ' 横向溢出').toEqual([])
    expect(bar, label + ' 对比条横向溢出').toBeLessThanOrEqual(2)
  }
}

async function chat(key) {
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
  step('跨风格保留草稿和引用，移除第二组')
  await style(next(key))
  await expect(editor).toHaveText(draft)
  await expect(button('2 组引用')).toBeVisible()
  await style(key)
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
}

async function models(key) {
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
  step('切换服务商，编辑后切风格和取消')
  await button('南岸笔记').click()
  await expect(button('编辑Reed Pro')).toBeVisible()
  await provider.click()
  await openEditor(true)
  await field.fill('未保存的改动')
  await style(next(key))
  await expect(field).toHaveValue('未保存的改动')
  await style(key)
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
  await button('编辑Cove 3').click()
  const model = role('dialog', '编辑模型')
  await textField('显示名称', model).fill('Cove 夜景')
  await textField('显示名称', model).press('Tab')
  await button('关闭编辑模型', model).click()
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
  const toggle = manual.locator('.settings-row :is(.lab-switch, .ant-switch)')
  const submit = button('添加模型', manual)
  const dimensions = await toggle.boundingBox()
  entry.drawer = { switchWidth: dimensions.width, switchHeight: dimensions.height, submitHeight: (await submit.boundingBox()).height }
  expect(entry.drawer.switchWidth).toBeGreaterThanOrEqual(20)
  expect(entry.drawer.switchHeight).toBeGreaterThanOrEqual(14)
  expect(entry.drawer.submitHeight).toBeGreaterThanOrEqual(24)
  const enabled = role('switch', '启用模型', manual)
  await expect(enabled).toBeChecked()
  await toggle.click()
  await expect(enabled).not.toBeChecked()
  await button('取消', manual).click()
  await expect(manual).toBeHidden()
  await expect(button('编辑test-model')).toHaveCount(0)
}

async function overview(key) {
  const type = frame.locator('.overview-type')
  const relation = frame.locator('.overview-memory-link').filter({ hasText: '林夏' })
  await expect(type).toHaveText('ISFJ')
  await expect(frame.locator('.overview-preference-row')).toHaveCount(4)
  await expect(frame.locator('.overview-memory-link')).toHaveCount(3)
  await shot('wide')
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
  step('反馈跨风格保留，失败重试')
  await button('赞同').click()
  const comment = textField('我的补充')
  await comment.fill('我会先问她想不想试一次。')
  await style(next(key))
  await expect(comment).toHaveValue('我会先问她想不想试一次。')
  await style(key)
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
  app = await electron.launch({ args: [resolve('src/dev/style-lab/desktop.cjs')], env: { ...process.env } })
  page = await app.firstWindow()
  page.setDefaultTimeout(6000)
  page.setDefaultNavigationTimeout(15000)
  page.on('console', message => console.log('console', message.type(), message.text()))
  page.on('pageerror', error => { errors.push(error.stack || error.message); console.error(error) })
  page.on('request', request => {
    if (/^https?:/.test(request.url())) errors.push('Network request ' + request.url())
  })
  for (const key of variants) for (const name of filter ? [filter] : Object.keys(tests)) {
    entry = { id: key + '-' + name, start: now(), sizes: [], steps: [], screenshots: [], layout: {} }
    results.push(entry)
    try {
      step('加载合成资料')
      if (results.length > 1) await page.reload()
      // Reuse the child frame so Playwright doesn't serialize the srcdoc on every lookup.
      await page.locator('iframe').waitFor({ state: 'attached' })
      frame = page.mainFrame().childFrames()[0]
      await expect(frame.locator('.app-shell')).toBeVisible({ timeout: 10000 })
      await size(1280)
      await style(key)
      await page.locator('#pages button[value=' + name + ']').click()
      await tests[name](key)
      await expect(page.locator('#fault')).toHaveAttribute('aria-pressed', 'false')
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
} catch (error) {
  errors.push(error.stack || error.message)
  console.error(error)
} finally {
  await report()
  await app?.close()
}
if (errors.length || results.some(item => item.status !== 'passed')) process.exitCode = 1
