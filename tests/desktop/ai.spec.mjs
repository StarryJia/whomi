import { test, expect, _electron as electron } from '@playwright/test'
import { chatEditor } from './chat-helpers.mjs'
import { createServer } from 'node:http'
import { mkdtemp, writeFile, rm, mkdir, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { completeModel, markdownInsightDraft, readTurns } from './fixtures/pi-insight-model.mjs'

test('real Pi process persists analysis reports and dialogue through the isolated desktop bridge', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'whomi-runtime-'))
  const evidence = test.info().outputPath('screenshots')
  await mkdir(evidence, { recursive: true })
  const requests = []
  const server = createServer((request, response) => {
    let body = ''
    request.on('data', chunk => { body += chunk })
    request.on('end', () => {
      const input = JSON.parse(body); requests.push({ input, authorization: request.headers.authorization })
      if (!input.tools?.some(tool => tool.function.name === 'read_messages')) {
        return completeModel(response, { text: '这段示例中，你约定了一个明确的时间。' })
      }
      const source = readTurns(input).at(-1)?.result?.messages[0]
      if (!source) return completeModel(response, { read: {} })
      completeModel(response, { text: markdownInsightDraft({
        personal: `[你约定了时间。](cite:${source.id})`,
        relationship: `[你们商量了见面的时间。](cite:${source.id})`,
      }) })
    })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  let application
  try {
    await writeFile(join(directory, 'probe.cjs'), `module.exports=(writer)=>async method=>{
      if(method!=='probe.aiSeed')throw Error('Unsupported');
      writer.exec(\`INSERT INTO conversations(id,title,kind,created_at_ms) VALUES(1,'虚构会话','direct',0);
      INSERT INTO source_conversations(id,conversation_id,platform,namespace) VALUES(1,1,'example','one');
      INSERT INTO memberships(id,conversation_id,source_conversation_id,source_key,display_name) VALUES(1,1,1,'me','本人');
      INSERT INTO self_confirmations(conversation_id,member_id,status,source) VALUES(1,1,'confirmed','user');
      INSERT INTO messages(id,conversation_id,member_id,sender_kind,sender_name,kind,text,ordinal) VALUES(1,1,1,'member','本人','text','明晚九点我听你讲',0);\`);
      return true;
    }`)
    application = await electron.launch({ args: [resolve('out/main/index.cjs'), '--whomi-runtime-test'], env: { ...process.env, WHOMI_RUNTIME_TEST: directory } })
    let page = await application.firstWindow()
    await application.evaluate(async () => globalThis.__whomiRuntimeProbe.request('probe.aiSeed', null))
    const port = server.address().port
    const model = await page.evaluate(async baseUrl => {
      const provider = await window.whomi.settings.saveProvider({ name: '合成本地服务', baseUrl, enabled: true, apiKey: 'test-only-key' })
      const saved = await window.whomi.settings.saveModel({ providerId: provider.id, label: '合成本地模型', model: 'example', contextWindow: 8000, maxTokens: 1000, enabled: true })
      await window.whomi.settings.selectModel('conversation', saved.id)
      await window.whomi.settings.selectModel('analysis', saved.id)
      return saved
    }, `http://127.0.0.1:${port}/v1`)
    expect(model).toMatchObject({ version: 1, hasCredential: true })
    expect(model.apiKey).toBeUndefined()
    await application.close()
    application = await electron.launch({ args: [resolve('out/main/index.cjs'), '--whomi-runtime-test'], env: { ...process.env, WHOMI_RUNTIME_TEST: directory } })
    page = await application.firstWindow()
    await page.getByRole('button', { name: '展开会话列表' }).click()
    await page.getByRole('button', { name: '虚构会话', exact: true }).click()
    await expect(page.getByRole('textbox', { name: '向 AI 提问' })).toHaveCount(0)
    await page.getByRole('button', { name: 'AI 对话', exact: true }).click()
    await expect(page.getByRole('combobox', { name: '对话模型' })).toHaveAttribute('title', '合成本地模型 | 合成本地服务')
    await page.getByRole('combobox', { name: '对话模型' }).click()
    await expect(page.getByRole('group', { name: '合成本地服务' })).toBeVisible()
    await page.screenshot({ path: join(evidence, '01-model-selector.png') })
    await page.keyboard.press('Escape')
    await page.getByRole('button', { name: '关闭 AI 对话' }).click()
    const preparation = await page.evaluate(modelId => window.whomi.ai.prepareAnalysis({ conversationId: '1', modelId }), model.id)
    expect(preparation).toMatchObject({ selfName: '本人', totalMessages: 1, analyzableMessages: 1 })
    expect(requests).toHaveLength(0)
    const task = await page.evaluate(token => window.whomi.ai.confirmAnalysis({ token, requestId: 'analysis-one' }), preparation.token)
    await expect.poll(() => page.evaluate(id => window.whomi.ai.getAnalysis(id), task.id), { timeout: 30000 }).toMatchObject({ state: 'completed', analyzedMessages: 1, usage: { inputTokens: 40, outputTokens: 20 } })
    expect(readTurns(requests[1].input)).toMatchObject([{ result: { status: 'ok', nextCursor: null,
      messages: [{ id: '1', speaker: '我', time: null, text: '明晚九点我听你讲' }] } }])
    const report = await page.evaluate(id => window.whomi.ai.getReport(id), task.id)
    expect(report).toMatchObject({ format: 'conversation-insights-markdown-v1', markdown: expect.stringContaining('你们商量了见面的时间。') })
    expect(report.citations).toEqual(['c1', 'c2'].map(id => ({
      id, conversationId: task.conversationId, sources: [{ messageId: '1', revision: expect.stringMatching(/^[0-9a-f]{64}$/) }],
    })))
    const thread = await page.evaluate(() => window.whomi.ai.openThread('1'))
    await page.getByRole('button', { name: '选择消息', exact: true }).click()
    const reference = page.getByRole('option', { name: '本人：明晚九点我听你讲' })
    await reference.click()
    await page.screenshot({ path: join(evidence, '00-selection-cancel.png') })
    const log = page.getByRole('log', { name: 'AI 对话记录' })
    const answer = log.getByText('这段示例中，你约定了一个明确的时间。', { exact: true })
    await test.step('clear and restore the selected reference', async () => {
      await reference.click()
      await expect(page.locator('.message[aria-selected="true"]')).toHaveCount(0)
      await reference.click()
      await expect(reference).toHaveAttribute('aria-selected', 'true')
    })
    await test.step('send the referenced question and observe acceptance', async () => {
      await page.getByRole('button', { name: 'AI 对话', exact: true }).click()
      await chatEditor(page).fill('我做了什么？')
      await page.getByRole('button', { name: '发送给 AI' }).click()
      await expect(chatEditor(page)).toHaveText('')
    })
    await test.step('check the displayed reply and saved turn', async () => {
      await expect(answer).toBeInViewport({ timeout: 30000 })
      await expect.poll(async () => (await page.evaluate(id => window.whomi.ai.getThread(id), thread.id)).turns[0], { timeout: 30000 }).toMatchObject({ state: 'completed', referenceIds: ['1'], usage: { inputTokens: 20, outputTokens: 10 } })
    })
    await expect(page.getByText('在右侧继续对话', { exact: true })).toHaveCount(0)
    await expect(page.locator('.conversation-ai-header')).not.toContainText('虚构会话')
    await page.screenshot({ path: join(evidence, '02-conversation.png') })
    await log.getByRole('button', { name: /^输出 10 token\b/ }).click()
    await expect(page.getByRole('region', { name: '生成统计' })).toContainText('模型生成速度')
    await expect(page.getByRole('region', { name: '生成统计' })).toContainText('example')
    await page.screenshot({ path: join(evidence, '03-token-statistics.png'), animations: 'disabled' })
    await page.keyboard.press('Escape')
    await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(574, 800))
    await expect(page.getByRole('textbox', { name: '向 AI 提问' })).toBeVisible()
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
    await page.screenshot({ path: join(evidence, '04-conversation-narrow.png') })
    await chatEditor(page).fill('第一条对话的草稿')
    await page.getByRole('button', { name: '新建 AI 对话' }).click()
    await expect(chatEditor(page)).toHaveText('')
    await expect(answer).toHaveCount(0)
    await chatEditor(page).fill('独立对话的问题')
    await page.getByRole('button', { name: '发送给 AI' }).click()
    await expect(answer).toBeInViewport()
    const list = await page.evaluate(() => window.whomi.ai.listThreads('1'))
    expect(list).toHaveLength(2)
    expect(list.map(item => item.title)).toEqual(expect.arrayContaining(['我做了什么？', '独立对话的问题']))
    await page.getByRole('button', { name: '显示对话列表' }).click()
    await page.getByRole('navigation', { name: 'AI 对话列表' }).getByRole('button', { name: '我做了什么？', exact: true }).click()
    await expect(chatEditor(page)).toHaveText('第一条对话的草稿')
    await expect(log.getByText('我做了什么？', { exact: true })).toBeInViewport()
    await expect(log).not.toContainText('独立对话的问题')
    for (const width of [1280, 960, 360]) {
      await application.evaluate(({ BrowserWindow }, width) => { const window = BrowserWindow.getAllWindows()[0]; window.setMinimumSize(320, 320); window.setSize(width, 800) }, width)
      const close = page.getByRole('button', { name: '关闭 AI 对话' })
      const bounds = await close.boundingBox()
      expect(bounds.y).toBeGreaterThanOrEqual(36)
      expect(await close.evaluate(element => { const bounds = element.getBoundingClientRect(); return element.contains(document.elementFromPoint(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2)) })).toBe(true)
      await close.click()
      await expect(page.getByRole('textbox')).toHaveCount(0)
      await page.getByRole('button', { name: 'AI 对话', exact: true }).click()
      await expect(chatEditor(page)).toHaveText('第一条对话的草稿')
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
      if (width === 360) {
        const composer = page.locator('[data-composer-inputbar]')
        await expect(answer).toBeInViewport()
        await expect.poll(async () => {
          const sidebarRight = await page.locator('.sidebar').evaluate(element => element.getBoundingClientRect().right)
          const [body, input] = await Promise.all([answer.boundingBox(), composer.boundingBox()])
          return Math.min(body.x, input.x) - sidebarRight
        }).toBeGreaterThanOrEqual(8)
      }
      await page.screenshot({ path: join(evidence, `05-thread-${width}.png`), animations: 'disabled' })
      if (width === 1280) {
        await page.getByRole('button', { name: '显示对话列表' }).click()
        await expect(page.getByRole('navigation', { name: 'AI 对话列表' })).toBeVisible()
        await page.screenshot({ path: join(evidence, '06-thread-history.png'), animations: 'disabled' })
        await expect.poll(() => page.locator('.reader-heading-row h1').evaluate(element => element.getBoundingClientRect().width)).toBeGreaterThanOrEqual(100)
        await page.getByRole('button', { name: '收起对话列表' }).click()
      }
    }
    expect(requests.every(value => value.authorization === 'Bearer test-only-key')).toBe(true)
    expect(requests.slice(0, 2).every(value => value.input.tools?.length === 1 && value.input.tools[0].function.name === 'read_messages')).toBe(true)
    expect(requests.slice(2).every(value => !(value.input.tools?.length))).toBe(true)
    await application.close()
    const sessions = join(directory, 'ai-runtime', 'sessions')
    const sessionFiles = async () => (await readdir(sessions, { recursive: true })).filter(name => name.endsWith('.jsonl'))
    const beforeRestart = await sessionFiles()
    expect.soft(beforeRestart).toHaveLength(1) // 只有洞察需要跨进程断点
    const legacy = join(sessions, 'a'.repeat(64))
    await mkdir(legacy)
    await writeFile(join(legacy, '2026-12-01T01-02-03-456Z_0196be7e-4626-7e26-b195-dea20186f499.jsonl'), '合成旧问答')
    application = await electron.launch({ args: [resolve('out/main/index.cjs'), '--whomi-runtime-test'], env: { ...process.env, WHOMI_RUNTIME_TEST: directory } })
    const restarted = await application.firstWindow()
    expect((await restarted.evaluate(id => window.whomi.ai.getThread(id), thread.id)).turns).toHaveLength(1)
    expect(await restarted.evaluate(() => window.whomi.ai.listThreads('1'))).toHaveLength(2)
    expect(await restarted.evaluate(id => window.whomi.ai.getReport(id), task.id)).toEqual(report)
    expect.soft(await sessionFiles()).toEqual(beforeRestart)
    await restarted.evaluate(id => window.whomi.ai.deleteThread('1', id), thread.id)
    expect(await restarted.evaluate(() => window.whomi.ai.listThreads('1'))).toHaveLength(1)
    expect.soft(await sessionFiles()).toHaveLength(1)
    await restarted.evaluate(() => window.whomi.deleteConversation('1'))
    expect(await sessionFiles()).toEqual([])
  } finally {
    await application?.close()
    server.closeAllConnections(); await new Promise(resolve => server.close(resolve))
    await rm(directory, { recursive: true, force: true })
  }
})
