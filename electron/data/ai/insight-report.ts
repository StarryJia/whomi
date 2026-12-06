import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { BoundaryError } from '../../../src/shared/boundary-error'
import { dimensionKeys, isInsightReport, type InsightReport } from '../../../src/shared/conversation-insights'
import { insightBlockCitationIds, normalizeLegacyV19InsightMarkdown, parseStoredInsightMarkdown, sectionBlocks } from '../../../src/shared/insight-markdown'
import { parsePrivateJson } from '../../../src/shared/log-sanitization'
import type { Store } from '../db/open'

export type ReportRow = { data: string; summary: string; content_revision: string }

function invalidReport(code = 'INVALID_REPORT'): never {
  throw new BoundaryError(code, '请重新生成这份报告。')
}

export function checkReportDocument(report: InsightReport, conversationId: bigint) {
  let root, sections
  try {
    root = parseStoredInsightMarkdown(report.markdown, report.riskNotice)
    sections = sectionBlocks(root)
  } catch {
    invalidReport()
  }
  const citations = new Map(report.citations.map(citation => [citation.id, citation]))
  const linked = new Set(insightBlockCitationIds(root.children))
  if (linked.size !== citations.size || citations.size !== report.citations.length ||
    report.citations.some(citation => !linked.has(citation.id) || citation.conversationId !== String(conversationId))) {
    invalidReport('INVALID_INSIGHT_CITATION')
  }
  for (const axis of dimensionKeys) {
    const judgment = report.dimensions[axis]
    const linkedSources = new Map<string, string>()
    for (const id of insightBlockCitationIds(sections.dimensions[axis])) {
      for (const source of citations.get(id)!.sources) linkedSources.set(source.messageId, source.revision)
    }
    if (judgment.sources.length !== linkedSources.size ||
      judgment.sources.some(source => linkedSources.get(source.messageId) !== source.revision)) {
      invalidReport('INVALID_INSIGHT_JUDGMENT')
    }
  }
}

export function insightReportSummary({ format, dimensions }: InsightReport) {
  return { format, dimensions }
}

function parseVerifiedReportData(saved: Pick<ReportRow, 'data' | 'content_revision'>): InsightReport {
  if (typeof saved.data !== 'string' || createHash('sha256').update(saved.data).digest('hex') !== saved.content_revision) invalidReport()
  try {
    const report = parsePrivateJson(saved.data)
    if (isInsightReport(report)) return report
  } catch { /* 损坏的存储内容统一使用报告错误。 */ }
  return invalidReport()
}

export function readInsightReport(saved: ReportRow, conversationId: bigint): InsightReport {
  const report = parseVerifiedReportData(saved)
  try {
    checkReportDocument(report, conversationId)
    if (isDeepStrictEqual(parsePrivateJson(saved.summary), insightReportSummary(report))) return report
  } catch { /* 正文和摘要的损坏统一使用报告错误。 */ }
  return invalidReport()
}

function backfillReport(saved: Pick<ReportRow, 'data' | 'content_revision'>, conversationId: bigint): ReportRow {
  const report = parseVerifiedReportData(saved)
  const summary = JSON.stringify(insightReportSummary(report))
  try {
    checkReportDocument(report, conversationId)
    return { ...saved, summary }
  } catch (error) {
    if (!(error instanceof BoundaryError && error.code === 'INVALID_REPORT')) throw error
  }
  const markdown = normalizeLegacyV19InsightMarkdown(report.markdown, report.riskNotice)
  if (markdown === null) return invalidReport()
  const normalized = { ...report, markdown }
  checkReportDocument(normalized, conversationId)
  const data = JSON.stringify(normalized)
  return { data, summary, content_revision: createHash('sha256').update(data).digest('hex') }
}

export function backfillInsightReportSummaries(db: Store['writer']) {
  const hasSummary = db.prepare("SELECT 1 FROM pragma_table_info('ai_reports') WHERE name='summary'")
  if (hasSummary.get()) return
  db.transaction(() => {
    if (hasSummary.get()) return
    db.exec("ALTER TABLE ai_reports ADD COLUMN summary TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(summary))")
    // 第 19 版早期的报告仅存正文；损坏报告保留空摘要，仍可从报告库删除。
    const tasks = db.prepare('SELECT task_id, conversation_id FROM ai_reports JOIN ai_analysis_tasks ON id=task_id').all() as { task_id: bigint; conversation_id: bigint }[]
    const select = db.prepare('SELECT data,content_revision FROM ai_reports WHERE task_id=?')
    const update = db.prepare('UPDATE ai_reports SET data=?,summary=?,content_revision=? WHERE task_id=?')
    for (const task of tasks) {
      const saved = select.get(task.task_id) as Pick<ReportRow, 'data' | 'content_revision'>
      let row
      try {
        row = backfillReport(saved, task.conversation_id)
      } catch (error) {
        if (error instanceof BoundaryError) continue
        throw error
      }
      update.run(row.data, row.summary, row.content_revision, task.task_id)
    }
  }).immediate()
}
