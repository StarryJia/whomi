import { _electron as electron, expect, test } from '@playwright/test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

test('双语题词在预览和缩放时保持完整，重新进入封面才换句', async ({}, info) => {
  test.setTimeout(60_000)
  const directory = await mkdtemp(join(tmpdir(), 'whomi-runtime-cover-'))
  let app, page
  try {
    await writeFile(join(directory, 'probe.cjs'), 'module.exports=()=>async()=>true')
    app = await electron.launch({
      args: [resolve('out/main/index.cjs'), '--whomi-runtime-test'],
      env: { ...process.env, WHOMI_RUNTIME_TEST: directory },
      chromiumSandbox: true,
    })
    page = await app.firstWindow()
    const button = name => page.getByRole('button', { name, exact: true })
    const entry = button('进入个人总览')
    const title = page.locator('.greeting h1')
    const snap = name => page.screenshot({ path: info.outputPath(name + '.png'), animations: 'disabled' })
    await page.locator('.app-shell:not(.startup-running) .hello-cover').waitFor({ timeout: 15000 })
    await page.mouse.move(12, 100)
    await expect(page.locator('.hello-cover.is-peeking')).toHaveCount(0)
    const initial = await title.innerText()
    await snap('cover')

    await entry.hover()
    await expect(page.locator('.greeting-action:hover')).toBeVisible()
    await expect(page.locator('.is-peeking .hello-cover-preview[inert]')).toHaveAttribute('aria-hidden', 'true')
    await snap('preview')
    await page.mouse.move(12, 100)
    await expect(page.locator('.hello-cover-veil')).toHaveCSS('opacity', '1')
    await expect(title).toHaveText(initial)

    await entry.click()
    await expect(page.getByRole('heading', { name: '个人总览', exact: true })).toBeFocused()
    await expect(button('导入聊天记录')).toBeVisible()
    await snap('overview')
    await button('返回封面').click()
    await expect(entry).toBeFocused()
    await expect(title).not.toHaveText(initial)
    const second = await title.innerText()
    await button('设置').click()
    await button('返回').click()
    await expect(button('设置')).toBeFocused()
    await expect(title).not.toHaveText(second)

    const current = await title.innerText()
    for (const width of [960, 360]) {
      await app.evaluate(({ BrowserWindow }, width) => {
        const window = BrowserWindow.getAllWindows()[0]
        window.setMinimumSize(320, 320)
        window.setSize(width, 640)
      }, width)
      await expect.poll(() => page.evaluate(() => innerWidth)).toBe(width)
      await expect(title).toHaveText(current)
      await snap('cover-' + width)
      const color = await title.evaluate(node => getComputedStyle(node).color)
      for (const line of [title, page.locator('.greeting [lang=en]'), page.locator('.epigraph-source')]) {
        await expect(line).toHaveCSS('color', color)
        await expect(line).toBeInViewport({ ratio: 1 })
      }
    }
  } catch (error) {
    await page?.screenshot({ path: info.outputPath('failure.png') }).catch(() => {})
    throw error
  } finally {
    await app?.close()
  }
  await rm(directory, { recursive: true, force: true })
})
