import { mkdtemp, open, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, onTestFinished, test, vi } from 'vitest'
import type { AnalysisTask } from '../../src/shared/ai-contract'
import { insightCompletedAt, insightReportRange, insightTaskNumber } from '../../src/shared/conversation-insights'
import { exportInsightReport, insightExportFilename } from '../../electron/main/insight-export'
import { fixtureInsightReport } from './insight-report-fixture'

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), 'whomi-export-'))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  const path = join(directory, 'report.md')
  await writeFile(path, '原文件')
  const task: AnalysisTask = { id: '17', conversationId: '1', modelId: 'm', state: 'completed', valid: true,
    title: '合成约定', sourceStartTimeMs: 0, sourceEndTimeMs: 86400000, completedAtMs: 86400000,
    timezone: 'UTC', analyzedMessages: 1, totalMessages: 1, skippedMessages: 0, usage: {}, eventSequence: 2,
    insightContentRevision: 'a'.repeat(64) }
  const report = fixtureInsightReport({ personal: '[核对时间](cite:1)。', riskNotice: '记录中提到了威胁。' },
    [{ messageId: '1', revision: 'b'.repeat(64) }])
  const access = { getAnalysis: vi.fn(async () => ({ ...task })), getReport: vi.fn(async () => report) }
  return { directory, path, access, task }
}

test('导出的独立文件保留阅读页元数据、风险提示和可见场景', async () => {
  const { path, access, task, directory } = await fixture()
  const select = vi.fn(async () => path)
  await expect(exportInsightReport(task.id, access, select)).resolves.toEqual({ status: 'saved' })
  expect(select).toHaveBeenCalledWith(task.title + '.md')
  const markdown = await readFile(path, 'utf8')
  for (const value of [task.title, insightReportRange(task), insightCompletedAt(task.completedAtMs), insightTaskNumber(task),
    '风险提示', '核对时间', '在这段关系里的 MBTI 倾向']) expect(markdown).toContain(value)
  expect(markdown).not.toMatch(/whomi-cite:|cite:1|revision/)
  expect(await readdir(directory)).toEqual(['report.md'])
})

test.each(['取消', '变更', '删除', '尚未完成'] as const)('%s时原文件保持原样', async mode => {
  const { path, directory, access, task } = await fixture()
  if (mode === '尚未完成') task.state = 'running'
  const choose = vi.fn(async () => {
    if (mode === '取消') return null
    if (mode === '删除') access.getAnalysis.mockRejectedValueOnce(Object.assign(new Error(), { code: 'INVALID_TASK' }))
    else task.insightContentRevision = 'c'.repeat(64)
    return path
  })
  const result = exportInsightReport(task.id, access, choose)
  if (mode === '取消') await expect(result).resolves.toEqual({ status: 'cancelled' })
  else await expect(result).rejects.toHaveProperty('code', 'REPORT_UNAVAILABLE')
  if (mode === '尚未完成') expect(choose).not.toHaveBeenCalled()
  expect(await readFile(path, 'utf8')).toBe('原文件')
  expect(await readdir(directory)).toEqual(['report.md'])
})

test('临时文件同步失败时保留原文件，关闭文件后可重试', async () => {
  const { path, directory, access, task } = await fixture()
  const file = await open(path)
  const sync = vi.spyOn(Object.getPrototypeOf(file), 'sync').mockRejectedValueOnce(new Error('sync failed'))
  await file.close()
  try {
    await expect(exportInsightReport(task.id, access, async () => path)).rejects.toThrow('sync failed')
    expect(await readFile(path, 'utf8')).toBe('原文件')
    expect(await readdir(directory)).toEqual(['report.md'])
    await expect(exportInsightReport(task.id, access, async () => path)).resolves.toEqual({ status: 'saved' })
  } finally { sync.mockRestore() }
})

test('默认文件名过滤设备名、路径字符、空名和过长标题', () => {
  expect(insightExportFilename('lPt9.txt')).toBe('_lPt9.txt.md')
  expect(insightExportFilename('cOn')).toBe('_cOn.md')
  for (const name of ['COM¹', 'LPT²', 'LPT³.txt']) expect(insightExportFilename(name)).toBe('_' + name + '.md')
  for (const name of ['COM0', 'LPT0', 'COM10']) expect(insightExportFilename(name)).toBe(name + '.md')
  expect(insightExportFilename(' /?* ')).toBe('会话洞察.md')
  expect(insightExportFilename('约<定.:')).toBe('约定.md')
  expect(insightExportFilename('合'.repeat(200)).length).toBeLessThan(150)
})
