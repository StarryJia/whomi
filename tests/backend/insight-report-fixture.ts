import { dimensionKeys, INSIGHT_REPORT_FORMAT, type InsightDimensions, type InsightReport, type InsightSourceRef } from '../../src/shared/conversation-insights'
import { parseModelInsightMarkdown } from '../../src/shared/insight-markdown'

type Axis = keyof InsightDimensions
type Options = {
  dimensions?: Partial<Record<Axis, string>>
  observations?: Partial<Record<Axis, string>>
  personal?: string
  relationship?: string
  riskNotice?: string
}

export function modelInsightMarkdown(options: Options = {}) {
  const headings = { EI: '社交倾向', SN: '感知方式', TF: '处事风格', JP: '统筹习惯' }
  const lines = ['---', ...dimensionKeys.map(axis => axis + ': ' + (options.dimensions?.[axis] ?? 'null / insufficient')), '---']
  if (options.riskNotice) lines.push('> 风险提示：' + options.riskNotice, '')
  lines.push('## 关于你', '', '### MBTI 人格倾向', '')
  for (const axis of dimensionKeys) lines.push('#### ' + axis + ' · ' + headings[axis], '', options.observations?.[axis] ?? '现有材料不足以判断这一倾向。', '')
  lines.push('### 个人观察', '', options.personal ?? '缺少本人在具体场景中的选择。', '',
    '## 你们的相处', '', options.relationship ?? '现有材料不足以判断双方的互动方式。')
  return lines.join('\n')
}

export function fixtureInsightReport(options: Options = {}, sources: readonly InsightSourceRef[] = [], conversationId = '1'): InsightReport {
  const parsed = parseModelInsightMarkdown(modelInsightMarkdown(options))
  const refs = new Map(sources.map(source => [source.messageId, source]))
  const ref = (messageId: string) => {
    const source = refs.get(messageId)
    if (!source) throw new Error('Missing test source ' + messageId)
    return { messageId, revision: source.revision }
  }
  function judgment<A extends Axis>(axis: A) {
    const { direction, confidence, messageIds } = parsed.dimensions[axis]
    return { dimension: axis, direction: direction as InsightDimensions[A], confidence, sources: messageIds.map(ref) }
  }
  return { format: INSIGHT_REPORT_FORMAT, markdown: parsed.markdown, ...(parsed.riskNotice && { riskNotice: parsed.riskNotice }),
    dimensions: { EI: judgment('EI'), SN: judgment('SN'), TF: judgment('TF'), JP: judgment('JP') },
    citations: parsed.citations.map(({ id, messageIds }) => ({ id, conversationId, sources: messageIds.map(ref) })) }
}
