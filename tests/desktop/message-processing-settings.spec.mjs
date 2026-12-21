import { test, expect, _electron as electron } from '@playwright/test'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

test('消息处理在正常和最小窗口中区分设置层级，开关、输入和说明可就近操作', async ({}, info) => {
  test.setTimeout(120_000)
  const profile = await mkdtemp(join(tmpdir(), 'whomi-runtime-processing-settings-'))
  await writeFile(join(profile, 'probe.cjs'), `module.exports = writer => method => {
    if (method === 'probe.fail-processing') {
      writer.exec("CREATE TEMP TRIGGER fail_processing BEFORE INSERT ON app_settings WHEN NEW.key='processing' BEGIN SELECT RAISE(ABORT, 'synthetic save failure'); END")
    } else if (method === 'probe.restore-processing') {
      writer.exec('DROP TRIGGER temp.fail_processing')
    } else throw new Error('Unsupported probe')
    return true
  }`)
  const app = await electron.launch({
    args: [resolve(process.env.WHOMI_DESKTOP_TEST_ENTRY ?? 'out/main/index.cjs'), '--whomi-runtime-test'],
    env: { ...process.env, WHOMI_RUNTIME_TEST: profile },
  })
  const page = await app.firstWindow()
  const button = (name) => page.getByRole('button', { name, exact: true })
  const number = page.getByRole('spinbutton', { name: '合并时间窗口', exact: true })
  const tooltip = page.getByRole('tooltip')
  const screenshot = name => page.screenshot({ path: info.outputPath(name + '.png'), animations: 'disabled' })
  async function expectReadableHelp() {
    await expect(tooltip).toBeVisible()
    const visible = page.locator('.setting-help-content')
    // Radix 的辅助文本宽度为一像素，遮挡和裁切要检查实际绘制的浮层。
    await expect(visible).toBeInViewport({ ratio: 1 })
    expect(await visible.evaluate(element => {
      const { left, right, top, bottom } = element.getBoundingClientRect()
      return [left + 6, right - 6].every(x => [top + 6, bottom - 6].every(y =>
        element.contains(document.elementFromPoint(x, y))))
    })).toBe(true)
  }
  async function clickCenter(target) {
    // 直接点击，不让自动等待掩盖浮层挡住第一次点击。
    const box = await target.boundingBox()
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2)
  }
  try {
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await button('设置').click()
    await page.getByRole('tab', { name: '消息处理', exact: true }).click()
    await expect(number).toHaveValue('180')
    for (const size of ['normal', 'minimum']) {
      const viewport = await app.evaluate(({ BrowserWindow }, size) => {
        const win = BrowserWindow.getAllWindows()[0]
        if (size === 'minimum') win.setSize(...win.getMinimumSize())
        return win.getContentSize()
      }, size)
      await expect.poll(() => page.evaluate(() => [innerWidth, innerHeight])).toEqual(viewport)
      for (const [category, next] of [['消息处理', '系统提示词'], ['数据存储', '消息处理']]) {
        await page.getByRole('tab', { name: category, exact: true }).click()
        await button(category + '说明').hover()
        await expectReadableHelp()
        await screenshot(size + (category === '消息处理' ? '-messages-help' : '-storage-help'))
        const target = page.getByRole('tab', { name: next, exact: true })
        await clickCenter(target)
        await expect(target).toHaveAttribute('aria-selected', 'true')
        await expect(tooltip).toHaveCount(0)
      }
      await page.locator('.mp-page').evaluate(element => { element.scrollTop = 0 })
      await screenshot(size + '-groups')
      const pageHeading = page.getByRole('heading', { level: 1, name: '设置', exact: true })
      const category = page.getByRole('heading', { level: 2, name: '消息处理' })
      const group = page.getByRole('region', { name: '整理材料', exact: true })
      const groupHeading = group.getByRole('heading', { level: 3, name: '整理材料' })
      const item = group.getByRole('heading', { level: 4, name: '数据清洗' })
      const privacy = page.getByRole('region', { name: '隐私处理', exact: true })
      await expect(pageHeading).toBeVisible()
      await expect(page.getByRole('tab', { name: '消息处理', selected: true })).toBeVisible()
      await expect(category).toHaveCount(1)
      await expect(category.locator('..')).toHaveCSS('clip-path', 'inset(50%)')
      await expect(groupHeading).toBeVisible()
      await expect(privacy.getByRole('heading', { level: 3, name: '隐私处理' })).toBeVisible()
      const style = element => element.evaluate(node => ({ size: parseFloat(getComputedStyle(node).fontSize),
        weight: Number(getComputedStyle(node).fontWeight), left: node.getBoundingClientRect().left }))
      const [sectionTitle, groupTitle, settingTitle] = await Promise.all([pageHeading, groupHeading, item].map(style))
      await writeFile(info.outputPath(size + '-hierarchy.json'), JSON.stringify({ viewport, sectionTitle, groupTitle, settingTitle }, null, 2))
      expect(sectionTitle.size).toBeGreaterThan(groupTitle.size)
      expect(groupTitle.size - settingTitle.size).toBeGreaterThanOrEqual(4)
      expect(groupTitle.weight).toBeGreaterThan(settingTitle.weight)
      expect(settingTitle.left - groupTitle.left).toBeGreaterThanOrEqual(12)
      expect(await page.locator('.mp-page').evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true)
      const merge = group.getByRole('switch', { name: '合并连续发言' })
      await merge.focus()
      await page.keyboard.press('ArrowLeft')
      await expect(merge).toBeChecked()
      await page.keyboard.press('Space')
      await expect(number).toHaveCount(0)
      await merge.press('ArrowRight')
      await expect(merge).not.toBeChecked()
      await merge.click()
      await expect(number).toBeVisible()
      await page.getByRole('tab', { name: '系统提示词', exact: true }).click()
      await page.getByRole('tab', { name: '消息处理', exact: true }).click()
      await expect(merge).toBeChecked()
      await expect(privacy.getByRole('switch', { name: '数据脱敏' })).toBeEnabled()
      await number.evaluate(element => element.scrollIntoView({ block: 'center' }))
      expect(await page.evaluate(() => window.scrollY)).toBe(0)
      await expect(page.getByRole('heading', { name: '设置', exact: true })).toBeInViewport({ ratio: 1 })
      for (const value of ['1', '60', '600', '180']) {
        await number.fill(value)
        await number.press('Enter')
        await expect.poll(() => page.evaluate(async () => (await window.whomi.settings.get()).processing.mergeSeconds)).toBe(Number(value))
        await expect(number).toHaveAccessibleDescription(/秒/)
        const minus = await button('减少合并时间窗口 1 秒').boundingBox()
        const plus = await button('增加合并时间窗口 1 秒').boundingBox()
        const textCenter = await number.evaluate(input => {
          const rect = input.getBoundingClientRect()
          const style = getComputedStyle(input)
          const left = rect.left + parseFloat(style.paddingLeft) + parseFloat(style.borderLeftWidth)
          const right = rect.right - parseFloat(style.paddingRight) - parseFloat(style.borderRightWidth)
          return { alignment: style.textAlign, x: (left + right) / 2 }
        })
        expect(textCenter.alignment).toBe('center')
        expect(Math.abs(textCenter.x - (minus.x + minus.width + plus.x) / 2)).toBeLessThanOrEqual(1)
        if (value === '180') await screenshot(size + '-centered')
      }
      const mergeHelp = button('合并连续发言说明')
      await mergeHelp.hover()
      await expect(tooltip).toHaveText('将同一人连续发送的文字合并后交给模型，减少重复的昵称和时间。查看原始聊天时，每条消息仍单独显示。')
      await expectReadableHelp()
      await screenshot(size + '-merge-help')
      await number.hover()
      await expect(tooltip).toHaveCount(0)
      await mergeHelp.hover()
      await expect(tooltip).toBeVisible()
      await page.mouse.move(1, 1)
      await expect(tooltip).toHaveCount(0)
      await mergeHelp.hover()
      await expectReadableHelp()
      await page.locator('.setting-help-content').hover()
      await expect(tooltip).toBeVisible()
      await page.mouse.move(1, 1)
      await expect(tooltip).toHaveCount(0)
      await number.fill('601')
      await number.press('Tab')
      await expect(page.getByRole('alert')).toHaveText('请输入 1～600 的整数秒数。')
      await expect(number).toHaveAccessibleDescription(/请输入 1～600 的整数秒数/)
      expect(await page.evaluate(async () => (await window.whomi.settings.get()).processing.mergeSeconds)).toBe(180)
      await number.focus()
      await screenshot(size + '-invalid')
      await number.fill('180')
      await number.press('Tab')
      await expect(page.getByRole('alert')).toHaveCount(0)
      await app.evaluate(() => globalThis.__whomiRuntimeProbe.request('probe.fail-processing', null))
      await number.fill('60')
      await number.press('Enter')
      const mergeSetting = page.getByRole('region', { name: '合并连续发言', exact: true })
      await expect(mergeSetting.getByRole('alert')).toBeVisible()
      await expect(number).toHaveValue('180')
      await expect(mergeSetting.getByRole('button', { name: '重试保存' })).toBeVisible()
      await screenshot(size + '-save-failed')
      await app.evaluate(() => globalThis.__whomiRuntimeProbe.request('probe.restore-processing', null))
      await mergeSetting.getByRole('button', { name: '重试保存' }).click()
      await expect.poll(() => page.evaluate(async () => (await window.whomi.settings.get()).processing.mergeSeconds)).toBe(60)
      await expect(mergeSetting.getByRole('alert')).toHaveCount(0)
      await button('恢复默认规则').click()
      const dialog = page.getByRole('dialog', { name: '恢复默认规则' })
      const help = dialog.getByRole('button', { name: '恢复默认规则说明' })
      await expect(dialog.getByRole('heading', { name: '恢复默认规则' })).toBeFocused()
      await page.mouse.move(1, 1)
      await page.keyboard.press('Tab')
      await expect(help).toBeFocused()
      await expectReadableHelp()
      await screenshot(size + '-dialog-focus')
      await page.keyboard.press('Escape')
      await expect(tooltip).toHaveCount(0)
      await expect(help).toBeFocused()
      await dialog.getByRole('button', { name: '取消' }).click()
      await expect(dialog).toHaveCount(0)
    }
    await button('收起侧栏').click()
    for (const [width, action] of [[520, '分类'], [360, '返回']]) {
      await app.evaluate(({ BrowserWindow }, width) => {
        const win = BrowserWindow.getAllWindows()[0]
        win.setMinimumSize(320, 320)
        win.setContentSize(width, 800)
      }, width)
      await expect.poll(() => page.evaluate(() => innerWidth)).toBe(width)
      await button('消息处理说明').hover()
      await expectReadableHelp()
      await screenshot(width + '-messages-help')
      await clickCenter(button(action))
      if (action === '分类') await expect(button(action)).toHaveAttribute('aria-expanded', 'true')
      else await expect(page.locator('.settings-page')).toHaveCount(0)
    }
  } catch (error) {
    await screenshot('failure').catch(() => {})
    throw error
  } finally {
    await app.close()
  }
})
