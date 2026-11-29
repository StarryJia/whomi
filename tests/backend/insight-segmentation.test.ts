import { expect, test } from 'vitest'
import type { InsightSourceMessage } from '../../src/shared/conversation-insights'
import { insightSegmentTokenBudget, planInsightSegments, planSnapshotSegments } from '../../electron/main/insight-segmentation'
import { estimateTranscriptTokens, formatInsightTranscript, measuredTranscriptBytes, measureInsightMessage } from '../../electron/main/insight-transcript'
import type { InsightSnapshot } from '../../src/shared/conversation-insights'

const hour = 3600_000
const samples = (count: number, time: (i: number) => number | null): InsightSourceMessage[] =>
  Array.from({ length: count }, (_, i) => ({ id: String(10000 + i), revision: 'r', senderName: '甲', isSelf: true,
    sentAtMs: time(i), text: '一二三四五六七八九十'.repeat(4), replyToMessageId: null }))
const tokens = (messages: InsightSourceMessage[], timezone = 'UTC') => estimateTranscriptTokens(formatInsightTranscript(messages, timezone))

test('精确计入请求序列化时转义符、控制字符、未配对代理项及分片标记的字节', () => {
  const messages = samples(4, i => i * hour).map((message, i) => ({
    ...message, senderName: '甲\\乙', text: (i % 2 ? '"\\\b\t\n\f\r\0\u000b\u001f' : '\ud800x\udc00😀') + '<<\n>>>',
    fragment: { start: 1, end: 20, length: 25 },
  }))
  const measured = messages.map(message => measureInsightMessage(message, true))
  expect(measuredTranscriptBytes(measured, 'UTC', true)).toBe(Buffer.byteLength(JSON.stringify(formatInsightTranscript(messages, 'UTC'))))
})

test('五万条短消息按千条读取快照', async () => {
  const messages = samples(50_000, () => null).map(message => ({ ...message, text: '好' }))
  const snapshot: InsightSnapshot = { taskId: '1', scope: { kind: 'all' }, timezone: 'UTC', createdAtMs: 0,
    sourceStartTimeMs: null, sourceEndTimeMs: null, sourceTextBytes: messages.length * 3,
    sources: messages.map(m => ({ messageId: m.id, revision: m.revision })) }
  let reads = 0
  const segments = await planSnapshotSegments(snapshot, async ids => {
    reads++
    return ids.map(id => messages[Number(id) - 10000])
  }, () => 24_000, new AbortController().signal)
  expect(reads).toBe(49)
  expect(segments.at(-1)?.endMessageId).toBe(messages.at(-1)?.id)
})

test('批量计量与实发的群聊、多行原文和多日期排版等长', async () => {
  const messages = samples(150, i => i * hour).map((m, i) => ({ ...m, isSelf: i % 3 === 0,
    senderName: ['本人', '我', 'A B'][i % 3], text: i % 2 ? '甲\n<<<您好\n>>>>正文😀' : 'hello',
    replyToMessageId: i > 0 ? String(9999 + i) : null }))
  const snapshot: InsightSnapshot = { taskId: '1', scope: { kind: 'all' }, timezone: 'Asia/Shanghai',
    createdAtMs: 0, sourceStartTimeMs: null, sourceEndTimeMs: null, sources: messages.map(m => ({ messageId: m.id, revision: m.revision })) }
  const actual = tokens(messages, snapshot.timezone)
  const segments = await planSnapshotSegments(snapshot, async ids => ids.map(id => messages[Number(id) - 10000]),
    estimate => { expect(estimate).toBe(actual); return 660 }, new AbortController().signal)
  expect(segments).toEqual(planInsightSegments(messages, snapshot.timezone, 660, actual))
})

test('全文超过单字符串容量时按批读取并完成计划', async () => {
  const text = 'x'.repeat(2 * 1024 * 1024)
  const sources = samples(257, () => null)
  const snapshot: InsightSnapshot = { taskId: '1', scope: { kind: 'all' }, timezone: 'UTC',
    createdAtMs: 0, sourceStartTimeMs: null, sourceEndTimeMs: null, sourceTextBytes: sources.length * text.length,
    sources: sources.map(m => ({ messageId: m.id, revision: m.revision })) }
  const segments = await planSnapshotSegments(snapshot, async ids => {
    expect(ids).toHaveLength(1)
    return ids.map(id => ({ ...sources[Number(id) - 10000], text }))
  }, total => { expect(total).toBeGreaterThan(210_000_000); return 36_000 }, new AbortController().signal)
  expect(segments).toHaveLength(sources.length)
  expect(segments.at(-1)?.endMessageId).toBe(sources.at(-1)?.id)
})

