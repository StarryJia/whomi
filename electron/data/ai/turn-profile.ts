import { dimensionKeys, type InsightReport } from '../../../src/shared/conversation-insights'
import { localId } from '../../../src/shared/local-id'
import { extractInsightVisibleDocument, formatInsightDimensionHeading } from '../../../src/shared/insight-markdown'
import { defaultProcessing, type ProcessingSettings } from '../../../src/shared/settings-contract'
import { bearerTokenPattern, cleanCard, createMessageProcessor, mergeRedactionRanges, passwordValues } from '../../main/message-processing'
import type { Store } from '../db/open'
import { readVersionedInsightSources, type StoredInsightSourceRef } from './insight-sources'

export type DialogueInsightProfile = {
  riskNotice?: string
  introduction: string[]
  dimensions: { label: string; heading?: string; paragraphs: string[] }[]
  personal: string[]
  relationship: string[]
}

export function prepareTurnProfile(db: Store['reader'], conversationId: bigint, report: InsightReport,
  snapshot: { expectedTotal: number; sources: readonly StoredInsightSourceRef[] } | null,
  settings: ProcessingSettings = defaultProcessing): DialogueInsightProfile | null {
  const processor = createMessageProcessor(settings, [])
  const refs = report.citations.flatMap(citation => citation.sources)
  const citedIds = new Set(refs.map(ref => ref.messageId))
  const passwords = settings.redact && settings.rules.includes('password')
  const tokens = settings.redact && settings.rules.includes('token')
  let ids = [...citedIds]
  if (passwords || tokens) {
    if (!snapshot || !Array.isArray(snapshot.sources) || snapshot.sources.length !== snapshot.expectedTotal ||
      snapshot.sources.some(ref => !ref || !localId(ref.messageId) || typeof ref.revision !== 'string' || !/^[a-f0-9]{64}$/.test(ref.revision))) return null
    ids = snapshot.sources.map(ref => ref.messageId)
    if (!ids.length || new Set(ids).size !== ids.length) return null
  }
  const sources = new Map(readVersionedInsightSources(db, conversationId, ids).map(row => [row.id, row]))
  if (refs.some(ref => sources.get(ref.messageId)?.revision !== ref.revision)) return null
  const protectedPhrases = new Set<string>()
  function collectSecrets(input: string) {
    if (passwords) {
      for (const match of passwordValues(input)) {
        if (match[0]) protectedPhrases.add(match[0])
      }
    }
    if (tokens) {
      for (const match of input.matchAll(bearerTokenPattern)) {
        if (match[1]) protectedPhrases.add(match[1])
      }
    }
  }
  if (snapshot && (passwords || tokens)) {
    // 未引用的原文也可能被报告复述；回复关系补全不改变其中的密码和令牌。
    for (const ref of snapshot.sources) {
      const source = sources.get(ref.messageId)
      if (!source || source.originalRevision !== ref.originalRevision) return null
      collectSecrets(source.text)
      const cleaned = cleanCard(source.text)
      if (cleaned !== source.text) collectSecrets(cleaned)
      collectSecrets(source.senderName)
    }
  }
  const processedSources = new Map<string, string>()
  for (const id of citedIds) {
    const source = sources.get(id)!
    const visible = processor.prepare([{ ...source, kind: 'text' }])[0]?.text ?? ''
    if (visible !== source.text) processedSources.set(source.id, visible)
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
    dimensions: dimensionKeys.map(axis => {
      const dimension = document.dimensions[axis]
      const { direction, confidence } = report.dimensions[axis]
      const label = formatInsightDimensionHeading(axis, direction, confidence)
      return {
        label,
        ...(dimension.heading !== label && { heading: protect({ text: dimension.heading, segments: dimension.headingSegments }) }),
        paragraphs: paragraphs(dimension.paragraphs),
      }
    }),
    personal: paragraphs(document.aboutYouPersonal),
    relationship: paragraphs(document.relationship),
  }
}
