import { InsightValidationError } from './insight-diagnostics'
import { extractInsightVisibleDocument, type parseModelInsightMarkdown } from '../../src/shared/insight-markdown'
import type { InsightReport, InsightSnapshot } from '../../src/shared/conversation-insights'
import type { InsightEvidenceCard } from '../data/ai/insight-evidence-card'
import type { InsightSegmentPlan } from './insight-segmentation'

export type InsightTimeCoverage = {
  buckets: [number, number, number, number, number]
  segmentCitationCounts: number[]
  totalCitations: number
  uncoveredEarlierSegments: number[]
  needsCorrection: boolean
  correctionPrompt: string
}

function hasObservation(paragraphs: readonly { text: string }[]) {
  // 缺引只提示实质观察。逐句识别范围说明，避免一句「材料有限」掩盖后面的行为推断。
  const boundaryStatements = [
    /^(?:本次|这些|这段|当前|现有|所选|仅凭|仅从|根据|从|在)*(?:材料|记录|消息|聊天|对话|发言|线索|信息)(?:中|里|来看|看|显示)?(?:只|仅|看不到|没有|缺少|未|不足|有限|太少|较少|很少|不多|难以|无法|不能)/,
    /^(?:只|仅)(?:有|见|记录|能看到)(?:了)?(?:对方|ta)/i,
    /^(?:尚|暂时|仍然|还)?(?:缺少|缺乏|没有足够|不足以|无法判断|难以判断|不能判断|看不到|未见|无法据此)/,
    /^(?:你|本人|双方)(?:的(?:发言|回应|消息))?(?:没有留下|没有出现|未出现|缺失)/,
  ]
  return paragraphs.some(({ text }) => text.split(/[，,。！？!?；;：:\n]|(?:但是|不过|然而|但)/u)
    .some(part => part.trim() && !boundaryStatements.some(pattern => pattern.test(part.trim()))))
}

export async function sectionCitationCorrection(draft: ReturnType<typeof parseModelInsightMarkdown>,
  hasSelfMessage: () => Promise<boolean>): Promise<string> {
  if (draft.aboutYouPersonalCitationIds.length && draft.relationshipCitationIds.length) return ''
  const visible = extractInsightVisibleDocument(draft)
  const personal = !draft.aboutYouPersonalCitationIds.length && hasObservation(visible.aboutYouPersonal)
  const relationship = !draft.relationshipCitationIds.length && hasObservation(visible.relationship)
  const missing = []
  if (personal && await hasSelfMessage()) missing.push('个人观察')
  if (relationship) {
    if (!draft.citations.length && !await hasSelfMessage()) {
      throw new InsightValidationError('INVALID_EVIDENCE', '请给相处观察引用本次材料中的互动场景；没有互动依据时，只说明材料边界。',
        { site: 'report', rule: 'sourceRequired', fieldPath: 'markdown.relationship', expected: true, observed: false })
    }
    missing.push('你们的相处')
  }
  if (!missing.length) return ''
  return '请核对「' + missing.join('」和「') + '」中的实质观察，在概括具体场景的短语上用 [场景短语](cite:101,102) 引用授权消息。' +
    '材料不足时用一句话说明边界。过渡和建议段可保留原文。请提交完整 Markdown 报告。'
}

export function analyzeInsightTimeCoverage(
  snapshot: InsightSnapshot, report: InsightReport, segments: readonly InsightSegmentPlan[] = [],
  evidenceCards: readonly InsightEvidenceCard[] = [],
): InsightTimeCoverage {
  const cited = new Set(report.citations.flatMap(c => c.sources.map(s => s.messageId)))
  for (const judgment of Object.values(report.dimensions)) {
    for (const ref of judgment.sources) cited.add(ref.messageId)
  }
  const buckets: InsightTimeCoverage['buckets'] = [0, 0, 0, 0, 0]
  const segmentCitationCounts = segments.map(() => 0)
  const total = snapshot.sources.length
  let segment = 0, totalCitations = 0
  snapshot.sources.forEach(({ messageId }, index) => {
    if (!cited.has(messageId)) return
    totalCitations++
    buckets[Math.floor(index * 5 / total)]++
    while (segment < segments.length && segments[segment].endIndex < index) segment++
    if (segment < segments.length && segments[segment].startIndex <= index) segmentCitationCounts[segment]++
  })
  const uncoveredEarlierSegments = segments.slice(0, -1).flatMap(({ index }) => {
    const card = evidenceCards[index]
    return !segmentCitationCounts[index] && card && (card.events.length || card.selfSignals.length || card.riskSignals.length) ? [index] : []
  })
  const earlyHalf = Math.floor(segments.length / 2)
  const needsCorrection = totalCitations > 0 && (segments.length >= 2
    ? uncoveredEarlierSegments.some(i => i < earlyHalf) && segmentCitationCounts.slice(0, earlyHalf).every(n => n === 0)
    : total >= 50 && buckets.slice(0, 3).every(n => n === 0))
  let correctionPrompt = ''
  if (needsCorrection) {
    const periods = segments.length >= 2
      ? uncoveredEarlierSegments.map(i => {
        const card = evidenceCards[i], plan = segments[i]
        return `第 ${i + 1} 段（${card.period}，消息 ${plan.startMessageId} 至 ${plan.endMessageId}）` +
          card.events.map(event => event.summary).join('；')
      }).join('\n')
      : `前 60% 的消息（${snapshot.sources[0].messageId} 至 ${snapshot.sources[Math.ceil(total * 0.6) - 1].messageId}）`
    correctionPrompt = `请核查以下尚无引用的早期时段：\n${periods}\n按需用 read_messages({ messageId, before, after }) 核对原话与上下文。将有依据的跨期观察纳入完整报告并引用对应消息，保留真实反例与变化。证据有限时如实说明。只提交完整 Markdown 报告。`
  }
  return { buckets, segmentCitationCounts, totalCitations, uncoveredEarlierSegments, needsCorrection, correctionPrompt }
}
