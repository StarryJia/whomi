import { expect, test } from 'vitest'
import { parseReport } from '../../electron/main/insight-generation'
import { analyzeInsightTimeCoverage } from '../../electron/main/insight-time-coverage'
import { validateAiResult } from '../../src/shared/ai-validation'
import { dimensionKeys } from '../../src/shared/conversation-insights'
import { aggregateRelationships, currentOverviewContributions } from '../../src/shared/insight-overview'

const revisions = new Map(['1', '2'].map(messageId => [messageId, { messageId, revision: 'a'.repeat(64) }]))
const section = [{ content: [{ text: '先约时间', citationId: 'c' }] }]
const draft = { aboutYou: section, relationship: section, citations: [{ id: 'c', messageIds: ['1'] }] }
const observations = dimensionKeys.map(dimension => ({
  dimension, direction: dimension === 'JP' ? 'J' : null, confidence: dimension === 'JP' ? 'mild' : 'insufficient',
  content: dimension === 'JP' ? [{ text: '你提议' }, { text: '提前约好见面时间', citationId: 'c' }, { text: '。' }] : [{ text: '这段聊天只讨论了日程。' }],
}))
const legacyObservations = dimensionKeys.map(dimension => ({
  dimension, direction: dimension === 'JP' ? 'J' : null, text: dimension === 'JP' ? '你提议提前安排时间。' : '这段聊天只讨论了日程。',
  supportingIds: dimension === 'JP' ? ['1'] : [], counterexampleIds: [], alternativeExplanations: [], limitations: [],
}))
function parse(judgments?: unknown, fields = {}, legacy = false, conversationId = '8') {
  const response = { text: JSON.stringify({ ...draft, judgments, ...fields }), usage: {}, checkpoint: 'done' }
  return parseReport(response, conversationId, revisions, new Set(revisions.keys()), new Set(['1']), null, legacy)
}

test('新版成稿只接受有消息编号的扁平引用，传统多阶段成稿按首次出现顺序合并旧来源', () => {
  const fragments = [{ messageIds: ['2', '1'] }, { messageIds: ['2'] }]
  for (const fields of [{}, { messageIds: [] }, { fragments }, { messageIds: ['1'], fragments }, { messageIds: ['1'], sources: [] }]) {
    expect(() => parse(observations, { citations: [{ id: 'c', ...fields }] }))
      .toThrowError(expect.objectContaining({ code: 'INVALID_INSIGHT_OUTPUT' }))
  }
  const response = { text: JSON.stringify({ ...draft, citations: [{ id: 'c', fragments }] }), usage: {}, checkpoint: 'done' }
  const legacy = parseReport(response, '8', revisions, new Set(revisions.keys()), new Set(['1']), [])
  expect(legacy.citations).toEqual([{ id: 'c', conversationId: '8', sources: [revisions.get('2'), revisions.get('1')] }])
})

test('两节正文均无引用时，即使四维判断有依据也退回成稿', () => {
  const uncited = [{ content: [{ text: '你提议提前约好时间。' }] }]
  expect(() => parse(observations, { aboutYou: uncited, relationship: uncited }))
    .toThrowError(expect.objectContaining({ validation: expect.objectContaining({ rule: 'missingReportSection' }) }))
})

test('旧成稿的单处引用可保存五十组各两百条，新版与旧版各自拒绝越界输入', () => {
  const ids = Array.from({ length: 10_000 }, (_, i) => String(i + 1))
  const refs = new Map(ids.map(messageId => [messageId, { messageId, revision: 'a'.repeat(64) }]))
  const fragments = Array.from({ length: 50 }, (_, i) => ({ messageIds: ids.slice(i * 200, (i + 1) * 200) }))
  function generate(fields: object, legacy: boolean) {
    const response = { text: JSON.stringify({ ...draft, citations: [{ id: 'c', ...fields }], judgments: legacy ? legacyObservations : observations }), usage: {}, checkpoint: 'done' }
    return parseReport(response, '8', refs, new Set(ids), new Set(['1']), null, legacy)
  }
  const report = generate({ fragments }, true)
  expect(report.citations[0].sources.map(ref => ref.messageId)).toEqual(ids)
  expect(() => validateAiResult('getReport', report)).not.toThrow()
  expect(() => generate({ fragments: [...fragments, fragments[0]] }, true)).toThrowError(expect.objectContaining({
    validation: expect.objectContaining({ rule: 'arrayLimit', expected: 50, observed: 51 }) }))
  for (const legacy of [true, false]) {
    const messageIds = ids.slice(0, 201)
    expect(() => generate(legacy ? { fragments: [{ messageIds }] } : { messageIds }, legacy)).toThrowError(expect.objectContaining({
      validation: expect.objectContaining({ rule: 'arrayLimit', expected: 200, observed: 201 }) }))
  }
})

