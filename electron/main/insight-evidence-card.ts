import { dimensionKeys, type InsightSourceMessage } from '../../src/shared/conversation-insights'
import { parsePrivateJson } from '../../src/shared/log-sanitization'
import type { InsightEvidenceCard } from '../data/ai/insight-evidence-card'
import { InsightValidationError, valueShape } from './insight-diagnostics'

export type { InsightEvidenceCard } from '../data/ai/insight-evidence-card'

function invalidOutput(rule: string, fieldPath: string, expected: string, observed: string): never {
  throw new InsightValidationError('INVALID_INSIGHT_OUTPUT', '请按证据卡格式提交当前时段的完整结果。',
    { site: 'evidenceCard', rule, fieldPath, expected, observed })
}
function invalidEvidence(rule: string, fieldPath: string, action = '请核对本段消息编号、本人发言与逐字摘录后重新提交证据卡。'): never {
  throw new InsightValidationError('INVALID_EVIDENCE', action, { site: 'evidenceCard', rule, fieldPath, expected: true, observed: false })
}
function fields(value: unknown, allowed: string[], path: string) {
  if (value === null || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).some(key => !allowed.includes(key))) invalidOutput('objectFields', path, 'declared object fields', valueShape(value))
  return value as Record<string, unknown>
}
function string(value: unknown, path: string, mayBeEmpty = false) {
  if (typeof value !== 'string' || (!mayBeEmpty && !value.trim())) invalidOutput('stringRequired', path, mayBeEmpty ? 'string' : 'nonempty string', valueShape(value))
  return value
}
function list<T>(value: unknown, path: string, parse: (item: unknown, path: string) => T): T[] {
  if (!Array.isArray(value)) invalidOutput('arrayRequired', path, 'array', valueShape(value))
  return value.map((item, index) => parse(item, path + '[' + index + ']'))
}
function excerpt(item: unknown, path: string) {
  const quote = fields(item, ['messageId', 'text'], path)
  return { messageId: string(quote.messageId, path + '.messageId'), text: string(quote.text, path + '.text') }
}

