import { BoundaryError } from '../shared/boundary-error'
import { UNKNOWN_ERROR_MESSAGE } from '../shared/failure-presentation'
import { cherryProviderIcon } from '../vendor/cherry-providers/icons'
import type { AiApi, AiEvent, AiThread, AiTurn, AnalysisTask } from '../shared/ai-contract'
import type { AnalysisProgress, AnalysisResult, ConversationAiAdapter, ConversationRequest, RestoredConversationTurn } from '../components/conversation-ai/types'
import type { ModelFeature, SettingsApi } from '../shared/settings-contract'

const settled = (state: string) => !['queued', 'running'].includes(state)
const cancelled = () => new DOMException('已停止。', 'AbortError')
const check = (signal: AbortSignal) => { if (signal.aborted) throw cancelled() }
const requestId = () => crypto.randomUUID()
const restore = (turn: AiTurn): RestoredConversationTurn => ({ ...turn })
const errorCode = (error: unknown) => error && typeof error === 'object' && 'code' in error ? error.code : undefined
const analysisReadBackoff = [500, 1000, 2000]
const retryPreWriteRejectionCodes = new Set([
  'INVALID_ARGUMENT', 'AI_CLOSED',
  'INVALID_ID', 'INVALID_THREAD', 'INVALID_TURN', 'INVALID_REFERENCE', 'INVALID_MODEL',
  'INVALID_STATE', 'IDENTITY_CHANGED', 'MODEL_CHANGED', 'METHODOLOGY_SNAPSHOT_INVALID',
])
const notSubmittedErrors = new WeakSet<object>()

/** 标记只对应产生该错误的这次提交调用。 */
export function isConversationNotSubmitted(error: unknown): boolean {
  return typeof error === 'object' && error !== null && notSubmittedErrors.has(error)
}

function rejectNotSubmitted(error: unknown): never {
  const failure = typeof error === 'object' && error !== null ? error : new Error(UNKNOWN_ERROR_MESSAGE, { cause: error })
  notSubmittedErrors.add(failure)
  throw failure
}

type ConversationRequestSnapshot = Pick<ConversationRequest, 'requestId' | 'prompt' | 'modelId' | 'thinkingLevel' | 'skillId' | 'referenceIds'>
  & Partial<Pick<ConversationRequest, 'references'>>
type RetryBaseline = Pick<AiTurn, 'attempt' | 'eventSequence'>

function stableReferenceIds({ referenceIds = [], references = [] }: Pick<ConversationRequestSnapshot, 'referenceIds' | 'references'>) {
  return [...new Set([...referenceIds, ...references.flatMap(reference => reference.messages.map(message => message.id))])]
}

export function matchesConversationRequest(turn: RestoredConversationTurn, request: ConversationRequestSnapshot): boolean {
  if (turn.requestId !== request.requestId || turn.prompt !== request.prompt || turn.modelId !== request.modelId || turn.thinkingLevel !== request.thinkingLevel) return false
  const referenceIds = stableReferenceIds(request)
  const skillId = referenceIds.length ? request.skillId || undefined : undefined
  return turn.skillId === skillId && turn.referenceIds.length === referenceIds.length && turn.referenceIds.every((id, index) => id === referenceIds[index])
}

export class ConversationAcceptancePendingError extends BoundaryError {
  readonly stopRequested: boolean
  readonly retryBaseline?: RetryBaseline

  constructor(readonly requestId: string, options?: ErrorOptions & { stopRequested?: boolean; retryBaseline?: RetryBaseline }) {
    super('CONVERSATION_ACCEPTANCE_PENDING', '发送状态待确认，请再次确认。')
    this.cause = options?.cause
    this.name = 'ConversationAcceptancePendingError'
    this.stopRequested = options?.stopRequested ?? false
    this.retryBaseline = options?.retryBaseline
  }
}

export class ConversationTurnError extends Error {
  constructor(readonly turn: RestoredConversationTurn) {
    super(turn.error ?? (turn.state === 'stopped' ? '已停止回答。' : UNKNOWN_ERROR_MESSAGE))
    this.name = 'ConversationTurnError'
  }
}

