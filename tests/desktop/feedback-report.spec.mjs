import { test, expect, _electron as electron } from '@playwright/test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fixtureInsightReport } from '../backend/insight-report-fixture.ts'

const ending = '合成报告末段：两人确认了新的见面地点。'

for (const longName of [false, true]) test(`insight report with a ${longName ? 'long' : 'short'} conversation name resizes, scrolls, and returns focus`, async ({}, info) => {
  test.setTimeout(60_000)
  const directory = await mkdtemp(join(tmpdir(), 'whomi-runtime-feedback-report-'))
  const conversationName = '虚构报告会话' + (longName ? '测'.repeat(2000) : '')
  const reports = [fixtureInsightReport({
    personal: Array(12).fill('两人先核对安排，讨论了往返方案和需要提前准备的材料。'.repeat(8)).join('\n\n'),
    relationship: ending,
  }), fixtureInsightReport({ personal: '示例正文。' })]
  await writeFile(join(directory, 'probe.cjs'), `module.exports = writer => async method => {
    if (method === 'probe.feedbackReports') {
      writer.prepare("INSERT INTO conversations(id,title,kind,created_at_ms) VALUES(1,'虚构报告会话','direct',0)").run()
      writer.exec(\`INSERT INTO source_conversations(id,conversation_id,platform,namespace) VALUES(1,1,'example','report');
        INSERT INTO memberships(id,conversation_id,source_conversation_id,source_key,display_name) VALUES(1,1,1,'self','合成本人');
        INSERT INTO self_confirmations(conversation_id,member_id,status,source) VALUES(1,1,'confirmed','user');
        INSERT INTO messages(id,conversation_id,member_id,sender_kind,sender_name,kind,text,ordinal)
          VALUES(1,1,1,'member','合成本人','text','我们周五在新地点见。',0);\`)
      return true
    }
    if (method === 'probe.setLongConversationName') {
      writer.prepare('UPDATE conversations SET title=? WHERE id=1').run(${JSON.stringify(conversationName)})
      return true
    }
    throw Error('Unsupported synthetic report probe')
  }`)
  let app, page
  const widths = []
  try {
    app = await electron.launch({ args: [resolve('out/main/index.cjs'), '--whomi-runtime-test'], env: { ...process.env, WHOMI_RUNTIME_TEST: directory } })
    page = await app.firstWindow()
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await app.evaluate(() => globalThis.__whomiRuntimeProbe.request('probe.feedbackReports', null))
    const model = await page.evaluate(async () => {
      const service = await window.whomi.settings.saveProvider({ name: '合成服务', baseUrl: 'http://127.0.0.1:1/v1', enabled: true, apiKey: 'synthetic' })
      return window.whomi.settings.saveModel({ providerId: service.id, label: '合成模型', model: 'report', enabled: true, contextWindow: 16_000, maxTokens: 1_000 })
    })
    // 由数据进程冻结方法和来源，并对实际写入的报告计算修订号。
    for (const [index, report] of reports.entries()) {
      const preparation = await page.evaluate(modelId => window.whomi.ai.prepareAnalysis({ conversationId: '1', modelId }), model.id)
      await app.evaluate(async (_, { token, requestId, report }) => {
        const storage = (method, ...args) => globalThis.__whomiRuntimeProbe.request('aiStorage', [method, args])
        const { id } = await storage('confirmAnalysis', { token, requestId })
        const { processing } = await storage('analysisContext', id)
        await storage('saveInsightCheckpoint', id, JSON.stringify({ version: 'pi-insight-v1', taskId: id, processing,
          coverage: { coveredMessageIds: ['1'], partial: {} }, requests: 1, input: 40, output: 20, stalled: 0, checkpoint: null }), ['1'])
        await storage('completeAnalysis', id, report)
      }, { token: preparation.token, requestId: 'feedback-report-' + index, report })
    }
    if (longName) await app.evaluate(() => globalThis.__whomiRuntimeProbe.request('probe.setLongConversationName', null))
    await page.reload()
    await expect(page.locator('.hello-cover')).toBeAttached({ timeout: 15_000 })
    await expect(page.locator('.startup-intro')).toHaveCount(0)
    const workArea = await app.evaluate(({ screen }) => screen.getPrimaryDisplay().workArea)
    const resize = async width => {
      await app.evaluate(({ BrowserWindow }, [width, workArea]) => {
        const window = BrowserWindow.getAllWindows()[0]
        if (window.isMaximized()) window.unmaximize()
        window.setBounds({ x: workArea.x, y: workArea.y, width, height: Math.min(740, workArea.height) })
      }, [width, workArea])
      await expect.poll(() => page.evaluate(() => innerWidth)).toBe(width)
    }
    const narrow = Math.min(960, workArea.width)
    await resize(narrow)
    await page.getByRole('button', { name: '会话洞察列表', exact: true }).click()
    const report = page.getByRole('button', { name: /虚构报告会话.*会话洞察.*#1/ })
    await report.click()
    const reader = page.locator('.insight-reader-content')
    await expect(reader.getByText(ending, { exact: true })).toBeAttached()
    const measure = async label => {
      const { width } = await reader.boundingBox()
      const viewport = await page.evaluate(() => innerWidth)
      expect(width).toBeLessThanOrEqual(Math.min(viewport, 790))
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
      widths.push({ label, viewport, width })
      await writeFile(info.outputPath('report-widths.json'), JSON.stringify(widths, null, 2))
      await page.screenshot({ path: info.outputPath(label + '.png'), animations: 'disabled' })
      return width
    }
    const initial = await measure('01-restored-report')
    await resize(Math.min(1200, workArea.width))
    expect(await measure('02-wider-report')).toBeGreaterThanOrEqual(initial)
    await resize(narrow)
    expect(await measure('03-narrow-report')).toBeCloseTo(initial, 0)
    await page.locator('.insights-home').evaluate(element => element.scrollTop = element.scrollHeight)
    await expect(reader.getByText(ending)).toBeInViewport({ ratio: 1 })
    await expect(reader.getByText('阅读完毕', { exact: true })).toHaveCount(0)
    const extraSpaceBelowText = await reader.getByText(ending).evaluate(paragraph => {
      const scroller = paragraph.closest('.insights-home')
      const viewportBottom = scroller.getBoundingClientRect().top + scroller.clientTop + scroller.clientHeight
      const bottomPadding = parseFloat(getComputedStyle(scroller).paddingBottom)
      return viewportBottom - bottomPadding - paragraph.getBoundingClientRect().bottom
    })
    await page.screenshot({ path: info.outputPath('04-report-ending.png') })
    expect(Math.abs(extraSpaceBelowText)).toBeLessThanOrEqual(1)
    await page.getByRole('button', { name: '返回', exact: true }).click()
    await expect(report).toBeFocused()
    await report.click({ button: 'right' })
    await page.getByRole('menuitem', { name: '删除' }).click()
    const confirmation = page.getByRole('dialog', { name: '删除报告' })
    expect((await confirmation.locator('.reader-modal-card').boundingBox()).width).toBeCloseTo(440, 0)
    const cancel = confirmation.getByRole('button', { name: '取消' })
    await expect(confirmation.getByText(/删除后无法恢复/)).toBeInViewport()
    await expect(cancel).toBeInViewport()
    if (longName) await page.screenshot({ path: info.outputPath('06-delete-confirmation.png') })
    await cancel.click()
    await page.getByRole('button', { name: /虚构报告会话.*会话洞察.*#2/ }).click()
    await expect(page.getByRole('heading', { name: '关于你' })).toBeVisible()
    expect((await page.locator('.insight-reader-content').boundingBox()).width).toBeLessThanOrEqual(790)
  } catch (error) {
    await page?.screenshot({ path: info.outputPath('failure.png') }).catch(() => {})
    throw error
  } finally {
    await app?.close()
    if (dirname(resolve(directory)) === resolve(tmpdir())) await rm(directory, { recursive: true, force: true })
  }
})
