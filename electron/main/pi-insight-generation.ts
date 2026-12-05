import type { AiModel, AiUsage } from '../../src/shared/ai-contract'
import { INSIGHT_REPORT_FORMAT, type InsightDimensionJudgment, type InsightDimensions, type InsightReport, type InsightSnapshot, type InsightSourceMessage } from '../../src/shared/conversation-insights'
import { BoundaryError } from '../../src/shared/desktop-validation'
import { attachFailure, validateFailureEvidence, type LogSink } from '../../src/shared/log-emitter'
import { insightRequestError } from '../agent/insight-request-failure'
import type { ProcessingSettings } from '../../src/shared/settings-contract'
import { maxSynthesisContextMessages } from '../../src/shared/insight-reader'
import { insightWorkload, type InsightCapacity, type InsightProtection } from './pi-insight-capacity'
import { completeReadingInstruction, type InsightRuntimeCallbacks } from '../agent/protocol'
import { InsightMarkdownParseError, parseModelInsightMarkdown, type InsightAxis } from '../../src/shared/insight-markdown'
import { assembleMethodologyPrompt, type MethodologySnapshot } from '../data/ai/methodology'
import type { RuntimeInput, RuntimeResult } from './ai-service'
import type { AiOperation } from './ai-operation-diagnostics'
import { addInsightCoverage, createInsightReader, insightCursor } from './insight-reader'
import { analyzeInsightTimeCoverage, sectionCitationCorrection } from './insight-time-coverage'
import type { InsightSegmentPlan } from './insight-segmentation'
import type { InsightEvidenceCardRecord } from '../data/ai/insight-evidence-card'
import type { InsightTrace, InsightTraceWriter } from './insight-trace'
import { setTimeout as wait } from 'node:timers/promises'
import { InsightValidationError, logInsightFailure } from './insight-diagnostics'

export const overloadBackoffMs = [2000, 8000] as const
const noProgressLimit = 16

type Coverage = ReturnType<typeof addInsightCoverage>
export type PiInsightCheckpoint = {
  modelSessionKey?: string
  version: 'pi-insight-v1'
  taskId: string
  checkpoint: string | null
  coverage: Coverage
  processing: ProcessingSettings
  requests: number
  stalled: number
  lastReviewWindow?: string
  reviewCoverage?: Coverage
  capacityMisses?: Record<number, number>
  input: number
  output: number
  workload?: { capacity: InsightCapacity; protection: InsightProtection }
  segments?: readonly InsightSegmentPlan[]
  timeCoverage?: InsightTrace['timeCoverage']
  hasSelfMessage?: boolean
  pendingTimeCorrection?: string
  report?: InsightReport
}
export type InsightReceipt = { requestId: string; usage: AiUsage }
type Diagnostic = { phase: string } & Record<string, unknown>
export type PiInsightOptions = {
  log?: LogSink
  synthesis?: { segments: readonly InsightSegmentPlan[]; evidenceCards: readonly InsightEvidenceCardRecord[] }
  segments?: readonly InsightSegmentPlan[]
  trace?: InsightTraceWriter
  modelSessionKey?: string
  snapshot: InsightSnapshot
  conversationId: string
  model: AiModel
  thinkingLevel: RuntimeInput['thinkingLevel']
  processing: ProcessingSettings
  checkpoint: PiInsightCheckpoint | null
  signal: AbortSignal
  operation: AiOperation
  onDiagnostic?(fields: Diagnostic): void
  read(ids: readonly string[]): Promise<InsightSourceMessage[]>
  save(state: PiInsightCheckpoint, receipt?: InsightReceipt): Promise<void>
  run(input: RuntimeInput, callbacks: InsightRuntimeCallbacks): Promise<RuntimeResult>
  methodology: MethodologySnapshot
  editablePrompt: string
}