test('有具体风险的报告保留首段事实及其原文引用，普通报告省略标记', () => {
  const risk = [{ content: [{ text: '你' }, { text: '向对方说起当时的自伤想法', citationId: 'c' }, { text: '。' }] }]
  const marked = parse(observations, {
    safetyLead: true, aboutYou: risk, relationship: [{ content: [{ text: 'ta 问你是否有人陪伴。' }] }],
  })
  expect(marked.safetyLead).toBe(true)
  expect(marked.aboutYou).toEqual(risk)
  expect(marked.citations[0].sources).toEqual([revisions.get('1')])
  expect(() => validateAiResult('getReport', marked)).not.toThrow()
  expect(parse(observations)).not.toHaveProperty('safetyLead')
  expect(parse(observations, { safetyLead: false })).not.toHaveProperty('safetyLead')
  expect(() => parse(observations, { safetyLead: 'true' })).toThrow()
  expect(() => validateAiResult('getReport', { ...marked, aboutYou: [] })).toThrow()
  expect(() => validateAiResult('getReport', { ...marked, aboutYou: [{ content: [] }] })).toThrow()
})

test('新报告可以省略全局限制，旧报告的限制仍按字符串列表校验', () => {
  const { limitations, ...withoutLimitations } = parse(observations)
  expect(limitations).toEqual([])
  expect(() => validateAiResult('getReport', withoutLimitations)).not.toThrow()
  const legacy = parse(legacyObservations, { limitations: ['记录只涵盖这次改期。'] }, true)
  expect(legacy.limitations).toEqual(['记录只涵盖这次改期。'])
  expect(() => validateAiResult('getReport', legacy)).not.toThrow()
  expect(() => parse(observations, { limitations: null })).toThrow()
  expect(() => validateAiResult('getReport', { ...legacy, limitations: null })).toThrow()
})

test('独立风险提示和两节小标题经成稿和进程间校验后保留', () => {
  const fields = { safetyNotice: '这周你两次提到 ta 动手推了你。',
    aboutYou: [{ ...section[0], heading: '表达自己的安排' }], relationship: [{ ...section[0], heading: '商量日程' }] }
  const saved = parse(observations, fields)
  expect(saved).toMatchObject(fields)
  expect(() => validateAiResult('getReport', saved)).not.toThrow()
  for (const invalid of [{ safetyLead: true }, { safetyNotice: '  ' }, { safetyNotice: 'x'.repeat(1001) },
    { aboutYou: [{ ...section[0], heading: '' }] }, { relationship: [{ ...section[0], heading: 'x'.repeat(201) }] }]) {
    expect(() => parse(observations, { ...fields, ...invalid })).toThrow()
    expect(() => validateAiResult('getReport', { ...saved, ...invalid })).toThrow()
  }
})