test('空快照没有时段；一条或恰好放得下整段时保留全部消息', () => {
  expect(planInsightSegments([], 'UTC', 1)).toEqual([])
  const messages = samples(12, i => i * 24 * hour)
  for (const batch of [messages.slice(0, 1), messages]) {
    const budget = tokens(batch)
    expect(planInsightSegments(batch, 'UTC', budget)).toEqual([{ index: 0, startIndex: 0, endIndex: batch.length - 1,
      startMessageId: batch[0].id, endMessageId: batch.at(-1)!.id, startTimeMs: batch[0].sentAtMs,
      endTimeMs: batch.at(-1)!.sentAtMs, estimatedTokens: budget, messageCount: batch.length }])
  }
})

test('换日本地时间优先于更长的同日间隔，日期按快照时区计算', () => {
  const base = Date.parse('2026-03-12T15:03:00Z')
  const messages = samples(18, i => base + i * 60_000 + (i >= 7 ? 49 * 60_000 : 0))
  const utc = planInsightSegments(messages, 'UTC', tokens(messages.slice(0, 11)))
  const shanghai = planInsightSegments(messages, 'Asia/Shanghai', tokens(messages.slice(0, 11), 'Asia/Shanghai'))
  expect(utc[0].messageCount).toBe(7)
  expect(shanghai[0].messageCount).toBe(8)
})

test('同日中优先选择至少六小时的间隔，时间相同或未知时在预算边缘切分', () => {
  const messages = samples(20, i => i * 1000 + (i >= 7 ? 6 * hour : 0) + (i >= 9 ? 2 * hour : 0))
  expect(planInsightSegments(messages, 'UTC', tokens(messages.slice(0, 10)))[0].messageCount).toBe(7)
  for (const stamp of [null, 0]) {
    const undated = samples(18, i => i % 2 ? null : stamp)
    const [first] = planInsightSegments(undated, 'UTC', tokens(undated.slice(0, 10)))
    expect(first).toMatchObject({ messageCount: 10, startTimeMs: stamp, endTimeMs: null })
  }
})

test('一条超长消息独占时段并继续处理后续原话', () => {
  const messages = samples(5, i => i)
  messages[2].text = '超长发言'.repeat(12000)
  const plans = planInsightSegments(messages, 'UTC', tokens(messages.slice(0, 2)))
  expect(plans.map(p => [p.startIndex, p.endIndex])).toEqual([[0, 1], [2, 2], [3, 4]])
  expect(plans[1].estimatedTokens).toBe(tokens(messages.slice(2, 3)))
})

test('总量超过十二段后平滑提高上限，输入窗口优先预留指令与旧卡空间', () => {
  for (const [total, cap] of [[287_999, 24_000], [288_000, 24_000], [288_001, 24_001],
    [360_000, 30_000], [432_000, 36_000], [600_000, 36_000]]) {
    expect(insightSegmentTokenBudget(128_000, 2_000, total)).toBe(cap)
  }
  expect(insightSegmentTokenBudget(32_001, 1_200, 600_000)).toBe(22_800)
  expect(insightSegmentTokenBudget(1_000, 900, 600_000)).toBe(1)
})

test('超长材料自动提高每段上限，局部重新规划继承总量且服从可用预算', () => {
  const messages = samples(48, () => null).map(m => ({ ...m, text: 'a'.repeat(22_000) }))
  const plans = planInsightSegments(messages, 'UTC', 128_000)
  const largest = Math.max(...plans.map(p => p.estimatedTokens))
  expect(largest).toBeGreaterThan(24_000)
  expect(largest).toBeLessThanOrEqual(36_000)
  const batch = messages.slice(0, 4)
  expect(planInsightSegments(batch, 'UTC', 36_000, 432_000)).toHaveLength(1)
  const smallWindow = planInsightSegments(batch, 'UTC', 20_000, 432_000)
  expect(smallWindow.map(p => p.messageCount)).toEqual([2, 2])
  expect(smallWindow.every(p => p.estimatedTokens <= 20_000)).toBe(true)
})

test('指令与前段证据占用输入预算；即使提供大窗口也均分五千条连续消息且每段不超过 24000 词元', () => {
  expect(insightSegmentTokenBudget(128000, 2000)).toBe(24000)
  expect(insightSegmentTokenBudget(8000, 1000)).toBeLessThan(7000)
  const messages = samples(5000, i => i * 1000).map(m => ({ ...m, text: '我们来核对时间' }))
  const plans = planInsightSegments(messages, 'UTC', 128000)
  expect(plans.length).toBeGreaterThanOrEqual(3)
  expect(plans.length).toBeLessThanOrEqual(4)
  const counts = plans.map(x => x.messageCount)
  expect(Math.max(...counts) / Math.min(...counts)).toBeLessThan(1.3)
  let next = 0
  for (const [i, p] of plans.entries()) {
    expect(p).toMatchObject({ index: i, startIndex: next, endIndex: next + p.messageCount - 1,
      startMessageId: messages[next].id, endMessageId: messages[p.endIndex].id })
    expect(p.estimatedTokens).toBe(tokens(messages.slice(next, p.endIndex + 1)))
    expect(p.estimatedTokens).toBeLessThanOrEqual(24000)
    next = p.endIndex + 1
  }
  expect(next).toBe(5000)
})
