import { test, expect, _electron as electron } from '@playwright/test'
import { createServer } from 'node:http'
import { cp, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { activeJournal, operationSlice } from './fixtures/journal.mjs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { meetingChat } from './fixtures/pi-insight-model.mjs'

test('洞察失败首屏显示服务原因或未知错误，并可复制错误和定位每次尝试的日志', async ({}, info) => {
  test.setTimeout(240_000)
  const apiKey = 'only-for-this-desktop-test'
  const chat = meetingChat(8)
  chat.messages = chat.messages.slice(0, 8)
  const cases = [
    { status: 400, detail: 'Function tools with reasoning are not supported on Chat Completions.' },
    { status: 400, detail: 'Request rejected: unsupported parameter reasoning_effort' },
    { status: 403, detail: '当前套餐额度已用完' },
    { status: 400, detail: Array.from({ length: 8 }, (_, i) => '第 ' + (i + 1) + ' 项：' + '所选模型不支持这个参数。'.repeat(6)).join('\n') },
    { status: 503, expected: '模型服务返回 HTTP 503' },
    { status: 200, expected: '发生未知错误' },
  ]
  let attempt = 0, echo
  const server = createServer((request, response) => {
    request.resume()
    const { status, detail } = cases[attempt]
    if (status === 200) {
      response.writeHead(200, { 'Content-Type': 'text/event-stream' })
      response.end('data: ' + JSON.stringify({ id: 'partial', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }] }) + '\n\n')
    } else {
      response.writeHead(status, { 'Content-Type': 'application/json' })
      response.end(JSON.stringify({ error: detail ? { code: 'future.provider_code', message: detail + '\nReceived arguments:\n' + echo } : {} }))
    }
  })
  const root = await realpath(tmpdir())
  const directory = await realpath(await mkdtemp(join(root, 'whomi-runtime-issue46-')))
  let app, page
  const launch = () => electron.launch({
    args: [resolve(process.env.WHOMI_DESKTOP_TEST_ENTRY ?? 'out/main/index.cjs'), '--whomi-runtime-test'],
    env: { ...process.env, WHOMI_RUNTIME_TEST: directory },
  })
  try {
    await new Promise((done, reject) => server.once('error', reject).listen(0, '127.0.0.1', done))
    const file = join(directory, '合成会话.json')
    const privateValues = [apiKey, 'sk-test-issue46', 'sample46@example.invalid', 'https://example.invalid/v1?key=private46', file, directory, 'Received arguments:', ...chat.messages.map(item => item.content)]
    echo = JSON.stringify(privateValues)
    const assertPrivate = value => {
      for (const secret of privateValues) {
        expect(value).not.toContain(secret)
        if (secret.includes('\\')) expect(value).not.toContain(secret.replaceAll('\\', '/'))
      }
    }
    await writeFile(file, JSON.stringify(chat))
    await writeFile(join(directory, 'probe.cjs'), 'module.exports = () => async () => true')
    app = await launch()
    page = await app.firstWindow()
    await page.evaluate(async ({ baseUrl, apiKey }) => {
      const api = window.whomi.settings
      const provider = await api.saveProvider({ name: '受控模型服务', baseUrl, apiKey, enabled: true })
      const model = await api.saveModel({ providerId: provider.id, model: 'example', label: '测试模型', contextWindow: 16000, maxTokens: 2000, enabled: true })
      await api.selectModel('analysis', model.id)
    }, { baseUrl: 'http://127.0.0.1:' + server.address().port + '/v1', apiKey })
    await app.close()
    app = await launch()
    page = await app.firstWindow()
    await page.emulateMedia({ reducedMotion: 'reduce' })
    const button = name => page.getByRole('button', { name, exact: true })
    await app.evaluate(({ dialog, shell }, file) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [file] })
      globalThis.openedInsightLogs = []
      shell.openPath = async () => { throw Error('Unexpected attempt to open the log with an editor') }
      shell.showItemInFolder = path => { globalThis.openedInsightLogs.push(path) }
    }, file)
    await button('导入会话').click()
    await button('选择文件').click()
    await button('打开会话').click()
    const identity = page.getByRole('dialog', { name: '选择本人' })
    await identity.getByRole('radio', { name: /合成本人/ }).check()
    await identity.getByRole('button', { name: '设为本人' }).click()
    await expect(identity).toHaveCount(0)
    await button('会话洞察').click()
    const attempts = []
    const logs = join(directory, 'logs')
    for (const [index, failure] of cases.entries()) {
      attempt = index
      await button(index === 0 ? '开始洞察' : '重试').click()
      const notice = page.getByRole('region', { name: '异常提醒' })
      const expected = failure.detail ?? failure.expected
      const detail = notice.locator('.insight-notice-message')
      // A 503 may take two automatic retries before this attempt's final message appears.
      await expect(detail).toHaveText(expected, { timeout: 40_000 })
      await expect(detail).toBeVisible()
      expect(await detail.textContent()).toBe(expected)
      const task = await page.evaluate(async () => (await window.whomi.ai.listAnalyses())[0])
      expect(task).toMatchObject({ state: 'failed', error: expected, failureAtMs: expect.any(Number), failureOperationId: expect.any(String) })
      await expect(notice.getByRole('alert')).toHaveText('洞察 #' + task.id + ' 生成失败')
      await expect(notice.getByRole('button', { name: /重试|展开详情/ })).toHaveCount(0)
      if (index === 1) {
        await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(960, 640))
        await expect.poll(() => page.evaluate(() => [innerWidth, innerHeight])).toEqual([960, 640])
      }
      const copy = notice.getByRole('button', { name: '复制错误' })
      const open = notice.getByRole('button', { name: '定位本次操作日志' })
      for (const element of [detail, copy, open]) await expect(element).toBeInViewport()
      if (expected.length > 180) {
        expect(await detail.evaluate(node => node.scrollHeight > node.clientHeight)).toBe(true)
        await notice.getByRole('button', { name: '展开全文' }).click()
        expect(await detail.evaluate(node => node.scrollHeight <= node.clientHeight + 1)).toBe(true)
        await notice.getByRole('button', { name: '收起', exact: true }).click()
      }
      assertPrivate(await notice.innerText())
      if (index === 1) {
        await open.focus()
        await page.keyboard.press('Tab')
        await expect(copy).toBeFocused()
      } else await copy.hover()
      await expect(notice.getByRole('tooltip').filter({ hasText: '复制错误' })).toBeInViewport({ ratio: 1 })
      await page.screenshot({ path: info.outputPath('copy-hint-' + (index + 1) + '.png'), animations: 'disabled' })
      await copy.click()
      await expect(notice.getByRole('button', { name: '已复制' })).toBeVisible()
      await expect(notice.getByRole('status')).toHaveText('已复制')
      // Windows 剪贴板会把多行纯文本的换行符规范为 \r\n。
      expect((await app.evaluate(({ clipboard }) => clipboard.readText())).replaceAll('\r\n', '\n')).toBe(expected)
      await expect.poll(async () => (await activeJournal(logs)).some(r => r.opId === task.failureOperationId && r.event === 'op.end')).toBe(true)
      await open.click()
      const opened = () => app.evaluate(() => globalThis.openedInsightLogs)
      await expect.poll(opened).toHaveLength(index + 1)
      const path = (await opened())[index]
      expect(path).toBe(join(logs, 'exports', 'operation-' + task.failureOperationId + '.jsonl'))
      const rows = await operationSlice(path, task.failureOperationId, 'failed')
      const lastModel = rows.findLast(r => r.opId === task.failureOperationId && r.event === 'model.request.end')
      expect(lastModel).toMatchObject({ proc: 'agent', lvl: 'ERROR', err: { httpStatus: failure.status, responseReceived: true } })
      if (failure.detail) expect(lastModel.err).toMatchObject({ detail: failure.detail, providerCode: 'future.provider_code' })
      const records = await activeJournal(logs)
      expect(records).toContainEqual(expect.objectContaining({ failureId: lastModel.failureId, event: 'model.request.end' }))
      for (const visible of [records, rows]) assertPrivate(JSON.stringify(visible).replaceAll('\\\\', '\\'))
      await info.attach('attempt-' + (index + 1) + '.jsonl', { path, contentType: 'application/x-ndjson' })
      await page.screenshot({ path: info.outputPath('failure-' + (index + 1) + '.png'), animations: 'disabled' })
      attempts.push({ id: task.id, operationId: task.failureOperationId, path })
      await notice.getByRole('button', { name: '关闭提醒' }).click()
      await expect(detail).toHaveCount(0)
    }
    expect(new Set(attempts.map(item => item.id)).size).toBe(1)
    expect(new Set(attempts.map(item => item.operationId)).size).toBe(cases.length)
    await page.evaluate(async () => {
      const settings = window.whomi.settings
      const { models, selectedModels } = await settings.get()
      const model = models.find(item => item.id === selectedModels.analysis)
      await settings.saveModel({ id: model.id, providerId: model.providerId, model: model.model, label: model.label,
        enabled: true, contextWindow: 32000, maxTokens: model.maxTokens })
    })
    await button('重试').click()
    const notice = page.getByRole('region', { name: '异常提醒' })
    await expect(notice).toContainText('模型配置已更新')
    await notice.getByRole('button', { name: '定位本次操作日志' }).click()
    await expect.poll(() => app.evaluate(() => globalThis.openedInsightLogs)).toHaveLength(cases.length + 1)
    const path = await app.evaluate(() => globalThis.openedInsightLogs.at(-1))
    const id = basename(path, '.jsonl').slice('operation-'.length)
    const rows = await operationSlice(path, id, 'failed')
    expect(attempts.map(item => item.operationId)).not.toContain(id)
    expect(rows).toContainEqual(expect.objectContaining({ opId: id, event: 'insight.prepare_failed', err: expect.objectContaining({ code: 'MODEL_CHANGED' }) }))
    await info.attach('resume-preparation.jsonl', { path, contentType: 'application/x-ndjson' })
    const previous = await page.evaluate(taskId => window.whomi.ai.getAnalysis(taskId), attempts[0].id)
    expect(previous).toMatchObject({ state: 'failed', failureOperationId: attempts.at(-1).operationId, error: cases.at(-1).expected })
  } catch (error) {
    if (page && !page.isClosed()) await page.screenshot({ path: info.outputPath('failure.png') }).catch(() => {})
    throw error
  } finally {
    await app?.close()
    await new Promise(done => server.close(done))
    for (const name of ['logs', 'Crashpad']) await cp(join(directory, name), info.outputPath(name), { recursive: true }).catch(error => {
      if (error.code !== 'ENOENT') throw error
    })
    if (dirname(directory) === root && basename(directory).startsWith('whomi-runtime-issue46-')) await rm(directory, { recursive: true, force: true })
  }
})
