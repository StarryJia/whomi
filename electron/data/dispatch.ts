import { presentDiagnosticFailure } from '../../src/shared/failure-presentation'
import { isAbsolute } from 'node:path'
import type { Store } from './db/open'
import { createQueries } from './db/queries'
import { arrangeList } from './db/list-order'
import { confirmedSelfSql } from './db/self'
import type { createDataService } from './service'
import type { ListArrangement, MemberView, PreviewOptions, ReadMessagesInput, ListConversationsInput, LocateSourceInput } from '../../src/shared/desktop-api'
import type { StartImportRequest } from '../../src/shared/import-contract'
import { BoundaryError, localId, validateArguments, validateResult } from '../../src/shared/desktop-validation'
import type { GrantedSource } from './import/discovery'
import { acknowledgeImportDiagnostic, getImportDiagnosticFailure, getInterruptedImport, unresolvedImportDiagnostics } from './import/recovery'
import type { AiRepository } from './ai/repository'
import type { SettingsRepository } from './settings/repository'
import { isOperationId } from '../../src/shared/operation-diagnostics'
import { captureFailure, type LogSink } from '../../src/shared/log-emitter'
import { ImportFailure, issue } from './import/limits'

const aiStorageArity = {
  listModels: [0, 0], saveModel: [1, 2], modelSecret: [1, 2], listSkills: [0, 0], registerSkill: [1, 1],
  previewInsightScope: [1, 1], prepareAnalysis: [1, 2], discardAnalysisPreparation: [1, 1], confirmAnalysis: [1, 2], getAnalysis: [1, 1], listAnalyses: [0, 1], arrangeAnalysis: [1, 1], renameAnalysis: [1, 1], deleteAnalysis: [1, 1], getReport: [1, 1],
  readInsightSources: [1, 1], readInsightCitation: [1, 1], saveInsightCheckpoint: [3, 6], saveInsightElapsed: [2, 2],
  listInsightEvidenceCards: [1, 1],
  analysisContext: [1, 1], saveAnalysis: [2, 3], completeAnalysis: [2, 3], resumeAnalysis: [1, 2],
  openThread: [1, 1], listThreads: [1, 1], createThread: [1, 1], getThread: [1, 1], arrangeThread: [2, 2], deleteThread: [2, 2], createTurn: [1, 1], getTurn: [1, 1], turnContext: [1, 2], saveTurn: [2, 2], beginRetryTurn: [1, 1],
  recordUsage: [1, 1], recover: [0, 0],
} as const satisfies Record<keyof AiRepository, readonly [number, number]>

const settingsStorageArity = { getPrompts: [0, 0], savePrompt: [2, 2], accountUsage: [2, 2], setAccountConnection: [2, 3], get: [0, 0], providerSecret: [1, 1], saveProvider: [1, 2], removeProvider: [1, 1], saveModel: [1, 2], removeModel: [1, 1], saveProcessing: [1, 1], selectModel: [2, 2], setDebug: [1, 1], claimProcessing: [2, 2] } as const

const requestMethods = new Set(['health', 'storageState', 'unresolvedImportDiagnostics', 'getImportDiagnosticFailure',
  'acknowledgeImportDiagnostic', 'settingsStorage', 'aiStorage', 'prepareImport', 'getImport', 'getInterruptedImport',
  'startImport', 'cancelImport', 'previewImport', 'listConversations', 'readMessages', 'locateSource', 'listMembers',
  'confirmSelf', 'arrangeConversation', 'deleteConversation', 'retrySummary', 'chooseSources'])

