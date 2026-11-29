import { setTimeout as wait } from 'node:timers/promises'
import { BoundaryError } from '../../src/shared/desktop-validation'
import type { InsightSourceMessage } from '../../src/shared/conversation-insights'
import type { InsightRuntimeCallbacks } from '../agent/protocol'
import { estimateFrozenInstructionTokens } from '../agent/instruction-budget'
import { insightRequestError } from '../agent/insight-request-failure'
import type { InsightEvidenceCard, InsightEvidenceCardRecord } from '../data/ai/insight-evidence-card'
import { frozenSegmentInstructions, type MethodologySnapshot } from '../data/ai/methodology'
import { parseInsightEvidenceCard } from './insight-evidence-card'
import { createMessageProcessor } from './message-processing'
import { insightWorkload } from './pi-insight-capacity'
import { generatePiInsight, overloadBackoffMs, type InsightReceipt, type PiInsightCheckpoint, type PiInsightOptions } from './pi-insight-generation'
import { adaptiveSegmentThreshold, insightSegmentTokenBudget, planMeasuredSegments, segmentTokenCap, type InsightSegmentPlan } from './insight-segmentation'
import { estimateTranscriptTokens, formatInsightTranscript, measuredTranscriptBytes, measureInsightMessage } from './insight-transcript'
import { fittingInsightFragmentEnd } from './insight-reader'

export type SegmentedInsightCheckpoint = Omit<PiInsightCheckpoint, 'version'> & {
  version: 'segmented-insight-v1'
  segments: readonly InsightSegmentPlan[]
  fragment?: { messageId: string; offset: number; length: number; data: InsightEvidenceCard }
  legacyExcerptSegments?: number[]
}

type Options = Omit<PiInsightOptions, 'checkpoint' | 'save' | 'synthesis' | 'segments' | 'prompts'> & {
  methodology: MethodologySnapshot
  editablePrompt: string
  segments: readonly InsightSegmentPlan[]
  checkpoint: SegmentedInsightCheckpoint | null
  readSegment(ids: readonly string[]): Promise<{ originals: InsightSourceMessage[]; sources: InsightSourceMessage[] }>
  listCards(): Promise<InsightEvidenceCardRecord[]>
  save(state: SegmentedInsightCheckpoint, receipt?: InsightReceipt, card?: InsightEvidenceCardRecord): Promise<void>
}

export function segmentEvidenceSystemPrompt(methodology: MethodologySnapshot, editablePrompt: string) {
  const layers = ['[Layer 1: Whomi Stage Evidence Card]', frozenSegmentInstructions(methodology),
    `[Layer 2: ${methodology.methodology.id} ${methodology.methodology.version}]`, methodology.methodology.body]
  if (editablePrompt.trim()) layers.push('[Layer 3: Whomi editable preferences]', editablePrompt)
  return layers.join('\n\n')
}

function segmentInstructionTokens(methodology: MethodologySnapshot, editablePrompt: string) {
  const editable = editablePrompt.trim() ? editablePrompt : ''
  const system = segmentEvidenceSystemPrompt(methodology, editable)
  return estimateFrozenInstructionTokens(system.slice(0, system.length - editable.length)) + Buffer.byteLength(editable)
}

export function methodologySegmentBudget(maxInputTokens: number, methodology: MethodologySnapshot, editablePrompt: string, promptHeader = '', estimatedTotalTokens?: number) {
  const instructionTokens = segmentInstructionTokens(methodology, editablePrompt)
  const planned = insightSegmentTokenBudget(maxInputTokens, instructionTokens, estimatedTotalTokens)
  return promptHeader ? Math.min(planned, maxInputTokens - segmentPromptTokens(instructionTokens, promptHeader)) : planned
}

function segmentPromptTokens(instructionTokens: number, header: string) {
  // 保留请求封装和一次格式修正所需的空间。
  return instructionTokens + estimateTranscriptTokens(JSON.stringify(header)) + 128
}

const invalidCheckpoint = () => new BoundaryError('INVALID_INSIGHT_CHECKPOINT', '洞察进度无法恢复，请重新生成。')

function evidenceCardLine({ segmentIndex, data }: InsightEvidenceCardRecord) {
  return JSON.stringify({ segmentIndex, ...data }) + '\n'
}

