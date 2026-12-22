import { presentDiagnosticFailure } from '../../src/shared/failure-presentation'
import { presentJournalFailure } from './insight-diagnostics'
import { subscriptionHeaders } from './cherry-accounts-runner'
import { createInsightSessionCleanup } from './insight-session-cleanup'
import { app, BrowserWindow, Menu, session, ipcMain, dialog, safeStorage, shell } from 'electron'
import { dirname, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { pathToFileURL } from 'node:url'
import { validateRuntimeTestDirectory } from '../runtime-test-directory'
import { startDataHost } from './data-host'
import type { DataHost } from './data-host'
import { createSourceGrants } from './source-grants'
import { createDesktopRouter, desktopChannels, isTrustedCaller, serializableError } from './ipc'
import { BoundaryError, localId } from '../../src/shared/desktop-validation'
import { isOperationId } from '../../src/shared/operation-diagnostics'
import { startAgentHost, type AgentHost } from './ai-host'
import { createAiService } from './ai-service'
import { createAiRouter } from './ai-router'
import { createCredentialVault } from './ai-credentials'
import { aiChannels, type AiMethods } from '../../src/shared/ai-contract'
import { createCherryAccount } from './cherry-accounts'
import { subscriptionProviders, type SubscriptionProviderId } from '../../src/shared/chatgpt-plan'
import { createChatgptAuth } from './chatgpt-auth'
import { createCodexQuota } from './codex-quota'
import { createChatgptRunner } from './chatgpt-responses'
import { createSettingsService } from './settings-service'
import { confirmStorageDatabase, createStorageLocationService, resolveStorageSelection, selectFreshStorageDirectory } from './storage-location'
import { finishFailedStartup } from './older-database-recovery'
import { settingsChannel, type SettingsApi, type SettingsSnapshot } from '../../src/shared/settings-contract'
import { validateSettingsResult } from './settings-ipc'
import { settingsMethods } from '../../src/data/settings-client'
import type { ProcessingMember } from './message-processing'
import { loadWindowState, rememberWindowState } from './window-state'
import { createJournalImportDiagnostics } from './logging/import-diagnostics'
import { createLogJournal } from './logging/journal'
import { canonicalInstallDirectory } from './logging/paths'
import { installMainFatalMonitor } from './logging/fatal-monitor'
import { createJournalOperations, operationContext } from './logging/operations'
import { captureFailure, type LogSink } from '../../src/shared/log-emitter'
import type { LogData } from '../../src/shared/logging-contract'
import { schemaVersion } from '../data/db/schema'
import { createRendererLogReceiver } from './logging/renderer'
import { rendererErrorChannel } from '../../src/shared/renderer-logging'
import { ipcRejected } from './logging/ipc-diagnostics'
import { createConversationRecorder, recordSetting } from './lifecycle-diagnostics'
import { createImportOperationTracker } from './import-operation-tracker'
import { operationDiagnosticsChannel } from '../../src/shared/operation-diagnostics-api'
import { appExceptionChannel, importDiagnosticsChannel, snapshotDiagnostic, type StoredImportDiagnostic } from '../../src/shared/import-diagnostics'

// 测试资料必须是操作系统临时目录下的独立目录。
let testDirectory: string | undefined
if (process.argv.includes('--whomi-runtime-test')) {
  try { testDirectory = validateRuntimeTestDirectory(process.env.WHOMI_RUNTIME_TEST) }
  catch { app.exit(1) }
}
const probeEnabled = Boolean(testDirectory)
if (testDirectory) {
  process.env.WHOMI_RUNTIME_TEST = testDirectory
  app.setPath('userData', testDirectory)
}
else if (!app.isPackaged) app.setPath('userData', join(app.getPath('appData'), 'Whomi Development'))
let dataHost: DataHost | undefined
let agentHost: AgentHost | undefined
let aiService: ReturnType<typeof createAiService> | undefined
let quitting = false
if (!app.requestSingleInstanceLock()) app.quit()
else {
  const appVersion = app.getVersion().trim() || '0.0.0'
  const installDirectory = canonicalInstallDirectory(app.isPackaged ? dirname(process.execPath) : testDirectory ?? app.getAppPath())
  let notifyWriteFailure: (() => void) | undefined
  let undeliveredWriteFailure = false
  const journal = createLogJournal({ installDirectory, appRoot: join(__dirname, '../..'), appVersion, buildId: __WHOMI_BUILD_ID__,
    appStartData: { targetSchemaVersion: schemaVersion, os: process.platform, arch: process.arch,
      electronVersion: process.versions.electron, nodeVersion: process.versions.node, packaged: app.isPackaged },
    onWriteFailure() { if (notifyWriteFailure) notifyWriteFailure(); else undeliveredWriteFailure = true },
  })
  const log: LogSink = (event, secrets) => journal.log({ ...operationContext.getStore(), ...event }, secrets)
  const workerLogging = { installDirectory, bootId: journal.bootId, ingestChildRecord: journal.ingestChildRecord, log }
  const operations = createJournalOperations(journal)
  const startup = operations.begin('startup', 'launch')
  const userDataPath = app.getPath('userData')
  const blockedDirectories = app.isPackaged ? [dirname(process.execPath)] : []
  let startupDirectory = userDataPath
  let pendingFreshDirectory = false
  operations.event(startup, 'startup')
  let previousMigration: string | undefined
  async function finishReopen(success: boolean, code?: string) {
    if (!previousMigration) return
    const id = previousMigration
    previousMigration = undefined
    const previous = (await operations.list()).find(entry => entry.id === id && entry.area === 'storage' && entry.action === 'migrate')
    if (previous && (previous.outcome === 'interrupted' || previous.outcome === 'running')) {
      operations.resume(id)
      operations.event(id, 'reopen')
      operations.end(id, success ? 'success' : 'failed', { code })
    }
  }
  installMainFatalMonitor(journal)
  let stoppingWorkers = false
  app.on('child-process-gone', (_event, details) => {
    const role = details.name === 'Whomi Data' ? 'data' : details.name === 'Whomi Agent' ? 'agent' : details.type
    const worker = role === 'data' ? dataHost : role === 'agent' ? agentHost : undefined
    const plannedShutdown = quitting || stoppingWorkers || !!worker?.plannedShutdown
    log({ sub: 'process', event: 'process.gone', lvl: plannedShutdown || details.reason === 'clean-exit' ? 'INFO' : 'ERROR',
      data: { role, reason: details.reason, exitCode: details.exitCode, plannedShutdown,
        stackState: worker?.stackState ?? 'unavailable', inFlight: worker?.inFlight() ?? [] } })
  })
  app.on('second-instance', () => { const window = BrowserWindow.getAllWindows()[0]; window?.show(); window?.focus() })
  let importDrain: (() => Promise<unknown>) | undefined
  app.on('will-quit', () => journal.shutdownSync())
  app.whenReady().then(async () => {
    const requestData: DataHost['request'] = <T>(method: string, args: unknown, opId?: string) =>
      dataHost!.request<T>(method, args, opId ?? operationContext.getStore()?.opId)
    const importDiagnostics = createJournalImportDiagnostics(journal, path => shell.showItemInFolder(path),
      jobId => requestData('getImport', [jobId]), {
        find: jobId => requestData('getImportDiagnosticFailure', jobId),
        acknowledge: receipt => requestData('acknowledgeImportDiagnostic', receipt),
      })
    importDrain = importDiagnostics.flush
    let suspended = false, servicesClosed = false, requests = 0
    let publishImport: Parameters<DataHost['onEvent']>[0] = () => {}
    let publishAi: ReturnType<typeof createAiRouter>['publish'] = () => {}
    const secrets = createCredentialVault(safeStorage, log)
    const accountOptions = { appVersion, log, directory: userDataPath, vault: secrets, openBrowser: (url: string) => shell.openExternal(url) }
    const chatgpt = createChatgptAuth(accountOptions)
    const codexQuota = createCodexQuota({ log, directory: userDataPath, vault: secrets })
    const grok = createCherryAccount('grok-cli', { ...accountOptions, clientId: process.env.WHOMI_GROK_CLIENT_ID })
    const copilot = createCherryAccount('copilot', { ...accountOptions, clientId: process.env.WHOMI_COPILOT_CLIENT_ID })
    const accounts = { 'openai-codex': chatgpt, 'grok-cli': grok, copilot }
    const accountRunners = { 'openai-codex': createChatgptRunner((id, signal) => chatgpt.accessToken(id, signal)), 'grok-cli': grok.runner, copilot: copilot.runner }
    app.once('before-quit', () => { codexQuota.close(); for (const account of Object.values(accounts)) account.close() })
    async function startServices(directory: string, operationId?: string) {
      // Worker exit and message callbacks can outlive the operation that launched the process.
      dataHost = operationContext.run({}, () => startDataHost(directory, (fromVersion, toVersion) => {
        if (operationId) operations.event(operationId, 'databaseUpgrade', { fromVersion, toVersion })
      }, workerLogging))
      if (probeEnabled) (globalThis as typeof globalThis & { __whomiRuntimeProbe?: DataHost }).__whomiRuntimeProbe = dataHost
      const failures = await requestData<StoredImportDiagnostic[]>('unresolvedImportDiagnostics', null)
      for (const { diagnostic, counts, jobCreatedAt } of failures) void importDiagnostics.report(diagnostic, counts, jobCreatedAt).catch(() => {})
      dataHost.onEvent(snapshot => publishImport(snapshot))
      const insightSessions = createInsightSessionCleanup(directory, async id => {
        try { await requestData('aiStorage', ['getAnalysis', [id]]); return true }
        catch (error) {
          if (error instanceof BoundaryError && error.code === 'INVALID_TASK') return false
          throw error
        }
      }, () => requestData('aiStorage', ['listAnalysisIds', []]))
      await insightSessions.recover().catch(error => log({ sub: 'storage', event: 'storage.cleanup_failed', lvl: 'ERROR', ...captureFailure(error) }))
      await insightSessions.clearLegacySessions().catch(error => {
        log({ sub: 'storage', event: 'storage.cleanup_failed', lvl: 'ERROR', ...captureFailure(error) })
        if (!probeEnabled) dialog.showErrorBox('Whomi 数据清理未完成', error.action)
      })
      agentHost = operationContext.run({}, () => startAgentHost(directory, workerLogging))
      aiService = createAiService({ storage: (method, args) => requestData('aiStorage', [method, args]), runtime: { run: async (input, options) => {
          if (!input.model.planAccount) return agentHost!.run(input, options)
          const provider: SubscriptionProviderId = input.model.planProvider ?? 'openai-codex'
          if (input.insightSession) {
            const authorized = subscriptionProviders[provider]
            if (!authorized || input.model.baseUrl !== authorized.baseUrl || input.model.protocol !== authorized.protocol) {
              throw new BoundaryError('INVALID_MODEL', '请重新选择此账户的模型。')
            }
            const headers = provider === 'openai-codex' ? undefined : subscriptionHeaders(provider, input.model.model, appVersion)
            return agentHost!.run({ ...input, insightSession: { ...input.insightSession, headers } }, options)
          }
          return accountRunners[provider].run(input, options)
        } }, secrets, diagnostics: operations, log, deleteInsightSessions: insightSessions.remove,
        clearLegacySessions: insightSessions.clearLegacySessions, dataDirectory: directory, writeInsightTrace: true,
        insightAccountAccess: async (model, accountId, signal) => {
          const provider = model.planProvider ?? 'openai-codex'
          return provider === 'openai-codex'
            ? { token: await chatgpt.accessToken(accountId, signal), baseUrl: subscriptionProviders[provider].baseUrl }
            : accounts[provider].access(accountId, signal)
        },
        changed: (event, confirmationToken) => publishAi(event, confirmationToken),
        selectReportExportPath: async defaultPath => {
          if (window.isDestroyed()) throw new BoundaryError('INVALID_OWNER', '请重新打开对应会话。')
          const selected = await dialog.showSaveDialog(window, { title: '导出 Markdown', defaultPath,
            filters: [{ name: 'Markdown', extensions: ['md'] }] })
          return selected.canceled ? null : selected.filePath
        },
        processing: async (conversationId, includeMembers = true) => {
          const [settings, members] = await Promise.all([requestData<SettingsSnapshot>('settingsStorage', ['get', []]),
            includeMembers ? requestData<ProcessingMember[]>('listMembers', [conversationId]) : []])
          return { settings: settings.processing, members }
        }, claimProcessing: (id, signature) => requestData('settingsStorage', ['claimProcessing', [id, signature]]) })
      servicesClosed = false
    }
    operations.event(startup, 'databaseOpen')
    await operationContext.run({ opId: startup }, async () => {
      const selection = await resolveStorageSelection(userDataPath, id => { previousMigration = id }, log, path => {
        startupDirectory = path
        pendingFreshDirectory = true
      })
      startupDirectory = selection.path
      pendingFreshDirectory = selection.needsDatabaseConfirmation
      await startServices(selection.path, startup)
      if (pendingFreshDirectory) {
        await confirmStorageDatabase(userDataPath, selection.path, log)
        pendingFreshDirectory = false
      }
      await finishReopen(true).catch(() => {})
      await importDiagnostics.flush()
    })
    const aiRouter = createAiRouter(new Proxy({} as AiMethods, { get: (_target, method: keyof AiMethods) => (...args: unknown[]) => (aiService![method] as (...values: unknown[]) => Promise<unknown>)(...args) }), log)
    publishAi = aiRouter.publish
    const locations = createStorageLocationService({ log, userDataPath, blockedDirectories,
      async stopServices() {
        suspended = true
        const state = await requestData<{ importActive: boolean }>('storageState', null)
        if (requests > 1 || state.importActive || aiService!.isBusy()) { suspended = false; throw new BoundaryError('STORAGE_BUSY', '请先完成或取消导入，并停止模型任务后重试。') }
        servicesClosed = true
        stoppingWorkers = true
        try { await aiService!.close(); await importDiagnostics.flush() }
        finally {
          await Promise.allSettled([agentHost!.close(), dataHost!.close()])
          stoppingWorkers = false
        }
      }, async resumeServices(directory) {
        if (servicesClosed) await startServices(directory)
        suspended = false
      } })
    const settingsService = createSettingsService({ log, accounts, codexQuota, storage: (method, args) => requestData('settingsStorage', [method, args]), secrets,
      testModel: id => aiService!.testModel(id), beforeModelChange: async ids => { if (aiService!.hasModelWork(ids)) throw new BoundaryError('MODEL_BUSY', '请先停止使用此模型的任务后重试。') } })
    journal.setDebugEnabled((await operationContext.run({ opId: startup }, () => settingsService.get())).debug)
    const rendererInstance = randomUUID()
    const credential = randomUUID()
    Menu.setApplicationMenu(null)
    const state = loadWindowState(app.getPath('userData'))
    const window = new BrowserWindow({
      ...state.bounds, show: false, backgroundColor: '#f5f7f9', title: 'Whomi',
      icon: app.isPackaged ? join(process.resourcesPath, 'branding/icon.png') : join(app.getAppPath(), 'build/icon.png'),
      titleBarStyle: 'hidden',
      // 透明底色让窗口按钮区随页面遮罩一起变暗。
      ...(process.platform === 'win32' ? { titleBarOverlay: { color: '#00000000', symbolColor: '#5c6674', height: 36 } } : {}),
      webPreferences: { preload: join(__dirname, '../preload/index.cjs'), contextIsolation: true, sandbox: true, nodeIntegration: false, additionalArguments: ['--whomi-app-version=' + appVersion, '--whomi-log-boot=' + journal.bootId, '--whomi-log-instance=' + rendererInstance, `--whomi-drop-key=${credential}`] },
    })
    rememberWindowState(window, app.getPath('userData'))
    const rendererLifecycle = (event: string, lvl: 'ERROR' | 'INFO' | 'WARN', data: LogData) =>
      log({ sub: 'process', event, lvl, data: { role: 'renderer', plannedShutdown: quitting,
        inFlight: [...(dataHost?.inFlight() ?? []), ...(agentHost?.inFlight() ?? [])], ...data } })
    window.webContents.on('preload-error', (_event, path, error) => {
      const evidence = captureFailure(error, { secrets: [path] })
      log({ sub: 'process', event: 'process.preload_error', lvl: 'ERROR', ...evidence,
        data: { role: 'renderer', stackState: error.stack ? 'available' : 'unavailable', plannedShutdown: quitting,
          inFlight: [...(dataHost?.inFlight() ?? []), ...(agentHost?.inFlight() ?? [])] } })
    })
    window.webContents.on('render-process-gone', (_event, details) => rendererLifecycle('process.renderer_gone',
      quitting || details.reason === 'clean-exit' ? 'INFO' : 'ERROR', { reason: details.reason, exitCode: details.exitCode, stackState: 'unavailable' }))
    window.webContents.on('did-fail-load', (_event, code, _reason, _url, isMainFrame) => rendererLifecycle('process.load_failed',
      code === -3 ? 'INFO' : 'ERROR', { code, isMainFrame, stackState: 'unavailable' }))
    window.on('unresponsive', () => rendererLifecycle('process.unresponsive', 'WARN', { stackState: 'unavailable' }))
    window.on('responsive', () => rendererLifecycle('process.responsive', 'INFO', {}))
    window.once('ready-to-show', () => { if (state.maximized) window.maximize(); window.show() })
    const devUrl = !app.isPackaged ? process.env.ELECTRON_RENDERER_URL : undefined
    const pagePath = join(__dirname, '../renderer/index.html')
    const appUrl = devUrl ? new URL(devUrl).href : pathToFileURL(pagePath).href
    const receiveRenderer = createRendererLogReceiver(journal, rendererInstance)
    const onRendererError = (event: Electron.IpcMainEvent, input: unknown) =>
      receiveRenderer(!window.isDestroyed() && isTrustedCaller(event, window, appUrl), input)
    ipcMain.on(rendererErrorChannel, onRendererError)
    const reportLogFailure = () => {
      if (!quitting && !window.isDestroyed()) window.webContents.send(appExceptionChannel, { title: '未能保存错误日志', detail: '请检查日志目录的写入权限和磁盘可用空间。' })
    }
    const onExceptionListenerReady = (event: Electron.IpcMainEvent) => {
      if (!window.isDestroyed() && isTrustedCaller(event, window, appUrl)) {
        notifyWriteFailure = reportLogFailure
        if (undeliveredWriteFailure) { undeliveredWriteFailure = false; reportLogFailure() }
      }
    }
    ipcMain.on(appExceptionChannel, onExceptionListenerReady)
    window.webContents.on('did-navigate', () => { notifyWriteFailure = undefined })
    window.once('closed', () => {
      ipcMain.removeListener(appExceptionChannel, onExceptionListenerReady)
      ipcMain.removeListener(rendererErrorChannel, onRendererError)
      notifyWriteFailure = undefined
    })
    const windowId = window.webContents.id
    const grants = createSourceGrants()
    const imports = createImportOperationTracker(operations)
    const router = createDesktopRouter({ log, grants, imports, request: (method, args, opId) => method === 'deleteConversation'
      ? aiService!.deleteConversation((args as [string])[0], async () => { await requestData(method, args) })
      : requestData(method, args, opId), async chooseSources(_owner, kind) {
      const result = await dialog.showOpenDialog({ properties: kind === 'files' ? ['openFile', 'multiSelections'] : ['openDirectory'] })
        .catch(() => { throw new BoundaryError('PICKER_FAILED', '无法打开来源选择窗口。') })
      return result.canceled || !result.filePaths.length ? [] : grants.issue(window.webContents.id, result.filePaths, 'picker')
    } })
    publishImport = snapshot => {
      const diagnostic = snapshotDiagnostic(snapshot)
      if (diagnostic) void importDiagnostics.report(diagnostic, snapshot.counts, snapshot.jobCreatedAt, snapshot.operationId).catch(() => {})
      router.publish(snapshot)
    }
    const stopWindowEvents = router.onImport(window.webContents.id, snapshot => { if (!window.isDestroyed()) window.webContents.send(desktopChannels.progress, snapshot) })
    const stopAiWindow = aiRouter.subscribe(windowId, event => { if (!window.isDestroyed()) window.webContents.send(aiChannels.event, event) })
    ipcMain.handle(aiChannels.call, async (event, value: unknown) => {
      try {
        if (window.isDestroyed() || !isTrustedCaller(event, window, appUrl)) throw new BoundaryError('UNTRUSTED_CALLER', '请在应用窗口中操作。')
        if (suspended) throw new BoundaryError('STORAGE_RESTART_REQUIRED', '数据目录正在切换，请重启应用。')
        if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== 2 || !Object.hasOwn(value, 'method') || !Object.hasOwn(value, 'args')) throw new BoundaryError('INVALID_ARGUMENT')
        const request = value as { method: unknown; args: unknown }
        requests++
        try { return { ok: true, value: await aiRouter.invoke(windowId, request.method, request.args) } } finally { requests-- }
      } catch (error) { ipcRejected(log, aiChannels.call, 'invoke', 'renderer.main', serializableError(error).code, error); return { ok: false, error: serializableError(error) } }
    })
    const settingsApi: SettingsApi = { ...settingsService,
      async setDebug(enabled) { await settingsService.setDebug(enabled); journal.setDebugEnabled(enabled) },
      async stopModelTasks(ids) { if (!Array.isArray(ids) || ids.length > 1000 || ids.some(id => typeof id !== 'string' || id.length > 128)) throw new BoundaryError('INVALID_ARGUMENT'); await aiService!.stopModelTasks(ids) },
      getStorage: () => locations.getStorage(),
      openStorageDirectory: () => locations.openDirectory(path => shell.openPath(path)),
      async chooseStorage() {
        const { path } = await locations.getStorage()
        const selected = await dialog.showOpenDialog(window, { defaultPath: path, properties: ['openDirectory', 'createDirectory'] })
        return selected.canceled || !selected.filePaths[0] ? null : locations.issueChoice(windowId, selected.filePaths[0])
      },
      async relocateStorage(token) {
        const id = operations.begin('storage', 'migrate')
        try {
          const location = await operationContext.run({ opId: id }, () => locations.relocateStorage(windowId, token, {
            id, stage: (name, counts) => operations.event(id, name, { ...counts, sourceLocation: 'original', targetLocation: 'new' }),
          }))
          operations.event(id, 'waitingForRestart')
          return location
        } catch (error) {
          operations.end(id, 'failed', { code: serializableError(error).code })
          throw error
        }
      },
      async restart() { if (!suspended || !(await locations.getStorage()).restartRequired) throw new BoundaryError('INVALID_STATE'); app.relaunch(); app.quit() },
      async getDiagnostics() {
        const entries = (await journal.recentErrors(20)).map(row => ({ code: row.err?.code ?? row.event, action: presentJournalFailure(row) }))
        return { version: appVersion, platform: process.platform, entries }
      },
      openErrorLogDirectory: async () => ({ path: await journal.openLogDirectory(path => shell.openPath(path)), missedRecords: journal.missedRecords }),
    }
    ipcMain.handle(settingsChannel, async (event, value: unknown) => {
      let method: keyof SettingsApi | undefined
      try {
        if (window.isDestroyed() || !isTrustedCaller(event, window, appUrl)) throw new BoundaryError('UNTRUSTED_CALLER', '请在应用窗口中操作。')
        if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== 2 || !('method' in value) || !('args' in value) || typeof value.method !== 'string' || !Object.hasOwn(settingsMethods, value.method) || !Array.isArray(value.args)) throw new BoundaryError('INVALID_ARGUMENT')
        method = value.method as keyof SettingsApi
        if (value.args.length !== settingsMethods[method]) throw new BoundaryError('INVALID_ARGUMENT')
        if (suspended && !['getStorage', 'openStorageDirectory', 'openErrorLogDirectory', 'restart'].includes(method)) throw new BoundaryError('STORAGE_RESTART_REQUIRED', '数据目录正在切换，请重启应用。')
        requests++
        const apply = settingsApi[method] as (...args: unknown[]) => Promise<unknown>
        const args = value.args
        const name = method
        try {
          const value = await recordSetting(operations, name, async () => {
            const result = await apply(...args)
            validateSettingsResult(name, result)
            return result
          })
          return { ok: true, value }
        } finally { requests-- }
      } catch (error) {
        const failure = serializableError(error)
        const invalidResult = failure.code === 'INVALID_RESPONSE'
        ipcRejected(log, settingsChannel, method ?? 'unknown', invalidResult ? 'main.renderer' : 'renderer.main',
          invalidResult ? 'invalidResult' : failure.code === 'UNTRUSTED_CALLER' ? 'untrustedCaller'
            : failure.code === 'INVALID_ARGUMENT' ? 'invalidArgs' : 'serviceFailed', error)
        return { ok: false, error: failure }
      }
    })
    async function handle(event: Electron.IpcMainInvokeEvent, value: unknown, dropped = false) {
      try {
        if (window.isDestroyed() || !isTrustedCaller(event, window, appUrl)) throw new BoundaryError('UNTRUSTED_CALLER', '请在应用窗口中操作。')
        if (suspended) throw new BoundaryError('STORAGE_RESTART_REQUIRED', '数据目录正在切换，请重启应用。')
        if (!value || typeof value !== 'object' || Array.isArray(value)) throw new BoundaryError('INVALID_ARGUMENT')
        const request = value as Record<string, unknown>
        let result: unknown
        if (dropped) {
          if (Object.keys(request).length !== 2 || request.credential !== credential || !Array.isArray(request.paths) || !request.paths.every(path => typeof path === 'string')) throw new BoundaryError('INVALID_SOURCE', '请重新拖入文件或文件夹。')
          result = await grants.issue(window.webContents.id, request.paths as string[])
        } else {
          if (Object.keys(request).length !== 2 || !Object.hasOwn(request, 'method') || !Object.hasOwn(request, 'args')) throw new BoundaryError('INVALID_ARGUMENT')
          requests++
          try { result = await router.invoke(window.webContents.id, request.method, request.args) } finally { requests-- }
        }
        return { ok: true, value: result }
      } catch (error) { ipcRejected(log, dropped ? desktopChannels.drop : desktopChannels.call, 'invoke', 'renderer.main', serializableError(error).code, error); return { ok: false, error: serializableError(error) } }
    }
    ipcMain.handle(desktopChannels.call, (event, value) => handle(event, value))
    ipcMain.handle(desktopChannels.drop, (event, value) => handle(event, value, true))
    const conversations = createConversationRecorder(operations)
    const receiveConversation = (event: Electron.IpcMainEvent, value: unknown) => {
      if (!window.isDestroyed() && isTrustedCaller(event, window, appUrl)) conversations.receive(value)
    }
    ipcMain.on(operationDiagnosticsChannel, receiveConversation)
    window.webContents.on('did-navigate', () => conversations.close())
    window.once('closed', () => {
      conversations.close()
      ipcMain.removeListener(operationDiagnosticsChannel, receiveConversation)
      ipcMain.removeHandler(operationDiagnosticsChannel)
    })
    ipcMain.handle(operationDiagnosticsChannel, async (event, method, value) => {
      if (window.isDestroyed() || !isTrustedCaller(event, window, appUrl)) {
        const error = new BoundaryError('UNTRUSTED_CALLER')
        ipcRejected(log, operationDiagnosticsChannel, 'invoke', 'renderer.main', 'untrustedCaller', error)
        return { ok: false, error: serializableError(error) }
      }
      if (method === 'openInsightLog' || method === 'openBootLog') {
        try {
          if (method === 'openBootLog' ? value !== undefined : !isOperationId(value)) throw new BoundaryError('INVALID_ARGUMENT')
          if (method === 'openInsightLog' && !(await journal.listOperations()).some(op => op.opId === value && op.sub === 'insight')) {
            throw new BoundaryError('DIAGNOSTIC_NOT_FOUND', '找不到这次洞察的日志。')
          }
          const path = method === 'openBootLog' ? await journal.exportBoot(journal.bootId) : await journal.exportOperation(value)
          try { shell.showItemInFolder(path) }
          catch { throw new BoundaryError('ERROR_LOG_OPEN_FAILED', '无法定位日志，请检查日志目录权限后重试。') }
          return { ok: true }
        } catch (error) {
          ipcRejected(log, operationDiagnosticsChannel, method, 'renderer.main', serializableError(error).code, error)
          return { ok: false, error: serializableError(error) }
        }
      }
      if (method === 'importRefresh' && value && typeof value.jobId === 'string'
        && (value.createdAt === undefined || Number.isSafeInteger(value.createdAt))
        && ['success', 'failed', 'unknown'].includes(value.result)) {
        await imports.refresh(value.jobId, value.createdAt, value.result)
      } else {
        const error = new BoundaryError('INVALID_ARGUMENT')
        ipcRejected(log, operationDiagnosticsChannel, 'invoke', 'renderer.main', 'invalidArgs', error)
        return { ok: false, error: serializableError(error) }
      }
    })
    ipcMain.handle(importDiagnosticsChannel, async (event, operation: unknown, value: unknown) => {
      try {
        if (window.isDestroyed() || !isTrustedCaller(event, window, appUrl)) throw new BoundaryError('UNTRUSTED_CALLER', '请在应用窗口中操作。')
        if (operation === 'report') await importDiagnostics.report(value)
        else if (operation === 'open') {
          if (value && typeof value === 'object') {
            if (!('operationId' in value) || !isOperationId(value.operationId) || !('jobId' in value)
              || (value.jobId != null && !localId(value.jobId))) throw new BoundaryError('INVALID_ARGUMENT')
            await importDiagnostics.open(value.jobId, value.operationId)
          } else await importDiagnostics.open(value)
        }
        else throw new BoundaryError('INVALID_ARGUMENT')
        return { ok: true }
      } catch (error) {
        ipcRejected(log, importDiagnosticsChannel, operation === 'open' || operation === 'report' ? operation : 'unknown',
          'renderer.main', serializableError(error).code, error)
        return { ok: false, error: serializableError(error) }
      }
    })
    window.once('closed', () => { locations.revokeOwner(windowId); stopWindowEvents(); stopAiWindow(); aiRouter.release(windowId); router.releaseWindow(windowId); ipcMain.removeHandler(settingsChannel); ipcMain.removeHandler(aiChannels.call); ipcMain.removeHandler(desktopChannels.call); ipcMain.removeHandler(desktopChannels.drop); ipcMain.removeHandler(importDiagnosticsChannel) })
    window.webContents.setWindowOpenHandler(({ url }) => {
      try {
        const link = new URL(url)
        if (['https:', 'http:'].includes(link.protocol) && link.hostname && !link.username && !link.password && url.length <= 8192 && !/[\u0000-\u001f\u007f]/.test(url)) {
          void shell.openExternal(link.href).catch(error => {
            log({ sub: 'app', event: 'app.open_external_failed', lvl: 'WARN', ...captureFailure(error, { secrets: [link.href] }) })
            if (!window.isDestroyed()) window.webContents.send(appExceptionChannel, { title: '无法打开链接', detail: '请将链接复制到浏览器中打开。' })
          })
        }
      } catch { /* 非网页地址不能交给系统执行。 */ }
      return { action: 'deny' }
    })
    window.webContents.on('will-navigate', (event) => event.preventDefault())
    const ownDocument = (url?: string) => !!url && url.split('#')[0] === appUrl.split('#')[0]
    session.defaultSession.setPermissionRequestHandler((contents, permission, callback, details) => callback(
      contents === window.webContents && details.isMainFrame && permission === 'clipboard-sanitized-write' && ownDocument(details.requestingUrl),
    ))
    session.defaultSession.setPermissionCheckHandler((contents, permission, _origin, details) => contents === window.webContents && details.isMainFrame && permission === 'clipboard-sanitized-write' && ownDocument(details.requestingUrl))
    session.defaultSession.webRequest.onHeadersReceived((details, callback) => callback({ responseHeaders: {
      ...details.responseHeaders,
      'Content-Security-Policy': [devUrl ? "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'self' ws:; img-src 'self' data:" : "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'none'; object-src 'none'; base-uri 'none'"],
    } }))
    if (devUrl) await window.loadURL(devUrl)
    else await window.loadFile(pagePath)
    operations.event(startup, 'windowReady')
    operations.end(startup, 'success')
  }).catch(async error => {
    if (quitting) return
    const code = error instanceof BoundaryError ? error.code : 'STARTUP_FAILED'
    const evidence = captureFailure(error)
    const logged = await journal.logDurable({ sub: 'app', event: 'app.start_failed', lvl: 'ERROR', opId: startup, ...evidence })
    operations.end(startup, 'failed', { code, primaryFailureId: evidence.failureId })
    await finishReopen(false, code).catch(() => {})
    const logDirectory = logged ? join(installDirectory, 'logs') : undefined
    const detail = presentDiagnosticFailure(error)
    await finishFailedStartup(error, { probeEnabled, allowFreshDirectoryRecovery: pendingFreshDirectory, dialog,
      selectDirectory: targetDirectory => selectFreshStorageDirectory({ userDataPath, currentDirectory: startupDirectory, targetDirectory, blockedDirectories, log }),
      showFailure() {
        if (probeEnabled) console.error('Whomi test startup failed:', serializableError(error).code, logDirectory ?? 'ERROR_LOG_UNWRITABLE')
        else dialog.showErrorBox('Whomi 无法启动', detail + (logDirectory
          ? `\n打开 ${logDirectory} 查看错误日志。`
          : `\n请检查日志目录的写入权限和磁盘可用空间。`))
      },
      async stopServices() { await Promise.allSettled([agentHost?.close(), dataHost?.close()]) },
      flushJournal: () => journal.shutdownSync(), relaunch: () => app.relaunch(), exit: code => app.exit(code),
    })
  })
  app.on('window-all-closed', () => app.quit())
  let servicesStopped = false
  app.on('before-quit', event => {
    if (!dataHost || servicesStopped) return
    event.preventDefault()
    if (quitting) return
    quitting = true
    void (async () => {
      try { await aiService?.close() } catch (error) {
        log({ sub: 'app', event: 'app.stop_failed', lvl: 'ERROR', ...captureFailure(error) })
      }
      await importDrain?.()
      await Promise.allSettled([agentHost?.close(), dataHost!.close()])
    })().finally(() => { servicesStopped = true; app.quit() })
  })
}
