import { _electron as electron, expect, test } from '@playwright/test'
import { execFile } from 'node:child_process'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { access as fileAccess, copyFile, cp, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import { activeJournal, jsonlRecords, operationSlice } from './fixtures/journal.mjs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { DatabaseSync } from 'node:sqlite'
import { schemaVersion } from '../../electron/data/db/schema.ts'
import { defaultProcessing } from '../../src/shared/settings-contract.ts'
import { completeModel } from './fixtures/pi-insight-model.mjs'

const invoke = promisify(execFile)
const explorerScript = fileURLToPath(new URL('./fixtures/windows-explorer.ps1', import.meta.url))
const accessScript = fileURLToPath(new URL('./fixtures/windows-log-access.ps1', import.meta.url))

test('replays an unacknowledged ERROR from a real data utility process on the next boot', async ({}, info) => {
  const profile = await realpath(await mkdtemp(join(tmpdir(), 'whomi-runtime-child-logs-')))
  const logs = join(profile, 'logs'), pending = join(logs, '.pending')
  const launch = () => electron.launch({ args: [resolve('out/main/index.cjs'), '--whomi-runtime-test'],
    env: { ...process.env, WHOMI_RUNTIME_TEST: profile } })
  let app
  try {
    await writeFile(join(profile, 'probe.cjs'), 'module.exports = () => async () => true')
    app = await launch()
    await app.firstWindow()
    const { bootId } = (await activeJournal(logs)).find(row => row.event === 'app.start')
    const failureId = await app.evaluate(async ({ utilityProcess }, { entry, database, install, bootId }) => {
      const child = utilityProcess.fork(entry, [database], { stdio: ['ignore', 'ignore', 'pipe'],
        env: { ...process.env, WHOMI_LOG_ROOT: install, WHOMI_LOG_BOOT: bootId, WHOMI_LOG_INSTANCE: 'unacknowledged-data' } })
      child.stderr?.pipe(process.stderr, { end: false })
      return new Promise((resolve, reject) => {
        let id
        // Consume only the request reply; main never ingests or acknowledges this child's logs.
        child.on('message', message => {
          if (message.id !== 1) return
          id = message.error?.failureId
          child.kill()
        })
        child.once('exit', code => id ? resolve(id) : reject(Error('Data process exited without a request failure: ' + code)))
        child.postMessage({ id: 1, method: 'aiStorage', payload: ['getAnalysis', ['1']] })
      })
    }, { entry: resolve('out/main/data/entry.cjs'), database: join(profile, 'isolated-database'), install: profile, bootId })
    const files = await readdir(pending)
    expect(files).toHaveLength(1)
    const spool = join(pending, files[0])
    await copyFile(spool, info.outputPath('unacknowledged.jsonl'))
    const record = JSON.parse(await readFile(spool, 'utf8'))
    expect(record).toMatchObject({ proc: 'data', lvl: 'ERROR', event: 'db.request.failed', failureId, err: { code: 'INVALID_TASK' } })
    expect((await activeJournal(logs)).filter(row => row.failureId === failureId)).toEqual([])
    await app.close(); app = undefined
    app = await launch()
    await app.firstWindow()
    expect((await activeJournal(logs)).filter(row => row.failureId === failureId)).toMatchObject([
      { procInst: record.procInst, bootId: record.bootId, srcSeq: record.srcSeq, lvl: 'ERROR', event: record.event },
    ])
    expect(await readdir(pending)).toEqual([])
  } finally {
    await app?.close()
    if (dirname(profile) === await realpath(tmpdir()) && basename(profile).startsWith('whomi-runtime-child-logs-')) {
      await rm(profile, { recursive: true, force: true })
    }
  }
})

test('Windows data storage and import use installation logs across data changes and write permission failures', async ({}, info) => {
  test.skip(process.platform !== 'win32', 'Requires Windows file permissions.')
  test.setTimeout(120_000)
  const profile = await realpath(await mkdtemp(join(tmpdir(), 'whomi-runtime-error-logs-')))
  const dataRoot = resolve('release/desktop-log-fixtures')
  await mkdir(dataRoot, { recursive: true })
  const data = await realpath(await mkdtemp(join(dataRoot, 'feedback-')))
  const source = join(profile, 'synthetic-broken-export.json')
  const packaged = process.env.WHOMI_PACKAGED_EXECUTABLE
  const install = packaged ? await realpath(await mkdtemp(join(tmpdir(), 'whomi-test-log-install-'))) : profile
  const logs = join(install, 'logs')
  const executablePath = packaged ? join(install, basename(packaged)) : undefined
  const privateMarker = 'SYNTHETIC-CHAT-AND-CREDENTIAL'
  const outputLimit = 32_768
  let insightRequests = 0
  let app, page, restoreAccess = false, nativeFolderPending = false
  const server = createServer((request, response) => {
    let body = ''
    request.on('data', chunk => { body += chunk })
    request.on('end', () => {
      const input = JSON.parse(body)
      if (!input.tools?.some(tool => tool.function.name === 'read_messages')) {
        response.writeHead(401, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: { message: privateMarker } }))
        return
      }
      insightRequests++
      completeModel(response, { read: insightRequests === 1 ? {} : { messageId: '1' },
        usage: { prompt_tokens: 40, completion_tokens: 10 } })
    })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const button = name => page.getByRole('button', { name, exact: true })
  async function launch() {
    app = await electron.launch({ executablePath, args: executablePath ? ['--whomi-runtime-test'] : [resolve('out/main/index.cjs'), '--whomi-runtime-test'],
      env: { ...process.env, WHOMI_RUNTIME_TEST: profile } })
    page = await app.firstWindow()
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await app.evaluate(({ shell, dialog }, { file, nativeFolder }) => {
      globalThis.logOpens = []
      shell.showItemInFolder = path => { globalThis.logOpens.push({ path, selected: true }) }
      const open = shell.openPath
      shell.openPath = async path => {
        const result = path === nativeFolder ? await open(path) : ''
        globalThis.logOpens.push({ path, result })
        return result
      }
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [file] })
    }, { file: source, nativeFolder: nativeFolderPending ? logs : null })
  }
  async function openStorage() {
    await button('设置').click()
    await page.getByRole('tab', { name: '关于 Whomi', exact: true }).click()
    await expect(page.getByRole('region', { name: '关于 Whomi', exact: true }).getByRole('button', { name: /日志/ })).toHaveCount(0)
    await page.getByRole('tab', { name: '数据存储', exact: true }).click()
    const storage = page.getByRole('region', { name: '数据存储', exact: true })
    await expect(storage.getByRole('button', { name: '定位本次运行日志', exact: true })).toBeVisible()
    await expect(storage.getByRole('button', { name: '打开错误日志目录', exact: true })).toBeVisible()
  }
  const lastOpen = () => app.evaluate(() => globalThis.logOpens.at(-1))
  async function confirmFolder(expected) {
    await expect.poll(lastOpen).toEqual({ path: expected, result: '' })
    expect((await stat(expected)).isDirectory()).toBe(true)
    if (nativeFolderPending) {
      const { stdout } = await invoke('powershell.exe', ['-NoProfile', '-NonInteractive', '-STA', '-ExecutionPolicy', 'Bypass',
        '-File', explorerScript, '-Directory', expected], { windowsHide: true, timeout: 25_000 })
      expect(stdout.trim()).toBe(expected)
      nativeFolderPending = false
    }
  }
  const access = action => invoke('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
    '-File', accessScript, '-Directory', logs, '-Action', action], { windowsHide: true, timeout: 12_000 })
  try {
    if (packaged) {
      const distribution = dirname(resolve(packaged))
      await cp(distribution, install, { recursive: true, filter: path => path !== join(distribution, 'logs') })
    }
    await writeFile(join(profile, 'probe.cjs'), `module.exports = writer => async method => {
      if (method !== 'probe.logConversation') throw Error('Unsupported log fixture')
      writer.exec(\`INSERT INTO conversations(id,title,kind,created_at_ms) VALUES(1,'合成日志会话','direct',0);
        INSERT INTO source_conversations(id,conversation_id,platform,namespace) VALUES(1,1,'example','logs');
        INSERT INTO memberships(id,conversation_id,source_conversation_id,source_key,display_name) VALUES(1,1,1,'self','示例本人');
        INSERT INTO self_confirmations(conversation_id,member_id,status,source) VALUES(1,1,'confirmed','user');
        INSERT INTO messages(id,conversation_id,member_id,sender_kind,sender_name,kind,text,ordinal,sent_at_ms,time_precision)
          VALUES(1,1,1,'member','示例本人','text','${privateMarker}',0,1795000000000,'minute');\`)
      writer.pragma('wal_checkpoint(TRUNCATE)')
      return true
    }`)
    await writeFile(source, '{"incomplete":')
    nativeFolderPending = process.env.WHOMI_DESKTOP_VERIFY_EXPLORER === '1'
    await launch()
    await openStorage()
    await button('打开错误日志目录').click()
    await confirmFolder(logs)
    const runtimeVersion = await app.evaluate(({ app }) => app.getVersion())
    const journal = await activeJournal(logs)
    expect(journal[0]).toMatchObject({ event: 'journal.segment', appVersion: runtimeVersion, buildId: expect.any(String) })
    expect(journal).toContainEqual(expect.objectContaining({ event: 'app.start', appVersion: runtimeVersion, buildId: journal[0].buildId }))
    if (packaged) expect(await app.evaluate(() => process.execPath)).toBe(executablePath)
    await app.evaluate(() => globalThis.__whomiRuntimeProbe.request('probe.logConversation', null))
    await app.close(); app = undefined
    await copyFile(join(profile, 'whomi.db'), join(data, 'whomi.db'))
    await writeFile(join(profile, 'storage-location.json'), JSON.stringify({ version: 1, path: data, hasDatabase: true }))
    const previousDataLogs = join(data, 'logs')
    await mkdir(previousDataLogs)
    await writeFile(join(previousDataLogs, 'older-model.json'), '{}')
    await launch()
    expect(await page.evaluate(() => window.whomi.listConversations({}))).toMatchObject({ items: [{ id: '1' }] })
    const modelId = await page.evaluate(async ({ url, key }) => {
      const service = await window.whomi.settings.saveProvider({ name: '合成错误服务', baseUrl: url, apiKey: key, enabled: true })
      return (await window.whomi.settings.saveModel({ providerId: service.id, label: '合成错误模型', model: 'test-model', contextWindow: 16000, maxTokens: 1000, enabled: true })).id
    }, { url: `http://127.0.0.1:${server.address().port}/v1`, key: privateMarker })
    await expect(page.evaluate(id => window.whomi.settings.testModel(id), modelId)).rejects.toThrow()
    const preparation = await page.evaluate(modelId => window.whomi.ai.prepareAnalysis({ conversationId: '1', modelId }), modelId)
    const task = await app.evaluate((_, token) => globalThis.__whomiRuntimeProbe.request('aiStorage',
      ['confirmAnalysis', [{ token, requestId: 'insight-budget-log' }]]), preparation.token)
    const taskId = task.id
    // 两次成功回执用完余下的 20 个输出词元，第三次请求应在外发前停止。
    const checkpoint = { version: 'pi-insight-v1', taskId, checkpoint: null, processing: defaultProcessing,
      coverage: { coveredMessageIds: [], partial: {} }, requests: 33, input: 1_320, output: outputLimit - 20, stalled: 0,
      workload: { capacity: { contextWindow: 16_000, maxInputTokens: 15_000, maxTokens: 1_000,
        contextSource: 'configured', outputSource: 'configured' }, protection: { requests: 100, input: 1_500_000, output: outputLimit } } }
    await app.evaluate(async (_, checkpoint) => {
      const store = globalThis.__whomiRuntimeProbe
      await store.request('aiStorage', ['saveInsightCheckpoint', [checkpoint.taskId, JSON.stringify(checkpoint), []]])
      await store.request('aiStorage', ['saveAnalysis', [checkpoint.taskId, { state: 'stopped' }]])
    }, checkpoint)
    await page.evaluate(async id => {
      try {
        // 窗口读取历史任务后才可发起恢复。
        await window.whomi.ai.getAnalysis(id)
        await window.whomi.ai.continueAnalysis(id)
      } catch (failure) {
        throw new Error([failure.code, failure.action ?? failure.message].filter(Boolean).join(' '))
      }
    }, taskId)
    await expect.poll(() => page.evaluate(id => window.whomi.ai.getAnalysis(id), taskId), { timeout: 20_000 })
      .toMatchObject({ state: 'failed', analyzedMessages: 1, error: `输出 token已达到保护上限（${outputLimit}），请缩短日期范围后重新生成。` })
    expect(insightRequests).toBe(2)
    await button('导入会话').click()
    await button('选择文件').click()
    const failure = page.getByRole('region', { name: '导入失败' })
    await expect(failure).toBeVisible()
    const importJob = await page.evaluate(() => localStorage.getItem('whomi:import-job'))
    await failure.getByRole('button', { name: '定位本次操作日志' }).click()
    const { operationId } = await page.evaluate(id => window.whomi.getImport(id), importJob)
    const directLog = join(logs, 'exports', 'operation-' + operationId + '.jsonl')
    await expect.poll(lastOpen).toEqual({ path: directLog, selected: true })
    const imported = await operationSlice(directLog, operationId, 'failed')
    expect(imported.some(row => row.taskId === importJob && row.event === 'import.failure')).toBe(true)
    await writeFile(info.outputPath('log-locations.json'), JSON.stringify({ executablePath, install, profile, data, logs, directLog }, null, 2))
    await app.close(); app = undefined
    await launch()
    await openStorage()
    await button('打开错误日志目录').click()
    await confirmFolder(logs)
    const records = await activeJournal(logs)
    expect(records).toContainEqual(expect.objectContaining({ sub: 'model', event: 'model.test_failed', lvl: 'ERROR' }))
    const insightFailure = records.find(row => row.event === 'insight.failed' && row.taskId === taskId)
    expect([insightFailure?.err?.code, insightFailure?.err?.decisionCode]).toContain('INSIGHT_BUDGET_EXHAUSTED')
    expect(insightFailure.err.stack).toContainEqual(expect.objectContaining({
      mapState: 'mapped', file: 'electron/main/pi-insight-generation.ts', line: expect.any(Number), column: expect.any(Number),
    }))
    expect(insightFailure.data).toMatchObject({ phase: 'checking', readCount: 1 })
    expect(records.find(row => row.opId === insightFailure.opId && row.event === 'op.budget')?.data)
      .toMatchObject({ phase: 'checking', readCount: 1, budget: 'maxOutputTokens', limit: outputLimit, count: outputLimit })
    expect(JSON.stringify([...records, ...imported])).not.toContain(privateMarker)
    await expect(page.getByText(previousDataLogs, { exact: false })).toHaveCount(0)
    await page.screenshot({ path: info.outputPath('storage-install-logs.png') })
    await button('定位本次运行日志').click()
    await expect.poll(async () => basename((await lastOpen()).path)).toMatch(/^boot-.+\.jsonl$/)
    const bootPath = (await lastOpen()).path
    expect(await lastOpen()).toEqual({ path: bootPath, selected: true })
    const [boot, ...bootRows] = await jsonlRecords(bootPath)
    expect(bootPath).toBe(join(logs, 'exports', 'boot-' + boot.bootId + '.jsonl'))
    expect(boot).toMatchObject({ event: 'export.manifest', scope: 'boot', outcome: 'running', complete: false })
    expect(bootRows.some(row => row.event === 'db.ready' && row.bootId === boot.bootId)).toBe(true)
    await app.close(); app = undefined
    await access('Block')
    restoreAccess = true
    await launch()
    const startupWarning = page.getByRole('listitem').filter({ has: page.getByRole('alert', { name: '' }).filter({ hasText: '未能保存错误日志' }) })
    await expect(startupWarning).toBeVisible()
    await startupWarning.getByRole('button', { name: '展开详情' }).click()
    await expect(startupWarning.getByText('请检查日志目录的写入权限和磁盘可用空间。')).toBeVisible()
    await startupWarning.getByRole('button', { name: '关闭提醒' }).click()
    await openStorage()
    await expect(writeFile(join(logs, 'blocked-probe.tmp'), '')).rejects.toMatchObject({ code: expect.stringMatching(/^(EACCES|EPERM)$/) })
    await expect(page.evaluate(() => window.whomi.importDiagnostics.report({ phase: 'parse', code: 'INVALID_RECORD' }))).rejects.toThrow()
    await expect(page.evaluate(id => window.whomi.settings.testModel(id), modelId)).rejects.toThrow()
    await button('打开错误日志目录').click()
    await confirmFolder(logs)
    await expect(page.getByRole('status').filter({ hasText: /[1-9]\d* 条错误日志未保存/ })).toBeVisible()
    expect(await readdir(previousDataLogs)).toEqual(['older-model.json'])
    if (install !== profile) expect(await readdir(profile)).not.toContain('logs')
    await page.screenshot({ path: info.outputPath('storage-install-permission.png') })
    await access('Restore')
    restoreAccess = false
    await button('打开错误日志目录').click()
    await confirmFolder(logs)
    await app.evaluate(({ BrowserWindow }) => {
      const window = BrowserWindow.getAllWindows()[0]
      window.setMinimumSize(320, 320)
      window.setSize(400, 760)
    })
    const logButton = button('打开错误日志目录')
    await expect.poll(() => page.evaluate(() => window.innerWidth)).toBeLessThanOrEqual(400)
    await logButton.scrollIntoViewIfNeeded()
    expect(await logButton.evaluate(node => {
      const bounds = node.getBoundingClientRect()
      return bounds.left >= 0 && bounds.right <= window.innerWidth
    })).toBe(true)
    await page.screenshot({ path: info.outputPath('storage-install-narrow.png') })
    await page.evaluate(() => window.whomi.importDiagnostics.report({ phase: 'parse', code: 'INVALID_RECORD' }))
    const recovered = await activeJournal(logs)
    expect(recovered.some(row => row.event === 'journal.write_recovered' && row.data.missedRecords > 0)).toBe(true)
    expect(recovered.some(row => row.event === 'import.failure' && row.err?.code === 'INVALID_RECORD')).toBe(true)
  } catch (error) {
    await page?.screenshot({ path: info.outputPath('failure.png') }).catch(() => {})
    throw error
  } finally {
    try { if (restoreAccess) await access('Restore') }
    finally {
      await app?.close()
      server.closeAllConnections()
      await new Promise(resolve => server.close(resolve))
    }
    async function clean(path) {
      try { await rm(path, { recursive: true, force: true }) }
      catch (error) {
        if (!['EBUSY', 'ENOTEMPTY', 'EPERM'].includes(error.code)) throw error
        console.info('Windows viewer is holding the synthetic test folder: ' + path)
      }
    }
    if (dirname(data) === dataRoot && basename(data).startsWith('feedback-')) await clean(data)
    if (install !== profile && !nativeFolderPending && dirname(install) === await realpath(tmpdir()) && basename(install).startsWith('whomi-test-log-install-')) await clean(install)
    if (!nativeFolderPending && dirname(profile) === await realpath(tmpdir()) && basename(profile).startsWith('whomi-runtime-error-logs-')) {
      await clean(profile)
    }
  }
})

