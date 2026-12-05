import { withInsightClock } from './insight-clock'
import { presentDiagnosticFailure } from '../../src/shared/failure-presentation'
import { InsightValidationError } from './insight-diagnostics'
import { generatePiInsight, verifyInsightExcerpts, type InsightReceipt, type PiInsightCheckpoint } from './pi-insight-generation'
import { generateSegmentedInsight, methodologySegmentBudget, type SegmentedInsightCheckpoint } from './segmented-insight-generation'
import { planSnapshotSegments } from './insight-segmentation'
import type { InsightEvidenceCardRecord } from '../data/ai/insight-evidence-card'
import { createInsightTraceWriter } from './insight-trace'
import type { AgentRunInput, AgentRunResult, InsightRequestContext, InsightRuntimeCallbacks } from '../agent/protocol'
import { defaultModelProtocol } from '../../src/shared/model-protocol'
import { defaultPrompts } from '../../src/shared/system-prompts'
import type { AnalysisContext, TurnContext } from '../data/ai/repository'
import { fitDialogueInstructions } from './dialogue-instructions'
import { legacyPrompts } from '../data/ai/legacy-prompts'
import { supportsSegmentPlanning, usesLegacyInsightCitations } from '../data/ai/methodology'
import { restoreStoredInsightReport } from '../data/ai/stored-insight-report'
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
import { attachFailure, captureFailure, validateFailureEvidence, type LogSink } from '../../src/shared/log-emitter'
import { isLogId } from '../../src/shared/logging-contract'
import { parsePrivateJson, sanitizeLogData } from '../../src/shared/log-sanitization'
import { operationContext } from './logging/operations'
import { aiOperation, diagnosticErrorCode, runDiagnosedModel, type AiDiagnostics, type AiOperation, type ModelRetry } from './ai-operation-diagnostics'

export type RuntimeInput = AgentRunInput
export type RuntimeResult = AgentRunResult
export type RuntimeRunner = { run(input: RuntimeInput, options: { signal: AbortSignal; log?: LogSink; onText: (text: string) => void; insight?: InsightRuntimeCallbacks }): Promise<RuntimeResult> }
export type AiServiceOptions = { storage(method: string, args: unknown[]): Promise<unknown>; runtime: RuntimeRunner; secrets: { encrypt(value: string): string; decrypt(value: string): string }; changed?: (event: AiEvent, confirmationToken?: string) => void;
  log?: LogSink;
  dataDirectory?: string;
  writeInsightTrace?: boolean;
  deleteInsightSessions?: (taskIds: readonly string[], removeRecords: () => Promise<void>) => Promise<void>;
  diagnostics?: AiDiagnostics;
  insightAccountAccess?: (model: AiModel, accountId: string, signal: AbortSignal) => Promise<NonNullable<InsightRequestContext['access']>>;
  processing?: (conversationId: string) => Promise<{ settings: ProcessingSettings; members: ProcessingMember[] }>;
  claimProcessing?: (taskId: string, signature: string) => Promise<void> }
