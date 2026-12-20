// Verify the same standalone file in a disposable browser context without an Electron bridge.
import { chromium, expect } from '@playwright/test'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { writeFileSync } from 'node:fs'

const dir = process.env.WHOMI_LAB_OUTPUT
const report = { errors: [], steps: [], requests: [] }
let browser, page, frame
const button = name => frame.getByRole('button', { name, exact: true })
const step = label => { console.log(label); report.steps.push(label) }
try {
  browser = await chromium.launch({ channel: 'msedge', chromiumSandbox: true, headless: true, args: ['--crash-dumps-dir=' + dir] })
  page = await browser.newPage({ viewport: { width: 1200, height: 856 } })
  page.setDefaultTimeout(7000)
  page.on('pageerror', e => { console.error(e); report.errors.push(e.message) })
  page.on('console', e => console.log(e.type(), e.text().slice(0, 400)))
  page.on('request', r => { if (/^https?:/.test(r.url())) report.requests.push(r.url()) })
  await page.goto(pathToFileURL(join(dir, 'Whomi.html')).href + '#variant=C&page=chat')
  frame = page.frameLocator('iframe')
  const editor = frame.locator('.composer-tiptap')
  const choose = v => page.locator('#styles [value=' + v + ']').click()
  await expect(frame.locator('html')).toHaveAttribute('data-variant','C')
  await expect(frame.getByRole('log')).toContainText('一起计划周六')
  await editor.click()
  await page.keyboard.type('abc')
  await page.keyboard.press('ArrowLeft')
  await page.keyboard.type('x')
  await expect(editor).toHaveText('abxc')
  await expect(frame.locator('html')).toHaveAttribute('data-variant', 'C')
  await editor.fill('')
  step('键盘移动光标不会切走当前风格')
  await button('选择消息').click()
  await frame.locator('[data-message-id="103"]').click()
  await button('选择消息').click()
  await editor.fill('约在哪里见面？')
  await button('1 组引用').click()
  for (const variant of 'ABCDE') {
    await choose(variant)
    await expect(frame.locator('html')).toHaveAttribute('data-variant', variant)
    await expect(frame.getByRole('region', { name:'引用预览' })).toContainText('最近修路')
    await expect(editor).toHaveText('约在哪里见面？')
  }
  step('五版切换保留已展开的引用和草稿')
  await page.keyboard.press('Escape')
  await expect(frame.getByRole('region', { name:'引用预览' })).toBeHidden()
  await button('设置').click()
  await button('手动添加').click()
  const model = frame.getByRole('textbox', { name: '模型标识', exact:true })
  await model.fill('cove-local')
  for (const variant of 'EDCBA') {
    await choose(variant)
    await expect(frame.locator('html')).toHaveAttribute('data-variant',variant)
    await expect(model).toHaveValue('cove-local')
  }
  await frame.getByRole('dialog').getByRole('button', {name:'添加模型',exact:true}).click()
  await expect(button('编辑cove-local')).toBeVisible()
  await page.locator('#pages [value=chat]').click()
  await expect(editor).toHaveText('约在哪里见面？')
  await expect(button('1 组引用')).toBeVisible()
  step('手动添加模型跨风格，设置返回保留草稿和引用')
  await button('显示对话列表').click()
  await button('收起对话列表').click()
  await button('新建 AI 对话').click()
  await expect(editor).toHaveText('')
  await button('显示对话列表').click()
  await button('关于周六的约定').click()
  await expect(editor).toHaveText('约在哪里见面？')
  step('新建对话和切回')
  await button('会话洞察').click()
  await button('再次洞察').click()
  await button('取消').click()
  await button('会话洞察').click()
  if (await button('再次洞察').isVisible()) await button('再次洞察').click()
  await button('开始洞察').click()
  await button('暂停生成').click()
  await button('继续洞察').click()
  await button('查看报告').click()
  await expect(frame.getByText('关于你',{exact:true}).first()).toBeVisible()
  step('再次洞察取消、开始、暂停、继续和查看模拟报告')
  await page.locator('#pages [value=overview]').click()
  await expect(frame.locator('.overview-type')).toHaveText('ISFJ')
  await page.reload()
  await expect(frame.locator('.overview-type')).toHaveText('ISFJ')
  await page.locator('#pages [value=models]').click()
  await expect(button('编辑Cove 3')).toBeVisible()
  await expect(button('编辑cove-local')).toHaveCount(0)
  step('刷新后保留页面定位，清除内存改动')
  for (const variant of 'ABCDE') {
    await choose(variant)
    await expect(frame.locator('html')).toHaveAttribute('data-variant', variant)
    const trigger = button('编辑Cove 3')
    await trigger.click()
    const field = frame.getByRole('textbox', { name: '显示名称', exact: true })
    await field.click()
    await page.keyboard.press('Tab')
    await expect(frame.getByRole('textbox', { name:'分组', exact:true })).toBeFocused()
    await page.keyboard.press('Escape')
    await expect(frame.getByRole('dialog')).toBeHidden()
    await expect(trigger).toBeFocused()
  }
  step('五版模型编辑 Tab 与 Escape 返回焦点')
  await page.goto(pathToFileURL(resolve('artifacts/style-lab/compare/gallery.html')).href)
  for (const pageId of ['chat','overview','models']) {
    await page.locator('nav button[value=' + pageId + ']').click()
    for (let index = 0; index < 7; index++) {
      await page.locator('select').selectOption({ index })
      const images = page.locator('img')
      await expect(images).toHaveCount(5)
      await images.evaluateAll(nodes => Promise.all(nodes.map(node => node.decode())))
    }
  }
  await page.locator('figcaption a').nth(2).click()
  await expect(frame.locator('html')).toHaveAttribute('data-variant','C')
  await expect(button('编辑Cove 3')).toBeVisible()
  step('预览页 105 张实拍均可解码，链接直达 C 模型服务')
  await expect(report.requests).toEqual([])
} catch(error) {
  report.errors.push(error.stack)
  console.error(error)
  await page?.screenshot({path:join(dir,'failure.png')}).catch(console.error)
  if(frame) await frame.locator('body').ariaSnapshot({timeout:2000}).then(body=>writeFileSync(join(dir,'context.yml'),body)).catch(console.error)
} finally {
  writeFileSync(join(dir,'report.json'),JSON.stringify(report,null,2))
  await browser?.close()
  process.exitCode = report.errors.length ? 1 : 0
}