async function failedStartup(profile, info, label) {
  const electronExecutable = createRequire(import.meta.url)('electron')
  const result = await invoke(electronExecutable, [resolve('out/main/index.cjs'), '--whomi-runtime-test'], {
    env: { ...process.env, WHOMI_RUNTIME_TEST: profile }, windowsHide: true, timeout: 12_000,
  }).then(value => ({ ...value, code: 0 }), error => error)
  await writeFile(info.outputPath(label + '-stdout.log'), result.stdout ?? '')
  await writeFile(info.outputPath(label + '-stderr.log'), result.stderr ?? '')
  expect(result.code).toBe(1)
  return result.stderr
}

for (const [version, reason] of [
  [schemaVersion + 1, 'newer than supported version'], [schemaVersion - 1, 'older than baseline version'],
]) test(`startup retains unsupported database version ${version} and its failure ID after the data process exits`, async ({}, info) => {
  const profile = await realpath(await mkdtemp(join(tmpdir(), 'whomi-runtime-unsupported-database-')))
  try {
    const db = new DatabaseSync(join(profile, 'whomi.db'))
    try { db.exec(`PRAGMA user_version = ${version}`) } finally { db.close() }
    const logs = join(profile, 'logs')
    expect(await failedStartup(profile, info, 'unsupported-database')).toContain('Whomi test startup failed: DB_VERSION_UNSUPPORTED ' + logs)
    await copyFile(join(logs, 'whomi.jsonl'), info.outputPath('startup.jsonl'))
    const rows = await activeJournal(logs)
    const startup = rows.find(row => row.event === 'app.start_failed')
    expect(startup).toMatchObject({ failureId: expect.any(String), err: { origin: 'whomi', decisionCode: 'DB_VERSION_UNSUPPORTED',
      databaseVersionDirection: version < schemaVersion ? 'older' : 'newer',
      detail: `Database schema version ${version} is ${reason} ${schemaVersion}` } })
    expect(rows.find(row => row.event === 'db.migration.failed')).toMatchObject({ failureId: startup.failureId,
      data: { fromVersion: version, toVersion: schemaVersion } })
  } finally {
    if (dirname(profile) === await realpath(tmpdir()) && basename(profile).startsWith('whomi-runtime-unsupported-database-')) {
      await rm(profile, { recursive: true, force: true })
    }
  }
})