test('三档把握度在生成和进程间传递时都与方向一致，缺省值兼容旧报告', () => {
  for (const confidence of ['clear', 'mild']) {
    const rows = observations.map(row => ({ ...row, confidence: row.direction === null ? 'insufficient' : confidence }))
    const report = parse(rows)
    expect(report.judgments?.map(row => row.confidence)).toEqual(['insufficient', 'insufficient', 'insufficient', confidence])
    expect(() => validateAiResult('getReport', report)).not.toThrow()
  }
  const legacy = parse(legacyObservations, {}, true)
  expect(legacy.judgments?.every(row => row.confidence === undefined)).toBe(true)
  expect(() => parse(observations.map(({ confidence, ...row }) => row))).toThrow('人格判断缺少倾向强度')
  for (const [index, confidence] of [[0, 'mild'], [0, 'clear'], [3, 'insufficient'], [3, 'high'], [0, null]] as const) {
    const invalidRows = observations.map((row, i) => i === index ? { ...row, confidence } : row)
    expect(() => parse(invalidRows)).toThrow()
    const judgments = legacy.judgments?.map((row, i) => i === index ? { ...row, confidence } : row)
    expect(() => validateAiResult('getReport', { ...legacy, judgments })).toThrow()
  }
})

test('Pi 新报告须评估四维，未知可没有支持原文，已判断的维度必须有本人依据', () => {
  const report = parse(observations)
  expect(report.judgments?.map(item => item.direction)).toEqual([null, null, null, 'J'])
  expect(() => validateAiResult('getReport', report)).not.toThrow()
  expect(() => parse()).toThrow('请补齐')
  expect(() => parse([...observations.slice(0, 3), observations[0]])).toThrow('请补齐')
  expect(() => parse(observations.slice(1))).toThrow('请补齐')
  expect(() => parse([...observations.slice(0, 3), { ...observations[3], content: [{ text: '你提前安排。' }] }]))
    .toThrowError(expect.objectContaining({ code: 'INVALID_EVIDENCE' }))
  expect(() => validateAiResult('getReport', { ...report, judgments: undefined })).not.toThrow()
  expect(() => validateAiResult('getReport', { ...report, judgments: [] })).not.toThrow()
})

test('四维引用可独立于两节正文，共用场景的依据按分析中的出现顺序去重', () => {
  const citations = [...draft.citations, { id: 'meeting', messageIds: ['2', '1'] }]
  const phrases = ['聚会交谈后恢复精神', '先核对出席人数', '依照可用时段做选择', '提前商量见面时间']
  const rows = dimensionKeys.map((dimension, index) => ({
    dimension, direction: dimension[0], confidence: 'mild',
    content: [{ text: '你在' }, { text: phrases[index], citationId: 'meeting' }, { text: '时，' }, { text: '也确认了双方的安排', citationId: 'c' }, { text: '。' }],
  }))
  const report = parse(rows, { citations })
  expect(report.judgments).toEqual(rows.map(row => ({ ...row, text: row.content.map(part => part.text).join(''),
    supportingSources: [revisions.get('2'), revisions.get('1')], counterexampleSources: [], alternativeExplanations: [], limitations: [] })))
  expect(() => validateAiResult('getReport', report)).not.toThrow()
  expect(() => parse(rows, { citations: [...citations, { id: 'unused', messageIds: ['2'] }] }))
    .toThrowError(expect.objectContaining({ validation: expect.objectContaining({ rule: 'unusedCitation' }) }))
})

test.each(['text', 'supportingIds', 'counterexampleIds', 'excerpts', 'alternativeExplanations', 'limitations'])('新版维度含旧字段 %s 时要求重写内联分析', key => {
  expect(() => parse([{ ...observations[0], [key]: key === 'text' ? '观察' : [] }, ...observations.slice(1)]))
    .toThrowError(expect.objectContaining({ code: 'INVALID_INSIGHT_OUTPUT', message: expect.stringContaining('judgments[].content') }))
})

