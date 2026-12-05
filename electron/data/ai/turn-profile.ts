import type { InsightInline, InsightReport, InsightSourceRef } from '../../../src/shared/conversation-insights'
import type { ProcessingSettings } from '../../../src/shared/settings-contract'
import { createMessageProcessor, mergeRedactionRanges, passwordValues } from '../../main/message-processing'
import type { Store } from '../db/open'
import { quotedInsightPhrases, readCurrentInsightSources } from './insight-sources'

function protectSceneContent(content: InsightInline[], phrases: ReadonlySet<string>, redactionRanges?: ReturnType<typeof createMessageProcessor>['redactionRanges']) {
  const text = content.map(part => part.text).join('')
  const ranges = redactionRanges?.(text) ?? []
  // 拼接既可能补全一个标识，也可能因相邻数字使单片原本有效的匹配消失。
  if (redactionRanges && content.length > 1) {
    let offset = 0
    for (const part of content) {
      for (const range of redactionRanges(part.text)) {
        ranges.push({ start: offset + range.start, end: offset + range.end, label: range.label })
      }
      offset += part.text.length
    }
  }
  for (const phrase of phrases) {
    for (let start = text.indexOf(phrase); start >= 0; start = text.indexOf(phrase, start + 1)) {
      ranges.push({ start, end: start + phrase.length, label: '[已遮盖]' })
    }
  }
  const merged = mergeRedactionRanges(ranges)
  let end = 0, index = 0
  for (const part of content) {
    delete part.quoteMessageId
    const start = end
    end += part.text.length
    if (start === end || index === merged.length || merged[index].start >= end) continue
    let cursor = start
    let visible = ''
    while (index < merged.length && merged[index].start < end) {
      const range = merged[index]
      if (range.start >= cursor) visible += text.slice(cursor, range.start) + range.label
      cursor = Math.min(range.end, end)
      if (range.end > end) break
      index++
    }
    visible += text.slice(cursor, end)
    part.text = visible.trim() ? visible : '[已遮盖]'
  }
  return content.map(part => part.text).join('')
}

export function prepareTurnProfile(db: Store['reader'], conversationId: bigint, report: InsightReport, settings?: ProcessingSettings) {
  const judgments = report.judgments ?? []
  const evidence = judgments.flatMap(item => [...item.supportingSources, ...item.counterexampleSources])
  const paragraphs = [...report.aboutYou, ...report.relationship]
  const sceneParts = judgments.flatMap(item => item.content ?? [])
  const inlineParts = [...paragraphs.flatMap(paragraph => paragraph.content), ...sceneParts]
  const citations = new Map(report.citations.map(citation => [citation.id, citation.sources]))
  const allPhrases = new Set<string>()
  const processor = settings && (settings.redact || settings.clean || settings.denoise) ? createMessageProcessor(settings, []) : undefined
  if (processor && settings) {
    const ids = new Set([...evidence, ...Array.from(citations.values()).flat()].map(ref => ref.messageId))
    const summaries = [report.safetyNotice, ...(report.limitations ?? []),
      ...paragraphs.flatMap(paragraph => [paragraph.heading, paragraph.content.map(part => part.text).join('')]),
      ...judgments.flatMap(item => [item.content?.map(part => part.text).join('') ?? item.text, ...item.alternativeExplanations, ...item.limitations])]
      .filter((text): text is string => !!text)
    const checkPasswords = summaries.length > 0 && settings.redact && settings.rules.includes('password')
    const sources = new Map(readCurrentInsightSources(db, conversationId, [...ids]).map(row => {
      const processed = processor.prepare([{ ...row, kind: 'text' }])[0]
      const visible = processed?.text ?? ''
      if (checkPasswords && row.text !== visible) {
        for (const match of passwordValues(row.text)) {
          const value = match[0]
          if (summaries.some(text => text.includes(value)) && row.text.split(value).length > visible.split(value).length) {
            allPhrases.add(value)
          }
        }
      }
      return [row.id, { revision: row.revision, original: row.text, processed: visible }]
    }))
    // 单独发送密码值会丢失 password: 这样的识别上下文，须在完整消息中核对引文。
    function check(phrase: string, ref: InsightSourceRef, exact: boolean) {
      const source = sources.get(ref.messageId)
      if (!phrase) return
      if (!source || source.revision !== ref.revision || (exact && !source.original.includes(phrase))) {
        allPhrases.add(phrase)
      } else if (source.original !== source.processed && source.original.includes(phrase)) {
        if (source.original.split(phrase).length > source.processed.split(phrase).length) allPhrases.add(phrase)
      }
    }
    for (const ref of evidence) for (const phrase of ref.excerpts ?? []) check(phrase, ref, true)
    for (const item of judgments) {
      const quotes = quotedInsightPhrases([item.text, ...item.alternativeExplanations, ...item.limitations].join('\n'))
      for (const phrase of quotes) for (const ref of [...item.supportingSources, ...item.counterexampleSources]) check(phrase, ref, false)
    }
    for (const part of inlineParts) {
      if (part.citationId) for (const ref of citations.get(part.citationId) ?? []) check(part.text, ref, false)
    }
  }
  for (const ref of evidence) delete ref.excerpts
  const protectContent = (content: InsightInline[]) => protectSceneContent(content, allPhrases, processor?.redactionRanges)
  const protect = (text: string) => protectContent([{ text }])
  if (report.safetyNotice !== undefined) report.safetyNotice = protect(report.safetyNotice)
  for (const paragraph of paragraphs) {
    if (paragraph.heading !== undefined) paragraph.heading = protect(paragraph.heading)
    protectContent(paragraph.content)
  }
  for (const item of judgments) {
    item.text = item.content ? protectContent(item.content) : protect(item.text)
    item.alternativeExplanations = item.alternativeExplanations.map(protect)
    item.limitations = item.limitations.map(protect)
  }
  if (report.limitations) report.limitations = report.limitations.map(protect)
}
