import { withInsightClock } from './insight-clock'
import { insightFailureAction, insightResumeFailureAction } from '../agent/insight-request-failure'
import { safeFields } from './operation-fields'
import { generatePiInsight, verifyInsightExcerpts, type InsightReceipt, type PiInsightCheckpoint } from './pi-insight-generation'
import { generateSegmentedInsight, methodologySegmentBudget, type SegmentedInsightCheckpoint } from './segmented-insight-generation'
import { planInsightSegments } from './insight-segmentation'
import { estimateTranscriptTokens, formatInsightTranscript } from './insight-transcript'
import type { InsightEvidenceCardRecord } from '../data/ai/insight-evidence-card'
import { createInsightTraceWriter } from './insight-trace'
import type { AgentRunInput, AgentRunResult, InsightRequestContext, InsightRuntimeCallbacks } from '../agent/protocol'
import { defaultPrompts } from '../../src/shared/system-prompts'
import type { AnalysisContext, TurnContext } from '../data/ai/repository'
import { fitDialogueInstructions } from './dialogue-instructions'
import { legacyPrompts } from '../data/ai/legacy-prompts'
import { acceptedThinking, insightModelProtocol, reasoningCapabilities } from '../agent/reasoning-capabilities'
import { createHash, randomUUID } from 'node:crypto'
import type { AiEvent, AiMethods, AiModel, AiThread, AiTurn, AiUsage, AnalysisTask } from '../../src/shared/ai-contract'
import { BoundaryError } from '../../src/shared/desktop-validation'
import { resolveAgentModelCapacity } from '../agent/model-capacity'
import { createMessageProcessor, type ProcessingMember } from './message-processing'
import { defaultProcessing, type ProcessingSettings } from '../../src/shared/settings-contract'
import type { InsightJudgmentSource, InsightSourceMessage } from '../../src/shared/conversation-insights'
import { generateInsight } from './insight-generation'
import { defaultInsightPrompts, legacyStagePrompts } from '../data/ai/insight-prompts'
import { InsightBudgetError, type InsightCheckpoint } from './insight-checkpoint'
import { defaultInsightRunLimits } from './insight-policy'
import { diagnosticErrorCode, type AppError } from './app-error-logs'
import { aiOperation, runDiagnosedModel, type AiDiagnostics, type AiOperation, type ModelRetry } from './ai-operation-diagnostics'

export type RuntimeInput = AgentRunInput
export type RuntimeResult = AgentRunResult
export type RuntimeRunner = { run(input: RuntimeInput, options: { signal: AbortSignal; onText: (text: string) => void; insight?: InsightRuntimeCallbacks }): Promise<RuntimeResult> }
export type AiServiceOptions = { storage(method: string, args: unknown[]): Promise<unknown>; runtime: RuntimeRunner; secrets: { encrypt(value: string): string; decrypt(value: string): string }; changed?: (event: AiEvent, confirmationToken?: string) => void;
  logError?: (entry: AppError) => void;
  dataDirectory?: string;
  writeInsightTrace?: boolean;
  deleteInsightSessions?: (taskIds: readonly string[], removeRecords: () => Promise<void>) => Promise<void>;
  diagnostics?: AiDiagnostics;
  insightAccountAccess?: (model: AiModel, accountId: string, signal: AbortSignal) => Promise<NonNullable<InsightRequestContext['access']>>;
  processing?: (conversationId: string) => Promise<{ settings: ProcessingSettings; members: ProcessingMember[] }>;
  claimProcessing?: (taskId: string, signature: string) => Promise<void> }
const dialogueSystem = defaultPrompts.dialogue
const insightStages: Readonly<Record<string, string>> = {
  prepare: '准备洞察', reading: '阅读聊天', checking: '回查原文', compaction: '压缩阅读摘要', writing: '生成报告', saving: '保存报告',
}
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
function minimumTurnOutput(model: AiModel) {
  // Pi 会将 Responses 请求上调至 16；Grok 套餐直接按预算发送。
  return model.protocol === 'openai-responses' && !(model.planAccount && model.planProvider === 'grok-cli') ? 16 : 1
}
function availableTurnOutput(input: RuntimeInput, capacity: Awaited<ReturnType<typeof resolveAgentModelCapacity>>,
  contentTokens = Buffer.byteLength(input.prompt) + Buffer.byteLength(input.systemPrompt) + Buffer.byteLength(JSON.stringify(input.history ?? []))) {
  const estimatedInput = 1000 + contentTokens
  if (estimatedInput > capacity.maxInputTokens || estimatedInput >= capacity.contextWindow) {
    throw new BoundaryError('CONTEXT_TOO_LARGE', '当前内容超出最大输入长度，请减少内容或选择更大上下文的模型。')
  }
  const output = Math.min(capacity.requestDefaultOutputTokens ?? capacity.maxTokens, capacity.maxTokens, capacity.contextWindow - estimatedInput)
  const minimum = minimumTurnOutput(input.model)
  if (output < minimum) throw new BoundaryError('CONTEXT_TOO_LARGE', `请为回答预留至少 ${minimum} 个输出词元，或调整模型容量设置。`)
  return output
}


