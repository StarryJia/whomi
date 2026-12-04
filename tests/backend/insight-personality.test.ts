import { expect, test } from 'vitest'
import { parseReport } from '../../electron/main/insight-generation'
import { validateAiResult } from '../../src/shared/ai-validation'
import { dimensionKeys } from '../../src/shared/conversation-insights'

const revisions = new Map(['1', '2'].map(messageId => [messageId, { messageId, revision: 'a'.repeat(64) }]))
const section = [{ content: [{ text: '先约时间', citationId: 'c' }] }]
const draft = { aboutYou: section, relationship: section, citations: [{ id: 'c', messageIds: ['1'] }] }
const observations = dimensionKeys.map(dimension => ({
  dimension, direction: dimension === 'JP' ? 'J' : null, text: dimension === 'JP' ? '你提议提前安排时间。' : '这段聊天只讨论了日程。',
  supportingIds: dimension === 'JP' ? ['1'] : [], counterexampleIds: [], alternativeExplanations: [], limitations: [],
}))
function parse(judgments?: unknown, fields = {}) {
  const response = { text: JSON.stringify({ ...draft, judgments, ...fields }), usage: {}, checkpoint: 'done' }
  return parseReport(response, '8', revisions, new Set(revisions.keys()), new Set(['1']), null)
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
  expect(() => parse(observations, { aboutYou: uncited, relationship: uncited, citations: [] }))
    .toThrowError(expect.objectContaining({ code: 'INVALID_INSIGHT_OUTPUT' }))
})

test('有具体风险的报告保留首段事实及其原文引用，普通报告省略标记', () => {
  const risk = [{ content: [{ text: '你说「' }, { text: '我有伤害自己的念头', citationId: 'c' }, { text: '」，明确表达了当时的自伤想法。' }] }]
  const marked = parse(dimensionKeys.map(dimension => ({ dimension, direction: null, text: '这次交谈无法判断这项倾向。' })), {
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
  const legacy = parse(observations, { limitations: ['记录只涵盖这次改期。'] })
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
  const legacy = parse(observations)
  expect(legacy.judgments?.every(row => row.confidence === undefined)).toBe(true)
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
  expect(() => parse([{ ...observations[0], text: '  ' }, ...observations.slice(1)])).toThrow()
  for (const supportingIds of [[], ['2'], ['3']]) {
    expect(() => parse([...observations.slice(0, 3), { ...observations[3], supportingIds }])).toThrow()
  }
  expect(() => validateAiResult('getReport', { ...report, judgments: undefined })).not.toThrow()
  expect(() => validateAiResult('getReport', { ...report, judgments: [] })).not.toThrow()
})

test('Pi 新报告省略空的附加列表仍能保存，明确方向继续要求本人依据', () => {
  const compact = observations.map(({ dimension, direction, text }) => ({ dimension, direction, text }))
  expect(() => parse(compact)).toThrow()
  const report = parse([...compact.slice(0, 3), { ...compact[3], supportingIds: ['1'] }])
  expect(report.judgments).toEqual(parse(observations).judgments)
  expect(() => validateAiResult('getReport', report)).not.toThrow()
})

test('同一来源可在分析中引用多个片段，每个短句只登记一次', () => {
  const first = { messageId: '1', text: '一起约' }
  const quoted = (excerpts: typeof first[]) => parse([...observations.slice(0, 3), { ...observations[3], excerpts }])
  expect(() => quoted([first, first])).toThrow()
  expect(() => quoted([{ ...first, messageId: '2' }])).toThrow()
  expect(quoted([first, { ...first, text: '周三' }]).judgments?.at(-1)?.supportingSources[0]).toMatchObject({ excerpts: ['一起约', '周三'] })
})