export function dataRequestFailure(error: unknown, method: unknown, input: unknown, reqNo: number, opId: string | undefined, log: LogSink) {
  const native = error !== null && typeof error === 'object' ? error as { code?: unknown; errno?: unknown; errcode?: unknown } : {}
  const decisionCode = error instanceof BoundaryError || error instanceof ImportFailure ? error.code
    : native.code === 'INVALID_CURSOR' ? 'INVALID_CURSOR' : 'OPERATION_FAILED'
  const businessDetail = error instanceof ImportFailure
    ? (error.code === 'PREVIEW_UNAVAILABLE' ? '请重新选择来源并暂存后预览。' : issue(error.code).action)
    : decisionCode === 'INVALID_CURSOR' ? '请刷新阅读位置后重试。' : undefined
  const failure = captureFailure(error, { origin: error instanceof BoundaryError || error instanceof ImportFailure ? 'whomi' : 'system', decisionCode })
  const numericCode = typeof native.errcode === 'number' ? native.errcode : native.errno
  if (!failure.err.code && Number.isSafeInteger(numericCode)) failure.err.code = String(numericCode)
  const invalid = ['INVALID_METHOD', 'INVALID_ARGUMENT', 'INVALID_RESPONSE', 'INVALID_SOURCE'].includes(decisionCode)
  const name = typeof method === 'string' && requestMethods.has(method) ? method : 'unknown'
  const storage = name === 'aiStorage' ? aiStorageArity : name === 'settingsStorage' ? settingsStorageArity : undefined
  const operation = storage && Array.isArray(input) && typeof input[0] === 'string' && Object.hasOwn(storage, input[0]) ? String(input[0]) : undefined
  log({ lvl: 'ERROR', sub: invalid ? 'ipc' : 'db', event: invalid ? 'ipc.rejected' : 'db.request.failed', reqNo, opId, ...failure,
    data: { channel: 'data', direction: decisionCode === 'INVALID_RESPONSE' ? 'data.main' : 'main.data', method: name,
      ...(operation && { operation }), reason: decisionCode === 'INVALID_RESPONSE' ? 'invalidResult' : invalid ? 'invalidRequest' : 'requestFailed',
      ...(typeof native.errcode === 'number' && Number.isSafeInteger(native.errcode) && { errcode: native.errcode }),
      ...(typeof native.errno === 'number' && Number.isSafeInteger(native.errno) && { errno: native.errno }) } })
  return { code: failure.err.code ?? decisionCode, action: presentDiagnosticFailure(error, { businessDetail }), ...failure }
}

