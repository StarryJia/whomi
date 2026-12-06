import { expect, test } from 'vitest'
import { analyzeInsightTimeCoverage } from '../../electron/main/insight-time-coverage'
import { validateAiCall, validateAiEvent, validateAiResult } from '../../src/shared/ai-validation'
import { isInsightReport, isInsightReportSummary } from '../../src/shared/conversation-insights'
import { aggregateRelationships, currentOverviewContributions } from '../../src/shared/insight-overview'
import { fixtureInsightReport } from './insight-report-fixture'

const sources = ['1', '2'].map(messageId => ({ messageId, revision: 'a'.repeat(64) }))
test('维度独用的场景按消息去重并计入跨关系汇总和时间覆盖', () => {
  const reports = ['8', '9'].map(id => fixtureInsightReport({ dimensions: { JP: 'J / mild' },
    observations: { JP: '[先询问时间](cite:1,2)，[再确认安排](cite:1)。' } }, sources, id))
  const tasks = reports.map(({ format, dimensions }, index) => ({ id: String(index + 8), conversationId: String(index + 8),
    modelId: 'm', state: 'completed' as const, valid: true, eventSequence: 1, analyzedMessages: 2, totalMessages: 2,
    skippedMessages: 0, usage: {}, reportSummary: { format, dimensions } }))
  const contributions = currentOverviewContributions(tasks)
  expect(aggregateRelationships(contributions).JP).toBe('J')
  expect(aggregateRelationships(contributions.slice(0, 1)).JP).toBeNull()
  expect(aggregateRelationships([contributions[0], { dimensions: { ...contributions[1].dimensions, JP: 'P' } }]).JP).toBe('tie')
  expect(contributions.map(item => item.evidence.JP)).toEqual(tasks.map(({ conversationId }) =>
    sources.map(ref => ({ ...ref, conversationId }))))
  expect(analyzeInsightTimeCoverage({ taskId: tasks[0].id, scope: { kind: 'all' }, timezone: 'UTC', createdAtMs: 0,
    sourceStartTimeMs: null, sourceEndTimeMs: null, sources }, reports[0])).toMatchObject({ totalCitations: 2, buckets: [1, 0, 1, 0, 0] })
})

const report = fixtureInsightReport({ dimensions: { JP: 'J / mild' },
  observations: { JP: '你提议[提前商量见面时间](cite:1,2)。' }, riskNotice: '聊天中提到了受伤。' }, sources)
const { format, dimensions } = report
const task = { id: '8', conversationId: '8', modelId: 'm', state: 'completed' as const, valid: true,
  eventSequence: 1, analyzedMessages: 2, totalMessages: 2, skippedMessages: 0, usage: {}, reportSummary: { format, dimensions } }

test('只有正文读取接口接收完整报告，列表、事件与任务读取只接受摘要', () => {
  expect(isInsightReport(report)).toBe(true)
  expect(isInsightReport(task.reportSummary)).toBe(false)
  expect(isInsightReportSummary(report)).toBe(false)
  expect(isInsightReportSummary(task.reportSummary)).toBe(true)
  expect(() => validateAiResult('getReport', report)).not.toThrow()
  expect(() => validateAiResult('getReport', task.reportSummary)).toThrow()
  expect(() => validateAiResult('listAnalyses', [task])).not.toThrow()
  expect(() => validateAiResult('getAnalysis', task)).not.toThrow()
  expect(() => validateAiEvent({ kind: 'analysis', snapshot: task })).not.toThrow()
  for (const invalid of [{ ...task, reportSummary: report }, { ...task, report }]) {
    expect(() => validateAiResult('listAnalyses', [invalid])).toThrow()
    expect(() => validateAiResult('getAnalysis', invalid)).toThrow()
    expect(() => validateAiEvent({ kind: 'analysis', snapshot: invalid })).toThrow()
  }
})

test.each([
  { direction: 'I' }, { direction: '' }, { direction: null, confidence: 'mild' },
  { confidence: 'insufficient' }, { confidence: undefined }, { dimension: 'EI' },
  { sources: [] }, { sources: [sources[0], sources[0]] }, { sources: [{ ...sources[0], revision: 'broken' }] },
])('四维元数据与来源必须匹配 %o', invalid => {
  const changed = { format, dimensions: { ...dimensions, JP: { ...dimensions.JP, ...invalid } } }
  expect(isInsightReportSummary(changed)).toBe(false)
  expect(isInsightReport({ ...report, ...changed })).toBe(false)
})

test('报告契约逐项验证正文、风险提示、四维完整性、单处引用数量与报告总量', () => {
  const citation = report.citations[0]
  const refs = (count: number) => Array.from({ length: count }, (_, i) => ({ ...sources[0], messageId: String(i + 1) }))
  const group = (count: number) => {
    const messages = refs(count)
    return Array.from({ length: Math.ceil(count / 50) }, (_, i) => ({ ...citation, id: 'c' + (i + 1), sources: messages.slice(i * 50, i * 50 + 50) }))
  }
  expect(isInsightReport({ ...report, citations: group(2000) })).toBe(true)
  for (const invalid of [
    { format: 'invalid' }, { markdown: '  ' }, { riskNotice: '' }, { riskNotice: 'x'.repeat(1001) },
    { dimensions: { ...dimensions, SN: undefined } }, { dimensions: { ...dimensions, extra: {} } },
    { citations: [{ ...citation, id: 'scene' }] }, { citations: [{ ...citation, sources: [] }] },
    { citations: [citation, citation] }, { citations: [{ ...citation, sources: refs(51) }] }, { citations: group(2001) },
    { citations: Array.from({ length: 201 }, (_, i) => ({ ...citation, id: 'c' + (i + 1) })) },
  ]) expect(isInsightReport({ ...report, ...invalid })).toBe(false)
})

test('导出只接受单个任务编号，回执不包含保存路径，场景读取可指定消息编号', () => {
  expect(() => validateAiCall('exportReport', ['24'])).not.toThrow()
  for (const args of [[], ['0'], ['24', 'path'], [{ taskId: '24' }]]) expect(() => validateAiCall('exportReport', args)).toThrow()
  for (const status of ['saved', 'cancelled']) expect(() => validateAiResult('exportReport', { status })).not.toThrow()
  for (const result of [undefined, { status: 'failed' }, { status: 'saved', path: 'path' }]) expect(() => validateAiResult('exportReport', result)).toThrow()
  const input = { taskId: '24', citationId: 'c1' }
  expect(() => validateAiCall('readInsightCitation', [input])).not.toThrow()
  expect(() => validateAiCall('readInsightCitation', [{ ...input, messageId: '1' }])).not.toThrow()
  for (const messageId of ['0', '', 'invalid', 1]) {
    expect(() => validateAiCall('readInsightCitation', [{ ...input, messageId }])).toThrow()
  }
  expect(() => validateAiCall('readInsightCitation', [{ ...input, messageId: '1', extra: true }])).toThrow()
})
