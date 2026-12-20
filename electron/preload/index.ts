import { contextBridge, ipcRenderer, webUtils } from 'electron'
import { createDesktopClient } from '../../src/data/desktop-client'
import { BoundaryError, serializableError, validateError } from '../../src/shared/desktop-validation'
import type { DesktopApi, DesktopMethod } from '../../src/shared/desktop-api'
import { createAiClient } from '../../src/data/ai-client'
import { aiChannels, type AiMethods } from '../../src/shared/ai-contract'
import { createSettingsClient } from '../../src/data/settings-client'
import { settingsChannel, type SettingsApi } from '../../src/shared/settings-contract'
import { appExceptionChannel, importDiagnosticsChannel, type ImportDiagnosticsApi } from '../../src/shared/import-diagnostics'
import { operationDiagnosticsChannel, type OperationDiagnosticsApi } from '../../src/shared/operation-diagnostics-api'

import { createProcessEmitter, validateFailureEvidence } from '../../src/shared/log-emitter'
import { isLogId } from '../../src/shared/logging-contract'
import { isRendererErrorEvent, rendererErrorChannel } from '../../src/shared/renderer-logging'

const arg = (name: string) => process.argv.find(value => value.startsWith(name))?.slice(name.length)
const bootId = arg('--whomi-log-boot='), windowInstance = arg('--whomi-log-instance=')
// Electron can preload about:blank before navigation. It has no desktop UI or randomUUID.
const initialBlank = globalThis.location?.href === 'about:blank'
const emitRenderer = !initialBlank && isLogId(bootId) && isLogId(windowInstance)
  ? createProcessEmitter({ bootId, proc: 'renderer', procInst: windowInstance + '_' + crypto.randomUUID(), pid: process.pid },
    record => ipcRenderer.send(rendererErrorChannel, record)) : undefined
const credential = process.argv.find(value => value.startsWith('--whomi-drop-key='))?.slice('--whomi-drop-key='.length)
// The credential stays in the isolated preload world; page objects cannot grant paths.
const api = createDesktopClient({
  invoke(method, args) { return ipcRenderer.invoke('whomi:call', { method, args }) },
  async acceptDroppedFiles(files) {
    if (!Array.isArray(files) || !files.length || files.length > 10000 || !credential) throw new BoundaryError('INVALID_SOURCE', '请拖入磁盘中的文件或文件夹。')
    const paths = files.map(file => {
      try {
        if (!(file instanceof File)) throw new Error()
        const path = webUtils.getPathForFile(file)
        if (!path) throw new Error()
        return path
      } catch { throw new BoundaryError('INVALID_SOURCE', '请拖入磁盘中的文件或文件夹。') }
    })
    return ipcRenderer.invoke('whomi:drop', { credential, paths })
  },
  onImport(listener) {
    const receive = (_event: Electron.IpcRendererEvent, value: unknown) => listener(value)
    ipcRenderer.on('whomi:import', receive)
    return () => { ipcRenderer.removeListener('whomi:import', receive) }
  },
})
const ai = createAiClient({
  invoke(method, args) { return ipcRenderer.invoke(aiChannels.call, { method, args }) },
  onEvent(listener) { const receive = (_event: Electron.IpcRendererEvent, value: unknown) => listener(value); ipcRenderer.on(aiChannels.event, receive); return () => { ipcRenderer.removeListener(aiChannels.event, receive) } },
})
const exposedAi = Object.freeze({ ...Object.fromEntries(Object.entries(ai).filter(([name]) => name !== 'onEvent').map(([name, method]) => [name, (...args: unknown[]) => (method as (...args: unknown[]) => Promise<unknown>)(...args).catch((error: unknown) => Promise.reject(serializableError(error)))])), onEvent: ai.onEvent }) as AiMethods & Pick<typeof ai, 'onEvent'>
const settings = createSettingsClient((method, args) => ipcRenderer.invoke(settingsChannel, { method, args }))
const exposedSettings = Object.freeze(Object.fromEntries(Object.entries(settings).map(([name, method]) => [name, (...args: unknown[]) =>
  (method as (...args: unknown[]) => Promise<unknown>)(...args).catch((error: unknown) => Promise.reject(serializableError(error)))]))) as unknown as SettingsApi
