import { isDeepStrictEqual } from 'node:util'
import { isInsightCitation } from '../../../src/shared/ai-validation'
import { MAX_INSIGHT_SOURCE_REFS, type InsightCitation, type InsightReport } from '../../../src/shared/conversation-insights'

function legacyCitation(entry: unknown): InsightCitation | undefined {
  if (!entry || typeof entry !== 'object' || 'sources' in entry || !('fragments' in entry)) return
  const { fragments, ...identity } = entry
  if (!Array.isArray(fragments) || fragments.length > 200) return
  const sources = new Map<string, unknown>()
  for (const fragment of fragments) {
    if (!Array.isArray(fragment?.sources) || !fragment.sources.length || fragment.sources.length > MAX_INSIGHT_SOURCE_REFS || Object.keys(fragment).length !== 1) return
    for (const source of fragment.sources) {
      if (typeof source?.messageId !== 'string') return
      const previous = sources.get(source.messageId)
      if (!previous) sources.set(source.messageId, source)
      else if (!isDeepStrictEqual(previous, source)) return
    }
  }
  const citation = { ...identity, sources: [...sources.values()] }
  return isInsightCitation(citation) ? citation : undefined
}

// 内容校验值对应存档原文，报告与断点只在解析后的副本中转换。
export function restoreStoredInsightReport(report: InsightReport): InsightReport {
  if (Array.isArray(report.citations)) {
    report.citations = report.citations.map(entry => legacyCitation(entry) ?? entry)
  }
  for (const section of [report.aboutYou, report.relationship, report.judgments]) {
    if (!Array.isArray(section)) continue
    for (const paragraph of section) {
      if (!Array.isArray(paragraph?.content)) continue
      for (const part of paragraph.content) {
        if (part && typeof part === 'object' && 'quoteFragmentIndex' in part) delete part.quoteFragmentIndex
        delete part?.quoteMessageId
      }
    }
  }
  return report
}
