import { expect, test, _electron as electron } from '@playwright/test'
import { basename, dirname, join, resolve } from 'node:path'
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { activeJournal, jsonlRecords, operationSlice } from './fixtures/journal.mjs'
import { tmpdir } from 'node:os'

test('migration keeps the original operation through the first successful database reopen', async ({}, info) => {
  const root = await realpath(tmpdir())
  const directory = await realpath(await mkdtemp(join(root, 'whomi-runtime-operation-')))
  const target = await realpath(await mkdtemp(join(root, 'whomi-migrated-operation-')))
  const logs = join(directory, 'logs')
  let app
  const launch = () => electron.launch({ args: [resolve('out/main/index.cjs'), '--whomi-runtime-test'], env: { ...process.env, WHOMI_RUNTIME_TEST: directory } })
  try {
    await writeFile(join(directory, 'probe.cjs'), 'module.exports = () => () => null')
    app = await launch()
    const first = await app.firstWindow()
    await app.evaluate(({ dialog }, path) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] }) }, target)
    const location = await first.evaluate(async () => {
      const settings = window.whomi.settings
      const choice = await settings.chooseStorage()
      return settings.relocateStorage(choice.token)
    })
    expect(location.path).toBe(target)
    const migrations = async () => (await activeJournal(logs)).filter(r => r.sub === 'storage' && r.event === 'op.start' && r.data?.action === 'migrate')
    await expect.poll(migrations).toHaveLength(1)
    const [{ opId }] = await migrations()
    const rows = async () => (await activeJournal(logs)).filter(row => row.opId === opId)
    await expect.poll(rows).toContainEqual(expect.objectContaining({ event: 'op.waitingForRestart' }))
    await app.close()
    app = await launch()
    const second = await app.firstWindow()
    expect((await second.evaluate(() => window.whomi.settings.getStorage())).path).toBe(target)
    await expect.poll(rows).toContainEqual(expect.objectContaining({ event: 'op.end', data: expect.objectContaining({ outcome: 'success' }) }))
    const records = await rows()
    expect(records).toContainEqual(expect.objectContaining({ event: 'op.reopen' }))
    expect(records.some(row => row.data?.fileCount > 0)).toBe(true)
    expect(JSON.stringify(records).replaceAll('\\\\', '\\')).not.toContain(target)
    expect(await migrations()).toHaveLength(1)
    await info.attach('migration-reopen.jsonl', { body: records.map(r => JSON.stringify(r)).join('\n') + '\n', contentType: 'application/x-ndjson' })
  } finally {
    await app?.close()
    if (dirname(directory) === root && basename(directory).startsWith('whomi-runtime-operation-')) await rm(directory, { recursive: true, force: true })
    if (dirname(target) === root && basename(target).startsWith('whomi-migrated-operation-')) await rm(target, { recursive: true, force: true })
  }
})

