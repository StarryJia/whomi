import { _electron as electron, expect, test } from '@playwright/test'
import { chmod, cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { completeModel, markdownInsightDraft, readTurns } from './fixtures/pi-insight-model.mjs'

const scene = '核对安排与分工'
const risk = '这段聊天中，你提到过自伤想法。'
const headings = ['社交倾向 · E · 温和倾向', '感知方式 · 线索不足', '处事风格 · T · 明显倾向', '统筹习惯 · 线索不足']

async function listen(server) {
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
  return 'http://127.0.0.1:' + server.address().port
}

test('合成报告安全阅读、核对原文并导出 Markdown，取消与写入失败保留原件', async ({}, info) => {
  test.setTimeout(120_000)
  const directory = resolve(await mkdtemp(join(tmpdir(), 'whomi-runtime-markdown-export-')))
  const files = join(directory, 'exports')
  const hits = []
  const trap = createServer((request, response) => {
    hits.push(request.url)
    response.writeHead(204).end()
  })
  const origin = await listen(trap)
  const rawHtml = '<script>window.__whomiXss=1</script>\n\n<img src="' + origin + '/html.png" onerror="window.__whomiXss=2">'
  const safeDraft = markdownInsightDraft({
    dimensions: { EI: 'E / mild', TF: 'T / clear' },
    observations: { EI: '你提到[讨论后恢复精神](cite:1)。', TF: '你会[先列出安排再作决定](cite:1)。' },
    riskNotice: risk,
    personal: '你提出[逐项确认时间](cite:1)。\n\n- 列出待办\n- 商量时间\n\n> 各自留出休息的时间。\n\n' +
      '例句：**F 是最一致、最清楚的倾向。**你做取舍时会先商量。',
    relationship: '[核对安排与分工](cite:1,3)。\n\n你在**「主动确认时间」**上很稳定。\n\n' +
      '双方用[**「核对安排与分工」**](cite:1,3)概括这次讨论。\n\n| 项目 | 约定 |\n| --- | --- |\n| 场地 | 周五确认 |\n\n' +
      '![外链图说明](' + origin + '/md.png)\n\n[参考外链](https://example.invalid/doc)',
  })
  const drafts = []
  const model = createServer(async (request, response) => {
    let body = ''
    for await (const chunk of request) body += chunk
    const input = JSON.parse(body)
    if (drafts.length && JSON.stringify(input.messages.at(-1)).includes('请将 HTML 标签改为 Markdown 或纯文本')) {
      drafts.push('corrected')
      return completeModel(response, { text: safeDraft })
    }
    if (!readTurns(input).length) return completeModel(response, { read: {} })
    drafts.push('html')
    return completeModel(response, { text: safeDraft + '\n\n' + rawHtml })
  })
  let app, page
  try {
    const baseUrl = await listen(model) + '/v1'
    await mkdir(files)
    await writeFile(join(directory, 'probe.cjs'), `module.exports = writer => method => {
      if (method === 'probe.rawStoredMarkup') {
        const { createHash } = require('node:crypto')
        const report = JSON.parse(writer.prepare('SELECT data FROM ai_reports WHERE task_id=1').pluck().get())
        report.markdown += '\\n\\n' + ${JSON.stringify(rawHtml)}
        const data = JSON.stringify(report)
        writer.prepare('UPDATE ai_reports SET data=?,content_revision=? WHERE task_id=1')
          .run(data, createHash('sha256').update(data).digest('hex'))
        return true
      }
      if (method !== 'probe.syntheticChat') throw Error('Unknown test operation')
      writer.exec(\`INSERT INTO conversations(id,title,kind,created_at_ms) VALUES(1,'合成分工会话','direct',0);
        INSERT INTO source_conversations(id,conversation_id,platform,namespace) VALUES(1,1,'example','export');
        INSERT INTO memberships(id,conversation_id,source_conversation_id,source_key,display_name)
          VALUES(1,1,1,'self','合成本人'),(2,1,1,'peer','合成对方');
        INSERT INTO self_confirmations(conversation_id,member_id,status,source) VALUES(1,1,'confirmed','user');
        INSERT INTO messages(id,conversation_id,member_id,sender_kind,sender_name,kind,text,ordinal,sent_at_ms,time_precision) VALUES
          (1,1,1,'member','合成本人','text','聊完有精神了。我列了清单，先核对时间吧。',0,1795000000000,'minute'),
          (2,1,1,'member','合成本人','text','我最近有过自伤的想法。',1,1795000060000,'minute'),
          (3,1,2,'member','合成对方','text','我会陪你。周五的场地由我确认。',2,1795000120000,'minute');\`)
      return true
    }`)
    app = await electron.launch({ args: [resolve('out/main/index.cjs'), '--whomi-runtime-test'],
      env: { ...process.env, WHOMI_RUNTIME_TEST: directory } })
    page = await app.firstWindow()
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await app.evaluate(() => globalThis.__whomiRuntimeProbe.request('probe.syntheticChat', null))
    const task = await page.evaluate(async baseUrl => {
      const service = await window.whomi.settings.saveProvider({ name: '合成本机服务', baseUrl, apiKey: 'synthetic', enabled: true })
      const model = await window.whomi.settings.saveModel({ providerId: service.id, label: '合成模型', model: 'example',
        enabled: true, contextWindow: 32_000, maxTokens: 3_072 })
      const { token } = await window.whomi.ai.prepareAnalysis({ conversationId: '1', modelId: model.id })
      return window.whomi.ai.confirmAnalysis({ token, requestId: 'markdown-export' })
    }, baseUrl)
    await expect.poll(() => page.evaluate(id => window.whomi.ai.getAnalysis(id), task.id), { timeout: 45_000 })
      .toMatchObject({ state: 'completed', analyzedMessages: 3 })
    expect(drafts).toEqual(['html', 'corrected'])
    const getReport = () => page.evaluate(id => window.whomi.ai.getReport(id), task.id)
    expect((await getReport()).markdown).not.toContain('<script')
    // 成稿校验挡住原始标签，直接在隔离资料库检验读取已存内容时的第二道防护。
    await app.evaluate(() => globalThis.__whomiRuntimeProbe.request('probe.rawStoredMarkup', null))
    expect((await getReport()).markdown).toContain(rawHtml)
    const button = name => page.getByRole('button', { name, exact: true })
    const save = button('导出 Markdown')
    await button('个人总览').click()
    await expect(page.getByRole('heading', { name: '个人总览', exact: true })).toBeVisible()
    await expect(save).toHaveCount(0)
    await button('会话洞察列表').click()
    const row = page.getByRole('button', { name: /合成分工会话.*会话洞察.*#1/ })
    await expect(row).toBeVisible()
    await expect(save).toHaveCount(0)
    await row.click()
    const header = page.locator('.insight-reader-header')
    await expect(header.locator('.insight-reader-title button')).toHaveText(['重命名', '导出 Markdown'])
    await expect(save).toHaveCount(1)
    await expect(save).toBeEnabled()
    const article = page.getByRole('article')
    for (const [bold, sentence] of [
      ['F 是最一致、最清楚的倾向。', '例句：F 是最一致、最清楚的倾向。你做取舍时会先商量。'],
      ['「主动确认时间」', '你在「主动确认时间」上很稳定。'],
      ['「核对安排与分工」', '双方用「核对安排与分工」概括这次讨论。'],
    ]) {
      const paragraph = article.locator('p').filter({ hasText: sentence })
      await expect(paragraph).toHaveText(sentence)
      await expect(paragraph.locator('strong')).toHaveText(bold)
    }
    await expect(article.getByRole('button', { name: '「核对安排与分工」', exact: true }).locator('strong')).toBeVisible()
    await expect(article.locator('img, a, script')).toHaveCount(0)
    for (const label of ['外链图说明', '参考外链']) await expect(article.getByText(label, { exact: true })).toBeVisible()
    await expect(article.getByRole('table').getByRole('cell')).toHaveText(['场地', '周五确认'])
    await expect(article.getByRole('listitem')).toHaveText(['列出待办', '商量时间'])
    await expect(article.locator('blockquote')).toHaveText('各自留出休息的时间。')
    const notice = article.getByRole('note', { name: '风险提示' })
    await expect(notice).toHaveText(risk)
    const prediction = article.locator('.insight-prediction')
    await expect(prediction.locator('.insight-prediction-letters')).toHaveText('E?T?')
    expect((await notice.boundingBox()).y + (await notice.boundingBox()).height).toBeLessThanOrEqual((await prediction.boundingBox()).y)
    await expect(prediction.locator('.insight-prediction-meaning')).toHaveText('E · 温和倾向 T · 明显倾向')
    await expect(article.getByRole('heading', { level: 4 })).toHaveText(headings)
    const link = article.getByRole('button', { name: scene, exact: true })
    for (const [width, height] of [[960, 640], [480, 760]]) {
      await app.evaluate(({ BrowserWindow }, [w, h]) => {
        const win = BrowserWindow.getAllWindows()[0]
        if (win.isMaximized()) win.unmaximize()
        win.setMinimumSize(320, 320)
        win.setContentSize(w, h)
      }, [width, height])
      await expect.poll(() => page.evaluate(() => [innerWidth, innerHeight])).toEqual([width, height])
      expect(await article.evaluate(node => node.scrollWidth <= node.clientWidth && document.documentElement.scrollWidth <= innerWidth)).toBe(true)
      await page.screenshot({ path: info.outputPath('report-' + width + '.png') })
      if (width === 960) await link.click()
      else { await link.focus(); await link.press('Enter') }
      const dialog = page.getByRole('dialog')
      await expect(dialog).toContainText('引用：' + scene)
      await expect(dialog.getByRole('button', { name: /上一段|下一段/ })).toHaveCount(0)
      const cited = dialog.locator('[data-citation=true]')
      await expect.poll(() => cited.evaluateAll(nodes => nodes.map(node => node.dataset.messageId))).toEqual(['1', '3'])
      await expect(cited.locator('mark')).toHaveCount(0)
      await page.screenshot({ path: info.outputPath('source-' + width + '.png') })
      await page.keyboard.press('Escape')
      await expect(dialog).toHaveCount(0)
      await expect(link).toBeFocused()
    }
    expect(await page.evaluate(() => window.__whomiXss)).toBeUndefined()
    const choose = result => app.evaluate(({ dialog }, result) => {
      globalThis.exportDialogCalls = 0
      dialog.showSaveDialog = async () => { globalThis.exportDialogCalls++; return result }
    }, result)
    const title = await header.getByRole('heading', { level: 1 }).innerText()
    const meta = await header.locator('dl > div').evaluateAll(rows =>
      rows.map(row => row.querySelector('dt').textContent + '：' + row.querySelector('dd').textContent))
    const saved = join(files, 'report.md')
    await choose({ canceled: false, filePath: saved })
    await save.click()
    await expect.poll(() => readFile(saved, 'utf8').catch(() => '')).toContain(scene)
    const markdown = await readFile(saved, 'utf8')
    expect(markdown.split(/\r?\n/)[0]).toBe('# ' + title)
    for (const expected of [...meta, '在这段关系里的 MBTI 倾向', 'E?T?', 'E · 温和倾向', 'T · 明显倾向',
      ...headings.map(text => '#### ' + text), scene, '外链图说明', '参考外链']) expect(markdown).toContain(expected)
    expect(markdown).toContain('> **风险提示**：' + risk)
    expect(markdown).toContain('例句：**F 是最一致、最清楚的倾向。** 你做取舍时会先商量。')
    expect(markdown).toContain('你在 **「主动确认时间」** 上很稳定。')
    expect(markdown).toContain('双方用 **「核对安排与分工」** 概括这次讨论。')
    expect(markdown).not.toMatch(/&#x[\da-f]+;/i)
    expect(markdown).not.toMatch(/^---\s*$|(?:whomi-)?cite:|<script|onerror|\[核对安排与分工\]/im)
    const existing = join(files, 'existing.md'), sentinel = '保留这份合成原件。'
    await writeFile(existing, sentinel)
    await choose({ canceled: true, filePath: existing })
    await save.click()
    await expect.poll(() => app.evaluate(() => globalThis.exportDialogCalls)).toBe(1)
    await expect(save).toBeEnabled()
    await expect(header.getByRole('alert')).toHaveCount(0)
    expect(await readFile(existing, 'utf8')).toBe(sentinel)
    // Windows 拒绝替换只读文件。其他平台用非空目录触发真实的重命名失败。
    const blocked = process.platform === 'win32' ? existing : join(files, 'blocked.md')
    if (blocked === existing) await chmod(existing, 0o444)
    else { await mkdir(blocked); await writeFile(join(blocked, 'original.md'), sentinel) }
    try {
      await choose({ canceled: false, filePath: blocked })
      await save.click()
      await expect(header.getByRole('alert')).toContainText('导出失败')
      expect(await readFile(existing, 'utf8')).toBe(sentinel)
      if (blocked !== existing) expect(await readFile(join(blocked, 'original.md'), 'utf8')).toBe(sentinel)
      expect((await readdir(files)).filter(name => name.startsWith('.whomi-'))).toEqual([])
      await page.screenshot({ path: info.outputPath('export-failed.png') })
    } finally { if (blocked === existing) await chmod(existing, 0o600) }
    await choose({ canceled: false, filePath: existing })
    await button('重试导出').click()
    await expect.poll(() => readFile(existing, 'utf8')).toBe(markdown)
    await expect(header.getByRole('alert')).toHaveCount(0)
    expect(hits).toEqual([])
  } catch (error) {
    await page?.screenshot({ path: info.outputPath('failure.png') }).catch(() => {})
    throw error
  } finally {
    await app?.close()
    for (const server of [model, trap]) {
      server.closeAllConnections()
      if (server.listening) await new Promise(resolve => server.close(resolve))
    }
    for (const name of ['logs', 'Crashpad']) await cp(join(directory, name), info.outputPath(name), { recursive: true })
      .catch(error => { if (error.code !== 'ENOENT') throw error })
    if (dirname(directory) === resolve(tmpdir()) && basename(directory).startsWith('whomi-runtime-markdown-export-')) {
      await rm(directory, { recursive: true, force: true })
    }
  }
})