// Electron strips custom Error fields across contextBridge; reject only the public record.
function expose<K extends DesktopMethod | 'acceptDroppedFiles'>(method: K): DesktopApi[K] {
  return ((...args: unknown[]) => (api[method] as (...input: unknown[]) => Promise<unknown>)(...args).catch((error: unknown) => {
    return Promise.reject(serializableError(error))
  })) as DesktopApi[K]
}
async function diagnosticsCall(channel: string, operation: string, value: unknown) {
  const response: unknown = await ipcRenderer.invoke(channel, operation, value).catch((error: unknown) => Promise.reject(serializableError(error)))
  if (response && typeof response === 'object' && 'ok' in response) {
    if (response.ok === true) return
    if (response.ok === false && 'error' in response) {
      validateError(response.error)
      throw serializableError(response.error)
    }
  }
  throw serializableError(new BoundaryError('INVALID_RESPONSE'))
}
const importDiagnostics: ImportDiagnosticsApi = Object.freeze({
  report: (value: Parameters<ImportDiagnosticsApi['report']>[0]) => diagnosticsCall(importDiagnosticsChannel, 'report', value),
  open: (jobId?: string | null, operationId?: string) => diagnosticsCall(importDiagnosticsChannel, 'open', operationId ? { jobId, operationId } : jobId),
})
const operationDiagnostics: OperationDiagnosticsApi = {
  conversation(event) { ipcRenderer.send(operationDiagnosticsChannel, event) },
  openBootLog() { return diagnosticsCall(operationDiagnosticsChannel, 'openBootLog', undefined) },
  openInsightLog(operationId) { return diagnosticsCall(operationDiagnosticsChannel, 'openInsightLog', operationId) },
  async importRefresh(jobId, createdAt, result) {
    await ipcRenderer.invoke(operationDiagnosticsChannel, 'importRefresh', { jobId, createdAt, result })
  },
}
if (!initialBlank) contextBridge.exposeInMainWorld('whomi', Object.freeze({
  appVersion: arg('--whomi-app-version=') || '0.0.0',
  reportRendererError(event, evidence, operationId) {
    if (isRendererErrorEvent(event) && validateFailureEvidence(evidence)) emitRenderer?.({ sub: 'ui', lvl: 'ERROR', event,
      failureId: evidence.failureId, err: evidence.err, ...(isLogId(operationId) && { opId: operationId }) })
  },
  ai: exposedAi,
  settings: exposedSettings,
  importDiagnostics,
  operationDiagnostics: Object.freeze(operationDiagnostics),
  onAppException(listener) {
    const receive = (_event: Electron.IpcRendererEvent, notice: { title: string; detail: string }) => listener(notice)
    ipcRenderer.on(appExceptionChannel, receive)
    ipcRenderer.send(appExceptionChannel)
    return () => { ipcRenderer.removeListener(appExceptionChannel, receive) }
  },
  chooseSources: expose('chooseSources'), acceptDroppedFiles: expose('acceptDroppedFiles'), prepareImport: expose('prepareImport'),
  startImport: expose('startImport'), getImport: expose('getImport'), cancelImport: expose('cancelImport'), previewImport: expose('previewImport'),
  getInterruptedImport: expose('getInterruptedImport'),
  listConversations: expose('listConversations'), readMessages: expose('readMessages'), locateSource: expose('locateSource'),
  listMembers: expose('listMembers'), confirmSelf: expose('confirmSelf'), deleteConversation: expose('deleteConversation'), arrangeConversation: expose('arrangeConversation'), retrySummary: expose('retrySummary'), onImport: api.onImport,
  onConversationDeleted: api.onConversationDeleted,
} satisfies DesktopApi & { readonly appVersion: string }))