test('files selected from a failed import and from storage are standalone issue attachments', async ({}, info) => {
  test.setTimeout(90_000)
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'whomi-runtime-operation-')))
  let app, page
  const privateText = 'PRIVATE_ATTACHMENT_SENTINEL'
  try {
    const good = join(directory, 'private-file.json'), folder = join(directory, 'private-folder')
    await mkdir(folder)
    await copyFile('tests/fixtures/import/chatlab/positive.json', good)
    await writeFile(join(folder, 'a.txt'), privateText)
    await writeFile(join(folder, 'b.txt'), privateText)
    await writeFile(join(directory, 'probe.cjs'), 'module.exports = () => () => null')
    app = await electron.launch({ args: [resolve('out/main/index.cjs'), '--whomi-runtime-test'], env: { ...process.env, WHOMI_RUNTIME_TEST: directory } })
    page = await app.firstWindow()
    const button = name => page.getByRole('button', { name, exact: true })
    await app.evaluate(({ shell, dialog, ipcMain }, paths) => {
      globalThis.operationOpened = []
      globalThis.operationLinks = []
      shell.openPath = async path => { globalThis.operationOpened.push({ directory: path }); return '' }
      shell.showItemInFolder = path => { globalThis.operationOpened.push({ selected: path }) }
      shell.openExternal = async url => { globalThis.operationLinks.push(url) }
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [paths.shift()] })
      const original = ipcMain._invokeHandlers.get('whomi:call')
      ipcMain.removeHandler('whomi:call')
      ipcMain.handle('whomi:call', async (event, request) => {
        const response = await original(event, request)
        if (request.method === 'prepareImport' && response.ok) {
          await new Promise(done => { globalThis.releaseOperationReply = done })
          delete globalThis.releaseOperationReply
        }
        return response
      })
    }, [good, folder])
    const logs = join(directory, 'logs')
    const operations = async sub => (await activeJournal(logs)).filter(row => row.sub === sub && row.event === 'op.start')
    let concurrentModel
    async function choose(label, count) {
      await button(label).click()
      await expect.poll(() => app.evaluate(() => !!globalThis.releaseOperationReply)).toBe(true)
      await expect.poll(() => operations('import')).toHaveLength(count)
      expect(await page.evaluate(() => localStorage.getItem('whomi:import-job'))).toBe(null)
      if (!concurrentModel) {
        concurrentModel = await page.evaluate(async () => {
          const provider = await window.whomi.settings.saveProvider({ name: '合成服务', baseUrl: 'http://127.0.0.1:1/v1', enabled: true })
          const model = await window.whomi.settings.saveModel({ providerId: provider.id, label: '合成模型', model: 'test-model', enabled: false, contextWindow: 16000, maxTokens: 1000 })
          return model.id
        })
      }
      await expect(page.evaluate(id => window.whomi.settings.testModel(id), concurrentModel)).rejects.toThrow()
      await expect.poll(() => operations('model')).toHaveLength(count)
      await app.evaluate(() => globalThis.releaseOperationReply())
    }
    await button('导入会话').click()
    await choose('选择文件', 1)
    await expect(page.getByText('导入完成', { exact: true })).toBeVisible()
    const [{ opId: savedId }] = await operations('import')
    const savedRows = async () => (await activeJournal(logs)).filter(row => row.opId === savedId)
    await expect.poll(savedRows).toContainEqual(expect.objectContaining({ event: 'op.end', data: expect.objectContaining({ outcome: 'success' }) }))
    const saved = await savedRows()
    expect(saved.some(row => row.data?.inserted === 2)).toBe(true)
    expect(saved.some(row => row.event === 'op.refresh')).toBe(true)
    await button('继续导入').click()
    await choose('选择文件夹', 2)
    const failure = page.getByRole('region', { name: '导入失败' })
    await expect(failure.getByRole('button')).toHaveCount(2)
    await button('定位本次操作日志').click()
    const opens = () => app.evaluate(() => globalThis.operationOpened)
    await expect.poll(opens).toHaveLength(1)
    const [{ selected: failurePath }] = await opens()
    const failedId = basename(failurePath, '.jsonl').slice('operation-'.length)
    expect(failurePath).toBe(join(logs, 'exports', 'operation-' + failedId + '.jsonl'))
    const failed = await operationSlice(failurePath, failedId, 'failed')
    expect(failed).toContainEqual(expect.objectContaining({ sub: 'import', event: 'op.accepted', data: expect.objectContaining({ sourceCount: 1 }) }))
    expect(failed.some(row => row.data?.fileCount === 2)).toBe(true)
    expect(failed.some(row => row.err?.code === 'NO_IMPORTABLE_CONVERSATIONS' || row.data?.code === 'NO_IMPORTABLE_CONVERSATIONS')).toBe(true)
    const [{ opId: modelId }] = await operations('model')
    for (const row of failed) if (row.opId) expect(row.opId).toBe(failedId)
    expect(failedId).not.toBe(savedId)
    expect(savedId).not.toBe(modelId)
    expect(JSON.stringify(failed)).not.toContain(privateText)
    expect(JSON.stringify(failed).replaceAll('\\\\', '\\')).not.toContain(directory)
    await page.screenshot({ path: info.outputPath('failure-operation.png') })
    await button('设置').click()
    await page.getByRole('tab', { name: '数据存储', exact: true }).click()
    await expect(button('选择保存目录')).toBeVisible()
    const storageShot = name => page.screenshot({
      path: info.outputPath(name), animations: 'disabled',
      mask: [page.locator('.settings-directory-link')], maskColor: '#e4e8ef',
    })
    const notice = page.getByRole('region', { name: '异常提醒' })
    await expect(notice).toContainText('导入遇到问题')
    await storageShot('storage-with-notice.png')
    await notice.getByRole('button', { name: '关闭提醒' }).click()
    await expect(notice).toBeHidden()
    await storageShot('storage-settings-wide.png')
    const logsGroup = page.getByRole('group', { name: '运行日志', exact: true })
    await expect(logsGroup.getByRole('button', { name: '打开错误日志目录' })).toBeVisible()
    await expect(logsGroup.getByRole('button', { name: '定位本次运行日志' })).toBeVisible()
    await expect(logsGroup.getByRole('link', { name: '创建问题工单' })).toHaveCount(0)
    await button('打开错误日志目录').click()
    await expect.poll(opens).toEqual([{ selected: failurePath }, { directory: logs }])
    await button('定位本次运行日志').click()
    await expect.poll(opens).toHaveLength(3)
    const bootPath = (await opens())[2].selected
    const [manifest, ...boot] = await jsonlRecords(bootPath)
    expect(manifest).toMatchObject({ scope: 'boot', event: 'export.manifest', outcome: 'running', complete: false, missing: ['app.shutdown'] })
    expect(bootPath).toBe(join(logs, 'exports', 'boot-' + manifest.bootId + '.jsonl'))
    expect(boot.some(row => row.event === 'app.start' && row.bootId === manifest.bootId)).toBe(true)
    const bound = saved.find(row => row.event === 'op.bind')
    await page.evaluate(({ taskId, opId }) => window.whomi.importDiagnostics.open(taskId, opId), bound)
    const savedPath = join(logs, 'exports', 'operation-' + savedId + '.jsonl')
    await expect.poll(opens).toEqual([{ selected: failurePath }, { directory: logs }, { selected: bootPath }, { selected: savedPath }])
    const success = await operationSlice(savedPath, savedId, 'success')
    expect(success.every(row => !row.opId || row.opId === savedId)).toBe(true)
    await app.evaluate(({ BrowserWindow }) => {
      const win = BrowserWindow.getAllWindows()[0]
      win.setMinimumSize(320, 320)
      win.setSize(400, 760)
    })
    await expect.poll(() => page.evaluate(() => window.innerWidth)).toBeLessThanOrEqual(400)
    await page.getByRole('link', { name: '创建问题工单' }).scrollIntoViewIfNeeded()
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
    await storageShot('storage-issue-link-narrow.png')
    await page.locator('.settings-log-action').screenshot({ path: info.outputPath('storage-log-actions.png') })
    await page.getByRole('link', { name: '创建问题工单' }).click()
    await expect.poll(() => app.evaluate(() => globalThis.operationLinks)).toEqual(['https://github.com/StarryJia/whomi/issues/new?template=bug_report.md'])
    // 本地附件控件验证选择的原文件，不向 GitHub 发送内容。
    await page.evaluate(() => { const input = document.createElement('input'); input.type = 'file'; input.id = 'local-attachment'; document.body.append(input) })
    const input = page.locator('#local-attachment')
    for (const path of [bootPath, failurePath, savedPath]) {
      await input.setInputFiles(path)
      expect(await input.evaluate(async el => el.files[0].text())).toBe(await readFile(path, 'utf8'))
      await info.attach(basename(path), { path, contentType: 'application/x-ndjson' })
    }
  } catch (error) {
    await page?.screenshot({ path: info.outputPath('failure.png') }).catch(() => {})
    throw error
  } finally {
    await app?.close()
    if (dirname(directory) === await realpath(tmpdir()) && basename(directory).startsWith('whomi-runtime-operation-')) await rm(directory, { recursive: true, force: true })
  }
})
