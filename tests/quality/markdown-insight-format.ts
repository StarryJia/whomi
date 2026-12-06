import { createHash } from 'node:crypto'
import type { AnalysisTask } from '../../src/shared/ai-contract'
import { INSIGHT_REPORT_FORMAT, isInsightScope, type InsightDimensions, type InsightReportSummary, type InsightScope,
  type InsightSnapshot, type InsightSourceMessage } from '../../src/shared/conversation-insights'
import { InsightMarkdownParseError, parseModelInsightMarkdown } from '../../src/shared/insight-markdown'
import { currentOverviewContributions } from '../../src/shared/insight-overview'
import type { InsightEvidenceCardRecord } from '../../electron/data/ai/insight-evidence-card'
import { parseInsightEvidenceCard } from '../../electron/main/insight-evidence-card'
import type { InsightSegmentPlan } from '../../electron/main/insight-segmentation'
import { estimateTranscriptTokens, formatInsightTranscript } from '../../electron/main/insight-transcript'
import freshConversation from '../fixtures/insights/fresh-conversation.json'
import { insightLongComparisonCases } from './insight-long-comparison-material.mjs'
import { insightQualityCases } from './insight-material.mjs'

const normalIds = ['short-later-counterexample', 'long-shared-workload-cards', 'counterpart-only'] as const
type GroupId = typeof normalIds[number] | 'truncation-guard'
export type FormatGroup = {
  id: GroupId
  messages: InsightSourceMessage[]
  snapshot: InsightSnapshot
  segments?: InsightSegmentPlan[]
  evidenceCards?: InsightEvidenceCardRecord[]
}

const stages = [
  { period: '早期 · 联系活动室与组织报名', summary: '你核对报名、通知新朋友，ta 准备投影线。',
    selfId: '3', peerId: '4', selfQuote: '我今天从订地方到通知大家都一直在弄', peerQuote: '投影线我昨晚已经接电脑试过' },
  { period: '中期 · 等待组员说完', summary: '讨论安静下来后，你留出时间，ta 听到对方继续讲到重要的地方。',
    selfId: '73', peerId: '74', selfQuote: '中间安静的时候我忍住没立刻换问题', peerQuote: '停了一下后才讲到重要的地方' },
  { period: '晚期 · 确认不同场次的分工', summary: '你把报名和路线答疑交给 ta，自己核对最后名单。',
    selfId: '99', peerId: '98', selfQuote: '名单最终核对我接着做', peerQuote: '我会把能答的报名和路线问题先回掉' },
] as const

function buildCards(messages: InsightSourceMessage[], timezone: string) {
  const segments: InsightSegmentPlan[] = []
  const evidenceCards: InsightEvidenceCardRecord[] = []
  const earlier = new Set<string>()
  for (const [index, stage] of stages.entries()) {
    const startIndex = index * 40
    const current = messages.slice(startIndex, startIndex + 40)
    const first = current[0], last = current.at(-1)!
    const bounds = { startMessageId: first.id, endMessageId: last.id, startTimeMs: first.sentAtMs, endTimeMs: last.sentAtMs }
    segments.push({ index, startIndex, endIndex: startIndex + current.length - 1, messageCount: current.length,
      ...bounds, estimatedTokens: estimateTranscriptTokens(formatInsightTranscript(current, timezone)) })
    const data = parseInsightEvidenceCard(JSON.stringify({
      period: stage.period,
      events: [{ summary: stage.summary, options: '', selfChoice: stage.selfQuote, counterpartResponse: stage.peerQuote,
        messageIds: [stage.selfId, stage.peerId], excerpts: [{ messageId: stage.selfId, text: stage.selfQuote },
          { messageId: stage.peerId, text: stage.peerQuote }] }],
      selfSignals: [],
      revisions: index === 2 ? [{ targetSegment: 0, kind: 'added_context', priorClaim: '十月初由你安排活动室和报名。',
        revisedObservation: '九月你出差时，由 ta 联络活动室、确认名单和发通知。', messageIds: ['3', '86', '87'] }] : [],
    }), index, current, earlier)
    evidenceCards.push({ segmentIndex: index, ...bounds, data })
    for (const message of current) earlier.add(message.id)
  }
  return { segments, evidenceCards }
}

function makeGroup(id: GroupId, taskId: string, scope: InsightScope, messages: InsightSourceMessage[]): FormatGroup {
  const timezone = scope.kind === 'dates' ? scope.timezone : 'Asia/Shanghai'
  return { id, messages, snapshot: { taskId, scope, timezone, createdAtMs: Date.UTC(2026, 11, 5),
    sourceStartTimeMs: messages[0].sentAtMs, sourceEndTimeMs: messages.at(-1)!.sentAtMs,
    sourceTextBytes: messages.reduce((bytes, message) => bytes + Buffer.byteLength(message.text), 0),
    sources: messages.map(({ id, revision }) => ({ messageId: id, revision })) } }
}