function retainVerbatimExcerpts(card: InsightEvidenceCard, sources: InsightSourceMessage[], originals: InsightSourceMessage[]) {
  const visible = new Map(sources.map(source => [source.id, source.text]))
  const original = new Map(originals.map(source => [source.id, source.text]))
  let changed = false
  for (const item of [...card.events, ...card.selfSignals]) {
    if (!item.excerpts?.length) continue
    const kept = item.excerpts.filter(({ messageId, text }) => visible.get(messageId)?.includes(text) && original.get(messageId)?.includes(text))
    if (kept.length !== item.excerpts.length) {
      item.excerpts = kept
      changed = true
    }
  }
  return changed
}

async function restoreCardExcerpts(options: Options, state: SegmentedInsightCheckpoint, cards: InsightEvidenceCardRecord[]) {
  // 旧卡不可变，续跑只需重查曾含失真摘录的卡片。
  const previous = state.legacyExcerptSegments && new Set(state.legacyExcerptSegments)
  const changed = []
  for (const { segmentIndex, data } of cards) {
    if (previous && !previous.has(segmentIndex)) continue
    const ids = [...new Set([...data.events, ...data.selfSignals].flatMap(item => item.excerpts?.map(quote => quote.messageId) ?? []))]
    if (!ids.length) continue
    options.signal.throwIfAborted()
    const { sources, originals } = await options.readSegment(ids)
    if (retainVerbatimExcerpts(data, sources, originals)) changed.push(segmentIndex)
  }
  if (!previous && changed.length) state.checkpoint = null
  state.legacyExcerptSegments = changed
}

function checkProgress(options: Options, state: SegmentedInsightCheckpoint, cards: InsightEvidenceCardRecord[]) {
  const sources = options.snapshot.sources
  const segments = state.segments
  if (state.taskId !== options.snapshot.taskId || !Array.isArray(segments) || segments.length < 2 || cards.length > segments.length ||
      ![state.requests, state.input, state.output].every(n => Number.isSafeInteger(n) && n >= 0)) throw invalidCheckpoint()
  let cursor = 0
  for (const [index, segment] of segments.entries()) {
    if (segment.index !== index || segment.startIndex !== cursor || !Number.isSafeInteger(segment.endIndex) ||
        segment.endIndex < cursor || segment.endIndex >= sources.length || segment.messageCount !== segment.endIndex - cursor + 1 ||
        sources[cursor].messageId !== segment.startMessageId || sources[segment.endIndex].messageId !== segment.endMessageId) throw invalidCheckpoint()
    const saved = cards[index]
    if (saved && (saved.segmentIndex !== index || saved.startMessageId !== segment.startMessageId ||
        saved.endMessageId !== segment.endMessageId || saved.startTimeMs !== segment.startTimeMs || saved.endTimeMs !== segment.endTimeMs)) throw invalidCheckpoint()
    cursor = segment.endIndex + 1
  }
  const covered = state.coverage?.coveredMessageIds
  const count = cards.length ? segments[cards.length - 1].endIndex + 1 : 0
  if (cursor !== sources.length || !Array.isArray(covered) || covered.length !== count ||
      covered.some((id, i) => sources[i].messageId !== id)) throw invalidCheckpoint()
  if (state.fragment) {
    const next = segments[cards.length], { messageId, offset, length } = state.fragment
    if (next?.messageCount !== 1 || next.startMessageId !== messageId ||
        !Number.isSafeInteger(offset) || !Number.isSafeInteger(length) || offset <= 0 || offset >= length) throw invalidCheckpoint()
  }
}

