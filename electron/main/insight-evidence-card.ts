import { dimensionKeys, type InsightSourceMessage } from '../../src/shared/conversation-insights'
import { BoundaryError } from '../../src/shared/desktop-validation'
import type { InsightEvidenceCard } from '../data/ai/insight-evidence-card'
import { verifyInsightExcerpts } from './pi-insight-generation'

export type { InsightEvidenceCard } from '../data/ai/insight-evidence-card'

function invalidOutput(): never {
  throw new BoundaryError('INVALID_INSIGHT_OUTPUT', '请按证据卡格式提交当前时段的完整结果。')
}
function invalidEvidence(): never {
  throw new BoundaryError('INVALID_EVIDENCE', '请核对本段消息编号、本人发言与逐字摘录后重新提交证据卡。')
}
function fields(value: unknown, allowed: string[]) {
  if (value === null || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).some(key => !allowed.includes(key))) invalidOutput()
  return value as Record<string, unknown>
}
function string(value: unknown, mayBeEmpty = false) {
  if (typeof value !== 'string' || (!mayBeEmpty && !value.trim())) invalidOutput()
  return value
}
function list<T>(value: unknown, parse: (item: unknown) => T): T[] {
  if (!Array.isArray(value)) invalidOutput()
  return value.map(parse)
}
function excerpt(item: unknown) {
  const quote = fields(item, ['messageId', 'text'])
  return { messageId: string(quote.messageId), text: string(quote.text) }
}

export function parseInsightEvidenceCard(
  rawText: string, segmentIndex: number, currentSources: readonly InsightSourceMessage[], earlierIds: ReadonlySet<string>,
  prepare?: (card: InsightEvidenceCard) => InsightEvidenceCard, originals = currentSources,
): InsightEvidenceCard {
  let value: unknown
  try { value = JSON.parse(rawText) } catch { return invalidOutput() }
  const body = fields(value, ['period', 'events', 'selfSignals', 'riskSignals', 'revisions', 'openThreads'])
  const sources = new Map(currentSources.map(m => [m.id, m]))
  function ids(value: unknown, options: { allowEarlier?: boolean; allowEmpty?: boolean } = {}) {
    const result = list(value, id => string(id))
    if ((!result.length && !options.allowEmpty) || result.some(id => !sources.has(id) && !(options.allowEarlier && earlierIds.has(id)))) invalidEvidence()
    return result
  }
  const optional = (key: string) => body[key] === undefined ? [] : body[key]
  const card: InsightEvidenceCard = {
    period: string(body.period),
    events: list(body.events, item => {
      const event = fields(item, ['summary', 'options', 'selfChoice', 'counterpartResponse', 'messageIds', 'excerpts'])
      return { summary: string(event.summary), options: string(event.options, true), selfChoice: string(event.selfChoice, true),
        counterpartResponse: string(event.counterpartResponse, true), messageIds: ids(event.messageIds),
        ...(event.excerpts !== undefined && { excerpts: list(event.excerpts, excerpt) }) }
    }),
    selfSignals: list(body.selfSignals, item => {
      const signal = fields(item, ['dimension', 'observation', 'directionHint', 'confidenceHint', 'supportingIds', 'counterexampleIds', 'excerpts'])
      const dimension = dimensionKeys.find(key => key === signal.dimension)
      if (!dimension) invalidOutput()
      const directionHint = signal.directionHint === null ? null : [...dimension].find(char => char === signal.directionHint)
      if (directionHint === undefined) invalidOutput()
      const { confidenceHint } = signal
      if (confidenceHint !== undefined && confidenceHint !== null &&
          (directionHint === null || (confidenceHint !== 'clear' && confidenceHint !== 'mild'))) invalidOutput()
      const supportingIds = ids(signal.supportingIds, { allowEmpty: true }), counterexampleIds = ids(signal.counterexampleIds, { allowEmpty: true })
      if ((directionHint !== null || supportingIds.length > 0) && !supportingIds.some(id => sources.get(id)!.isSelf)) {
        throw new BoundaryError('INVALID_EVIDENCE', '请为有方向的倾向或支持依据补充本段本人发言；没有本人依据时请将方向留空并清空支持编号。')
      }
      if (supportingIds.some(id => counterexampleIds.includes(id))) invalidEvidence()
      const allowed = new Set([...supportingIds, ...counterexampleIds])
      const excerpts = list(signal.excerpts, excerpt)
      if (excerpts.some(quote => !allowed.has(quote.messageId))) invalidEvidence()
      return { dimension, observation: string(signal.observation),
        directionHint: directionHint as InsightEvidenceCard['selfSignals'][number]['directionHint'],
        ...(confidenceHint !== undefined && { confidenceHint }), supportingIds, counterexampleIds, excerpts }
    }),
    riskSignals: list(optional('riskSignals'), item => {
      const risk = fields(item, ['fact', 'messageIds'])
      return { fact: string(risk.fact), messageIds: ids(risk.messageIds) }
    }),
    revisions: list(optional('revisions'), item => {
      const revision = fields(item, ['targetSegment', 'kind', 'priorClaim', 'revisedObservation', 'messageIds'])
      const { targetSegment, kind } = revision
      if (typeof targetSegment !== 'number' || !Number.isSafeInteger(targetSegment) || targetSegment < 0 || targetSegment >= segmentIndex) invalidEvidence()
      if (kind !== 'behavior_change' && kind !== 'added_context') invalidOutput()
      const messageIds = ids(revision.messageIds, { allowEarlier: true })
      if (!messageIds.some(id => sources.has(id))) {
        throw new BoundaryError('INVALID_EVIDENCE', '请为这项修正引用至少一条本段消息。')
      }
      return { targetSegment, kind, priorClaim: string(revision.priorClaim), revisedObservation: string(revision.revisedObservation),
        messageIds }
    }),
    openThreads: list(optional('openThreads'), item => {
      const thread = fields(item, ['text', 'messageIds'])
      return { text: string(thread.text), messageIds: ids(thread.messageIds) }
    }),
  }
  function verify(card: InsightEvidenceCard) {
    const excerpts = card.selfSignals.flatMap(signal => signal.excerpts)
    for (const event of card.events) {
      const seen = new Set<string>()
      for (const quote of event.excerpts ?? []) {
        const key = JSON.stringify([quote.messageId, quote.text])
        if (!event.messageIds.includes(quote.messageId) || !quote.text.trim() || seen.has(key)) invalidEvidence()
        seen.add(key)
        excerpts.push(quote)
      }
    }
    const references = excerpts.map(({ messageId, text }) => {
      const source = sources.get(messageId)
      if (!source) invalidEvidence()
      return { messageId, revision: source.revision, excerpts: [text] }
    })
    verifyInsightExcerpts(currentSources, references)
    if (originals !== currentSources) verifyInsightExcerpts(originals, references)
  }
  verify(card)
  if (!prepare) return card
  const protectedCard = prepare(card)
  verify(protectedCard)
  return protectedCard
}
