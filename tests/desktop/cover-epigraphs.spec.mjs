import { _electron as electron, expect, test } from '@playwright/test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { epigraphs } from '../../src/components/cover-epigraphs.ts'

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
    const veil = page.locator('.hello-cover-veil')
    const preview = page.locator('.hello-cover-preview[inert]')
    await page.emulateMedia({ reducedMotion: 'no-preference', forcedColors: 'none' })
    await page.locator('.hello-cover').waitFor({ timeout: 15000 })
    if (!await page.locator('.startup-intro').count()) await page.reload()
    await page.locator('.startup-intro').hover()
    const lines = page.locator('.greeting > *')
    const initial = await lines.allTextContents()
    const expectPreview = async () => {
      await expect(page.locator('.greeting-action:hover')).toBeVisible()
      await expect(preview).toHaveAttribute('aria-hidden', 'true')
      await expect(preview.locator('.personal-overview')).toBeVisible()
      await expect(veil).toHaveCSS('opacity', '0.64')
      await expect(preview).toHaveCSS('filter', 'blur(5px)')
      await expect(lines).toHaveText(initial)
    }

    // 开场层消失时指针已在封面内，不能依赖移出再移入来触发预览。
    await page.keyboard.press('Escape')
    await expectPreview()
    await snap('preview-after-intro')
    await page.mouse.move(12, 100)
    await expect(veil).toHaveCSS('opacity', '1')
    await snap('cover')

    await entry.hover()
    await expectPreview()
    await snap('preview')
    await page.mouse.move(12, 100)
    await expect(veil).toHaveCSS('opacity', '1')
    await expect(lines).toHaveText(initial)

    await entry.click()
    await expect(page.getByRole('heading', { name: '个人总览', exact: true })).toBeFocused()
    await expect(button('导入聊天记录')).toBeVisible()
    await snap('overview')
    await button('返回封面').click()
    await expect(entry).toBeFocused()
    await expect(title).not.toHaveText(initial[0])
    const second = await title.innerText()
    await button('设置').click()
    await button('返回').click()
    await expect(button('设置')).toBeFocused()
    await expect(title).not.toHaveText(second)

    const resize = async width => {
      await app.evaluate(({ BrowserWindow }, width) => {
        const window = BrowserWindow.getAllWindows()[0]
        window.setMinimumSize(320, 320)
        window.setSize(width, 640)
      }, width)
      await expect.poll(() => page.evaluate(() => innerWidth)).toBe(width)
      await expect(page.locator('.sidebar')).toHaveCSS('width', width === 360 ? '80px' : '240px')
    }
    const brand = page.getByRole('link', { name: 'Whomi 首页' })
    const random = await page.evaluateHandle(() => Math.random)
    expect(epigraphs).toHaveLength(10)
    for (const [index, quote] of epigraphs.entries()) {
      await resize(1200)
      const current = await title.innerText()
      if (current !== quote.zh) {
        // 仅在点击品牌时固定随机值，仍由应用排除上一条并渲染目标题词。
        const choices = epigraphs.filter(item => item.zh !== current)
        const draw = (choices.indexOf(quote) + 0.5) / choices.length
        await page.evaluate(value => { Math.random = () => value }, draw)
        try {
          await brand.click()
        } finally {
          await page.evaluate(original => { Math.random = original }, random)
        }
      }
      await page.mouse.move(12, 100)
      for (const width of [1200, 960, 360]) {
        if (width !== 1200) await resize(width)
        await expect(lines).toHaveText([quote.zh, quote.en, quote.source])
        const color = await title.evaluate(node => getComputedStyle(node).color)
        for (const line of await lines.all()) {
          await expect(line).toBeVisible()
          await expect(line).toHaveCSS('color', color)
          await expect(line).toBeInViewport({ ratio: 1 })
          const fits = await line.evaluate(node =>
            node.getBoundingClientRect().left >= document.querySelector('.sidebar').getBoundingClientRect().right &&
            node.scrollWidth <= node.clientWidth && node.scrollHeight <= node.clientHeight)
          expect(fits, `第 ${index + 1} 条题词在 ${width}px 下被侧栏遮挡或溢出`).toBe(true)
        }
        await snap(`cover-${index + 1}-${width}`)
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