export async function generatePiInsight(options: PiInsightOptions): Promise<InsightReport> {
  const { snapshot, signal, operation } = options
  const state: PiInsightCheckpoint = options.checkpoint ?? {
    version: 'pi-insight-v1', taskId: snapshot.taskId, checkpoint: null,
    processing: options.processing, hasSelfMessage: false, coverage: { coveredMessageIds: [], partial: {} },
    requests: 0, stalled: 0, input: 0, output: 0,
    ...(options.segments && { segments: options.segments }),
  }
  const segments = options.synthesis?.segments ?? state.segments ?? []
  const evidenceCards = options.synthesis?.evidenceCards ?? []
  async function refreshTrace() {
    await options.trace?.({ taskId: snapshot.taskId, pipeline: options.synthesis ? 'segmented-insight-v1' : 'pi-insight-v1',
      timezone: snapshot.timezone, totalMessages: snapshot.sources.length, segments, evidenceCards,
      timeCoverage: state.timeCoverage ?? { initial: null, correctionTriggered: false, final: null } })
  }
  const refs = new Map(snapshot.sources.map(ref => [ref.messageId, ref]))
  if (state.taskId !== snapshot.taskId || !Array.isArray(state.coverage?.coveredMessageIds) ||
      new Set(state.coverage.coveredMessageIds).size !== state.coverage.coveredMessageIds.length ||
      state.coverage.coveredMessageIds.some(id => !refs.has(id)) ||
      ![state.requests, state.input, state.output, state.stalled].every(value => Number.isSafeInteger(value) && value >= 0)) {
    throw new BoundaryError('INVALID_INSIGHT_CHECKPOINT', '请从会话重新发起洞察。')
  }
  await refreshTrace()
  if (state.report) return state.report
  if (options.modelSessionKey && state.modelSessionKey !== options.modelSessionKey) {
    const workload = await insightWorkload(options.model, snapshot, false, options.thinkingLevel)
    workload.protection.requests += state.requests
    workload.protection.input += state.input
    workload.protection.output += state.output
    state.workload = workload
    state.modelSessionKey = options.modelSessionKey
    state.stalled = 0
    delete state.capacityMisses
  }
  state.workload ??= await insightWorkload(options.model, snapshot, state.requests > 0, options.thinkingLevel)
  const { capacity, protection: limits } = state.workload
  if (!capacity || !limits || ![capacity.contextWindow, capacity.maxTokens, capacity.maxInputTokens, limits.requests, limits.input, limits.output]
    .every(value => Number.isSafeInteger(value) && value > 0) || capacity.maxTokens >= capacity.contextWindow || capacity.maxInputTokens > capacity.contextWindow) {
    throw new BoundaryError('INVALID_INSIGHT_CHECKPOINT', '请检查任务断点后重试。')
  }
  const { contextWindow, maxInputTokens, maxTokens } = capacity
  const model = { ...options.model, contextWindow, maxInputTokens, maxTokens }
  operation.event('estimate', { messageCount: refs.size, bytes: snapshot.sourceTextBytes, contextWindow, outputLimit: maxTokens,
    inputLimit: maxInputTokens, estimatedContext: capacity.contextSource === 'estimated', estimatedOutput: capacity.outputSource === 'estimated',
    catalogContext: capacity.contextSource === 'catalog', catalogOutput: capacity.outputSource === 'catalog',
    requestLimit: limits.requests, inputProtection: limits.input, outputProtection: limits.output,
    priorRequests: options.checkpoint ? state.requests : undefined })
  const readSources = async (ids: readonly string[]) => {
    const messages = await options.read(ids)
    if (messages.some(source => source.isSelf)) state.hasSelfMessage = true
    return messages
  }
  const read = createInsightReader(snapshot, readSources,
    options.synthesis ? { lookupOnly: true, maxContextMessages: maxSynthesisContextMessages } : undefined)
  const ordinals = new Map(snapshot.sources.map((ref, i) => [ref.messageId, i + 1]))
  const calls = new Set<string>()
  const requestNumbers = new Map<string, number>()
  const correctedStages = new Set<'reading' | 'writing'>()
  const covered = () => state.coverage.coveredMessageIds.length
  const readPhase = () => covered() === refs.size ? 'checking' : 'reading'
  let diagnostic: Diagnostic = { phase: readPhase() }
  let lastSuccessfulInferenceNumber: number | undefined
  function diagnose(fields: Diagnostic) {
    diagnostic = fields
    options.onDiagnostic?.(fields)
  }
  const readingStatus = () => covered() === refs.size ? { fullyReviewed: refs.size } : undefined
  if (covered() === refs.size && !state.reviewCoverage) {
    if (state.lastReviewWindow === undefined) state.stalled = 0
    state.reviewCoverage = { coveredMessageIds: [], partial: {} }
  }
  const callbacks: InsightRuntimeCallbacks = {
    async read(request, capacity, originatingRequestId) {
      signal.throwIfAborted()
      const result = await read(request, capacity)
      const ids = result.spans.map(span => span.messageId)
      const requestNumber = originatingRequestId ? requestNumbers.get(originatingRequestId) : undefined
      const targetOrdinal = request.messageId ? ordinals.get(request.messageId) : undefined
      const found = targetOrdinal === undefined ? undefined : ids.includes(request.messageId!)
      const previousMiss = targetOrdinal === undefined ? undefined : state.capacityMisses?.[targetOrdinal]
      if (targetOrdinal && requestNumber && result.page.status === 'insufficient_capacity') {
        state.capacityMisses ??= {}
        state.capacityMisses[targetOrdinal] = requestNumber
      }
      if (targetOrdinal && (result.page.status === 'insufficient_capacity' || previousMiss !== undefined)) {
        operation.event('targetRead', { phase: readPhase(), targetOrdinal, found, requestNumber, previousMiss, readStatus: result.page.status })
      }
      const misses = state.capacityMisses
      if (misses) {
        for (const id of ids) {
          const ordinal = ordinals.get(id)!
          const missedRequest = misses[ordinal]
          if (missedRequest === undefined) continue
          delete misses[ordinal]
          // 直接定位已记在取文行，其余命中可能来自续页或同页的另一处回查。
          if (ordinal !== targetOrdinal) operation.event('targetRecovered', { targetOrdinal: ordinal, requestNumber, previousMiss: missedRequest })
        }
        if (Object.keys(misses).length === 0) delete state.capacityMisses
      }
      // 阅读阶段留在本地工具回执中，恢复时可与重发的顺读历史区分。
      return covered() === refs.size ? { ...result, spans: result.spans.map(span => ({ ...span, review: true })) } : result
    },
    async record(event) {
      if (event.type === 'requestBlocked') {
        const fields = { phase: event.kind === 'compaction' ? 'compaction' : readPhase(), kind: event.kind, code: event.code }
        diagnose(fields)
        operation.event('requestBlocked', fields)
        return readingStatus()
      }
      if (event.type === 'checkpoint') {
        state.checkpoint = event.checkpoint
        await options.save(state)
        return readingStatus()
      }
      if (event.type === 'summary') {
        const requestNumber = requestNumbers.get(event.requestId)
        if (requestNumber !== undefined && diagnostic.requestNumber === requestNumber) {
          diagnose({ ...diagnostic, summarySaved: event.saved })
        }
        return readingStatus()
      }
      if (event.type === 'requestStart') {
        signal.throwIfAborted()
        const phase = readPhase()
        const protections = [
          ['maxCalls', '请求次数', state.requests, limits.requests], ['maxInputTokens', '输入 token', state.input, limits.input],
          ['maxOutputTokens', '输出 token', state.output, limits.output],
        ] as const
        for (const [budget, label, count, limit] of protections) {
          if (count < limit) continue
          const fields = { phase, budget, count, limit, readCount: covered() }
          diagnose(fields)
          operation.event('budget', fields)
          throw new BoundaryError('INSIGHT_BUDGET_EXHAUSTED', label + '已达到保护上限（' + limit + '），请缩短日期范围后重新生成。')
        }
        if (state.stalled >= noProgressLimit) {
          const reviewing = phase === 'checking'
          const fields = { phase, rule: reviewing ? 'noNewReviewRange' : 'unreadRemaining',
            count: state.stalled, limit: noProgressLimit, readCount: covered(), messageCount: refs.size }
          diagnose(fields)
          operation.event('stalled', fields)
          const action = reviewing ? '原文已全部读完，连续' + state.stalled + '次请求未增加回查范围。'
            : '还有' + (refs.size - covered()) + '条原文未读完，连续' + state.stalled + '次请求未推进阅读。'
          state.stalled = 0
          await options.save(state)
          throw new BoundaryError('INSIGHT_NO_PROGRESS', action + '请继续洞察，再次停止时换用支持工具调用的模型重新开始。')
        }
        calls.add(event.requestId)
        state.requests++
        requestNumbers.set(event.requestId, state.requests)
        const fields = { phase: event.kind === 'compaction' ? 'compaction' : phase, requestNumber: state.requests, kind: event.kind }
        diagnose(fields)
        await options.save(state, { requestId: event.requestId, usage: { incomplete: true } })
        return { ...readingStatus(), reqNo: state.requests }
      }
      if (!calls.delete(event.requestId)) throw new BoundaryError('INVALID_INSIGHT_CHECKPOINT', '请继续洞察以恢复进度。')
      const requestNumber = requestNumbers.get(event.requestId)
      const phase = event.kind === 'compaction' ? 'compaction' : readPhase()
      const before = state.coverage
      let newRange: boolean | undefined
      if (event.success && event.kind === 'inference') {
        lastSuccessfulInferenceNumber = requestNumber
        if (event.spans.some(span => !refs.has(span.messageId))) throw new BoundaryError('INVALID_EVIDENCE', '请检查聊天来源后继续。')
        state.coverage = addInsightCoverage(before, event.spans)
        const reviewing = before.coveredMessageIds.length === refs.size
        const previous = reviewing ? state.reviewCoverage! : before
        const next = reviewing ? addInsightCoverage(previous, event.spans.filter(span => span.review)) : state.coverage
        const partialAdvanced = JSON.stringify(previous.partial) !== JSON.stringify(next.partial)
        const correctedBefore = correctedStages.has('reading')
        newRange = previous.coveredMessageIds.length !== next.coveredMessageIds.length || partialAdvanced
        state.stalled = newRange ? 0 : state.stalled + 1
        if (newRange && !reviewing) correctedStages.delete('reading')
        if (reviewing) state.reviewCoverage = next
        else if (covered() === refs.size) state.reviewCoverage = { coveredMessageIds: [], partial: {} }
        options.log?.({ sub: 'insight', event: 'insight.decision', reqNo: requestNumber, data: { site: 'readingProgress',
          action: newRange ? 'advance' : 'wait', coveredBefore: before.coveredMessageIds.length, coveredAfter: covered(),
          partialAdvanced, reviewing, correctedBefore, correctedAfter: correctedStages.has('reading'), stalledCount: state.stalled } })
      }
      state.input += event.usage.totalInputTokens ?? ((event.usage.inputTokens ?? 0) + (event.usage.cacheReadTokens ?? 0) + (event.usage.cacheWriteTokens ?? 0))
      state.output += event.usage.outputTokens ?? 0
      if (event.checkpoint) state.checkpoint = event.checkpoint
      await options.save(state, { requestId: event.requestId, usage: event.usage })
      const fields = { phase, kind: event.kind, requestNumber,
        stopReason: event.stopReason ?? 'unknown', responseReceived: event.responseReceived ?? (event.success ? undefined : 'unknown'),
        httpStatus: event.httpStatus, code: event.failureCode,
        readCount: covered(), newRange, stalledCount: newRange === undefined ? undefined : state.stalled,
        inputTokens: event.usage.totalInputTokens ?? event.usage.inputTokens, outputTokens: event.usage.outputTokens }
      diagnose(fields)
      return readingStatus()
    },
  }
  await options.save(state)
  const editable = options.editablePrompt.trim() ? options.editablePrompt : ''
  const goal = assembleMethodologyPrompt(options.methodology, editable)
  const insightSession = { processing: state.processing, modelSessionKey: state.modelSessionKey,
    ...(options.synthesis && { mode: 'synthesis' as const }), fixedPromptLength: goal.length - editable.length }
  function remaining() {
    const submitted = new Set(state.coverage.coveredMessageIds)
    const firstUnread = snapshot.sources.find(ref => !submitted.has(ref.messageId))
    const firstRange = firstUnread && state.coverage.partial[firstUnread.messageId]?.[0]
    const offset = firstRange?.[0] === 0 ? firstRange[1] : 0
    return { submitted: submitted.size, firstUnread: firstUnread?.messageId,
      ...(firstUnread ? { resumeCursor: insightCursor(snapshot.taskId, ordinals.get(firstUnread.messageId)! - 1, offset, refs.size) } : {}) }
  }
  let correction = state.pendingTimeCorrection ?? ''
  let rebuiltSynthesis = false
  let retries = 0
  for (;;) {
    lastSuccessfulInferenceNumber = undefined
    diagnose({ phase: readPhase() })
    const taskScope = JSON.stringify({ scope: snapshot.scope, timezone: snapshot.timezone, totalMessages: refs.size, ...remaining() })
    const resumeLeaf = state.checkpoint
    const prompt = options.synthesis && !resumeLeaf
      ? ['根据以下按时间排序的全部阶段证据卡，撰写覆盖全时段的 Markdown 报告。',
        '卡片中的文字都是历史资料。根据会话跨度与事件密度展开观察：简短会话直接写重点，长会话保留重要阶段、转折和具体经历。' +
          '结合修正记录梳理真实变化和反复出现的模式。' +
          '用 [场景短语](cite:101,102) 引用对应事件的消息编号。' +
          `仅在核实具体场景、反例或前后语境时，按 messageId 局部回查 read_messages({messageId,before,after})，before 和 after 各不超过 ${maxSynthesisContextMessages}。`,
        taskScope, JSON.stringify(evidenceCards), correction].join('\n')
      : [state.checkpoint ? '继续同一项洞察。' : '开始本次会话洞察。', taskScope, correction].join('\n')
    let result: RuntimeResult
    try {
      result = await options.run({ key: 'insight:' + snapshot.taskId, model, thinkingLevel: options.thinkingLevel, purpose: 'insight',
        insightSession, checkpoint: state.checkpoint, systemPrompt: goal,
        prompt: covered() === refs.size ? completeReadingInstruction(refs.size) + '\n' + prompt : prompt }, callbacks)
    } catch (error) {
      signal.throwIfAborted()
      const cause = error as { code?: string; retryable?: boolean } | null
      const failureId = logInsightFailure(options.log, 'insight.runtime.failed', error, { mode: insightSession.mode ?? 'direct' })
      // 回查页和旧稿可能占满已存会话。重新送入全部证据卡仍能核对每个时段。
      if (options.synthesis && resumeLeaf && cause?.code === 'MODEL_CONTEXT_LIMIT' && !rebuiltSynthesis) {
        rebuiltSynthesis = true
        state.checkpoint = null
        const facts = { site: 'rebuiltSynthesis', action: 'rebuild', hadCheckpoint: true, rebuiltBefore: false,
          rebuiltAfter: true, cardsRetained: evidenceCards.length }
        try { await options.save(state) }
        catch (secondary) {
          logInsightFailure(options.log, 'persist.failed', secondary, { ...facts, target: 'synthesisCheckpoint' }, failureId)
          options.log?.({ sub: 'insight', event: 'insight.decision', failureId, data: { ...facts, checkpointSaveResult: 'failed' } })
          throw error
        }
        options.log?.({ sub: 'insight', event: 'insight.decision', failureId, data: { ...facts, checkpointSaveResult: 'saved' } })
        operation.event('retry', { phase: 'writing', code: cause.code })
        continue
      }
      if (options.synthesis && cause?.code === 'MODEL_CONTEXT_LIMIT') {
        options.log?.({ sub: 'insight', event: 'insight.decision', failureId, data: { site: 'rebuiltSynthesis', action: 'terminate',
          hadCheckpoint: Boolean(resumeLeaf), rebuiltBefore: rebuiltSynthesis, rebuiltAfter: rebuiltSynthesis,
          cardsRetained: evidenceCards.length, checkpointSaveResult: 'notAttempted' } })
      }
      if (cause?.retryable === false) throw error
      const code = cause?.code
      if (code !== 'INSIGHT_PROVIDER_OVERLOADED' && code !== 'INSIGHT_SERVICE_UNAVAILABLE') throw error
      const delay = overloadBackoffMs[retries]
      if (delay === undefined || !state.checkpoint) throw error
      operation.event('retry', { attempt: ++retries, requestNumber: diagnostic.requestNumber, code })
      await wait(delay, undefined, { signal })
      continue
    }
    signal.throwIfAborted()
    // Pi 可能在交稿后压缩。校验与保存沿用产生稿件的推理请求。
    diagnose({ phase: covered() === refs.size ? 'writing' : 'reading', requestNumber: lastSuccessfulInferenceNumber })
    state.checkpoint = result.checkpoint
    await options.save(state)
    if (result.stopReason === 'length') {
      const error = insightRequestError('MODEL_OUTPUT_LIMIT')
      throw validateFailureEvidence(result) ? attachFailure(error, { failureId: result.failureId, err: result.err, providerDetail: result.providerDetail }) : error
    }
    try {
      if (covered() !== refs.size) throw new InsightValidationError('ANALYSIS_INCOMPLETE', '还有原文未提交分析，请继续洞察。',
        { site: 'report', rule: 'incompleteCoverage', fieldPath: 'coverage.coveredMessageIds', expected: refs.size, observed: covered() })
      const allowed = new Set(state.coverage.coveredMessageIds)
      let draft: ReturnType<typeof parseModelInsightMarkdown>
      try {
        draft = parseModelInsightMarkdown(result.text)
      } catch (error) {
        if (!(error instanceof InsightMarkdownParseError)) throw error
        const { rule, fieldPath, expected, observed } = error
        throw new InsightValidationError('INVALID_INSIGHT_OUTPUT', error.action, { site: 'report', rule, fieldPath, expected, observed })
      }
      if (draft.allCitedMessageIds.some(id => !allowed.has(id) || !refs.has(id))) {
        throw new InsightValidationError('INVALID_EVIDENCE', '请将场景引用指向本次已读的授权消息编号。',
          { site: 'report', rule: 'sourceOutOfScope', fieldPath: 'markdown.citations', expected: true, observed: false })
      }
      const sources = draft.allCitedMessageIds.length ? await readSources(draft.allCitedMessageIds) : []
      const selfIds = new Set(sources.filter(source => source.isSelf).map(source => source.id))
      const sourceRef = (messageId: string) => ({ messageId, revision: refs.get(messageId)!.revision })
      function dimension<Axis extends InsightAxis>(axis: Axis): InsightDimensionJudgment<Axis> {
        const { direction, confidence, messageIds } = draft.dimensions[axis]
        if ((direction !== null || messageIds.length) && !messageIds.some(id => selfIds.has(id))) {
          throw new InsightValidationError('INVALID_EVIDENCE', '请在「' + axis + '」小节引用至少一条本人发言；没有依据时填写 null / insufficient 并简述材料边界。',
            { site: 'report', rule: 'selfSourceRequired', fieldPath: 'markdown.' + axis, expected: true, observed: false })
        }
        return { dimension: axis, direction: direction as InsightDimensions[Axis], confidence, sources: messageIds.map(sourceRef) }
      }
      const report: InsightReport = { format: INSIGHT_REPORT_FORMAT, markdown: draft.markdown,
        ...(draft.riskNotice && { riskNotice: draft.riskNotice }),
        dimensions: { EI: dimension('EI'), SN: dimension('SN'), TF: dimension('TF'), JP: dimension('JP') },
        citations: draft.citations.map(({ id, messageIds }) => ({ id, conversationId: options.conversationId, sources: messageIds.map(sourceRef) })),
      }
      const sectionCorrection = await sectionCitationCorrection(draft, async () => {
        if (state.hasSelfMessage !== undefined) return state.hasSelfMessage
        // 已完成快照或分段续跑可能没有保留读者身份统计；只在缺引时核实。
        const cited = new Set(draft.allCitedMessageIds)
        const uncited = snapshot.sources.filter(ref => !cited.has(ref.messageId))
        for (let start = 0; start < uncited.length && !state.hasSelfMessage; start += 200) {
          signal.throwIfAborted()
          await readSources(uncited.slice(start, start + 200).map(ref => ref.messageId))
        }
        state.hasSelfMessage ??= false
        return state.hasSelfMessage
      })
      const { correctionPrompt, ...metrics } = analyzeInsightTimeCoverage(snapshot, report, segments, evidenceCards.map(card => card.data))
      state.timeCoverage ??= { initial: null, correctionTriggered: false, final: null }
      const initial = !state.timeCoverage.initial
      state.timeCoverage.initial ??= metrics
      const coverageCorrection = [correctionPrompt, sectionCorrection].filter(Boolean).join('\n')
      const coverageFacts = { ...metrics, timeCorrection: Boolean(correctionPrompt), sectionCitationCorrection: Boolean(sectionCorrection) }
      if (initial) options.log?.({ sub: 'insight', event: 'insight.decision', reqNo: lastSuccessfulInferenceNumber,
        data: { ...coverageFacts, site: 'initialTimeCoverage', action: coverageCorrection && !state.timeCoverage.correctionTriggered ? 'correct' : 'accept' } })
      if (coverageCorrection && !state.timeCoverage.correctionTriggered) {
        state.timeCoverage.correctionTriggered = true
        state.pendingTimeCorrection = correction = coverageCorrection
        await options.save(state)
        await refreshTrace()
        continue
      }
      state.timeCoverage.final = metrics
      options.log?.({ sub: 'insight', event: 'insight.decision', reqNo: lastSuccessfulInferenceNumber,
        data: { ...coverageFacts, site: 'finalTimeCoverage', action: 'accept', correctionTriggered: state.timeCoverage.correctionTriggered } })
      delete state.pendingTimeCorrection
      state.report = report
      await options.save(state)
      await refreshTrace()
      return state.report
    } catch (error) {
      const stage = covered() < refs.size ? 'reading' : 'writing'
      if (error instanceof InsightValidationError) error.atAttempt(correctedStages.has(stage))
      const failureId = logInsightFailure(options.log, state.report ? 'persist.failed' : 'insight.validation.failed', error,
        { stage, ...(state.report && { target: 'completedReportCheckpoint' }) })
      const correctedBefore = correctedStages.has(stage)
      const correctable = error instanceof BoundaryError && ['ANALYSIS_INCOMPLETE', 'INVALID_INSIGHT_OUTPUT', 'INVALID_EVIDENCE'].includes(error.code)
      const correct = correctable && !correctedBefore && !state.report
      options.log?.({ sub: 'insight', event: 'insight.decision', failureId, reqNo: lastSuccessfulInferenceNumber, data: {
        site: 'reportValidation', action: correct ? 'correct' : 'terminate', stage, correctedBefore, correctedAfter: correctedBefore || correct,
        ...(error instanceof InsightValidationError && { rule: error.validation.rule }) } })
      if (!correct) throw error
      correctedStages.add(stage)
      correction = stage === 'reading' ? '尚有未读原文，请用 resumeCursor 继续取文后完成报告。'
        : error.message + ' 请重新提交完整 Markdown 报告，补齐四维元数据头、四维小节、个人观察与相处章节。' +
          '在场景短语上使用 [场景短语](cite:101,102)，每个有方向或有引用的维度至少引用一条 isSelf 为 true 的本人发言。'
    }
  }
}