export function createAiService(options: AiServiceOptions): AiMethods & { deleteConversation(id: string, remove: () => Promise<void>): Promise<void>; hasModelWork(ids: string[]): boolean; isBusy(): boolean; stopModelTasks(ids: string[]): Promise<void>; idle(): Promise<void>; close(): Promise<void>; subscribe(listener: (event: AiEvent) => void): () => void } {
  const trace = options.dataDirectory && options.writeInsightTrace !== false
    ? createInsightTraceWriter(options.dataDirectory, error => options.logError?.({ area: 'insight', phase: 'trace', error })) : undefined
  type Work = { key: string; conversationId: string; modelId?: string; abort: AbortController; task: Promise<void> }
  const active = new Map<string, Work>()
  const work = new Set<Work>()
  const deleting = new Set<string>()
  const elapsedSamples = new Map<string, { elapsedMs: number; sampledAtMs: number }>()
  const listeners = new Set<(event: AiEvent) => void>()
  const pending: { priority: number; grant(): void }[] = []
  const insightQueue: (() => void)[] = []
  let insightRunning = false
  let working = false, closing = false
  let lifecycle = Promise.resolve()
  // 任务入库与登记运行器须连续完成，删除不能插入二者之间。
  function control<T>(run: () => Promise<T>): Promise<T> {
    const closed = () => new BoundaryError('AI_CLOSED', '应用正在关闭，请稍后重试。')
    if (closing) return Promise.reject(closed())
    const operation = lifecycle.then(() => { if (closing) throw closed(); return run() })
    lifecycle = operation.then(() => {}, () => {})
    return operation
  }
  const storage = async <T>(method: string, ...args: unknown[]) => await options.storage(method, args) as T
  function withElapsedSample(task: AnalysisTask): AnalysisTask {
    const sample = elapsedSamples.get(task.id)
    return sample && task.state === 'running' && task.elapsedMs === sample.elapsedMs
      ? { ...task, elapsedSampledAtMs: sample.sampledAtMs } : task
  }
  function publish(event: AiEvent, confirmationToken?: string) {
    const update = event.kind === 'analysis' ? { ...event, snapshot: withElapsedSample(event.snapshot) } : event
    options.changed?.(update, confirmationToken)
    for (const listener of listeners) { try { listener(update) } catch { /* 窗口关闭不能改变任务提交。 */ } }
  }
  function available(conversationId: string) {
    if (deleting.has(conversationId)) throw new BoundaryError('CONVERSATION_DELETING', '会话正在删除，请稍后重试。')
  }
  function acquireInsightSlot(signal: AbortSignal): Promise<() => void> {
    return new Promise((resolve, reject) => {
      function abort() {
        const index = insightQueue.indexOf(grant)
        if (index >= 0) insightQueue.splice(index, 1)
        reject(new DOMException('已停止', 'AbortError'))
      }
      function grant() {
        signal.removeEventListener('abort', abort)
        if (signal.aborted) {
          abort()
          insightQueue.shift()?.()
          return
        }
        insightRunning = true
        let released = false
        resolve(() => {
          if (released) return
          released = true
          insightRunning = false
          insightQueue.shift()?.()
        })
      }
      signal.throwIfAborted()
      if (!insightRunning) { grant(); return }
      signal.addEventListener('abort', abort, { once: true })
      insightQueue.push(grant)
    })
  }
  function acquireModel(priority: number, signal: AbortSignal): Promise<() => void> {
    return new Promise((resolve, reject) => {
      const abort = () => {
        const index = pending.indexOf(item)
        if (index >= 0) pending.splice(index, 1)
        reject(new DOMException('已停止', 'AbortError'))
      }
      const item = { priority, grant() {
        signal.removeEventListener('abort', abort)
        working = true
        resolve(() => {
          working = false
          pending.shift()?.grant()
        })
      } }
      signal.throwIfAborted()
      if (!working) { item.grant(); return }
      signal.addEventListener('abort', abort, { once: true })
      pending.push(item)
      pending.sort((a, b) => b.priority - a.priority)
    })
  }
  async function schedule<T>(priority: number, run: () => Promise<T>, signal: AbortSignal): Promise<T> {
    const release = await acquireModel(priority, signal)
    try { signal.throwIfAborted(); return await run() } finally { release() }
  }
  async function runInsightSession(input: RuntimeInput, insight: InsightRuntimeCallbacks, signal: AbortSignal) {
    // Pi 在另一个进程里逐页请求，工具读取和两次请求之间应让出模型队列。
    const ended = new AbortController()
    const activeSignal = AbortSignal.any([signal, ended.signal])
    const slots = new Map<string, () => void>()
    const record: InsightRuntimeCallbacks['record'] = async event => {
      if (event.type !== 'requestStart' && event.type !== 'request') return insight.record(event)
      if (event.type === 'request') {
        try { return await insight.record(event) }
        finally { slots.get(event.requestId)?.(); slots.delete(event.requestId) }
      }
      const release = await acquireModel(0, activeSignal)
      slots.set(event.requestId, release)
      try {
        activeSignal.throwIfAborted()
        let access: InsightRequestContext['access']
        if (input.model.planAccount) {
          try {
            if (!options.insightAccountAccess) throw new BoundaryError('ACCOUNT_UNAVAILABLE', '请重新打开此服务商的账户设置。')
            access = await options.insightAccountAccess(input.model, input.model.planAccount, activeSignal)
          } catch (error) {
            if (!activeSignal.aborted) await insight.record({ type: 'requestBlocked', kind: event.kind, code: diagnosticErrorCode(error) })
            throw error
          }
        }
        const context = await insight.record(event)
        return access ? { ...context, access } : context
      } catch (error) {
        if (slots.delete(event.requestId)) release()
        throw error
      }
    }
    try {
      activeSignal.throwIfAborted()
      const apiKey = await modelSecret(input.model)
      activeSignal.throwIfAborted()
      return await options.runtime.run({ ...input, apiKey }, { signal: activeSignal, onText: () => {}, insight: { ...insight, record } })
    } finally {
      ended.abort()
      for (const release of slots.values()) release()
      slots.clear()
    }
  }
  async function modelSecret(model: AiModel) {
    const secret = await storage<{ model: AiModel; encryptedKey: string | null }>('modelSecret', model.id, model.version)
    if (secret.model.version !== model.version) throw new BoundaryError('MODEL_CHANGED', '模型配置已更新，请重新确认。')
    return secret.encryptedKey ? options.secrets.decrypt(secret.encryptedKey) : undefined
  }
  async function runTrackedModel(ownerKind: 'analysis' | 'turn', ownerId: string, requestId: string, input: RuntimeInput, signal: AbortSignal, onText: (text: string) => void, operation: AiOperation, request: Record<string, unknown>, retry?: ModelRetry) {
    if (signal.aborted) throw new DOMException('已停止', 'AbortError')
    if (input.thinkingLevel) {
      const { model: current } = await storage<{ model: AiModel }>('modelSecret', input.model.id)
      if (!await acceptedThinking(current, input.thinkingLevel) || !await acceptedThinking(input.model, input.thinkingLevel)) throw new BoundaryError('INVALID_MODEL', '请重新选择模型和思考强度。')
    }
    const identity = { ownerKind, ownerId, requestId }
    await storage('recordUsage', { ...identity, usage: { incomplete: true } })
    if (signal.aborted) throw new DOMException('已停止', 'AbortError')
    try {
      const result = await runDiagnosedModel(options.runtime, input, signal, onText, operation, request, retry)
      await storage('recordUsage', { ...identity, usage: result.usage })
      return result
    } catch (error) {
      const usage = (error as { usage?: AiUsage })?.usage
      if (usage) await storage('recordUsage', { ...identity, usage: { ...usage, incomplete: true } })
      throw error
    }
  }
  async function runTurnModel(id: string, attempt: number, input: RuntimeInput, signal: AbortSignal, onText: (text: string) => void, operation: AiOperation) {
    const result = await runTrackedModel('turn', id, `${id}:${attempt}`, input, signal, onText, operation, { attempt })
    if (result.stopReason === 'length') throw new BoundaryError('MODEL_OUTPUT_LIMIT', '回答未完成，请重试或选择更大输出长度的模型。')
    return result
  }
  function launch(key: string, conversationId: string, run: (signal: AbortSignal) => Promise<void>, modelId?: string) {
    available(conversationId)
    if (closing || (active.has(key) && !active.get(key)!.abort.signal.aborted)) return
    const abort = new AbortController()
    const task = Promise.resolve().then(() => run(abort.signal)).finally(() => {
      work.delete(record)
      if (active.get(key)?.abort === abort) active.delete(key)
    })
    const record = { key, conversationId, modelId, abort, task }
    work.add(record)
    active.set(key, record)
    void task.catch(() => {})
    return record
  }
  async function saveAnalysis(id: string, patch: unknown, sampledAtMs?: number) {
    const snapshot = await storage<AnalysisTask>('saveAnalysis', id, patch, ...(sampledAtMs === undefined ? [] : [sampledAtMs]))
    publish({ kind: 'analysis', snapshot })
    return snapshot
  }
  async function ensureAnalysisStopped(id: string) {
    const task = await storage<AnalysisTask>('getAnalysis', id)
    return task.state === 'queued' || task.state === 'running' ? saveAnalysis(id, { state: 'stopped' }) : task
  }
  function resumePreparationFailure(id: string, error: unknown, operation: AiOperation, current?: AnalysisTask) {
    const code = diagnosticErrorCode(error)
    const phase = 'resumePreparation'
    operation.end('failed', { phase, code, ...(current ? { readCount: current.analyzedMessages } : { taskId: id }) })
    options.logError?.({ area: 'insight', phase, error, taskId: id, operationId: operation.id, analyzedMessages: current?.analyzedMessages })
    return new BoundaryError(code, '准备恢复洞察失败。' + insightResumeFailureAction(code), operation.id, Date.now())
  }
  async function submitTask<T extends AnalysisTask | AiTurn>(kind: 'analysis' | 'turn',
    prepare: () => Promise<{ task: T; conversationId: string }>,
    execute: (task: T, signal: AbortSignal, operation: AiOperation) => Promise<void>) {
    const operation = kind === 'analysis' ? aiOperation(options.diagnostics, 'insight', 'generate')
      : aiOperation(options.diagnostics, 'conversation', 'send')
    try {
      const { task, conversationId } = await prepare()
      available(conversationId)
      if (task.state === 'queued') {
        if (launch(`${kind}:${task.id}`, conversationId, signal => execute(task, signal, operation), task.modelId)) return task
        if (closing) { operation.end('interrupted'); return task }
      }
      // 同一提交可能从数据库取回已运行或已结束的任务。
      await operation.discardUnstarted()
      return task
    } catch (error) {
      operation.end('failed', { phase: 'prepare', code: diagnosticErrorCode(error) })
      throw error
    }
  }
  async function saveTurn(id: string, patch: unknown) { const snapshot = await storage<AiTurn>('saveTurn', id, patch); publish({ kind: 'turn', snapshot }); return snapshot }
  async function analysisProcessor(id: string, conversationId: string, frozen?: ProcessingSettings) {
    const processing = await options.processing?.(conversationId)
    const settings = frozen ?? processing?.settings ?? defaultProcessing
    if (processing || frozen) await options.claimProcessing?.(id, hash(settings))
    return { settings, ...createMessageProcessor(settings, processing?.members ?? []) }
  }
  async function executeAnalysis(id: string, signal: AbortSignal, operation: AiOperation, resumeProcessor?: Awaited<ReturnType<typeof analysisProcessor>>) {
    let phase = 'queued'
    let requestFacts: ReturnType<typeof safeFields> | undefined
    let analyzedMessages: number | undefined
    let batch: number | undefined
    let attempt = 0
    let pendingRetry: ModelRetry | undefined
    const releaseInsightSlot = await acquireInsightSlot(signal).catch(error => {
      operation.end(closing ? 'interrupted' : 'cancelled', { phase })
      throw error
    })
    try {
      signal.throwIfAborted()
      phase = 'prepare'
      const initial = await storage<AnalysisContext>('analysisContext', id)
      analyzedMessages = initial.task.analyzedMessages
      const checkpoint: InsightCheckpoint | PiInsightCheckpoint | SegmentedInsightCheckpoint | null = initial.checkpoint ? JSON.parse(initial.checkpoint) : null
      if (checkpoint && ![1, 'pi-insight-v1', 'segmented-insight-v1'].includes(checkpoint.version)) {
        throw new BoundaryError('INVALID_INSIGHT_CHECKPOINT', '洞察进度无法恢复，请重新生成。')
      }
      const processor = resumeProcessor ?? await analysisProcessor(id, initial.task.conversationId,
        checkpoint && checkpoint.version !== 1 ? checkpoint.processing : initial.processing)
      if (signal.aborted) return
      const values = initial.systemPrompts ?? defaultPrompts
      const prompts = 'insight' in values ? defaultInsightPrompts : legacyStagePrompts(values)
      const editablePrompt = 'insight' in values ? values.insight : [prompts.reading, prompts.checking, prompts.writing].join('\n')
      const legacy = checkpoint?.version === 1 ? checkpoint : null
      if (legacy && !['reading', 'checking', 'writing'].includes(legacy.stage)) {
        throw new BoundaryError('INVALID_INSIGHT_CHECKPOINT', '洞察进度无法恢复，请重新生成。')
      }
      phase = legacy?.stage ?? 'reading'
      operation.event(phase, { messageCount: initial.snapshot.sources.length, readCount: analyzedMessages })
      const running = await storage<AnalysisTask>('saveAnalysis', id, { state: 'running', error: undefined })
      const elapsedSample = { elapsedMs: running.elapsedMs ?? 0, sampledAtMs: Date.now() }
      elapsedSamples.set(id, elapsedSample)
      publish({ kind: 'analysis', snapshot: running })
      const scopedIds = new Set(initial.snapshot.sources.map(source => source.messageId))
      const read = async (messageIds: readonly string[], excerpts?: readonly InsightJudgmentSource[]) => {
        const sources = await storage<InsightSourceMessage[]>('readInsightSources', { taskId: id, messageIds })
        if (excerpts?.length) verifyInsightExcerpts(sources, excerpts)
        return sources.map(({ memberId, ...source }) => {
          const protectedSource = processor.prepare([{ ...source, memberId, kind: 'text' }])[0]
          const reply = source.replyToMessageId
          return { ...source, text: protectedSource?.text ?? '', senderName: protectedSource?.senderName ?? '',
            replyToMessageId: reply !== null && scopedIds.has(reply) ? reply : null }
        })
      }
      async function saveElapsed(elapsedMs: number, sampledAtMs: number) {
        const snapshot = await storage<AnalysisTask>('saveInsightElapsed', id, elapsedMs)
        if (snapshot.state === 'running' && snapshot.elapsedMs === elapsedMs) {
          elapsedSample.elapsedMs = elapsedMs
          elapsedSample.sampledAtMs = sampledAtMs
          publish({ kind: 'analysis', snapshot })
        }
      }
      const report = !legacy ? await withInsightClock(elapsedSample.elapsedMs, signal, saveElapsed, async (sample, persist) => {
        const save = (state: PiInsightCheckpoint | SegmentedInsightCheckpoint, receipt?: InsightReceipt, card?: InsightEvidenceCardRecord) => persist(async () => {
          const { elapsedMs, sampledAtMs } = sample()
          const task = await storage<AnalysisTask>('saveInsightCheckpoint', id, JSON.stringify(state), state.coverage.coveredMessageIds, elapsedMs, receipt, card)
          elapsedSample.elapsedMs = elapsedMs
          elapsedSample.sampledAtMs = sampledAtMs
          analyzedMessages = task.analyzedMessages
          publish({ kind: 'analysis', snapshot: task })
        })
        const common = { snapshot: initial.snapshot, model: initial.model, modelSessionKey: initial.modelSessionKey,
          conversationId: initial.task.conversationId, thinkingLevel: initial.task.thinkingLevel,
          processing: processor.settings, signal, operation, read, save, trace,
          onDiagnostic: ({ phase: current, ...facts }: { phase: string } & Record<string, unknown>) => {
            phase = current
            requestFacts = safeFields(facts)
          },
          run: (input: RuntimeInput, insight: InsightRuntimeCallbacks) => runInsightSession(input, insight, signal),
        }
        let segments = checkpoint?.version === 'segmented-insight-v1' ? checkpoint.segments : undefined
        if (initial.methodology && !checkpoint) {
          const limits = await resolveAgentModelCapacity({ ...initial.model, protocol: insightModelProtocol(initial.model) }, common.thinkingLevel)
          const sources: InsightSourceMessage[] = []
          const refs = initial.snapshot.sources
          for (let i = 0; i < refs.length; i += 1024) {
            signal.throwIfAborted()
            sources.push(...await read(refs.slice(i, i + 1024).map(ref => ref.messageId)))
          }
          const estimatedTotalTokens = estimateTranscriptTokens(formatInsightTranscript(sources, initial.snapshot.timezone))
          const budget = methodologySegmentBudget(limits.maxInputTokens, initial.methodology, editablePrompt, '', estimatedTotalTokens)
          segments = planInsightSegments(sources, initial.snapshot.timezone, budget, estimatedTotalTokens)
        }
        if (checkpoint?.version === 'segmented-insight-v1' || (segments && segments.length > 1)) {
          if (!initial.methodology || !segments) throw new BoundaryError('INVALID_INSIGHT_CHECKPOINT', '洞察进度无法恢复，请重新生成。')
          return generateSegmentedInsight({ ...common, methodology: initial.methodology, editablePrompt, segments,
            checkpoint: checkpoint?.version === 'segmented-insight-v1' ? checkpoint : null,
            listCards: () => storage<InsightEvidenceCardRecord[]>('listInsightEvidenceCards', id) })
        }
        return generatePiInsight({ ...common, ...(initial.methodology ? { methodology: initial.methodology, editablePrompt } : { prompts }),
          checkpoint: checkpoint?.version === 'pi-insight-v1' ? checkpoint : null, segments })
      }) : await generateInsight({ snapshot: initial.snapshot, conversationId: initial.task.conversationId, model: initial.model,
        prompts, limits: defaultInsightRunLimits, checkpoint: legacy, elapsedMs: running.elapsedMs, thinkingLevel: initial.task.thinkingLevel }, {
        signal, onText: () => {},
        prepareNotes: processor?.data,
        onRetryPlanned: (shrink, error) => { pendingRetry = { stage: shrink ? 'shrink' : 'retry', code: diagnosticErrorCode(error) } },
        onUnknown: (stage, index) => operation.event('requestUnknown', { phase: stage, attempt: index }),
        read,
        saveCheckpoint: async (state, sampledAtMs) => {
          const snapshot = await storage<AnalysisTask>('saveInsightCheckpoint', id, JSON.stringify(state), state.coveredMessageIds, state.elapsedMs)
          elapsedSample.elapsedMs = state.elapsedMs
          elapsedSample.sampledAtMs = sampledAtMs
          analyzedMessages = snapshot.analyzedMessages
          attempt = state.callsReserved
          batch = state.pendingRead ? state.readLayouts.length + 1 : undefined
          const counts = { readCount: analyzedMessages, messageCount: initial.snapshot.sources.length,
            batch: batch ?? state.readLayouts.length, totalBatches: state.stage !== 'reading' ? state.readLayouts.length : undefined }
          operation.event(state.stage, counts, { progress: phase === state.stage })
          phase = state.stage
          publish({ kind: 'analysis', snapshot })
        },
        saveElapsed,
        run: (input, runtimeOptions) => schedule(0, async () => {
          await storage('analysisContext', id)
          const retry = pendingRetry
          pendingRetry = undefined
          return runTrackedModel('analysis', id, randomUUID(), { ...input, apiKey: await modelSecret(initial.model) }, runtimeOptions.signal, runtimeOptions.onText, operation, { phase, batch, attempt }, retry)
        }, runtimeOptions.signal),
      })
      signal.throwIfAborted()
      phase = 'saving'
      requestFacts = requestFacts?.requestNumber === undefined ? undefined : { requestNumber: requestFacts.requestNumber }
      operation.event('saving', { ...requestFacts, readCount: analyzedMessages })
      const snapshot = await storage<AnalysisTask>('completeAnalysis', id, report, elapsedSamples.get(id)?.sampledAtMs)
      publish({ kind: 'analysis', snapshot })
      operation.event('saved', { ...requestFacts, readCount: snapshot.analyzedMessages })
      operation.end('success', { ...requestFacts, readCount: snapshot.analyzedMessages })
    } catch (error) {
      if (!signal.aborted) {
        if (error instanceof InsightBudgetError) operation.event('budget', { phase, budget: error.budget.name, limit: error.budget.limit })
        const code = diagnosticErrorCode(error)
        const failureAtMs = Date.now()
        operation.end('failed', { ...requestFacts, phase, code, readCount: analyzedMessages })
        options.logError?.({ area: 'insight', taskId: id, phase, error, analyzedMessages, operationId: operation.id, requestFacts,
          budget: error instanceof InsightBudgetError ? error.budget : undefined })
        const action = insightFailureAction(code) ?? (error instanceof BoundaryError ? error.action : '请打开本次操作日志查看详情。')
        await saveAnalysis(id, { state: 'failed', error: (insightStages[phase] ?? '洞察') + '失败。' + action, failureAtMs, failureOperationId: operation.id },
          elapsedSamples.get(id)?.sampledAtMs)
      }
    } finally {
      try {
        if (signal.aborted) {
          operation.end(closing ? 'interrupted' : 'cancelled', { phase, readCount: analyzedMessages })
          const sample = elapsedSamples.get(id)
          // 在交接槽位前保存最后一次运行的耗时和暂停状态。
          if (sample && !closing) await saveAnalysis(id, { state: 'stopped' }, sample.sampledAtMs)
        }
      } finally {
        elapsedSamples.delete(id)
        releaseInsightSlot()
      }
    }
  }
  async function executeTurn(id: string, signal: AbortSignal, operation: AiOperation) {
    let writes = Promise.resolve()
    let phase = 'generate'
    operation.event('queued')
    try {
      let context = await storage<TurnContext>('turnContext', id)
      if (signal.aborted) return
      await saveTurn(id, { state: 'running', error: undefined })
      const result = await schedule(1, async () => {
        if (signal.aborted) throw new DOMException('已停止', 'AbortError')
        const processing = await options.processing?.(context.conversationId)
        context = await storage<TurnContext>('turnContext', id, processing?.settings)
        const processor = processing && createMessageProcessor(processing.settings, processing.members)
        const signature = processing ? hash(processing.settings) : undefined
        const profile = processor ? processor.data(context.profile) : context.profile
        const dialogueDefault = context.methodology ? dialogueSystem : legacyPrompts.dialogue
        const prompt = JSON.stringify({ question: processor ? processor.text(context.turn.prompt) : context.turn.prompt, references: processor ? processor.messages(context.references, context.referenceBreaks) : context.references })
        // 默认提示词继续使用升级前的断点目录，自定义提示词单独隔离。
        const keyParts = ['thread', context.turn.threadId, context.selfFingerprint, context.model.id, context.model.version, context.skill?.id, context.skill?.version, signature]
        if (context.methodology) keyParts.push(context.systemPrompt ?? dialogueDefault, context.methodology.fingerprint)
        else if (context.systemPrompt && context.systemPrompt !== dialogueDefault) keyParts.push(context.systemPrompt)
        const key = hash(keyParts)
        const capacity = await resolveAgentModelCapacity(context.model, context.turn.thinkingLevel)
        const budget = capacity.maxInputTokens - 1000
        const historyBudget = Math.min(budget, capacity.contextWindow - 1000 - minimumTurnOutput(context.model))
        const promptSize = Buffer.byteLength(prompt)
        const editable = context.systemPrompt ?? dialogueDefault
        let instruction: string, instructionSize: number
        if (context.methodology) {
          const fitted = fitDialogueInstructions(context.methodology, editable, profile, context.skill?.content, historyBudget - promptSize - 2)
          instruction = fitted.text
          instructionSize = fitted.tokens
        } else {
          instruction = `${editable}\n相关画像：${JSON.stringify(profile)}${context.skill ? `\n本轮技能：\n${context.skill.content}` : ''}`
          instructionSize = Buffer.byteLength(instruction)
        }
        const fixedSize = instructionSize + promptSize
        if (fixedSize > historyBudget) throw new BoundaryError('CONTEXT_TOO_LARGE', '当前问题或引用超出模型容量，请减少引用或选择更大上下文的模型。')
        let history = context.history.map(item => {
          const question = processor ? processor.text(item.text) : item.text
          return { role: item.role, text: item.references?.length ? JSON.stringify({ question, references: processor ? processor.messages(item.references, item.referenceBreaks) : item.references }) : question }
        })
        let checkpoint = context.checkpoint
        if (signature && checkpoint) {
          try { const saved = JSON.parse(checkpoint); checkpoint = saved.processing === signature && typeof saved.checkpoint === 'string' ? saved.checkpoint : null } catch { checkpoint = null }
        }
        let historySize = Buffer.byteLength(JSON.stringify(history))
        while (history.length && fixedSize + historySize > historyBudget) {
          history = history.slice(2)
          historySize = Buffer.byteLength(JSON.stringify(history))
          checkpoint = null
        }
        const input: RuntimeInput = { key, model: context.model, thinkingLevel: context.turn.thinkingLevel, apiKey: await modelSecret(context.model), systemPrompt: instruction, prompt, history, checkpoint }
        input.outputTokenLimit = availableTurnOutput(input, capacity, fixedSize + historySize)
        const response = await runTurnModel(id, context.turn.attempt, input, signal, text => {
          if (signal.aborted) return
          writes = writes.then(async () => { if (!signal.aborted) await saveTurn(id, { text }) })
        }, operation)
        return { ...response, checkpoint: signature ? JSON.stringify({ processing: signature, checkpoint: response.checkpoint }) : response.checkpoint }
      }, signal)
      phase = 'saving'
      if (!signal.aborted) operation.event('saving')
      await writes
      if (!signal.aborted) {
        await saveTurn(id, { text: result.text, state: 'completed', checkpoint: result.checkpoint })
        operation.event('saved')
        operation.end('success')
      }
    } catch (error) {
      await writes.catch(() => {})
      if (!signal.aborted) {
        operation.end('failed', { phase, code: diagnosticErrorCode(error) })
        options.logError?.({ area: 'conversation', phase: 'generate', taskId: id, error })
        await saveTurn(id, { state: 'failed', error: error instanceof BoundaryError ? error.action : '回答失败，请重试。' })
      }
    } finally {
      if (signal.aborted) operation.end(closing ? 'interrupted' : 'cancelled', { phase })
    }
  }
  const service: AiMethods = {
    listModels: async () => Promise.all((await storage<AiModel[]>('listModels')).map(async model => {
      const capability = await reasoningCapabilities(model)
      const protocol = insightModelProtocol(model)
      const insight = protocol !== model.protocol ? await reasoningCapabilities({ ...model, protocol }) : undefined
      return { ...model, ...(capability && { thinkingLevels: capability.levels }), ...(insight && { insightThinkingLevels: insight.levels }) }
    })),
    async saveModel(input) { const { apiKey, ...model } = input; const encrypted = apiKey === undefined ? undefined : apiKey ? options.secrets.encrypt(apiKey) : null; return storage('saveModel', model, encrypted) },
    async testModel(modelId) {
      const key = `test:${randomUUID()}`
      const operation = aiOperation(options.diagnostics, 'model', 'test')
      operation.event('queued')
      let timedOut = false
      const record = launch(key, '', async signal => {
        const timeout = setTimeout(() => { timedOut = true; record!.abort.abort() }, 30000)
        try {
          await schedule(1, async () => {
            const { model } = await storage<{ model: AiModel }>('modelSecret', modelId)
            if (!model.enabled) throw new BoundaryError('MODEL_DISABLED', '请启用模型后再检测连接。')
            if (signal.aborted) throw new DOMException('已停止', 'AbortError')
            const input: RuntimeInput = { key, model, apiKey: await modelSecret(model), systemPrompt: 'Reply OK.', prompt: 'OK' }
            input.outputTokenLimit = availableTurnOutput(input, await resolveAgentModelCapacity(model))
            await runDiagnosedModel(options.runtime, input, signal, () => {}, operation, { attempt: 1 })
          }, signal)
        } finally { clearTimeout(timeout) }
      }, modelId)
      if (!record) {
        operation.end('interrupted')
        throw new BoundaryError('AI_CLOSED', '应用正在关闭，请稍后重试。')
      }
      try {
        await record.task
        if (timedOut) operation.end('failed', { code: 'MODEL_TIMEOUT' })
        else if (record.abort.signal.aborted) operation.end(closing ? 'interrupted' : 'cancelled')
        else operation.end('success')
      }
      catch (error) {
        if (timedOut) operation.end('failed', { code: 'MODEL_TIMEOUT' })
        else if (record.abort.signal.aborted) operation.end(closing ? 'interrupted' : 'cancelled')
        else operation.end('failed', { code: diagnosticErrorCode(error) })
        if (timedOut || !record.abort.signal.aborted) {
          options.logError?.({ area: 'model', phase: 'testModel', error: timedOut ? new BoundaryError('MODEL_TIMEOUT') : error })
        }
        throw error
      }
    },
    listSkills: () => storage('listSkills'),
    prepareAnalysis: input => control(async () => {
      available(input.conversationId)
      const { model } = await storage<{ model: AiModel }>('modelSecret', input.modelId)
      const thinkingLevel = await acceptedThinking({ ...model, protocol: insightModelProtocol(model) }, input.thinkingLevel)
      return storage('prepareAnalysis', { ...input, thinkingLevel })
    }),
    discardAnalysisPreparation: token => control(() => storage('discardAnalysisPreparation', token)),
    confirmAnalysis: input => control(() => submitTask('analysis', async () => {
      const task = await storage<AnalysisTask>('confirmAnalysis', input)
      return { task, conversationId: task.conversationId }
    }, (task, signal, operation) => {
      operation.bind(task.id, task.createdAtMs)
      operation.event('queued', { messageCount: task.totalMessages })
      publish({ kind: 'analysis', snapshot: task }, input.token)
      return executeAnalysis(task.id, signal, operation)
    })),
    getAnalysis: async id => withElapsedSample(await storage<AnalysisTask>('getAnalysis', id)),
    listAnalyses: async id => (await storage<AnalysisTask[]>('listAnalyses', id)).map(withElapsedSample),
    getReport: id => storage('getReport', id),
    previewInsightScope: input => storage('previewInsightScope', input),
    readInsightCitation: input => storage('readInsightCitation', input),
    renameAnalysis: input => control(async () => {
      const snapshot = await storage<AnalysisTask>('renameAnalysis', input)
      publish({ kind: 'analysis', snapshot })
      return snapshot
    }),
    arrangeAnalysis: change => control(async () => {
      await storage('arrangeAnalysis', change)
      const snapshot = await storage<AnalysisTask>('getAnalysis', change.id)
      publish({ kind: 'analysis', snapshot })
    }),
    deleteAnalysis: id => control(async () => {
      const task = await storage<AnalysisTask>('getAnalysis', id)
      available(task.conversationId)
      const targets = [...work].filter(item => item.key === `analysis:${id}`)
      for (const item of targets) item.abort.abort()
      await Promise.allSettled(targets.map(item => item.task))
      if (['queued', 'running'].includes(task.state)) await ensureAnalysisStopped(id)
      const remove = () => storage<void>('deleteAnalysis', id)
      if (options.deleteInsightSessions) await options.deleteInsightSessions([task.id], remove)
      else await remove()
      publish({ kind: 'analysis-deleted', taskId: id, conversationId: task.conversationId })
    }),
    stopAnalysis: id => control(async () => {
      const task = await storage<AnalysisTask>('getAnalysis', id)
      const running = active.get(`analysis:${id}`)
      running?.abort.abort()
      if (task.scope) await running?.task.catch(() => {})
      return ensureAnalysisStopped(id)
    }),
    continueAnalysis: (id, replacement) => control(async () => {
      const current = await storage<AnalysisTask>('getAnalysis', id).catch(error => {
        throw resumePreparationFailure(id, error, aiOperation(options.diagnostics, 'insight', 'generate'))
      })
      available(current.conversationId)
      if (!['stopped', 'interrupted', 'failed'].includes(current.state)) throw new BoundaryError('INVALID_STATE', '请刷新分析进度。')
      const key = `analysis:${id}`
      // 旧请求可能还在登记用量或提交批次，等它退出后再开放本任务的写入。
      await active.get(key)?.task.catch(() => {})
      const recoveredId = current.state === 'interrupted' && typeof current.createdAtMs === 'number'
        ? await options.diagnostics?.findByTask('insight', id, current.createdAtMs, ['interrupted', 'unknown']).catch(() => null) : null
      const operation = aiOperation(options.diagnostics, 'insight', 'generate', recoveredId)
      operation.bind(id, current.createdAtMs)
      try {
        let selected: (typeof replacement & { version: number }) | undefined
        if (replacement) {
          const { model } = await storage<{ model: AiModel }>('modelSecret', replacement.modelId)
          if (!model.enabled) throw new BoundaryError('INVALID_MODEL', '请选择已启用的模型。')
          const thinkingLevel = await acceptedThinking({ ...model, protocol: insightModelProtocol(model) }, replacement.thinkingLevel)
          if (replacement.thinkingLevel && thinkingLevel !== replacement.thinkingLevel) throw new BoundaryError('INVALID_MODEL', '请选择模型支持的思考强度。')
          await resolveAgentModelCapacity({ ...model, protocol: insightModelProtocol(model) }, thinkingLevel)
          await modelSecret(model)
          selected = { modelId: model.id, version: model.version, thinkingLevel }
        }
        const context = await storage<AnalysisContext>('analysisContext', id)
        const saved = context.checkpoint ? JSON.parse(context.checkpoint) : null
        const processor = await analysisProcessor(id, current.conversationId,
          saved?.version === 'pi-insight-v1' || saved?.version === 'segmented-insight-v1' ? saved.processing : context.processing)
        const task = await storage<AnalysisTask>('resumeAnalysis', id, ...(selected ? [selected] : []))
        operation.event('recovered', { messageCount: task.totalMessages, readCount: task.analyzedMessages })
        if (launch(key, task.conversationId, signal => executeAnalysis(id, signal, operation, processor), task.modelId)) {
          publish({ kind: 'analysis', snapshot: task })
        } else operation.end('interrupted')
        return task
      } catch (error) {
        throw resumePreparationFailure(id, error, operation, current)
      }
    }),
    openThread: id => control(async () => { available(id); return storage('openThread', id) }), getThread: id => storage('getThread', id),
    listThreads: id => storage('listThreads', id), createThread: id => control(async () => { available(id); return storage('createThread', id) }),
    arrangeThread: (id, change) => control(async () => { available(id); await storage('arrangeThread', id, change) }),
    deleteThread: (id, threadId) => control(async () => {
      available(id)
      const thread = await storage<AiThread>('getThread', threadId)
      if (thread.conversationId !== id) throw new BoundaryError('INVALID_THREAD', '请选择当前会话中的对话。')
      const turnKeys = new Set(thread.turns.map(turn => `turn:${turn.id}`))
      const targets = [...work].filter(item => turnKeys.has(item.key))
      for (const item of targets) item.abort.abort()
      await Promise.allSettled(targets.map(item => item.task))
      for (const key of new Set(targets.map(item => item.key))) await saveTurn(key.slice(5), { state: 'stopped' })
      await storage('deleteThread', id, threadId)
    }),
    sendTurn: input => control(() => submitTask('turn', async () => {
      const thread = await storage<AiThread>('getThread', input.threadId)
      available(thread.conversationId)
      const { model } = await storage<{ model: AiModel }>('modelSecret', input.modelId)
      const turn = await storage<AiTurn>('createTurn', { ...input, thinkingLevel: await acceptedThinking(model, input.thinkingLevel) })
      return { task: turn, conversationId: thread.conversationId }
    }, (turn, signal, operation) => executeTurn(turn.id, signal, operation))),
    retryTurn: id => control(async () => {
      const context = await storage<TurnContext>('turnContext', id)
      available(context.conversationId)
      const turn = await storage<AiTurn>('beginRetryTurn', id)
      launch(`turn:${id}`, context.conversationId, signal => executeTurn(id, signal, aiOperation(options.diagnostics, 'conversation', 'send')), turn.modelId)
      return turn
    }),
    stopTurn: id => control(async () => { active.get(`turn:${id}`)?.abort.abort(); return saveTurn(id, { state: 'stopped' }) }),
  }
  return { ...service,
    isBusy: () => work.size > 0 || working,
    hasModelWork: ids => [...work].some(item => !!item.modelId && ids.includes(item.modelId)),
    stopModelTasks: ids => control(async () => {
      const targets = [...work].filter(item => !!item.modelId && ids.includes(item.modelId))
      for (const item of targets) item.abort.abort()
      await Promise.allSettled(targets.map(item => item.task))
      for (const key of new Set(targets.map(item => item.key))) {
        const [kind, id] = key.split(':')
        if (kind === 'analysis') await ensureAnalysisStopped(id)
        else if (kind === 'turn') await saveTurn(id, { state: 'stopped' })
      }
    }),
    deleteConversation: (id, remove) => control(async () => {
      available(id)
      deleting.add(id)
      try {
        const targets = [...work].filter(value => value.conversationId === id)
        for (const value of targets) value.abort.abort()
        await Promise.allSettled(targets.map(value => value.task))
        // 删除失败时，留下可继续的停止状态，而非无人处理的运行中任务。
        for (const key of new Set(targets.map(value => value.key))) {
          const [kind, owner] = key.split(':')
          if (kind === 'analysis') await ensureAnalysisStopped(owner)
          else await saveTurn(owner, { state: 'stopped' })
        }
        if (options.deleteInsightSessions) {
          const tasks = await storage<AnalysisTask[]>('listAnalyses', id)
          await options.deleteInsightSessions(tasks.map(task => task.id), remove)
        } else await remove()
      } finally { deleting.delete(id) }
    }),
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener) } },
    async idle() { await lifecycle; await Promise.allSettled([...work].map(value => value.task)) },
    async close() { closing = true; for (const value of work) value.abort.abort(); await lifecycle; await Promise.allSettled([...work].map(value => value.task)); await storage('recover') },
  }
}