/** 正式请求只传稳定编号，原文与历史由后台重新读取。 */
export async function createConversationAiClient(api: AiApi, settings?: SettingsApi): Promise<ConversationAiAdapter> {
  async function readModels() {
    const [models, preferences] = await Promise.all([api.listModels(), settings?.get()])
    const options = models.filter(model => model.enabled).flatMap(model => {
      const configured = preferences?.models.find(item => item.id === model.id)
      const provider = preferences?.providers.find(item => item.id === configured?.providerId)
      if (provider && !provider.enabled) return []
      return [{ id: model.id, label: model.label, model: model.model, version: model.version, ...(model.thinkingLevels ? { thinkingLevels: model.thinkingLevels } : {}),
        ...(model.insightThinkingLevels && { insightThinkingLevels: model.insightThinkingLevels }),
        ...(configured?.group ? { group: configured.group } : {}),
        ...(provider ? { providerId: provider.id, providerName: provider.name, providerImage: provider.image || (provider.avatarId && cherryProviderIcon(provider.avatarId)) } : {}) }]
    })
    return { options, selectedModels: preferences ? { ...preferences.selectedModels } : undefined }
  }
  const [{ options: models, selectedModels }, skills] = await Promise.all([readModels(), api.listSkills()])
  const requestIds = new WeakMap<ConversationRequest, string>()
  const threads = new Map<string, Promise<Awaited<ReturnType<AiApi['openThread']>>>>()
  function open(conversationId: string) {
    let thread = threads.get(conversationId)
    if (!thread) {
      thread = api.openThread(conversationId).catch(error => { threads.delete(conversationId); throw error })
      threads.set(conversationId, thread)
    }
    return thread
  }
  async function selectedThread(conversationId: string, threadId?: string) {
    const thread = threadId ? await api.getThread(threadId) : await open(conversationId)
    if (thread.conversationId !== conversationId) throw new BoundaryError('INVALID_THREAD', '请选择当前会话中的对话。')
    return thread
  }

  async function sendTurn(request: ConversationRequest, threadId: string, signal: AbortSignal): Promise<AiTurn> {
    let id = request.requestId ?? requestIds.get(request)
    if (!id) { id = requestId(); requestIds.set(request, id) }
    const referenceIds = stableReferenceIds(request)
    const input = { threadId, requestId: id, prompt: request.prompt, referenceIds, modelId: request.modelId,
      ...(request.thinkingLevel ? { thinkingLevel: request.thinkingLevel } : {}), ...(referenceIds.length && request.skillId ? { skillId: request.skillId } : {}) }
    try {
      return await api.sendTurn(input)
    } catch (error) {
      if (errorCode(error) === 'REQUEST_CONFLICT') rejectNotSubmitted(error)
      if (signal.aborted && signal.reason === 'detach') throw cancelled()
      let saved: AiTurn | undefined
      try { saved = (await api.getThread(threadId)).turns.find(turn => turn.threadId === threadId && turn.requestId === id) }
      catch (readError) {
        if (signal.aborted && signal.reason === 'detach') throw cancelled()
        throw new ConversationAcceptancePendingError(id, { cause: readError, stopRequested: signal.aborted })
      }
      if (saved && matchesConversationRequest(saved, input)) return saved
      // 后台可能省略模型不支持的思考强度，须用原编号再次核对。
      if (saved && input.thinkingLevel && saved.thinkingLevel === undefined && matchesConversationRequest(saved, { ...input, thinkingLevel: undefined })) {
        if (signal.aborted && signal.reason === 'detach') throw cancelled()
        throw new ConversationAcceptancePendingError(id, { cause: error, stopRequested: signal.aborted })
      }
      rejectNotSubmitted(signal.aborted ? cancelled() : error)
    }
  }

  async function retryTurn(prior: AiTurn, signal: AbortSignal): Promise<AiTurn> {
    const { id, threadId, requestId, attempt, eventSequence } = prior
    const retryBaseline = { attempt, eventSequence }
    try {
      return await api.retryTurn(id)
    } catch (error) {
      const code = errorCode(error)
      const rejectedBeforeWrite = typeof code === 'string' && retryPreWriteRejectionCodes.has(code)
      if (signal.aborted && signal.reason === 'detach') {
        if (rejectedBeforeWrite) rejectNotSubmitted(error)
        throw cancelled()
      }
      let latest: AiTurn | undefined
      try {
        latest = (await api.getThread(threadId)).turns.find(turn => turn.threadId === threadId && turn.id === id && turn.requestId === requestId)
      } catch (readError) {
        if (rejectedBeforeWrite) rejectNotSubmitted(error)
        if (signal.aborted && signal.reason === 'detach') throw cancelled()
        throw new ConversationAcceptancePendingError(requestId, { cause: readError, stopRequested: signal.aborted, retryBaseline })
      }
      // 旧尝试的用量更新也会推进事件序号，重试入库会同时推进尝试次数。
      if (latest && latest.attempt > attempt && latest.eventSequence > eventSequence) return latest
      if (rejectedBeforeWrite) rejectNotSubmitted(error)
      if (signal.aborted && signal.reason === 'detach') throw cancelled()
      // 归属登记和会话删除检查也可能在入库后失败，需要先核对轮次。
      if (code === 'INVALID_OWNER' || code === 'CONVERSATION_DELETING') {
        check(signal)
        throw error
      }
      throw new ConversationAcceptancePendingError(requestId, { cause: error, stopRequested: signal.aborted, retryBaseline })
    }
  }

  function observe<T extends AiTurn | AnalysisTask>(initial: T, signal: AbortSignal, kind: AiEvent['kind'],
    read: () => Promise<T>, stop: (() => Promise<unknown>) | undefined, update: (snapshot: T) => void): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      let current = initial, delivered = -1, closed = false, timer: ReturnType<typeof setTimeout> | undefined
      let unsubscribe: () => void = () => {}
      const finish = (error?: unknown) => {
        if (closed) return
        closed = true
        clearTimeout(timer)
        unsubscribe()
        signal.removeEventListener('abort', abort)
        if (error) reject(error)
        else resolve(current)
      }
      const accept = (value: T) => {
        if (closed || value.id !== initial.id || value.eventSequence < current.eventSequence || value.eventSequence <= delivered) return
        current = value
        delivered = value.eventSequence
        update(value)
        if (settled(value.state)) finish()
      }
      const abort = () => {
        if (signal.reason !== 'detach') void stop?.().catch(() => {})
        finish(cancelled())
      }
      let readFailures = 0
      const poll = async () => {
        let delay = 500
        try {
          accept(await read())
          readFailures = 0
        } catch (error) {
          const code = errorCode(error)
          if (kind !== 'analysis' || (code && code !== 'OPERATION_FAILED' && code !== 'SERVICE_UNAVAILABLE')) {
            finish(error)
            return
          }
          // 快照读取失败不代表模型任务失败。连续重读耗尽后仍接收任务事件。
          if (readFailures >= analysisReadBackoff.length) return
          delay = analysisReadBackoff[readFailures++]
        }
        if (!closed) timer = setTimeout(() => { void poll() }, delay)
      }
      unsubscribe = api.onEvent(event => { if (event.kind === kind && 'snapshot' in event) accept(event.snapshot as T) })
      signal.addEventListener('abort', abort, { once: true })
      if (signal.aborted) { abort(); return }
      // 先订阅再读快照，覆盖提交已完成或事件先于提交回执的情况。
      accept(initial)
      if (!closed) void poll()
    })
  }

  async function followAnalysis(initial: AnalysisTask, signal: AbortSignal, onProgress: (progress: AnalysisProgress) => void): Promise<AnalysisResult> {
    const result = await observe(initial, signal, 'analysis', () => api.getAnalysis(initial.id), () => api.stopAnalysis(initial.id), task => {
      onProgress({ task, analyzedMessages: task.analyzedMessages, totalMessages: task.totalMessages,
        usage: task.usage, outputTokensPerSecond: task.usage.outputTokensPerSecond })
    })
    return { taskId: result.id, usage: result.usage, task: result }
  }
  return {
    ...(selectedModels && settings ? { selectedModels, async selectModel(feature: ModelFeature, id: string | null) {
      await settings.selectModel(feature, id)
      if (id === null) delete selectedModels[feature]
      else selectedModels[feature] = id
    } } : {}),
    models, reloadModels: async () => (await readModels()).options,
    skills: skills.map(({ id, label }) => ({ id, label })),
    async stopTurn(id) { await api.stopTurn(id) },
    stopAnalysis: id => api.stopAnalysis(id),
    async continueAnalysis(id, signal, onProgress, replacement) {
      check(signal)
      let initial: AnalysisTask
      try { initial = await (replacement ? api.continueAnalysis(id, replacement) : api.continueAnalysis(id)) }
      catch (error) {
        if (replacement || errorCode(error) !== 'INVALID_STATE') throw error
        check(signal)
        initial = await api.getAnalysis(id)
        if (settled(initial.state) && initial.state !== 'completed') throw error
      }
      return followAnalysis(initial, signal, onProgress)
    },
    prepareAnalysis: request => api.prepareAnalysis(request),
    discardAnalysisPreparation: token => api.discardAnalysisPreparation(token),
    ...(api.previewInsightScope && { previewInsightScope: request => api.previewInsightScope(request) }),
    arrangeThread: (conversationId, change) => api.arrangeThread(conversationId, change),
    async deleteThread(conversationId, threadId) { await api.deleteThread(conversationId, threadId); threads.delete(conversationId) },
    listThreads: conversationId => api.listThreads(conversationId),
    createThread: conversationId => api.createThread(conversationId),
    async restoreThread(conversationId, threadId) {
      const thread = await selectedThread(conversationId, threadId)
      return (await api.getThread(thread.id)).turns.map(restore)
    },
    async watchThread(conversationId, onChange, signal, threadId) {
      check(signal)
      const thread = await selectedThread(conversationId, threadId)
      check(signal)
      await new Promise<void>((resolve, reject) => {
        let closed = false, timer: ReturnType<typeof setTimeout> | undefined, reading = false
        const sequences = new Map<string, number>()
        let cached: AiTurn[] = []
        let initialized = false
        const publish = (turns: AiTurn[], full = false) => {
          let changed = false
          for (const turn of turns) {
            if (turn.threadId !== thread.id || turn.eventSequence <= (sequences.get(turn.id) ?? -1)) continue
            changed = true
            sequences.set(turn.id, turn.eventSequence)
            const index = cached.findIndex(item => item.id === turn.id)
            if (index < 0) cached.push(turn)
            else cached[index] = turn
          }
          if (full) {
            const byId = new Map(cached.map(turn => [turn.id, turn]))
            const ids = new Set(turns.filter(turn => turn.threadId === thread.id).map(turn => turn.id))
            const ordered = [...ids].flatMap(id => byId.get(id) ? [byId.get(id)!] : [])
            ordered.push(...cached.filter(turn => !ids.has(turn.id)))
            changed ||= ordered.some((turn, index) => cached[index]?.id !== turn.id)
            cached = ordered
          }
          if (changed || !initialized) onChange(cached.map(restore))
          initialized = true
        }
        const clean = (error?: unknown) => { closed = true; clearTimeout(timer); unsubscribe(); signal.removeEventListener('abort', abort); if (error) reject(error); else resolve() }
        const abort = () => clean()
        const unsubscribe = api.onEvent(event => { if (!closed && event.kind === 'turn' && event.snapshot.threadId === thread.id) publish([event.snapshot]) })
        const poll = async () => {
          if (closed || reading) return
          reading = true
          try { const value = await api.getThread(thread.id); if (!closed) publish(value.turns, true) }
          catch (error) { if (!closed) clean(error) }
          finally { reading = false; if (!closed) timer = setTimeout(() => { void poll() }, 700) }
        }
        signal.addEventListener('abort', abort, { once: true })
        if (signal.aborted) clean()
        else void poll()
      })
    },
    async watchAnalysis(conversationId, onChange, signal, taskId) {
      check(signal)
      const tasks = await api.listAnalyses(conversationId)
      check(signal)
      const active = (task: AnalysisTask) => task.valid && ['queued', 'running'].includes(task.state)
      const latest = taskId ? tasks.find(task => task.id === taskId) : [...tasks].sort((a, b) =>
        Number(active(b)) - Number(active(a)) || (b.createdAtMs ?? 0) - (a.createdAtMs ?? 0) ||
        b.id.localeCompare(a.id, 'en', { numeric: true }))[0]
      if (!latest && taskId) throw new BoundaryError('INVALID_TASK', '这项洞察任务已移除，请返回列表。')
      if (!latest) return
      await observe(latest, signal, 'analysis', () => api.getAnalysis(latest.id), undefined, onChange)
    },
    async respond(request, { signal, onAccepted, onSnapshot, onText }) {
      let thread: AiThread
      let prior: AiTurn | undefined
      try {
        check(signal)
        thread = await selectedThread(request.conversationId, request.threadId)
        check(signal)
        if (request.turnId) {
          const current = request.threadId ? thread : await api.getThread(thread.id)
          check(signal)
          prior = current.turns.find(turn => turn.threadId === thread.id && turn.id === request.turnId)
          if (!prior) throw new BoundaryError('INVALID_TURN', '请选择当前对话中的提问后重试。')
        }
      } catch (error) {
        rejectNotSubmitted(error)
      }
      const initial = prior ? await retryTurn(prior, signal) : await sendTurn(request, thread.id, signal)
      if (!signal.aborted) onAccepted?.(restore(initial))
      const result = await observe(initial, signal, 'turn', async () => {
        const value = (await api.getThread(thread.id)).turns.find(turn => turn.id === initial.id)
        if (!value) throw new BoundaryError('INVALID_TURN', '未找到这轮对话，请重新打开会话。')
        return value
      }, () => api.stopTurn(initial.id), value => {
        onSnapshot?.(restore(value))
        onText(value.text)
      })
      const turn = restore(result)
      if (result.state !== 'completed') throw new ConversationTurnError(turn)
      return { text: result.text, usage: result.usage, ...(result.modelIdentity ? { modelIdentity: result.modelIdentity } : {}), turn }
    },
    async analyze(request, { signal, onProgress }) {
      check(signal)
      if (!request.preparationToken) throw new BoundaryError('INVALID_SCOPE', '请重新确认分析范围。')
      const initial = await api.confirmAnalysis({ token: request.preparationToken, requestId: request.requestId ?? requestId() })
      return followAnalysis(initial, signal, onProgress)
    },
  }
}