test('startup reports where to find logs when the selected data disk is unavailable', async ({}, info) => {
  const profile = await realpath(await mkdtemp(join(tmpdir(), 'whomi-runtime-startup-logs-')))
  const logs = join(profile, 'logs')
  try {
    let offline = join(profile, 'offline-drive')
    if (process.platform === 'win32') {
      for (const letter of 'DZYXWVUTSRQPONMLKJIHGFE') {
        const root = letter + ':\\'
        const absent = await fileAccess(root).then(() => false, error => error.code === 'ENOENT')
        if (absent) { offline = join(root, 'WhomiData'); break }
      }
    }
    await writeFile(info.outputPath('offline-location.txt'), offline)
    await writeFile(join(profile, 'storage-location.json'), JSON.stringify({ version: 1, path: offline, hasDatabase: true }))
    expect(await failedStartup(profile, info, 'startup-log')).toContain('Whomi test startup failed: STORAGE_UNAVAILABLE ' + logs)
    const records = await activeJournal(logs)
    const startup = records.find(row => row.event === 'app.start_failed')
    expect(startup).toMatchObject({ sub: 'app', lvl: 'ERROR', err: { decisionCode: 'STORAGE_UNAVAILABLE' } })
    expect(records.some(row => row.opId === startup.opId && row.event === 'op.end' && row.data.outcome === 'failed')).toBe(true)
    expect(JSON.stringify(records).replaceAll('\\\\', '\\')).not.toContain(offline)
    await cp(join(logs, 'whomi.jsonl'), info.outputPath('startup.jsonl'))
    await rename(logs, join(profile, 'first-boot-logs'))
    await writeFile(logs, 'fixture blocks log directory creation')
    expect(await failedStartup(profile, info, 'log-directory-unavailable')).toContain('Whomi test startup failed: STORAGE_UNAVAILABLE ERROR_LOG_UNWRITABLE')
  } finally {
    if (dirname(profile) === await realpath(tmpdir()) && basename(profile).startsWith('whomi-runtime-startup-logs-')) {
      await rm(profile, { recursive: true, force: true })
    }
  }
})

