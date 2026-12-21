import { _electron as electron, expect, test } from '@playwright/test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'

test('导航提示不挡相邻操作，最窄字标与折叠长列表保持可用', async ({}, info) => {
  test.setTimeout(90000)
  const directory = await mkdtemp(join(tmpdir(), 'whomi-runtime-sidebar-'))
  let app
  try {
    await writeFile(join(directory, 'probe.cjs'), `module.exports = writer => method => {
      if (method !== 'probe.seed') throw Error('Unsupported')
      const insert = writer.prepare("INSERT INTO conversations(id,title,kind,created_at_ms) VALUES(?,?,'direct',0)")
      for (let id = 1; id <= 101; id++) insert.run(id, '示例会话 ' + id)
      return true
    }`)
    app = await electron.launch({
      args: [resolve('out/main/index.cjs'), '--whomi-runtime-test'],
      env: { ...process.env, WHOMI_RUNTIME_TEST: directory },
      chromiumSandbox: true,
    })
    const page = await app.firstWindow()
    const sidebar = page.locator('#app-sidebar')
    const button = name => sidebar.getByRole('button', { name, exact: true })
    const shot = name => page.screenshot({ path: info.outputPath(name + '.png'), animations: 'disabled' })
    const resize = async width => {
      await app.evaluate(({ BrowserWindow }, width) => {
        const win = BrowserWindow.getAllWindows()[0]
        win.setMinimumSize(320, 320)
        win.setSize(width, 800)
      }, width)
      await expect.poll(() => page.evaluate(() => innerWidth)).toBe(width)
    }
    await page.locator('.hello-cover').waitFor({ state: 'attached' })
    await app.evaluate(async () => globalThis.__whomiRuntimeProbe.request('probe.seed', null))
    await page.reload()
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await page.locator('.hello-cover').waitFor({ state: 'attached' })
    await expect(page.locator('.startup-intro')).toHaveCount(0, { timeout: 15000 })
    await resize(1280)

    // Check the actual hit target while the tooltip is open, before any mouse movement.
    async function clickNext(trigger, label, next, name) {
      await trigger.hover()
      const tip = page.locator('.tooltip').filter({ hasText: label })
      await expect(tip).toBeVisible()
      const target = button(next)
      const [a, b] = await Promise.all([tip.boundingBox(), target.boundingBox()])
      expect(a.x).toBeGreaterThanOrEqual(b.x + b.width)
      expect(a.x + a.width).toBeLessThanOrEqual(await page.evaluate(() => innerWidth))
      expect(await target.evaluate(el => {
        const r = el.getBoundingClientRect()
        return el.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2))
      })).toBe(true)
      await shot(name)
      await page.mouse.click(b.x + b.width / 2, b.y + b.height / 2)
    }
    await clickNext(sidebar.getByRole('link', { name: 'Whomi 首页' }), '返回首页', '个人总览', '01-brand')
    await expect(button('个人总览')).toHaveAttribute('aria-current', 'page')
    await expect(page.getByRole('heading', { level: 1, name: '个人总览', exact: true })).toBeFocused()

    const activations = await sidebar.evaluateHandle(nav => {
      const clicks = []
      nav.addEventListener('click', event => {
        const target = event.target.closest('button:not([aria-disabled=true])')
        if (target) clicks.push(target.getAttribute('aria-label'))
      })
      return clicks
    })
    await button('收起侧栏').press('Tab')
    await expect(button('个人总览')).toBeFocused()
    await page.keyboard.press('ArrowDown')
    await expect(button('会话洞察列表')).toBeFocused()
    await expect(page.locator('.tooltip').filter({ hasText: '会话洞察' })).toBeVisible()
    await page.keyboard.press('Enter')
    await expect(button('会话洞察列表')).toHaveAttribute('aria-current', 'page')
    await button('会话洞察列表').press('End')
    await expect(button('心事屋')).toBeFocused()
    await expect(button('心事屋')).toHaveAttribute('aria-disabled', 'true')
    await page.keyboard.press('Enter')
    await expect(button('会话洞察列表')).toHaveAttribute('aria-current', 'page')
    await page.keyboard.press('ArrowUp')
    await expect(button('问一问')).toBeFocused()
    await page.keyboard.press('Home')
    await expect(button('个人总览')).toBeFocused()
    await page.keyboard.press('Space')
    await expect(button('个人总览')).toHaveAttribute('aria-current', 'page')
    expect(await activations.jsonValue()).toEqual(['会话洞察列表', '个人总览'])

    await clickNext(button('展开会话列表'), '展开会话列表', '导入会话', '02-expand')
    await expect(page.getByRole('region', { name: '文件导入' })).toBeVisible()
    await expect(button('展开会话列表')).toHaveAttribute('aria-expanded', 'false')

    const divider = sidebar.getByRole('separator', { name: '调整主导航宽度' })
    for (let n = 0; n < 3; n++) await divider.press('ArrowLeft')
    await expect(sidebar).toHaveCSS('width', '196px')
    const logo = sidebar.locator('.brand-wordmark')
    expect(await logo.evaluate(el => {
      const word = el.getBoundingClientRect()
      return word.width > 50 && word.right <= el.parentElement.getBoundingClientRect().right
        && el.firstElementChild.getBoundingClientRect().width <= word.width * 1.21
    })).toBe(true)
    await button('展开会话列表').click()
    const rows = sidebar.locator('.conversation-item')
    await expect(rows).toHaveCount(100)
    await shot('03-minimum-sidebar')
    await button('收起侧栏').click()
    await expect(sidebar).toHaveCSS('width', '80px')
    const centered = async locator => {
      const [rail, item] = await Promise.all([sidebar.boundingBox(), locator.boundingBox()])
      expect(Math.abs(item.x + item.width / 2 - rail.x - rail.width / 2)).toBeLessThan(1)
    }
    await centered(rows.first().locator('.conversation-avatar'))
    await shot('04-rail')
    const more = button('加载更多会话')
    await more.scrollIntoViewIfNeeded()
    await centered(more)
    await app.evaluate(({ ipcMain }) => {
      const channel = 'whomi:call'
      const original = ipcMain._invokeHandlers.get(channel)
      ipcMain.removeHandler(channel)
      ipcMain.handle(channel, (event, request) => {
        if (request.method !== 'listConversations' || !request.args[0]?.cursor) return original(event, request)
        ipcMain.removeHandler(channel)
        ipcMain.handle(channel, original)
        return { ok: false, error: { code: 'OPERATION_FAILED', action: '读取失败，请重试。' } }
      })
    })
    await more.click()
    const retry = button('重试会话列表')
    await retry.scrollIntoViewIfNeeded()
    await centered(retry)
    await retry.focus()
    await expect(page.locator('.tooltip').filter({ hasText: '重试会话列表' })).toBeVisible()
    await shot('05-retry')
    await page.keyboard.press('Enter')
    await expect(retry).toHaveCount(0)
    await more.click()
    await expect(rows).toHaveCount(101)
    await resize(360)
    await button('展开侧栏').click()
    await expect(sidebar).toHaveCSS('width', '240px')
    await clickNext(button('收起会话列表'), '收起会话列表', '导入会话', '06-narrow')
    await expect(sidebar).toHaveCSS('width', '80px')
    await expect(button('收起会话列表')).toHaveAttribute('aria-expanded', 'true')
  } finally {
    await app?.close()
    if (dirname(resolve(directory)) === resolve(tmpdir()) && basename(directory).startsWith('whomi-runtime-sidebar-')) await rm(directory, { recursive: true, force: true })
  }
})