const dialogueSystem = defaultPrompts.dialogue
const activeState = (task: AnalysisTask | AiTurn) => task.state === 'queued' || task.state === 'running'
function explanation(error: unknown) {
  return presentDiagnosticFailure(error, error instanceof InsightValidationError ? { businessDetail: error.businessDetail } : undefined)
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
  const log: LogSink = (event, secrets) => options.log?.({ ...operationContext.getStore(), ...event }, secrets)
  type Work = { key: string; conversationId: string; modelId?: string; abort: AbortController; task: Promise<void> }
  const active = new Map<string, Work>()
  const work = new Set<Work>()
  const deleting = new Set<string>()
  const elapsedSamples = new Map<string, { elapsedMs: number; sampledAtMs: number }>()
  // An interrupted final write must still terminate the task in every open view.
  const unsavedAnalyses = new Map<string, AnalysisTask>()
  const unsavedTurns = new Map<string, AiTurn & { conversationId?: string }>()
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
  function visibleFailure<T extends AnalysisTask | AiTurn>(unsaved: Map<string, T>, stored: T): T {
    const failure = unsaved.get(stored.id)
    if (!failure) return stored
    if (!activeState(stored) || ('attempt' in stored && 'attempt' in failure && stored.attempt !== failure.attempt)) {
      unsaved.delete(stored.id)
      return stored
    }
    return { ...stored, state: 'failed', error: failure.error, ...('failureAtMs' in failure && {
      failureAtMs: failure.failureAtMs, failureOperationId: failure.failureOperationId }),
      eventSequence: Math.max(stored.eventSequence + 1, failure.eventSequence) }
  }
  const visibleThread = (thread: AiThread): AiThread => ({ ...thread, turns: thread.turns.map(turn => visibleFailure(unsavedTurns, turn)) })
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
  function queueWait(queue: 'insight' | 'model', aheadCount: number) {
    const scope = operationContext.getStore(), start = performance.now(), lvl = aheadCount || queue === 'insight' ? 'INFO' : 'DEBUG'
    log({ ...scope, sub: 'insight', event: 'insight.queue.enter', lvl, data: { queue, aheadCount } })
    return (result: 'acquired' | 'cancelled' | 'interrupted') => log({ ...scope, sub: 'insight', event: 'insight.queue.leave', lvl,
      data: { queue, aheadCount, waitMs: Math.round(performance.now() - start), result } })
  }
  function acquireInsightSlot(signal: AbortSignal): Promise<() => void> {
    const leave = queueWait('insight', insightQueue.length + Number(insightRunning))
    return new Promise((resolve, reject) => {
      function abort() {
        const index = insightQueue.indexOf(grant)
        if (index >= 0) insightQueue.splice(index, 1)
        leave(closing ? 'interrupted' : 'cancelled')
        reject(new DOMException('已停止', 'AbortError'))
      }
      function grant() {
        signal.removeEventListener('abort', abort)
        if (signal.aborted) {
          abort()
          insightQueue.shift()?.()
          return
        }
        leave('acquired')
        insightRunning = true
        let released = false
        resolve(() => {
          if (released) return
          released = true
          insightRunning = false
          insightQueue.shift()?.()
        })
      }
      if (signal.aborted) { abort(); return }
      if (!insightRunning) { grant(); return }
      signal.addEventListener('abort', abort, { once: true })
      insightQueue.push(grant)
    })
  }
  function acquireModel(priority: number, signal: AbortSignal): Promise<() => void> {
    const leave = queueWait('model', pending.filter(item => item.priority >= priority).length + Number(working))
    return new Promise((resolve, reject) => {
      const abort = () => {
        const index = pending.indexOf(item)
        if (index >= 0) pending.splice(index, 1)
        leave(closing ? 'interrupted' : 'cancelled')
        reject(new DOMException('已停止', 'AbortError'))
      }
      const item = { priority, grant() {
        signal.removeEventListener('abort', abort)
        leave('acquired')
        working = true
        resolve(() => {
          working = false
          pending.shift()?.grant()
        })
      } }
      if (signal.aborted) { abort(); return }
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
      const scope = operationContext.getStore() ?? {}
      try {
        return await options.runtime.run({ ...input, ...scope, apiKey }, { signal: activeSignal, log, onText: () => {},
          insight: { record: event => operationContext.run(scope, record, event),
            read: (...args) => operationContext.run(scope, insight.read, ...args) } })
      } catch (error) {
        captureFailure(error, { secrets: apiKey ? [apiKey] : [] })
        throw error
      }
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
      let result = await runDiagnosedModel(options.runtime, input, signal, onText, operation, request, retry, log)
      try { await storage('recordUsage', { ...identity, usage: result.usage }) }
      catch (secondary) {
        if (result.stopReason !== 'length') throw secondary
        if (!isLogId(result.failureId)) result = { ...result, failureId: randomUUID() }
        if (!validateFailureEvidence(result)) {
          const limit = captureFailure(new BoundaryError('MODEL_OUTPUT_LIMIT'), { failureId: result.failureId })
          result = { ...result, ...limit, providerDetail: undefined }
        }
        log({ sub: 'storage', event: 'persist.failed', lvl: 'ERROR', ...captureFailure(secondary, { secrets: input.apiKey ? [input.apiKey] : [] }),
          causedBy: result.failureId, data: { target: 'usage' } })
      }
      return result
    } catch (error) {
      const primary = captureFailure(error, { secrets: input.apiKey ? [input.apiKey] : [] })
      const usage = (error as { usage?: AiUsage })?.usage
      if (usage) try { await storage('recordUsage', { ...identity, usage: { ...usage, incomplete: true } }) }
      catch (secondary) {
        log({ sub: 'model', event: 'model.failed', lvl: 'ERROR', ...primary })
        log({ sub: 'storage', event: 'persist.failed', lvl: 'ERROR', ...captureFailure(secondary), causedBy: primary.failureId, data: { target: 'usage' } })
      }
      throw error
    }
  }
  async function runTurnModel(id: string, attempt: number, input: RuntimeInput, signal: AbortSignal, onText: (text: string) => void, operation: AiOperation) {
    const result = await runTrackedModel('turn', id, `${id}:${attempt}`, input, signal, onText, operation, { attempt })
    if (result.stopReason === 'length') {
      const error = new BoundaryError('MODEL_OUTPUT_LIMIT', '回答未完成，请重试或选择更大输出长度的模型。')
      throw result.failureId && result.err ? attachFailure(error, { failureId: result.failureId, err: result.err, providerDetail: result.providerDetail }) : error
    }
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
    const primary = captureFailure(error)
    log({ sub: 'insight', event: 'insight.prepare_failed', lvl: 'ERROR', taskId: id, opId: operation.id, ...primary })
    operation.end('failed', { phase, code, primaryFailureId: primary.failureId, ...(current ? { readCount: current.analyzedMessages } : { taskId: id }) })
    return attachFailure(new BoundaryError(code, explanation(error), operation.id, Date.now()), primary)
  }
  async function submitTask<T extends AnalysisTask | AiTurn>(kind: 'analysis' | 'turn',
    prepare: () => Promise<{ task: T; conversationId: string }>,
    execute: (task: T, signal: AbortSignal, operation: AiOperation) => Promise<void>) {
    const operation = kind === 'analysis' ? aiOperation(options.diagnostics, 'insight', 'generate')
      : aiOperation(options.diagnostics, 'conversation', 'send')
    try {
      const { task, conversationId } = await operationContext.run({ opId: operation.id }, prepare)
      available(conversationId)
      if (task.state === 'queued') {
        if (launch(`${kind}:${task.id}`, conversationId, signal => operationContext.run({ opId: operation.id, taskId: task.id }, execute, task, signal, operation), task.modelId)) return task
        if (closing) { operation.end('interrupted'); return task }
      }
      // 同一提交可能从数据库取回已运行或已结束的任务。
      await operation.discardUnstarted()
      return task
    } catch (error) {
      log({ sub: kind === 'analysis' ? 'insight' : 'conversation', event: 'op.prepare_failed', lvl: 'ERROR', opId: operation.id, ...captureFailure(error) })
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
  async function executeAnalysis(submitted: AnalysisTask, signal: AbortSignal, operation: AiOperation, resumeProcessor?: Awaited<ReturnType<typeof analysisProcessor>>,
    startReason: 'new' | 'resume' | 'retry' | 'modelSwitch' = 'new', before?: Pick<AnalysisTask, 'analyzedMessages' | 'totalMessages' | 'modelId'>) {
    const id = submitted.id
    let latest = submitted
    function notify(snapshot: AnalysisTask) {
      latest = snapshot
      publish({ kind: 'analysis', snapshot })
    }
    let phase = 'queued'
    const scopedLog: LogSink = (event, secrets) => log({ opId: operation.id, taskId: id, ...event }, secrets)
    const trace = options.dataDirectory && options.writeInsightTrace !== false ? createInsightTraceWriter(options.dataDirectory, scopedLog) : undefined
    let reqNo: number | undefined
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
      const checkpoint: InsightCheckpoint | PiInsightCheckpoint | SegmentedInsightCheckpoint | null = initial.checkpoint ? parsePrivateJson(initial.checkpoint) as InsightCheckpoint | PiInsightCheckpoint | SegmentedInsightCheckpoint : null
      if (checkpoint && ![1, 'pi-insight-v1', 'segmented-insight-v1'].includes(checkpoint.version)) {
        throw new BoundaryError('INVALID_INSIGHT_CHECKPOINT', '洞察进度无法恢复，请重新生成。')
      }
      if (checkpoint?.report && (checkpoint.version === 1 || !initial.methodology || usesLegacyInsightCitations(initial.methodology))) {
        checkpoint.report = restoreStoredInsightReport(checkpoint.report)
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
      notify(running)
      const scopedIds = new Set(initial.snapshot.sources.map(source => source.messageId))
      const readSegment = async (messageIds: readonly string[]) => {
        const originals = await storage<InsightSourceMessage[]>('readInsightSources', { taskId: id, messageIds })
        const sources = originals.map(({ memberId, ...source }) => {
          const protectedSource = processor.prepare([{ ...source, memberId, kind: 'text' }])[0]
          const reply = source.replyToMessageId
          return { ...source, text: protectedSource?.text ?? '', senderName: protectedSource?.senderName ?? '',
            replyToMessageId: reply !== null && scopedIds.has(reply) ? reply : null }
        })
        return { originals, sources }
      }
      const read = async (messageIds: readonly string[], excerpts?: readonly InsightJudgmentSource[]) => {
        const { originals, sources } = await readSegment(messageIds)
        if (excerpts?.length) verifyInsightExcerpts(originals, excerpts)
        return sources
      }
      async function saveElapsed(elapsedMs: number, sampledAtMs: number) {
        const snapshot = await storage<AnalysisTask>('saveInsightElapsed', id, elapsedMs).catch(error => {
          scopedLog({ sub: 'storage', event: 'persist.failed', lvl: 'WARN', ...captureFailure(error), data: { target: 'insightElapsed' } })
          throw error
        })
        if (snapshot.state === 'running' && snapshot.elapsedMs === elapsedMs) {
          elapsedSample.elapsedMs = elapsedMs
          elapsedSample.sampledAtMs = sampledAtMs
          notify(snapshot)
        }
      }
      const configuredProtocol = initial.model.protocol ?? defaultModelProtocol
      const effectiveProtocol = legacy ? configuredProtocol : insightModelProtocol(initial.model)
      const effectiveThinking = await acceptedThinking({ ...initial.model, protocol: effectiveProtocol }, initial.task.thinkingLevel)
      let lastMode: string | undefined
      function context(pipeline: string, mode: string) {
        if (lastMode === mode) return
        lastMode = mode
        scopedLog({ sub: 'insight', event: 'insight.context', prevOpId: operation.prevOpId,
          data: sanitizeLogData({ startReason, pipeline, mode, checkpointVersion: checkpoint?.version ?? null,
            hostAdapterVersion: initial.methodology?.hostAdapter.version ?? null, modelId: initial.model.id, modelVersion: initial.model.version,
            provider: initial.model.planProvider ?? (initial.model.planAccount ? 'openai-codex' : effectiveProtocol), configuredProtocol, effectiveProtocol,
            requestedThinking: initial.task.thinkingLevel ?? null, effectiveThinking: effectiveThinking ?? 'off',
            ...(startReason === 'modelSwitch' && before && { modelBefore: before.modelId, modelAfter: initial.model.id,
              coveredBefore: before.analyzedMessages, coveredAfter: initial.task.analyzedMessages, totalBefore: before.totalMessages, totalAfter: initial.task.totalMessages }) }) })
      }
      if (legacy) context('legacy', 'legacy')
      const report = !legacy ? await withInsightClock(elapsedSample.elapsedMs, signal, saveElapsed, async (sample, persist) => {
        const save = (state: PiInsightCheckpoint | SegmentedInsightCheckpoint, receipt?: InsightReceipt, card?: InsightEvidenceCardRecord) => persist(async () => {
          const { elapsedMs, sampledAtMs } = sample()
          const task = await storage<AnalysisTask>('saveInsightCheckpoint', id, JSON.stringify(state), state.coverage.coveredMessageIds, elapsedMs, receipt, card)
          elapsedSample.elapsedMs = elapsedMs
          elapsedSample.sampledAtMs = sampledAtMs
          analyzedMessages = task.analyzedMessages
          notify(task)
        })
        const common = { snapshot: initial.snapshot, model: initial.model, modelSessionKey: initial.modelSessionKey,
          conversationId: initial.task.conversationId, thinkingLevel: initial.task.thinkingLevel,
          processing: processor.settings, signal, operation, read, save, trace, log: scopedLog,
          onDiagnostic: ({ phase: current, requestNumber }: { phase: string } & Record<string, unknown>) => {
            phase = current
            reqNo = typeof requestNumber === 'number' ? requestNumber : undefined
          },
          run: (input: RuntimeInput, insight: InsightRuntimeCallbacks) => {
            context(input.insightSession?.mode ? 'segmented' : 'pi', input.insightSession?.mode ?? 'direct')
            return runInsightSession(input, insight, signal)
          },
        }
        let segments = checkpoint?.version === 'segmented-insight-v1' ? checkpoint.segments : undefined
        if (initial.methodology && !checkpoint && supportsSegmentPlanning(initial.methodology)) {
          const limits = await resolveAgentModelCapacity({ ...initial.model, protocol: insightModelProtocol(initial.model) }, common.thinkingLevel)
          const methodology = initial.methodology
          segments = await planSnapshotSegments(initial.snapshot, read,
            total => methodologySegmentBudget(limits.maxInputTokens, methodology, editablePrompt, '', total), signal)
        }
        if (checkpoint?.version === 'segmented-insight-v1' || (segments && segments.length > 1)) {
          if (!initial.methodology || !segments) throw new BoundaryError('INVALID_INSIGHT_CHECKPOINT', '洞察进度无法恢复，请重新生成。')
          context('segmented', 'segment')
          return generateSegmentedInsight({ ...common, methodology: initial.methodology, editablePrompt, segments, readSegment,
            checkpoint: checkpoint?.version === 'segmented-insight-v1' ? checkpoint : null,
            listCards: () => storage<InsightEvidenceCardRecord[]>('listInsightEvidenceCards', id) })
        }
        context('pi', 'direct')
        return generatePiInsight({ ...common, ...(initial.methodology ? { methodology: initial.methodology, editablePrompt } : { prompts }),
          checkpoint: checkpoint?.version === 'pi-insight-v1' ? checkpoint : null, segments })
      }) : await generateInsight({ snapshot: initial.snapshot, conversationId: initial.task.conversationId, model: initial.model,
        prompts, limits: defaultInsightRunLimits, checkpoint: legacy, elapsedMs: running.elapsedMs, thinkingLevel: initial.task.thinkingLevel }, {
        signal, onText: () => {},
        log: scopedLog, prepareNotes: processor?.data,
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
          operation.event(state.stage, counts)
          phase = state.stage
          notify(snapshot)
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
      operation.event('saving', { reqNo, readCount: analyzedMessages })
      const snapshot = await storage<AnalysisTask>('completeAnalysis', id, report, elapsedSamples.get(id)?.sampledAtMs)
      if (snapshot.state !== 'completed') throw new InsightValidationError('INSIGHT_SAVE_FAILED', '保存报告后，任务仍未完成。',
        { site: 'completeAnalysis', rule: 'completedStateRequired', fieldPath: 'state', expected: 'completed', observed: snapshot.state })
      notify(snapshot)
      operation.event('saved', { reqNo, readCount: snapshot.analyzedMessages })
      operation.end('success', { reqNo, phase, statePersisted: true, readCount: snapshot.analyzedMessages })
    } catch (error) {
      if (!signal.aborted) {
        if (error instanceof InsightBudgetError) operation.event('budget', { phase, budget: error.budget.name, limit: error.budget.limit })
        const code = diagnosticErrorCode(error)
        const failureAtMs = Date.now()
        const primary = captureFailure(error)
        scopedLog({ sub: 'insight', event: 'insight.failed', lvl: 'ERROR', reqNo, ...primary,
          data: { ...(error instanceof InsightValidationError && error.facts), phase,
            ...(analyzedMessages !== undefined && { readCount: analyzedMessages }),
            ...(error instanceof InsightBudgetError && { budget: error.budget.name, limit: error.budget.limit }) } })
        const patch = { state: 'failed' as const, error: explanation(error), failureAtMs, failureOperationId: operation.id }
        let statePersisted = false
        try {
          const failed = await saveAnalysis(id, patch, elapsedSamples.get(id)?.sampledAtMs)
          latest = failed
          statePersisted = failed.state === 'failed'
          if (!statePersisted) throw new Error('Failed task state was not persisted')
        } catch (secondary) {
          scopedLog({ sub: 'storage', event: 'persist.failed', lvl: 'ERROR', ...captureFailure(secondary), causedBy: primary.failureId,
            data: { target: 'analysis', phase } })
          if (activeState(latest)) {
            const snapshot = { ...latest, ...patch, eventSequence: latest.eventSequence + 1 }
            unsavedAnalyses.set(id, snapshot)
            notify(snapshot)
          }
        }
        operation.end('failed', { reqNo, phase, code, readCount: analyzedMessages, primaryFailureId: primary.failureId, statePersisted })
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
  async function executeTurn(submitted: AiTurn, signal: AbortSignal, operation: AiOperation) {
    const id = submitted.id
    let latest = submitted
    let writes = Promise.resolve()
    let phase = 'generate'
    operation.event('queued')
    try {
      let context = await storage<TurnContext>('turnContext', id)
      if (signal.aborted) return
      latest = await saveTurn(id, { state: 'running', error: undefined })
      const result = await schedule(1, async () => {
        if (signal.aborted) throw new DOMException('已停止', 'AbortError')
        const processing = await options.processing?.(context.conversationId)
        context = await storage<TurnContext>('turnContext', id, processing?.settings)
        const processor = processing && createMessageProcessor(processing.settings, processing.members)
        const signature = processing ? hash(processing.settings) : undefined
        const profile = processor ? processor.data(context.profile) : context.profile
        if (processor && profile?.judgments) {
          for (const item of profile.judgments) {
            if (item.content) item.text = item.content.map(part => part.text).join('')
          }
        }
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
          writes = writes.then(async () => { if (!signal.aborted) latest = await saveTurn(id, { text }) })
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
        const evidence = captureFailure(error)
        log({ sub: 'conversation', event: 'conversation.turn_failed', taskId: id, opId: operation.id, lvl: 'ERROR', ...evidence, data: { phase } })
        let statePersisted = false
        const message = explanation(error)
        try {
          latest = await saveTurn(id, { state: 'failed', error: message })
          statePersisted = latest.state === 'failed'
          if (!statePersisted) throw Error('Failed turn state was not persisted')
        }
        catch (secondary) {
          log({ sub: 'storage', event: 'persist.failed', lvl: 'ERROR', taskId: id, opId: operation.id,
            ...captureFailure(secondary), causedBy: evidence.failureId, data: { target: 'turn' } })
          if (activeState(latest)) {
            const snapshot = { ...latest, state: 'failed' as const, error: message, eventSequence: latest.eventSequence + 1 }
            unsavedTurns.set(id, { ...snapshot, conversationId: active.get('turn:' + id)?.conversationId })
            publish({ kind: 'turn', snapshot })
          }
        }
        operation.end('failed', { phase, code: diagnosticErrorCode(error), primaryFailureId: evidence.failureId, statePersisted })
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
      const record = launch(key, '', signal => operationContext.run({ opId: operation.id }, async () => {
        const timeout = setTimeout(() => { timedOut = true; record!.abort.abort(new DOMException('Model request timed out', 'TimeoutError')) }, 30000)
        try {
          await schedule(1, async () => {
            const { model } = await storage<{ model: AiModel }>('modelSecret', modelId)
            if (!model.enabled) throw new BoundaryError('MODEL_DISABLED', '请启用模型后再检测连接。')
            if (signal.aborted) throw new DOMException('已停止', 'AbortError')
            const input: RuntimeInput = { key, model, apiKey: await modelSecret(model), systemPrompt: 'Reply OK.', prompt: 'OK' }
            input.outputTokenLimit = availableTurnOutput(input, await resolveAgentModelCapacity(model))
            await runDiagnosedModel(options.runtime, input, signal, () => {}, operation, { attempt: 1 }, undefined, log)
          }, signal)
        } finally { clearTimeout(timeout) }
      }), modelId)
      if (!record) {
        operation.end('interrupted')
        throw new BoundaryError('AI_CLOSED', '应用正在关闭，请稍后重试。')
      }
      try {
        await record.task
        if (timedOut) throw new BoundaryError('MODEL_TIMEOUT', '模型请求超时，请稍后重试。')
        if (record.abort.signal.aborted) operation.end(closing ? 'interrupted' : 'cancelled')
        else operation.end('success')
      }
      catch (error) {
        if (timedOut || !record.abort.signal.aborted) {
          const code = timedOut ? 'MODEL_TIMEOUT' : diagnosticErrorCode(error)
          const evidence = captureFailure(error, { decisionCode: code })
          log({ sub: 'model', event: 'model.test_failed', lvl: 'ERROR', opId: operation.id, ...evidence })
          operation.end('failed', { code, primaryFailureId: evidence.failureId })
          const action = presentDiagnosticFailure(error, timedOut ? { businessDetail: '模型请求超时，请稍后重试。' } : undefined)
          throw attachFailure(new BoundaryError(code, action, operation.id), evidence)
        } else operation.end(closing ? 'interrupted' : 'cancelled')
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
      const task = visibleFailure(unsavedAnalyses, await storage<AnalysisTask>('confirmAnalysis', input))
      return { task, conversationId: task.conversationId }
    }, (task, signal, operation) => {
      operation.bind(task.id, task.createdAtMs)
      operation.event('queued', { messageCount: task.totalMessages })
      publish({ kind: 'analysis', snapshot: task }, input.token)
      return executeAnalysis(task, signal, operation)
    })),
    getAnalysis: async id => {
      try { return withElapsedSample(visibleFailure(unsavedAnalyses, await storage<AnalysisTask>('getAnalysis', id))) }
      catch (error) {
        if (error instanceof BoundaryError && error.code === 'INVALID_TASK') unsavedAnalyses.delete(id)
        const fallback = unsavedAnalyses.get(id)
        if (fallback) return fallback
        throw error
      }
    },
    listAnalyses: async id => (await storage<AnalysisTask[]>('listAnalyses', id)).map(task => withElapsedSample(visibleFailure(unsavedAnalyses, task))),
    getReport: id => storage('getReport', id),
    previewInsightScope: input => storage('previewInsightScope', input),
    readInsightCitation: input => storage('readInsightCitation', input),
    renameAnalysis: input => control(async () => {
      const snapshot = visibleFailure(unsavedAnalyses, await storage<AnalysisTask>('renameAnalysis', input))
      publish({ kind: 'analysis', snapshot })
      return snapshot
    }),
    arrangeAnalysis: change => control(async () => {
      await storage('arrangeAnalysis', change)
      const snapshot = visibleFailure(unsavedAnalyses, await storage<AnalysisTask>('getAnalysis', change.id))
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
      unsavedAnalyses.delete(id)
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
      let current = await storage<AnalysisTask>('getAnalysis', id).catch(error => {
        throw resumePreparationFailure(id, error, aiOperation(options.diagnostics, 'insight', 'generate'))
      })
      available(current.conversationId)
      const unsaved = unsavedAnalyses.get(id)
      if (unsaved && activeState(current)) {
        const { error, failureOperationId, failureAtMs } = unsaved
        current = await storage<AnalysisTask>('saveAnalysis', id, { state: 'failed', error, failureOperationId, failureAtMs })
          .catch(cause => { throw resumePreparationFailure(id, cause, aiOperation(options.diagnostics, 'insight', 'generate'), current) })
      }
      if (!activeState(current)) unsavedAnalyses.delete(id)
      if (!['stopped', 'interrupted', 'failed'].includes(current.state)) throw new BoundaryError('INVALID_STATE', '请刷新分析进度。')
      const key = `analysis:${id}`
      // 旧请求可能还在登记用量或提交批次，等它退出后再开放本任务的写入。
      await active.get(key)?.task.catch(() => {})
      const recoveredId = typeof current.createdAtMs === 'number'
        ? await options.diagnostics?.findByTask('insight', id, current.createdAtMs).catch(() => null) : null
      const operation = aiOperation(options.diagnostics, 'insight', 'generate', recoveredId)
      operation.bind(id, current.createdAtMs)
      return operationContext.run({ opId: operation.id, taskId: id }, async () => {
        try {
          let selected: typeof replacement
          if (replacement) {
            const { model } = await storage<{ model: AiModel }>('modelSecret', replacement.modelId)
            if (!model.enabled) throw new BoundaryError('INVALID_MODEL', '请选择已启用的模型。')
            if (model.version !== replacement.version) throw new BoundaryError('MODEL_CHANGED', '模型配置已更新，请重新选择接续模型。')
            const thinkingLevel = await acceptedThinking({ ...model, protocol: insightModelProtocol(model) }, replacement.thinkingLevel)
            if (replacement.thinkingLevel && thinkingLevel !== replacement.thinkingLevel) throw new BoundaryError('INVALID_MODEL', '请选择模型支持的思考强度。')
            await resolveAgentModelCapacity({ ...model, protocol: insightModelProtocol(model) }, thinkingLevel)
            await modelSecret(model)
            selected = { ...replacement, thinkingLevel }
          }
          const context = await storage<AnalysisContext>('analysisContext', id)
          const saved = context.checkpoint ? parsePrivateJson(context.checkpoint) as PiInsightCheckpoint | SegmentedInsightCheckpoint | InsightCheckpoint : null
          const processor = await analysisProcessor(id, current.conversationId,
            saved?.version === 'pi-insight-v1' || saved?.version === 'segmented-insight-v1' ? saved.processing : context.processing)
          const task = await storage<AnalysisTask>('resumeAnalysis', id, ...(selected ? [selected] : []))
          operation.event('recovered', { messageCount: task.totalMessages, readCount: task.analyzedMessages })
          if (launch(key, task.conversationId, signal => operationContext.run({ opId: operation.id, taskId: id }, executeAnalysis, task, signal, operation, processor,
            selected ? 'modelSwitch' : current.state === 'failed' ? 'retry' : 'resume', current), task.modelId)) {
            publish({ kind: 'analysis', snapshot: task })
          } else operation.end('interrupted')
          return task
        } catch (error) {
          throw resumePreparationFailure(id, error, operation, current)
        }
      })
    }),
    openThread: id => control(async () => { available(id); return visibleThread(await storage<AiThread>('openThread', id)) }),
    getThread: async id => visibleThread(await storage<AiThread>('getThread', id)),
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
      for (const turn of thread.turns) unsavedTurns.delete(turn.id)
    }),
    sendTurn: input => control(() => submitTask('turn', async () => {
      const thread = await storage<AiThread>('getThread', input.threadId)
      available(thread.conversationId)
      const { model } = await storage<{ model: AiModel }>('modelSecret', input.modelId)
      const turn = visibleFailure(unsavedTurns, await storage<AiTurn>('createTurn', { ...input, thinkingLevel: await acceptedThinking(model, input.thinkingLevel) }))
      return { task: turn, conversationId: thread.conversationId }
    }, (turn, signal, operation) => executeTurn(turn, signal, operation))),
    retryTurn: id => control(async () => {
      const context = await storage<TurnContext>('turnContext', id)
      available(context.conversationId)
      const unsaved = unsavedTurns.get(id)
      if (unsaved && activeState(context.turn)) await storage('saveTurn', id, { state: 'failed', error: unsaved.error })
      const turn = await storage<AiTurn>('beginRetryTurn', id)
      unsavedTurns.delete(id)
      const operation = aiOperation(options.diagnostics, 'conversation', 'send')
      launch('turn:' + id, context.conversationId, signal => operationContext.run({ opId: operation.id, taskId: id }, executeTurn, turn, signal, operation), turn.modelId)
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
        for (const task of unsavedAnalyses.values()) if (task.conversationId === id) unsavedAnalyses.delete(task.id)
        for (const turn of unsavedTurns.values()) if (turn.conversationId === id) unsavedTurns.delete(turn.id)
      } finally { deleting.delete(id) }
    }),
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener) } },
    async idle() { await lifecycle; await Promise.allSettled([...work].map(value => value.task)) },
    async close() { closing = true; for (const value of work) value.abort.abort(); await lifecycle; await Promise.allSettled([...work].map(value => value.task)); await storage('recover') },
  }
}
