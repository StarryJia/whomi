import { randomUUID } from 'node:crypto'
import { open, rename, unlink } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import type { AiMethods } from '../../src/shared/ai-contract'
import {
  insightCompletedAt, insightReportRange, insightTaskNumber, insightTaskTitle, type InsightExportResult,
} from '../../src/shared/conversation-insights'
import { BoundaryError } from '../../src/shared/desktop-validation'
import { formatExportInsightMarkdown } from '../../src/shared/insight-markdown'

export function insightExportFilename(title: string) {
  const clean = title.replace(/[<>:"/\\|?*\x00-\x1f\x7f]/g, '').trim()
  let stem = Array.from(clean).slice(0, 100).join('').replace(/[. ]+$/, '') || '会话洞察'
  if (/^(?:CON|PRN|AUX|NUL|(?:COM|LPT)[1-9¹²³]) *(?:\.|$)/i.test(stem)) stem = '_' + stem
  return stem + '.md'
}

type ReportAccess = Pick<AiMethods, 'getAnalysis' | 'getReport'>
export async function exportInsightReport(taskId: string, access: ReportAccess,
  selectPath: (defaultPath: string) => Promise<string | null>): Promise<InsightExportResult> {
  async function completedTask() {
    const task = await access.getAnalysis(taskId).catch(error => {
      if (error?.code === 'INVALID_TASK') throw new BoundaryError('REPORT_UNAVAILABLE', '请选择已完成的报告。')
      throw error
    })
    if (task.state !== 'completed') throw new BoundaryError('REPORT_UNAVAILABLE', '请选择已完成的报告。')
    return task
  }
  const task = await completedTask()
  const report = await access.getReport(taskId)
  if (!task.insightContentRevision) throw new BoundaryError('REPORT_UNAVAILABLE', '请重新打开报告后导出。')
  const title = insightTaskTitle(task)
  const markdown = formatExportInsightMarkdown({ ...report, title, rangeLabel: insightReportRange(task),
    completedAtLabel: insightCompletedAt(task.completedAtMs), reportNumber: insightTaskNumber(task) })
  const path = await selectPath(insightExportFilename(title))
  if (!path) return { status: 'cancelled' }
  const current = await completedTask()
  if (current.insightContentRevision !== task.insightContentRevision) throw new BoundaryError('REPORT_UNAVAILABLE', '报告已变更，请重新打开后导出。')
  const verifiedReport = await access.getReport(taskId)
  if (!isDeepStrictEqual(verifiedReport, report)) throw new BoundaryError('INVALID_REPORT', '报告已变更，请重新打开后导出。')
  const temporary = join(dirname(path), '.whomi-' + randomUUID() + '.tmp')
  const file = await open(temporary, 'wx', 0o600)
  try {
    try {
      await file.writeFile(markdown, 'utf8')
      await file.sync()
    } finally {
      await file.close()
    }
    await rename(temporary, path)
  } catch (error) {
    await unlink(temporary).catch(() => {})
    throw error
  }
  return { status: 'saved' }
}
