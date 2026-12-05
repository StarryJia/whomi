import { expect, test } from 'vitest'
import type { InsightEvidenceCard } from '../../electron/data/ai/insight-evidence-card'
import { parseInsightEvidenceCard } from '../../electron/main/insight-evidence-card'
import { createMessageProcessor } from '../../electron/main/message-processing'
import { defaultProcessing } from '../../src/shared/settings-contract'

const messages = [
  { id: '11', isSelf: true, text: '这次我来订位。', senderName: '我', sentAtMs: null, revision: 'a', replyToMessageId: null },
  { id: '12', isSelf: false, text: '我把时间发你。', senderName: 'ta', sentAtMs: null, revision: 'b', replyToMessageId: null },
]
const card: InsightEvidenceCard = {
  period: '第二段', events: [{ summary: '确认订位', options: '', selfChoice: '本人订位', counterpartResponse: '对方发时间', messageIds: ['11', '12'] }],
  selfSignals: [{ dimension: 'JP', observation: '本人先确定分工', directionHint: 'J', supportingIds: ['11'], counterexampleIds: ['12'],
    excerpts: [{ messageId: '11', text: '我来订位' }, { messageId: '12', text: '时间发你' }] }],
  riskSignals: [], revisions: [{ targetSegment: 0, kind: 'behavior_change', priorClaim: '此前请对方订位',
    revisedObservation: '本次由本人订位', messageIds: ['1', '11'] }], openThreads: [],
}
const parse = (data: unknown) => parseInsightEvidenceCard(JSON.stringify(data), 1, messages, new Set(['1']))
const eventQuote = { messageId: '11', text: '我来订位' }

test('逐字事件引文可跨事件复用，方向线索保留明确或温和的把握度', () => {
  const event = { ...card.events[0], excerpts: [eventQuote, { messageId: '12', text: '时间发你' }] }
  const signals = [
    { ...card.selfSignals[0], confidenceHint: 'clear' }, { ...card.selfSignals[0], confidenceHint: 'mild' },
    { ...card.selfSignals[0], directionHint: null, confidenceHint: null },
  ]
  expect(parse({ ...card, events: [event, event], selfSignals: signals })).toMatchObject({ events: [event, event], selfSignals: signals })
})

test('事件引文在内容处理前、后均须与来源逐字一致', () => {
  const withQuote = (text: string) => ({ ...card, events: [{ ...card.events[0], excerpts: [{ ...eventQuote, text }] }] })
  const parsePrepared = (input: string, output: string) => parseInsightEvidenceCard(JSON.stringify(withQuote(input)), 1,
    messages, new Set(['1']), () => withQuote(output))
  for (const [input, output] of [['这次订位', '我来订位'], ['我来订位', '这次订位']]) {
    expect(() => parsePrepared(input, output)).toThrowError(expect.objectContaining({ code: 'INVALID_EVIDENCE' }))
  }
})

test('证据卡保留逐字引文和有来源的跨期修正，空的可选列表可省略', () => {
  expect(parse(card)).toEqual(card)
  expect(parse({ ...card, riskSignals: undefined, openThreads: undefined, revisions: undefined })).toEqual({ ...card, revisions: [] })
  expect(parse({ ...card, revisions: [{ ...card.revisions[0], kind: 'added_context', messageIds: ['11'] }] }).revisions[0].kind).toBe('added_context')
  const unknown = { ...card.selfSignals[0], directionHint: null, supportingIds: [], counterexampleIds: [], excerpts: [] }
  expect(parse({ ...card, selfSignals: [unknown] }).selfSignals).toEqual([unknown])
  const { excerpts, ...scene } = card.selfSignals[0]
  expect(parse({ ...card, selfSignals: [scene] }).selfSignals).toEqual([{ ...scene, excerpts: [] }])
})