async function extractCard(options: Options, state: SegmentedInsightCheckpoint, segment: InsightSegmentPlan,
  sources: InsightSourceMessage[], originals: InsightSourceMessage[], earlierIds: ReadonlySet<string>, header: string) {
  const { signal, operation } = options
  const { capacity, protection } = state.workload!
  const model = { ...options.model, maxInputTokens: capacity.maxInputTokens, contextWindow: capacity.contextWindow, maxTokens: capacity.maxTokens }
  const systemPrompt = segmentEvidenceSystemPrompt(options.methodology, options.editablePrompt)
  const prompt = header + formatInsightTranscript(sources, options.snapshot.timezone)
  const fields = { phase: 'reading', batch: segment.index + 1, totalBatches: state.segments.length, readCount: earlierIds.size }
  const protect = createMessageProcessor(state.processing, []).data
  let correction = ''
  let retries = 0
  for (;;) {
    signal.throwIfAborted()
    let requestId: string | undefined
    let receipt: InsightReceipt | undefined
    const callbacks: InsightRuntimeCallbacks = {
      async read() { throw new BoundaryError('INVALID_INSIGHT_OUTPUT', '请根据本段原文生成证据卡。') },
      async record(event) {
        if (event.type === 'requestBlocked') {
          options.onDiagnostic?.({ ...fields, code: event.code })
          operation.event('requestBlocked', { ...fields, kind: event.kind, code: event.code })
        }
        if (event.type !== 'requestStart' && event.type !== 'request') return
        if (event.kind !== 'inference') throw invalidCheckpoint()
        if (event.type === 'requestStart') {
          signal.throwIfAborted()
          if (requestId) throw invalidCheckpoint()
          for (const [count, limit, budget, label] of [
            [state.requests, protection.requests, 'maxCalls', '请求次数'],
            [state.input, protection.input, 'maxInputTokens', '输入词元数'],
            [state.output, protection.output, 'maxOutputTokens', '输出词元数'],
          ] as const) {
            if (count < limit) continue
            options.onDiagnostic?.({ ...fields, count, limit, budget })
            operation.event('budget', { ...fields, count, limit, budget })
            throw new BoundaryError('INSIGHT_BUDGET_EXHAUSTED', label + '已达到上限，请缩短日期范围后重新生成。')
          }
          requestId = event.requestId
          state.requests++
          await options.save(state, { requestId, usage: { incomplete: true } })
          options.onDiagnostic?.({ ...fields, requestNumber: state.requests, kind: event.kind })
          operation.event('request', { ...fields, requestNumber: state.requests, kind: event.kind })
          return
        }
        if (!requestId || requestId !== event.requestId || receipt) throw invalidCheckpoint()
        const usage = event.usage
        state.input += usage.totalInputTokens ?? ((usage.inputTokens ?? 0) + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0))
        state.output += usage.outputTokens ?? 0
        receipt = { requestId, usage }
        const result = { ...fields, requestNumber: state.requests, kind: event.kind, stopReason: event.stopReason ?? 'unknown',
          responseReceived: event.responseReceived, httpStatus: event.httpStatus, code: event.failureCode,
          inputTokens: usage.totalInputTokens ?? usage.inputTokens, outputTokens: usage.outputTokens }
        options.onDiagnostic?.(result)
        operation.event(event.success ? 'returned' : 'requestFailed', result)
      },
    }
    try {
      const result = await options.run({ key: 'insight:' + state.taskId, model, thinkingLevel: options.thinkingLevel,
        purpose: 'insight', checkpoint: null, insightSession: { mode: 'segment', processing: state.processing,
          modelSessionKey: state.modelSessionKey, fixedPromptLength: systemPrompt.length - (options.editablePrompt.trim() ? options.editablePrompt.length : 0) },
        systemPrompt, prompt: correction ? prompt + '\n\n[修正要求]\n' + correction : prompt }, callbacks)
      signal.throwIfAborted()
      if (!receipt) throw invalidCheckpoint()
      if (result.stopReason === 'length') throw insightRequestError('MODEL_OUTPUT_LIMIT')
      const data = parseInsightEvidenceCard(result.text, segment.index, sources, earlierIds, protect, originals)
      return { data, receipt }
    } catch (error) {
      // 无效回稿和暂停仍可能产生费用，但不能推进这段原文的覆盖。
      if (receipt) await options.save(state, receipt)
      signal.throwIfAborted()
      const cause = error as { code?: string; retryable?: boolean } | null
      if (error instanceof BoundaryError && !correction && ['INVALID_INSIGHT_OUTPUT', 'INVALID_EVIDENCE'].includes(error.code)) {
        correction = '请修正并重新提交完整的本段证据卡。' + error.action
        operation.event('retry', { ...fields, requestNumber: state.requests, code: error.code }, { retry: true })
        continue
      }
      if (cause?.retryable === false || (cause?.code !== 'INSIGHT_PROVIDER_OVERLOADED' && cause?.code !== 'INSIGHT_SERVICE_UNAVAILABLE')) throw error
      const delay = overloadBackoffMs[retries]
      if (delay === undefined) throw error
      operation.event('retry', { ...fields, attempt: ++retries, requestNumber: state.requests, code: cause.code }, { retry: true })
      await wait(delay, undefined, { signal })
    }
  }
}