export function createDataDispatcher(store: Store, service: ReturnType<typeof createDataService>, ai?: AiRepository, settings?: SettingsRepository) {
  const queries = createQueries(store), db = store.reader
  function conversation(id: string) {
    if (!db.prepare('SELECT 1 FROM conversations WHERE id=?').get(BigInt(id))) throw new BoundaryError('INVALID_ID', '请刷新会话列表后重试。')
  }
  return async (method: unknown, input: unknown): Promise<unknown> => {
    await service.ready
    if (method === 'storageState') return { importActive: service.importActive() }
    if (method === 'unresolvedImportDiagnostics') return unresolvedImportDiagnostics(store)
    if (method === 'getImportDiagnosticFailure') {
      if (typeof input !== 'string' || !localId(input)) throw new BoundaryError('INVALID_ARGUMENT')
      return getImportDiagnosticFailure(store, input)
    }
    if (method === 'acknowledgeImportDiagnostic') {
      if (!input || typeof input !== 'object' || !('jobId' in input) || typeof input.jobId !== 'string' || !localId(input.jobId) ||
        !('jobCreatedAt' in input) || typeof input.jobCreatedAt !== 'number' || !Number.isSafeInteger(input.jobCreatedAt) ||
        !('signature' in input) || typeof input.signature !== 'string') throw new BoundaryError('INVALID_ARGUMENT')
      const receipt = { jobId: input.jobId, jobCreatedAt: input.jobCreatedAt, signature: input.signature }
      return service.write(() => acknowledgeImportDiagnostic(store, receipt))
    }
    if (method === 'settingsStorage') {
      if (!settings || !Array.isArray(input) || input.length !== 2 || typeof input[0] !== 'string' || !Object.hasOwn(settingsStorageArity, input[0]) || !Array.isArray(input[1])) throw new BoundaryError('INVALID_METHOD')
      const operation = input[0] as keyof typeof settingsStorageArity, args = input[1] as unknown[], [minimum, maximum] = settingsStorageArity[operation]
      if (args.length < minimum || args.length > maximum) throw new BoundaryError('INVALID_ARGUMENT')
      return (settings[operation] as (...values: unknown[]) => unknown)(...args)
    }
    if (method === 'aiStorage') {
      if (!ai || !Array.isArray(input) || input.length !== 2 || typeof input[0] !== 'string' || !Object.hasOwn(aiStorageArity, input[0]) || !Array.isArray(input[1])) throw new BoundaryError('INVALID_METHOD')
      const operation = input[0] as keyof AiRepository, args = input[1] as unknown[], [minimum, maximum] = aiStorageArity[operation]
      if (args.length < minimum || args.length > maximum) throw new BoundaryError('INVALID_ARGUMENT')
      return (ai[operation] as (...values: unknown[]) => unknown)(...args)
    }
    if (method === 'prepareImport') {
      if (!Array.isArray(input) || !(input.length === 1 || (input.length === 2 && isOperationId(input[1]))) || !Array.isArray(input[0]) || !input[0].length || input[0].length > 10000 || !input[0].every(value => value && typeof value === 'object' && Object.keys(value).length === 1 && typeof value.rootPath === 'string' && isAbsolute(value.rootPath))) throw new BoundaryError('INVALID_SOURCE')
      const id = await service.prepareImport(input[0] as GrantedSource[], input[1]); validateResult('prepareImport', id); return id
    }
    validateArguments(method, input)
    const args = input as unknown[]
    let result: unknown
    switch (method) {
      case 'chooseSources': throw new BoundaryError('INVALID_METHOD')
      case 'getImport': result = await service.getImport(args[0] as string); break
      case 'getInterruptedImport': result = getInterruptedImport(store); break
      case 'startImport': result = await service.startImport(args[0] as StartImportRequest); break
      case 'cancelImport': await service.cancelImport(args[0] as string); break
      case 'previewImport': result = await service.previewImport(args[0] as string, args[1] as string, args[2] as PreviewOptions); break
      case 'listConversations': result = await queries.listConversations(args[0] as ListConversationsInput); break
      case 'readMessages': conversation((args[0] as ReadMessagesInput).conversationId); result = await queries.readMessages(args[0] as ReadMessagesInput); break
      case 'locateSource': result = await queries.locateSource(args[0] as LocateSourceInput); break
      case 'listMembers': {
        const id = args[0] as string; conversation(id)
        const rows = db.prepare(`SELECT m.id,m.display_name,m.self_hint,
          ${confirmedSelfSql} AS confirmed
          FROM visible_memberships m WHERE m.conversation_id=? ORDER BY m.id`).all(BigInt(id)) as { id: bigint; display_name: string; self_hint: bigint | null; confirmed: bigint }[]
        result = rows.map(row => ({ id: row.id.toString(), displayName: row.display_name, selfHint: row.self_hint === null ? null : row.self_hint === 1n, confirmedSelf: row.confirmed === 1n } satisfies MemberView))
        break
      }
      case 'confirmSelf': {
        const id = args[0] as string, member = args[1] as string | null; conversation(id)
        if (member !== null && !db.prepare('SELECT 1 FROM memberships WHERE id=? AND conversation_id=?').get(BigInt(member), BigInt(id))) throw new BoundaryError('INVALID_MEMBER', '请选择该会话中的成员。')
        await service.confirmSelf(id, member); break
      }
      case 'arrangeConversation': await service.write(() => arrangeList(store.writer, args[0] as ListArrangement)); break
      case 'deleteConversation': {
        const id = args[0] as string; conversation(id)
        await service.deleteConversation(id); break
      }
      case 'retrySummary': conversation(args[0] as string); await service.retrySummary(args[0] as string); break
    }
    validateResult(method, result)
    return result
  }
}