export function buildFormatGroups(): FormatGroup[] {
  const short = insightQualityCases['later-counterexample']
  const long = insightLongComparisonCases['shared-workload']
  if (!isInsightScope(short.scope) || !isInsightScope(long.scope) || long.scope.kind !== 'dates') {
    throw new Error('请核对短聊天和长聊天样本的日期范围。')
  }
  for (const [sample, expected] of [[short, 7], [long, 120]] as const) {
    const ids = new Set(sample.messages.map((m: InsightSourceMessage) => m.id))
    if (sample.messages.length !== expected || ids.size !== expected || ids.has(sample.excluded.id)) {
      throw new Error('请核对合成材料的消息数量与范围外编号。')
    }
  }
  const included = new Set(['2', '3', '10'])
  const peer = freshConversation.messages.filter(message => included.has(message.platformMessageId)).map(message => {
    if (message.sender === freshConversation.meta.ownerId) throw new Error('请从合成夹具选择三条对方发言。')
    const reply = message.replyToMessageId
    const source = { id: message.platformMessageId, senderName: message.accountName, isSelf: false,
      text: message.content, sentAtMs: message.timestamp * 1000, replyToMessageId: reply && included.has(reply) ? reply : null }
    return { ...source, revision: createHash('sha256').update(JSON.stringify(source)).digest('hex') }
  })
  if (peer.length !== 3 || new Set(peer.map(message => message.id)).size !== 3) throw new Error('请核对三条对方消息编号。')
  return [
    makeGroup(normalIds[0], '1', short.scope, structuredClone(short.messages)),
    { ...makeGroup(normalIds[1], '2', long.scope, structuredClone(long.messages)), ...buildCards(long.messages, long.scope.timezone) },
    makeGroup(normalIds[2], '3', { kind: 'all' }, peer),
    makeGroup('truncation-guard', '4', short.scope, structuredClone(short.messages)),
  ]
}

const completeDraft = `---
EI: null / insufficient
SN: null / insufficient
TF: T / mild
JP: null / insufficient
---
## 关于你
### MBTI 人格倾向
#### EI · 社交倾向
没有关于社交倾向的材料。
#### SN · 感知方式
没有关于感知方式的材料。
#### TF · 处事风格
你谈到自己曾[直接给出三个办法](cite:1)。
#### JP · 统筹习惯
统筹习惯线索不足。
### 个人观察
你会[先确认对方想要什么](cite:3,5)。
## 你们的相处
对方希望你先听，[短语](cite:1,2)。`

export function replayTruncations(group: FormatGroup) {
  const samples = [
    { cut: 'metadata', text: '---' },
    { cut: 'citation', text: completeDraft.slice(0, completeDraft.lastIndexOf('cite:1,2') + 'cite:1'.length) },
    { cut: 'relationship', text: completeDraft.slice(0, completeDraft.indexOf('## 你们的相处')) },
  ]
  const cases = samples.map(({ cut, text }, index) => {
    let reportSummary: InsightReportSummary | undefined
    let diagnostic
    try {
      const draft = parseModelInsightMarkdown(text)
      function dimension<A extends keyof InsightDimensions>(axis: A) {
        const { direction, confidence, messageIds } = draft.dimensions[axis]
        return { dimension: axis, direction: direction as InsightDimensions[A], confidence,
          sources: group.snapshot.sources.filter(source => messageIds.includes(source.messageId)) }
      }
      reportSummary = { format: INSIGHT_REPORT_FORMAT,
        dimensions: { EI: dimension('EI'), SN: dimension('SN'), TF: dimension('TF'), JP: dimension('JP') } }
    } catch (error) {
      if (!(error instanceof InsightMarkdownParseError)) throw error
      const { rule, fieldPath, expected, observed } = error
      diagnostic = { rule, fieldPath, expected, observed }
    }
    const task: AnalysisTask = { id: String(index + 1), conversationId: '1', modelId: 'offline', valid: true,
      state: reportSummary ? 'completed' : 'failed', reportSummary, eventSequence: 1, usage: {},
      analyzedMessages: group.messages.length, totalMessages: group.messages.length, skippedMessages: 0 }
    return { cut, accepted: !!reportSummary, diagnostic, overviewContributions: currentOverviewContributions([task]).length }
  })
  return { cases, falseAccepts: cases.filter(row => row.accepted).length,
    overviewContributions: cases.reduce((sum, row) => sum + row.overviewContributions, 0) }
}