test('无信号时段可交空卡，旧卡的占位说明、摘录和未决问题仍原样保留', () => {
  const empty = { period: '第二段', events: [], selfSignals: [], riskSignals: [], revisions: [], openThreads: [] }
  expect(parse(empty)).toEqual(empty)
  const legacy = { ...card, events: [{ ...card.events[0], options: '记录未说明' }],
    selfSignals: [{ ...card.selfSignals[0], excerpts: [...card.selfSignals[0].excerpts, { messageId: '11', text: '这次' }] }],
    openThreads: ['分工', '时间', '地点', '后续安排'].map(text => ({ text, messageIds: ['11'] })) }
  expect(parse(legacy)).toEqual(legacy)
})

test.each([
  ['事件引用旧段', { events: [{ ...card.events[0], messageIds: ['1'] }] }],
  ['事件引文属于其他消息', { events: [{ ...card.events[0], messageIds: ['12'], excerpts: [eventQuote] }] }],
  ['同一事件重复引用同一消息的相同原话', { events: [{ ...card.events[0], excerpts: [eventQuote, eventQuote] }] }],
  ['观察引用范围外原话', { selfSignals: [{ ...card.selfSignals[0], counterexampleIds: ['22'] }] }],
  ['风险事实没有引用', { riskSignals: [{ fact: '威胁', messageIds: [] }] }],
  ['待核实问题引用旧段', { openThreads: [{ text: '待核实', messageIds: ['1'] }] }],
  ['修正引用未来消息', { revisions: [{ ...card.revisions[0], messageIds: ['13'] }] }],
  ['修正只引用旧段', { revisions: [{ ...card.revisions[0], messageIds: ['1'] }] }],
  ['明确方向没有本人支持', { selfSignals: [{ ...card.selfSignals[0], supportingIds: [], counterexampleIds: [], excerpts: [] }] }],
  ['修正指向本段', { revisions: [{ ...card.revisions[0], targetSegment: 1 }] }],
  ['本人观察只有对方的依据', { selfSignals: [{ ...card.selfSignals[0], supportingIds: ['12'], counterexampleIds: [], excerpts: [] }] }],
  ['依据反例重叠', { selfSignals: [{ ...card.selfSignals[0], supportingIds: ['11', '12'] }] }],
  ['摘录编号没有列入本项依据或反例', { selfSignals: [{ ...card.selfSignals[0], counterexampleIds: [] }] }],
  ['引文省略中间文字', { selfSignals: [{ ...card.selfSignals[0], excerpts: [{ messageId: '11', text: '这次订位' }] }] }],
])('%s 会退回证据卡', (_, changes) => {
  expect(() => parse({ ...card, ...changes })).toThrowError(expect.objectContaining({ code: 'INVALID_EVIDENCE' }))
})

test.each([
  { advice: '建议' }, { events: null }, { selfSignals: [{ ...card.selfSignals[0], directionHint: 'I' }] },
  { events: [{ ...card.events[0], excerpts: [{ ...eventQuote, text: ' ' }] }] },
  { selfSignals: [{ ...card.selfSignals[0], confidenceHint: 'other' }] },
  { selfSignals: [{ ...card.selfSignals[0], excerpts: null }] },
  { selfSignals: [{ ...card.selfSignals[0], directionHint: null, confidenceHint: 'mild' }] },
  { revisions: [{ ...card.revisions[0], kind: 'guess' }] }, { riskSignals: null }, { openThreads: [{}] },
])('退回含无效字段或格式错误的证据卡 %#', changes => {
  expect(() => parse({ ...card, ...changes })).toThrowError(expect.objectContaining({ code: 'INVALID_INSIGHT_OUTPUT' }))
})

test('模型自行添加的隐私字段也按当前设置处理，保留消息编号', () => {
  const processor = createMessageProcessor({ ...defaultProcessing, redact: true, rules: ['email'] }, [])
  const withAddress = { ...card, events: [{ ...card.events[0], summary: '确认地址 sample@example.invalid' }] }
  const parsed = parseInsightEvidenceCard(JSON.stringify(withAddress), 1, messages, new Set(['1']), processor.data)
  expect(parsed.events).toEqual([{ ...card.events[0], summary: '确认地址 [邮箱]' }])
})