export function parseInsightEvidenceCard(
  rawText: string, segmentIndex: number, currentSources: readonly InsightSourceMessage[], earlierIds: ReadonlySet<string>,
  prepare?: (card: InsightEvidenceCard) => InsightEvidenceCard, originals = currentSources,
): InsightEvidenceCard {
  let value: unknown
  try { value = parsePrivateJson(rawText) } catch { return invalidOutput('jsonSyntax', '$', 'valid JSON', 'invalid JSON') }
  const body = fields(value, ['period', 'events', 'selfSignals', 'riskSignals', 'revisions', 'openThreads'], '$')
  const sources = new Map(currentSources.map(m => [m.id, m]))
  function ids(value: unknown, path: string, options: { allowEarlier?: boolean; allowEmpty?: boolean } = {}) {
    const result = list(value, path, (id, itemPath) => string(id, itemPath))
    if (!result.length && !options.allowEmpty) invalidEvidence('sourceRequired', path)
    if (result.some(id => !sources.has(id) && !(options.allowEarlier && earlierIds.has(id)))) invalidEvidence('sourceInScope', path)
    return result
  }
  const optional = (key: string) => body[key] === undefined ? [] : body[key]
  const card: InsightEvidenceCard = {
    period: string(body.period, 'period'),
    events: list(body.events, 'events', (item, path) => {
      const event = fields(item, ['summary', 'options', 'selfChoice', 'counterpartResponse', 'messageIds', 'excerpts'], path)
      return { summary: string(event.summary, path + '.summary'), options: string(event.options, path + '.options', true), selfChoice: string(event.selfChoice, path + '.selfChoice', true),
        counterpartResponse: string(event.counterpartResponse, path + '.counterpartResponse', true), messageIds: ids(event.messageIds, path + '.messageIds'),
        ...(event.excerpts !== undefined && { excerpts: list(event.excerpts, path + '.excerpts', excerpt) }) }
    }),
    selfSignals: list(body.selfSignals, 'selfSignals', (item, path) => {
      const signal = fields(item, ['dimension', 'observation', 'directionHint', 'confidenceHint', 'supportingIds', 'counterexampleIds', 'excerpts'], path)
      const dimension = dimensionKeys.find(key => key === signal.dimension)
      if (!dimension) invalidOutput('dimension', path + '.dimension', 'known dimension', 'invalid')
      const directionHint = signal.directionHint === null ? null : [...dimension].find(char => char === signal.directionHint)
      if (directionHint === undefined) invalidOutput('direction', path + '.directionHint', 'dimension direction', 'invalid')
      const { confidenceHint } = signal
      if (confidenceHint !== undefined && confidenceHint !== null &&
          (directionHint === null || (confidenceHint !== 'clear' && confidenceHint !== 'mild'))) invalidOutput('confidence', path + '.confidenceHint', 'compatible confidence', 'invalid')
      const supportingIds = ids(signal.supportingIds, path + '.supportingIds', { allowEmpty: true })
      const counterexampleIds = ids(signal.counterexampleIds, path + '.counterexampleIds', { allowEmpty: true })
      if ((directionHint !== null || supportingIds.length > 0) && !supportingIds.some(id => sources.get(id)!.isSelf)) {
        invalidEvidence('selfSourceRequired', path + '.supportingIds', '请为有方向的倾向或支持依据补充本段本人发言；没有本人依据时请将方向留空并清空支持编号。')
      }
      if (supportingIds.some(id => counterexampleIds.includes(id))) invalidEvidence('disjointSources', path + '.counterexampleIds')
      const allowed = new Set([...supportingIds, ...counterexampleIds])
      const excerpts = signal.excerpts === undefined ? [] : list(signal.excerpts, path + '.excerpts', excerpt)
      if (excerpts.some(quote => !allowed.has(quote.messageId))) invalidEvidence('excerptSource', path + '.excerpts')
      return { dimension, observation: string(signal.observation, path + '.observation'),
        directionHint: directionHint as InsightEvidenceCard['selfSignals'][number]['directionHint'],
        ...(confidenceHint !== undefined && { confidenceHint }), supportingIds, counterexampleIds, excerpts }
    }),
    riskSignals: list(optional('riskSignals'), 'riskSignals', (item, path) => {
      const risk = fields(item, ['fact', 'messageIds'], path)
      return { fact: string(risk.fact, path + '.fact'), messageIds: ids(risk.messageIds, path + '.messageIds') }
    }),
    revisions: list(optional('revisions'), 'revisions', (item, path) => {
      const revision = fields(item, ['targetSegment', 'kind', 'priorClaim', 'revisedObservation', 'messageIds'], path)
      const { targetSegment, kind } = revision
      if (typeof targetSegment !== 'number' || !Number.isSafeInteger(targetSegment) || targetSegment < 0 || targetSegment >= segmentIndex) invalidEvidence('earlierSegment', path + '.targetSegment')
      if (kind !== 'behavior_change' && kind !== 'added_context') invalidOutput('revisionKind', path + '.kind', 'known revision', 'invalid')
      const messageIds = ids(revision.messageIds, path + '.messageIds', { allowEarlier: true })
      if (!messageIds.some(id => sources.has(id))) {
        invalidEvidence('currentSourceRequired', path + '.messageIds', '请为这项修正引用至少一条本段消息。')
      }
      return { targetSegment, kind, priorClaim: string(revision.priorClaim, path + '.priorClaim'), revisedObservation: string(revision.revisedObservation, path + '.revisedObservation'),
        messageIds }
    }),
    openThreads: list(optional('openThreads'), 'openThreads', (item, path) => {
      const thread = fields(item, ['text', 'messageIds'], path)
      return { text: string(thread.text, path + '.text'), messageIds: ids(thread.messageIds, path + '.messageIds') }
    }),
  }
  function verify(card: InsightEvidenceCard) {
    const excerpts = card.selfSignals.flatMap(signal => signal.excerpts)
    for (const event of card.events) {
      const seen = new Set<string>()
      for (const quote of event.excerpts ?? []) {
        const key = JSON.stringify([quote.messageId, quote.text])
        if (!event.messageIds.includes(quote.messageId) || !quote.text.trim() || seen.has(key)) invalidEvidence('eventExcerpt', 'events[].excerpts')
        seen.add(key)
        excerpts.push(quote)
      }
    }
    const originalById = new Map(originals.map(source => [source.id, source.text]))
    for (const { messageId, text } of excerpts) {
      if (!sources.get(messageId)?.text.includes(text) || !originalById.get(messageId)?.includes(text)) {
        invalidEvidence('verbatimExcerpt', 'excerpts[].text', '请逐字引用对应消息中的短句，避开脱敏标记。')
      }
    }
  }
  verify(card)
  if (!prepare) return card
  const protectedCard = prepare(card)
  verify(protectedCard)
  return protectedCard
}