async function extractMessageFragments(options: Options, state: SegmentedInsightCheckpoint, segment: InsightSegmentPlan,
  source: InsightSourceMessage, original: InsightSourceMessage, earlierIds: ReadonlySet<string>, header: string, budget: number) {
  const length = source.text.length
  let start = state.fragment?.offset ?? 0
  let data = state.fragment?.data
  if (state.fragment) {
    if (state.fragment.length !== length || (/^[\uDC00-\uDFFF]/.test(source.text.slice(start, start + 1)) &&
        /[\uD800-\uDBFF]$/.test(source.text.slice(start - 1, start)))) throw invalidCheckpoint()
    try {
      const prefix = [{ ...source, text: source.text.slice(0, start) }]
      data = parseInsightEvidenceCard(JSON.stringify(data), segment.index, prefix, earlierIds)
      retainVerbatimExcerpts(data, prefix, [original])
    } catch (error) {
      if (error instanceof BoundaryError) throw invalidCheckpoint()
      throw error
    }
  }
  function fragment(end: number) {
    return { ...source, text: source.text.slice(start, end), fragment: { start, end, length } }
  }
  for (;;) {
    options.signal.throwIfAborted()
    const end = fittingInsightFragmentEnd(source.text, start, offset => {
      const measured = measureInsightMessage(fragment(offset), true)
      return estimateTranscriptTokens(measuredTranscriptBytes([measured], options.snapshot.timezone, true)) <= budget
    })
    if (end <= start) throw new BoundaryError('MODEL_CONTEXT_LIMIT', '当前模型放不下一段原文，请选择输入容量更大的模型后继续。')
    const part = await extractCard(options, state, segment, [fragment(end)], [original], earlierIds, header)
    // 单条消息的各片段引用同一编号和时段，保留每片独立核实过的证据。
    data = data ? {
      period: data.period,
      events: data.events.concat(part.data.events),
      selfSignals: data.selfSignals.concat(part.data.selfSignals),
      riskSignals: data.riskSignals.concat(part.data.riskSignals),
      revisions: data.revisions.concat(part.data.revisions),
      openThreads: data.openThreads.concat(part.data.openThreads),
    } : part.data
    if (end === length) {
      delete state.fragment
      return { data, receipt: part.receipt }
    }
    start = end
    state.fragment = { messageId: source.id, offset: end, length, data }
    await options.save(state, part.receipt)
  }
}