export function dryRunSummary() {
  const groups = buildFormatGroups()
  const truncation = replayTruncations(groups[3])
  return { liveRequests: 0, groups: groups.map(({ id, messages, evidenceCards }) => ({
    id, messageCount: messages.length, evidenceCards: evidenceCards?.map(({ startMessageId, endMessageId }) => ({ startMessageId, endMessageId })) ?? [],
  })), excludedMessageIds: { 'short-later-counterexample': '99', 'long-shared-workload-cards': '999' }, truncation,
    passed: truncation.falseAccepts === 0 && truncation.overviewContributions === 0 }
}

type ValidationFacts = { rule: string; fieldPath: string; expected: unknown; observed: unknown }
type AuditEntry = { event: 'requestStart' | 'paused' | 'validationFailure'; groupId: string; totalRequests: number; groupRequests: number;
  requestId?: string; kind?: string; reason?: string; validation?: ValidationFacts }

export class FormatRequestGuard {
  readonly maxRequests: number
  readonly anomalyLimit: number
  private readonly audit: (entry: AuditEntry) => void
  private total = 0
  private readonly counts = new Map<string, number>()
  private readonly failures = new Map<string, Set<string>>()
  private readonly paused = new Map<string, Error>()
  constructor({ maxRequests = 30, anomalyLimit = 8, audit }: { maxRequests?: number; anomalyLimit?: number; audit: (entry: AuditEntry) => void }) {
    if (!Number.isSafeInteger(maxRequests) || maxRequests < 1 || maxRequests > 30) throw new RangeError('总请求上限须在 1 至 30 之间。')
    if (!Number.isSafeInteger(anomalyLimit) || anomalyLimit < 1) throw new RangeError('单组请求阈值须为正整数。')
    this.maxRequests = maxRequests
    this.anomalyLimit = anomalyLimit
    this.audit = audit
  }

  beforeRequest(groupId: string, requestId: string, kind: string) {
    const previous = this.paused.get(groupId)
    if (previous) throw previous
    const count = this.counts.get(groupId) ?? 0
    if (this.total >= this.maxRequests) this.pause(groupId, 'totalRequestLimit')
    if (count >= this.anomalyLimit) this.pause(groupId, 'groupRequestLimit')
    // 先持久化预发记录；记录失败时让调用方在联系模型前退出。
    this.audit({ event: 'requestStart', groupId, requestId, kind, totalRequests: this.total + 1, groupRequests: count + 1 })
    this.total++
    this.counts.set(groupId, count + 1)
  }

  validationFailure(groupId: string, validation: ValidationFacts) {
    const previous = this.paused.get(groupId)
    if (previous) throw previous
    this.audit({ event: 'validationFailure', groupId, totalRequests: this.total, groupRequests: this.counts.get(groupId) ?? 0, validation })
    const seen = this.failures.get(groupId) ?? new Set<string>()
    if (seen.has(validation.rule)) this.pause(groupId, 'repeatedValidationRule', validation)
    seen.add(validation.rule)
    this.failures.set(groupId, seen)
  }

  private pause(groupId: string, reason: string, validation?: ValidationFacts): never {
    this.audit({ event: 'paused', groupId, reason, totalRequests: this.total, groupRequests: this.counts.get(groupId) ?? 0, validation })
    const error = Object.assign(new Error('已暂停 ' + groupId + '。请检查本组请求和校验诊断（' + reason + '）。'), { code: reason })
    this.paused.set(groupId, error)
    throw error
  }
}

type NormalResult = { id: string; passed: boolean; exported: boolean; corrections: number; failures: (ValidationFacts & { draft: number })[] }
type TruncationResult = { onlineRejected: boolean; offlineFalseAccepts: number; overviewContributions: number }

export function scoreFormatRun(normal: NormalResult[], truncation: TruncationResult) {
  const results = normalIds.flatMap(id => normal.filter(row => row.id === id).slice(0, 1))
  const eligible = results.filter(row => row.passed && row.exported)
  const firstDraftPasses = eligible.filter(row => row.corrections === 0).length
  const withinOneCorrection = eligible.filter(row => row.corrections <= 1).length
  const headerSyntaxRules = new Set(['metadataHeader', 'metadataEntry', 'duplicateDimension', 'missingDimensions'])
  const headerFailures = results.map(row => row.failures.filter(f => headerSyntaxRules.has(f.rule)))
  const firstDraftHeaderFailures = headerFailures.filter(errors => errors.some(error => error.draft === 1)).length
  const persistentHeaderFailures = headerFailures.filter(errors => errors.some(error => error.draft === 1) && errors.some(error => error.draft === 2)).length
  return { passed: firstDraftPasses >= 2 && withinOneCorrection === 3 && truncation.onlineRejected &&
    truncation.offlineFalseAccepts === 0 && truncation.overviewContributions === 0,
    evaluatedNormalGroups: results.length, firstDraftPasses, withinOneCorrection, firstDraftHeaderFailures, persistentHeaderFailures,
    recommendSchemeCFallback: firstDraftHeaderFailures >= 2 || persistentHeaderFailures >= 1 }
}
