import { BoundaryError } from '../../src/shared/desktop-validation'
import { presentDiagnosticFailure } from '../../src/shared/failure-presentation'
import { attachFailure, captureFailure, type LogSink } from '../../src/shared/log-emitter'
import type { LogData, LogRecord, LogValue } from '../../src/shared/logging-contract'

type RuleFacts = { site: string; rule: string; fieldPath: string; expected: LogValue; observed: LogValue }

const violations: Readonly<Record<string, string>> = {
  selfSourceRequired: '有一项判断缺少本人的发言依据。', verbatimExcerpt: '引用的摘录与对应原文不一致。',
  sourceInScope: '引用了当前时段以外的消息。', sourceOutOfScope: '引用了本次分析范围以外的消息。',
  sourceRequired: '缺少可核对的消息引用。', unverifiedSource: '引用的消息无法核实。',
  sectionCitationRequired: '有一节观察缺少可核对的消息引用。',
  disjointSources: '将同一条消息同时用作依据和反例。', overlappingSources: '将同一条消息同时用作依据和反例。',
  excerptSource: '有一条摘录没有对应的依据或反例。', uncitedExcerpt: '有一条摘录没有对应的引用。',
  duplicateExcerpt: '重复引用了同一条摘录。', eventExcerpt: '有一条事件摘录重复或缺少对应的来源。',
  earlierSegment: '指向了尚未分析的时段。', currentSourceRequired: '有一项修正缺少本段消息的依据。',
  dimension: '包含无法识别的人格维度。', invalidDimension: '包含无法识别的人格维度。',
  direction: '有一项倾向与人格维度不匹配。', invalidDirection: '有一项倾向与人格维度不匹配。',
  confidence: '有一项倾向强度与方向不一致。', invalidConfidence: '有一项倾向强度与方向不一致。',
  missingConfidence: '有一项人格判断缺少倾向强度。', missingDimensions: '没有分别完成四个人格维度的分析。',
  metadataHeader: '缺少完整的四维元数据头。', citationSyntax: '有一处场景引用格式有误。',
  headingOrder: '的章节顺序有误。', reportHeading: '包含无法识别的章节。',
  jsonSyntax: '的格式不完整，无法解析。', formatVersion: '使用了无法识别的报告格式。',
  revisionKind: '有一项修正缺少有效的修正类型。',
  duplicateCitation: '重复使用了同一个引用编号。', unknownCitation: '使用了未列入引用清单的编号。',
  unusedCitation: '列出了正文中未使用的引用。', emptyParagraph: '包含没有正文的段落。',
  riskNoticeCitation: '的风险提示含有场景引用。', missingReportSection: '缺少必需的正文或引用。',
  arrayLimit: '有一组条目超过数量上限。', boundedTextRequired: '有一项文字为空或超过长度上限。',
  objectFields: '有一项内容不符合规定的字段结构。', objectRequired: '有一项内容缺少规定的字段。',
  arrayRequired: '有一项内容没有按列表提交。', stringRequired: '有一项内容缺少文字。',
  booleanRequired: '的安全提示标记格式错误。', invalidShape: '的内容结构不完整。',
}

const checkpointIssues: Readonly<Record<string, string>> = {
  taskIdMismatch: '保存的进度属于其他洞察任务。', segmentsInvalid: '保存的时段列表不完整。',
  cardsExceedSegments: '已保存的证据卡数量超过计划时段数。', countersInvalid: '已保存的请求或词元计数无效。',
  segmentBoundsInvalid: '保存的时段与原文范围不一致。', cardBoundsMismatch: '保存的证据卡与对应时段不一致。',
  coveragePrefixLength: '已读消息数与证据卡覆盖范围不一致。', coveragePrefixMismatch: '已读消息顺序与原文不一致。',
  fragmentSegmentMismatch: '保存的消息片段与待分析的时段不一致。', fragmentOffsetInvalid: '保存的消息片段位置与原文不一致。',
}

function describeValidation(facts: LogData, segmentNo?: LogValue, corrected = false): string | undefined {
  const { site, rule, expected, observed } = facts
  if (typeof rule !== 'string') return
  if (site === 'completeAnalysis' && rule === 'completedStateRequired') return '保存报告后，任务仍未完成。'
  if (site === 'checkProgress' || site === 'extractMessageFragments') {
    if (Object.hasOwn(checkpointIssues, rule)) return checkpointIssues[rule] + '请重新生成洞察。'
    return
  }
  if (site !== 'evidenceCard' && site !== 'report' && site !== 'modelOutput' && site !== 'evidence') return
  if (site === 'report' && rule === 'incompleteCoverage' && typeof expected === 'number' && typeof observed === 'number' &&
    Number.isSafeInteger(expected) && Number.isSafeInteger(observed) && observed >= 0 && expected > observed) {
    return '还有 ' + (expected - observed) + ' 条原文未读完。' + (corrected ? '补读后仍未完成，请继续洞察。' : '请继续洞察。')
  }
  if (!Object.hasOwn(violations, rule)) return
  const issue = violations[rule]
  const segment = typeof segmentNo === 'number' && Number.isSafeInteger(segmentNo) && segmentNo > 0 ? '第 ' + segmentNo + ' 段的' : ''
  const subject = site === 'evidenceCard' ? segment + '证据卡' : '洞察结果'
  if (corrected && rule === 'selfSourceRequired') return subject + '已修正一次，仍' + issue
  return subject + issue + (corrected ? '修正一次后仍未通过。' : '')
}

export function presentJournalFailure({ sub, err, data }: Pick<LogRecord, 'sub' | 'err' | 'data'>): string {
  const businessDetail = sub === 'insight' && err?.origin === 'whomi' && data
    ? describeValidation(data, data.segmentNo, data.corrected === true) : undefined
  return presentDiagnosticFailure(err, { businessDetail })
}

export class InsightValidationError extends BoundaryError {
  private segmentNo?: number
  private corrected = false
  constructor(code: string, private readonly ruleAction: string, readonly validation: RuleFacts) {
    super(code, ruleAction)
    const evidence = captureFailure(this, { origin: 'whomi', decisionCode: code })
    attachFailure(this, { ...evidence, err: { ...evidence.err, detail: 'Insight validation failed: ' + validation.rule } })
    // Model retries read the rule's original repair instruction from the error.
    Object.assign(this, { action: ruleAction, message: ruleAction })
  }
  atAttempt(corrected: boolean, segmentNo?: number) {
    this.corrected = corrected
    this.segmentNo = segmentNo
    return this
  }
  get facts(): LogData {
    return { ...this.validation, ...(this.corrected && { corrected: true }), ...(this.segmentNo !== undefined && { segmentNo: this.segmentNo }) }
  }
  get businessDetail(): string {
    return describeValidation(this.validation, this.segmentNo, this.corrected) ?? this.ruleAction
  }
}

// Validation observes shapes and counts; a rejected string or object may contain an entire model response.
export function valueShape(value: unknown): string {
  return Array.isArray(value) ? 'array' : value === null ? 'null' : typeof value
}

export function logInsightFailure(log: LogSink | undefined, event: string, error: unknown, data: LogData = {}, causedBy?: string) {
  const evidence = captureFailure(error)
  const { reqNo, ...facts } = data
  log?.({ sub: event === 'persist.failed' ? 'storage' : 'insight', event, lvl: 'ERROR', ...evidence, causedBy,
    ...(typeof reqNo === 'number' && { reqNo }), data: error instanceof InsightValidationError ? { ...error.facts, ...facts } : facts })
  return evidence.failureId
}