test('data storage opens installation logs with the data service offline', async ({}, info) => {
  const profile = await realpath(await mkdtemp(join(tmpdir(), 'whomi-runtime-offline-data-')))
  let app, page
  try {
    await writeFile(join(profile, 'probe.cjs'), 'module.exports = () => async () => true')
    app = await electron.launch({ args: [resolve('out/main/index.cjs'), '--whomi-runtime-test'], env: { ...process.env, WHOMI_RUNTIME_TEST: profile } })
    page = await app.firstWindow()
    const button = name => page.getByRole('button', { name, exact: true })
    await expect(button('设置')).toBeVisible()
    await app.evaluate(async ({ shell }) => {
      shell.openPath = async path => { globalThis.openedLogFolder = path; return '' }
      process.emit('uncaughtExceptionMonitor', new Error('Synthetic runtime error for sample46@example.invalid'), 'uncaughtException')
      await globalThis.__whomiRuntimeProbe.close()
    })
    await button('设置').click()
    const retry = button('重新读取设置')
    const failure = page.getByRole('listitem').filter({ hasText: '无法读取设置' })
    for (const size of ['normal', 'minimum']) {
      const viewport = await app.evaluate(({ BrowserWindow }, size) => {
        const win = BrowserWindow.getAllWindows()[0]
        if (size === 'minimum') win.setSize(...win.getMinimumSize())
        return win.getContentSize()
      }, size)
      await expect.poll(() => page.evaluate(() => [innerWidth, innerHeight])).toEqual(viewport)
      for (const name of ['关于 Whomi', '数据存储']) {
        await page.getByRole('tab', { name, exact: true }).click()
        await expect(failure).toBeVisible()
        await expect(retry).toBeInViewport({ ratio: 1 })
        await failure.getByRole('button', { name: '关闭提醒' }).click()
        await expect(failure).toHaveCount(0)
        await expect(retry).toBeInViewport({ ratio: 1 })
        await retry.click()
        await expect(failure).toBeVisible()
        await expect(retry).toBeInViewport({ ratio: 1 })
        await page.screenshot({ path: info.outputPath(size + (name === '数据存储' ? '-storage-retry.png' : '-about-retry.png')) })
      }
    }
    await button('打开错误日志目录').click()
    await expect.poll(() => app.evaluate(() => globalThis.openedLogFolder)).toBe(join(profile, 'logs'))
    const records = await activeJournal(join(profile, 'logs'))
    expect(records).toContainEqual(expect.objectContaining({ proc: 'data', event: 'db.ready' }))
    const fatal = records.find(row => row.event === 'process.uncaught_exception')
    expect(fatal).toMatchObject({ sub: 'process', proc: 'main', lvl: 'FATAL', err: { origin: 'runtime', detail: expect.stringContaining('Synthetic runtime error') },
      data: { origin: 'uncaughtException' } })
    expect(fatal.err.stack.length).toBeGreaterThan(0)
    expect(JSON.stringify(fatal)).not.toContain('sample46@example.invalid')
    await expect(button('打开错误日志目录')).toBeEnabled()
    await page.screenshot({ path: info.outputPath('storage-without-data.png') })
  } catch (error) {
    await page?.screenshot({ path: info.outputPath('failure.png') }).catch(() => {})
    throw error
  } finally {
    await app?.close()
    if (dirname(profile) === await realpath(tmpdir()) && basename(profile).startsWith('whomi-runtime-offline-data-')) await rm(profile, { recursive: true, force: true })
  }
})