test('分散在多个场景中的依据合并后仍受报告保存上限约束', () => {
  function manySources(count: number) {
    const sources = Array.from({ length: count }, (_, i) => ({ messageId: String(i + 1), revision: 'a'.repeat(64) }))
    const citations = Array.from({ length: Math.ceil(count / 200) }, (_, i) => ({
      id: i === 0 ? 'c' : 'period-' + i, messageIds: sources.slice(i * 200, (i + 1) * 200).map(ref => ref.messageId),
    }))
    const content = citations.map(({ id }, index) => ({ text: '你核对了第' + (index + 1) + '次日程。', citationId: id }))
    const judgments = [...observations.slice(0, 3), { ...observations[3], content }]
    const response = { text: JSON.stringify({ ...draft, judgments, citations }), checkpoint: 'done', usage: {} }
    const refs = new Map(sources.map(ref => [ref.messageId, ref]))
    return parseReport(response, '8', refs, new Set(refs.keys()), new Set(['1']), null)
  }
  expect(() => validateAiResult('getReport', manySources(2000))).not.toThrow()
  expect(() => manySources(2001)).toThrowError(expect.objectContaining({
    code: 'INVALID_INSIGHT_OUTPUT', validation: expect.objectContaining({ expected: 2000, observed: 2001 }),
  }))
})

test('新版维度拒绝空分析、未知引用和仅来自对方的引用，进程间传递也检查内联片段格式', () => {
  const saved = parse(observations)
  for (const content of [[], [{ text: ' ' }], [{ citationId: 'c' }], [{ text: '你提前商量时间', citationId: 1 }]]) {
    expect(() => parse([{ ...observations[0], content }, ...observations.slice(1)])).toThrow()
    const judgments = saved.judgments!.map((item, index) => index === 0 ? { ...item, content } : item)
    expect(() => validateAiResult('getReport', { ...saved, judgments })).toThrow()
  }
  const { content: _content, ...withoutContent } = observations[0]
  expect(() => parse([withoutContent, ...observations.slice(1)])).toThrow('judgments[].content')
  for (const row of [observations[0], observations[3]]) {
    const observe = { ...row, content: [{ text: '你和对方商量见面时间', citationId: 'other' }] }
    const rows = observations.map(item => item.dimension === row.dimension ? observe : item)
    expect(() => parse(rows)).toThrowError(expect.objectContaining({ validation: expect.objectContaining({ rule: 'unknownCitation' }) }))
    expect(() => parse(rows, { citations: [...draft.citations, { id: 'other', messageIds: ['2'] }] }))
      .toThrowError(expect.objectContaining({ validation: expect.objectContaining({ rule: 'selfSourceRequired' }) }))
  }
})

test('维度独用的场景可计入跨关系汇总和时间覆盖', () => {
  const citations = [...draft.citations, { id: 'meeting', messageIds: ['1', '2'] }]
  const rows = [...observations.slice(0, 3), { ...observations[3], content: [{ text: '你提前约好见面时间', citationId: 'meeting' }] }]
  const tasks = ['8', '9'].map(conversationId => ({ id: conversationId, conversationId, modelId: 'm', state: 'completed' as const, valid: true,
    eventSequence: 1, analyzedMessages: 2, totalMessages: 2, skippedMessages: 0, usage: {}, report: parse(rows, { citations }, false, conversationId) }))
  const contributions = currentOverviewContributions(tasks)
  expect(aggregateRelationships(contributions).JP).toBe('J')
  expect(contributions.map(item => item.evidence.JP)).toEqual(tasks.map(({ conversationId }) =>
    [...revisions.values()].map(ref => ({ ...ref, conversationId }))))
  expect(analyzeInsightTimeCoverage({ taskId: tasks[0].id, scope: { kind: 'all' }, timezone: 'UTC', createdAtMs: 0,
    sourceStartTimeMs: null, sourceEndTimeMs: null, sources: [...revisions.values()] }, tasks[0].report))
    .toMatchObject({ totalCitations: 2, buckets: [1, 0, 1, 0, 0] })
})

test('旧任务仍可在同一来源引用多个摘录，每个短句只登记一次', () => {
  const first = { messageId: '1', text: '一起约' }
  const quoted = (excerpts: typeof first[]) => parse([...legacyObservations.slice(0, 3), { ...legacyObservations[3], excerpts }], {}, true)
  expect(() => quoted([first, first])).toThrow()
  expect(() => quoted([{ ...first, messageId: '2' }])).toThrow()
  expect(quoted([first, { ...first, text: '周三' }]).judgments?.at(-1)?.supportingSources[0]).toMatchObject({ excerpts: ['一起约', '周三'] })
})
