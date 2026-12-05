import { dimensionKeys, type InsightReport } from '../../../src/shared/conversation-insights'
import { extractInsightVisibleDocument } from '../../../src/shared/insight-markdown'
import { defaultProcessing, type ProcessingSettings } from '../../../src/shared/settings-contract'
import { bearerTokenPattern, createMessageProcessor, mergeRedactionRanges, passwordValues } from '../../main/message-processing'
import type { Store } from '../db/open'
import { readCurrentInsightSources } from './insight-sources'

export type DialogueInsightProfile = {
  riskNotice?: string
  introduction: string[]
  dimensions: { label: string; paragraphs: string[] }[]
  personal: string[]
  relationship: string[]
}

export function prepareTurnProfile(db: Store['reader'], conversationId: bigint, report: InsightReport,
  settings: ProcessingSettings = defaultProcessing): DialogueInsightProfile | null {
  const processor = createMessageProcessor(settings, [])
  const refs = report.citations.flatMap(citation => citation.sources)
  const ids = [...new Set(refs.map(ref => ref.messageId))]
  const sources = new Map(readCurrentInsightSources(db, conversationId, ids).map(row => [row.id, row]))
  // 无来源语境时，未加引用的叙述也可能复述同一密码。
  if (refs.some(ref => sources.get(ref.messageId)?.revision !== ref.revision)) return null
  const protectedPhrases = new Set<string>()
  const processedSources = new Map<string, string>()
  for (const source of sources.values()) {
    const original = source.text
    const visible = processor.prepare([{ ...source, kind: 'text' }])[0]?.text ?? ''
    if (visible === original) continue
    processedSources.set(source.id, visible)
    if (settings.redact && settings.rules.includes('password')) {
      for (const match of passwordValues(original)) protectedPhrases.add(match[0])
    }
    if (settings.redact && settings.rules.includes('token')) {
      for (const match of original.matchAll(bearerTokenPattern)) protectedPhrases.add(match[1])
    }
  }
  const citations = new Map(report.citations.map(citation => [citation.id, citation.sources]))
  const document = extractInsightVisibleDocument(report, (id, label) => {
    if (!label.trim()) return
    for (const ref of citations.get(id) ?? []) {
      const visible = processedSources.get(ref.messageId)
      if (visible === undefined) continue
      const original = sources.get(ref.messageId)!.text
      if (original.includes(label) && original.split(label).length > visible.split(label).length) protectedPhrases.add(label)
    }
  })

  function protect({ text, segments }: { text: string; segments: string[] }) {
    const ranges = processor.redactionRanges(text)
    // 相邻数字可能影响标识的词边界，同时检查完整段落和独立的可见片段。
    if (segments.length > 1) {
      let offset = 0
      for (const segment of segments) {
        for (const range of processor.redactionRanges(segment)) {
          ranges.push({ start: offset + range.start, end: offset + range.end, label: range.label })
        }
        offset += segment.length
      }
    }
    for (const phrase of protectedPhrases) {
      for (let index = text.indexOf(phrase); index !== -1; index = text.indexOf(phrase, index + 1)) {
        ranges.push({ start: index, end: index + phrase.length, label: '[已遮盖]' })
      }
    }
    let end = 0, visible = ''
    for (const range of mergeRedactionRanges(ranges)) {
      visible += text.slice(end, range.start) + range.label
      end = range.end
    }
    return visible + text.slice(end)
  }
  function paragraphs(blocks: typeof document.relationship) {
    const output: string[] = [], headings: string[] = []
    for (const block of blocks) {
      const text = protect(block)
      if (block.heading) headings.push(text)
      else {
        // 缩减画像时，子标题须与其后的第一段观察一起保留。
        output.push([...headings, text].join('\n'))
        headings.length = 0
      }
    }
    return output.concat(headings)
  }
  return {
    ...(document.riskNotice && { riskNotice: protect({ text: document.riskNotice, segments: [document.riskNotice] }) }),
    introduction: paragraphs(document.introduction ?? []),
    dimensions: dimensionKeys.map(axis => ({
      label: document.dimensions[axis].heading, paragraphs: paragraphs(document.dimensions[axis].paragraphs),
    })),
    personal: paragraphs(document.aboutYouPersonal),
    relationship: paragraphs(document.relationship),
  }
}