export async function generateSegmentedInsight(options: Options) {
  const { snapshot, signal } = options
  const state: SegmentedInsightCheckpoint = options.checkpoint ?? { version: 'segmented-insight-v1', taskId: snapshot.taskId,
    checkpoint: null, coverage: { coveredMessageIds: [], partial: {} }, segments: options.segments, processing: options.processing,
    requests: 0, input: 0, output: 0, stalled: 0 }
  const cards = await options.listCards()
  checkProgress(options, state, cards)
  if (!state.report) await restoreCardExcerpts(options, state, cards)
  const refreshTrace = () => options.trace?.({ pipeline: state.version, taskId: state.taskId, timezone: snapshot.timezone,
    segments: state.segments, evidenceCards: cards, totalMessages: snapshot.sources.length,
    timeCoverage: state.timeCoverage ?? { initial: null, correctionTriggered: false, final: null } })
  if (!state.workload || state.modelSessionKey !== options.modelSessionKey) {
    const workload = await insightWorkload(options.model, snapshot, false, options.thinkingLevel)
    workload.protection.requests += state.requests
    workload.protection.input += state.input
    workload.protection.output += state.output
    state.workload = workload
    state.modelSessionKey = options.modelSessionKey
    state.stalled = 0
    delete state.capacityMisses
  }
  signal.throwIfAborted()
  await options.save(state)
  await refreshTrace()
  const earlierIds = new Set(state.coverage.coveredMessageIds)
  const { estimateTextTokens } = await import('@earendil-works/pi-ai/utils/estimate')
  const instructionTokens = segmentInstructionTokens(options.methodology, options.editablePrompt)
  const piInstructionTokens = estimateTextTokens(segmentEvidenceSystemPrompt(options.methodology, options.editablePrompt))
  let cardPrefix = '阶段证据卡\npriorEvidenceCards (JSONL):\n' + cards.map(evidenceCardLine).join('')
  while (cards.length < state.segments.length) {
    signal.throwIfAborted()
    let segment = state.segments[cards.length]
    const header = cardPrefix + '---\nsegmentIndex: ' + segment.index + '\ntranscript:\n'
    const planTotal = state.segments.reduce((sum, item) => sum + item.estimatedTokens, 0)
    // 分段内的发言人简称可能缩小合计词元，保留原计划段大小作为自适应目标的下限。
    const estimatedTotalTokens = Math.max(planTotal, segment.estimatedTokens * adaptiveSegmentThreshold)
    const { maxInputTokens, contextWindow, maxTokens } = state.workload.capacity
    const occupied = segmentPromptTokens(instructionTokens, header)
    // Pi 的 clampMaxTokensToContext 在发送前另留 4096 词元；两种估算都需容纳原文与证据卡。
    const piRemaining = contextWindow - 4096 - piInstructionTokens - estimateTextTokens(header)
    // 固定提示已触及 Pi 的软预留时，缩减原文也腾不出这部分额度，仍按实际模型窗口判断。
    const remaining = Math.max(0, Math.min(contextWindow - occupied, piRemaining > 0 ? piRemaining : Infinity))
    const outputReserve = Math.min(maxTokens, Math.ceil(remaining / 2))
    const available = Math.min(maxInputTokens - occupied, remaining - outputReserve)
    const budget = Math.min(insightSegmentTokenBudget(maxInputTokens, instructionTokens, estimatedTotalTokens), available)
    if (budget <= 0) throw new BoundaryError('MODEL_CONTEXT_LIMIT', '当前模型放不下方法和已存证据卡，请选择输入容量更大的模型后继续。')
    let ids = snapshot.sources.slice(segment.startIndex, segment.endIndex + 1).map(source => source.messageId)
    const batch = await options.readSegment(ids)
    let sources = batch.sources
    if (sources.length !== ids.length || sources.some((source, index) => source.id !== ids[index] ||
        source.revision !== snapshot.sources[segment.startIndex + index].revision)) {
      throw new BoundaryError('INVALID_EVIDENCE', '原文已变化，请重新选择范围开始洞察。')
    }
    // 换用小窗口模型或旧卡超出预留时，仅拆分未送阅的时段，保留旧卡与修订指向的编号。
    const measured = sources.map(source => measureInsightMessage(source, true))
    let requestTokens = estimateTranscriptTokens(measuredTranscriptBytes(measured, snapshot.timezone, true))
    if (segment.messageCount > 1 && (segment.estimatedTokens > budget || requestTokens > available)) {
      const split = planMeasuredSegments(measured, snapshot.timezone, budget, estimatedTotalTokens, true).map(plan => ({ ...plan,
        index: segment.index + plan.index, startIndex: segment.startIndex + plan.startIndex, endIndex: segment.startIndex + plan.endIndex }))
      const suffix = state.segments.slice(segment.index + 1).map(plan => ({ ...plan, index: plan.index + split.length - 1 }))
      state.segments = [...state.segments.slice(0, segment.index), ...split, ...suffix]
      segment = split[0]
      ids = ids.slice(0, segment.messageCount)
      sources = sources.slice(0, segment.messageCount)
      requestTokens = segment.estimatedTokens
    }
    // 单条消息及其片段已有完整卡片前缀，按实际剩余容量取原文，避免过小片段产生过多证据。
    const needsFragment = segment.messageCount === 1 && (state.fragment || requestTokens > available)
    const { data, receipt } = needsFragment
      ? await extractMessageFragments(options, state, segment, sources[0], batch.originals[0], earlierIds, header, Math.min(available, segmentTokenCap(estimatedTotalTokens)))
      : await extractCard(options, state, segment, sources, batch.originals, earlierIds, header)
    const { index: segmentIndex, startMessageId, endMessageId, startTimeMs, endTimeMs } = segment
    const card = { segmentIndex, startMessageId, endMessageId, startTimeMs, endTimeMs, data }
    state.coverage = { coveredMessageIds: [...state.coverage.coveredMessageIds, ...ids], partial: {} }
    await options.save(state, receipt, card)
    cards.push(card)
    cardPrefix += evidenceCardLine(card)
    for (const id of ids) earlierIds.add(id)
    options.operation.event('segment', { phase: 'reading', batch: segmentIndex + 1, totalBatches: state.segments.length,
      requestNumber: state.requests, readCount: earlierIds.size, messageCount: snapshot.sources.length })
    await refreshTrace()
  }
  signal.throwIfAborted()
  return generatePiInsight({ ...options, checkpoint: { ...state, version: 'pi-insight-v1' },
    synthesis: { segments: state.segments, evidenceCards: cards },
    save: (pi, receipt) => options.save({ ...pi, version: state.version, segments: state.segments }, receipt) })
}
