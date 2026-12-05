import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { expect, onTestFinished, test, vi } from 'vitest'
import { defaultProcessing } from '../../src/shared/settings-contract'
import { BoundaryError } from '../../src/shared/desktop-validation'
import { attachFailure, createProcessEmitter } from '../../src/shared/log-emitter'
import { ProviderObservation } from '../../electron/agent/request-diagnostics'
import type { LogEvent } from '../../src/shared/log-emitter'
import type { LogInputRecord, LogRecord } from '../../src/shared/logging-contract'
import { presentJournalFailure } from '../../electron/main/insight-diagnostics'
import type { InsightEvidenceCard, InsightEvidenceCardRecord } from '../../electron/data/ai/insight-evidence-card'
import { assembleMethodologyPrompt, createMethodologySnapshot, methodologyFingerprint } from '../../electron/data/ai/methodology'
import { legacySegmentInstructions } from '../../electron/data/ai/segment-instructions'
import { createAiRepository } from '../../electron/data/ai/repository'
import { openStore } from '../../electron/data/db/open'
import { aiOperation } from '../../electron/main/ai-operation-diagnostics'
import { generateSegmentedInsight, methodologySegmentBudget, type SegmentedInsightCheckpoint } from '../../electron/main/segmented-insight-generation'
import { insightWorkload } from '../../electron/main/pi-insight-capacity'
import { planInsightSegments } from '../../electron/main/insight-segmentation'
import { createInsightTraceWriter } from '../../electron/main/insight-trace'
import { createAiService } from '../../electron/main/ai-service'
import { createLogJournal } from '../../electron/main/logging/journal'
import { createJournalOperations, operationContext } from '../../electron/main/logging/operations'
import type { InsightRuntimeCallbacks } from '../../electron/agent/protocol'
import { legacySampleJudgments, sampleJudgments } from '../desktop/fixtures/pi-insight-model.mjs'
import { temporaryStore } from './helpers'
import legacySnapshots from './fixtures/personalysis-0.2.0.json'

const originals = ['这周我来约。', '周三可以。', '先看时间，再定。', '再不答应，我就把私聊发出去。', '这次交给你来约。', '那我来联系。']
const preference = '分清每次是谁联系。'
const sections = ['第一次约时间', '再议时间', '转交安排']

function evidence(index: number): InsightEvidenceCard {
  const first = String(index * 2 + 1), second = String(index * 2 + 2)
  return {
    period: sections[index],
    events: [{ summary: sections[index], options: '先约或再定', selfChoice: originals[index * 2],
      counterpartResponse: originals[index * 2 + 1], messageIds: [first, second] }],
    selfSignals: [{ dimension: 'JP', directionHint: null, observation: originals[index * 2],
      supportingIds: [first], counterexampleIds: [], excerpts: [{ messageId: first, text: originals[index * 2] }] }],
    riskSignals: index === 1 ? [{ fact: 'ta 表示会公开私聊。', messageIds: [second] }] : [],
    revisions: index ? [{ targetSegment: 0, kind: index === 1 ? 'added_context' : 'behavior_change',
      priorClaim: '第一次由本人联系。', revisedObservation: originals[index * 2], messageIds: ['1', first] }] : [],
    openThreads: [],
  }
}

function draft(early: boolean) {
  const ids = early ? ['1', '5'] : ['5']
  const cited = ids.map(id => ({ text: id === '1' ? '你先接下邀约的分工。' : '后来你请 ta 联系。', citationId: 'c' + id }))
  return { aboutYou: [{ content: cited }], relationship: [{ content: [{ text: '这次你把联系的事交给了 ta。', citationId: 'c5' }] }],
    citations: ids.map(id => ({ id: 'c' + id, messageIds: [id] })), judgments: sampleJudgments() }
}

async function reply(io: InsightRuntimeCallbacks, requestId: string, body: unknown) {
  const usage = { inputTokens: 60, outputTokens: 10 }
  await io.record({ type: 'requestStart', kind: 'inference', requestId })
  await io.record({ type: 'request', kind: 'inference', requestId, success: true, spans: [], usage, checkpoint: requestId })
  return { text: JSON.stringify(body), usage, checkpoint: requestId }
}

async function setup(messageTexts = originals, { replacementWindow = 16_000, segmentBudget, estimatedTotalTokens }: {
  replacementWindow?: number; segmentBudget?: number; estimatedTotalTokens?: number
} = {}) {
  const temp = temporaryStore()
  let store = openStore(temp.path)
  const connect = () => createAiRepository(store, async operation => operation())
  let db = connect()
  onTestFinished(() => { store.close(); temp.cleanup() })
  store.writer.exec(`INSERT INTO conversations(id,title,kind,created_at_ms) VALUES(1,'排期','direct',0);
    INSERT INTO source_conversations(id,conversation_id,platform,namespace) VALUES(1,1,'example','one');
    INSERT INTO memberships(id,conversation_id,source_conversation_id,source_key,display_name)
      VALUES(1,1,1,'me','本人'),(2,1,1,'peer','对方');
    INSERT INTO self_confirmations(conversation_id,member_id,status,source) VALUES(1,1,'confirmed','user')`)
  const insert = store.writer.prepare(`INSERT INTO messages(id,conversation_id,member_id,sender_kind,sender_name,kind,text,ordinal,sent_at_ms)
    VALUES(?,1,?,'member',?,'text',?,?,?)`)
  messageTexts.forEach((original, i) => insert.run(i + 1, i % 2 + 1, i % 2 ? '对方' : '本人', original, i, i * 86400000))
  const model = { id: 'first', model: 'local', label: '本机模拟', baseUrl: 'http://localhost/v1', contextWindow: 32000, maxTokens: 1000, enabled: true }
  await db.saveModel(model, 'example')
  await db.saveModel({ ...model, id: 'replacement', contextWindow: replacementWindow }, 'example')
  const prepared = await db.prepareAnalysis({ conversationId: '1', modelId: 'first' })
  const task = await db.confirmAnalysis({ token: prepared.token, requestId: 'segment-test' })
  const taskId = task.id
  const read = async (messageIds: readonly string[]) => db.readInsightSources({ taskId, messageIds })
  const { snapshot } = db.analysisContext(taskId)
  const sources = await read(snapshot.sources.map(ref => ref.messageId))
  const segments = segmentBudget !== undefined ? planInsightSegments(sources, snapshot.timezone, segmentBudget, estimatedTotalTokens) : sections.map((_, index) => ({
    ...planInsightSegments(sources.slice(index * 2, index * 2 + 2), snapshot.timezone, 24000)[0],
    index, startIndex: index * 2, endIndex: index * 2 + 1,
  }))
  const operation = aiOperation(undefined, 'insight', 'generate')
  const events = vi.spyOn(operation, 'event')
  const records: LogEvent[] = []
  const writeTrace = createInsightTraceWriter(dirname(temp.path))
  const trace = async () => JSON.parse(await readFile(join(dirname(temp.path), 'ai-runtime', 'insight-traces', 'task-' + taskId + '.json'), 'utf8'))
  const commits: { coverage: number; card: InsightEvidenceCardRecord; receiptId?: string }[] = []
  const options = (): Omit<Parameters<typeof generateSegmentedInsight>[0], 'run'> => {
    const context = db.analysisContext(taskId)
    return { ...context, methodology: context.methodology!, editablePrompt: preference, thinkingLevel: undefined,
      checkpoint: context.checkpoint ? JSON.parse(context.checkpoint) : null, signal: new AbortController().signal, operation,
      processing: defaultProcessing, snapshot, conversationId: '1', read, segments, trace: writeTrace, log: row => records.push(row),
      readSegment: async ids => { const sources = await read(ids); return { sources, originals: sources } },
      listCards: async () => db.listInsightEvidenceCards(taskId),
      save: async (state, receipt, card) => {
        const saved = await db.saveInsightCheckpoint(taskId, JSON.stringify(state), state.coverage.coveredMessageIds, undefined, receipt, card)
        if (card) commits.push({ coverage: saved.analyzedMessages, card, receiptId: receipt?.requestId })
      },
    }
  }
  return { options, taskId, commits, events, records, trace, db: () => db, store: () => store,
    reopen() { store.close(); store = openStore(temp.path); db = connect() } }
}

test('逐段提交卡片、覆盖与回执，统一成稿可回查原话并补足早期依据', async () => {
  const f = await setup()
  const options = f.options()
  const cards = [0, 1, 2].map(evidence)
  cards[0].events[0].excerpts = [{ messageId: '1', text: originals[0] }]
  cards[0].selfSignals[0].directionHint = 'J'
  cards[0].selfSignals[0].confidenceHint = 'mild'
  const requests: number[] = []
  const prompts: string[] = []
  let drafts = 0
  const report = await generateSegmentedInsight({ ...options, run: async (input, io) => {
    if (input.insightSession?.mode === 'segment') {
      const [prefix, body] = input.prompt.split('\n---\n')
      const [title, format, ...lines] = prefix.split('\n')
      expect([title, format]).toEqual(['阶段证据卡', 'priorEvidenceCards (JSONL):'])
      const index = Number(body.match(/^segmentIndex: (\d+)\ntranscript:\n/)![1])
      expect(lines).toHaveLength(index)
      expect(lines.map(line => JSON.parse(line))).toEqual(f.commits.map(({ card }) => ({ segmentIndex: card.segmentIndex, ...card.data })))
      requests.push(index)
      prompts.push(input.prompt)
      expect(input.checkpoint).toBeNull()
      expect(input.systemPrompt).toContain(options.methodology.methodology.body)
      expect(input.systemPrompt).toContain(preference)
      expect(input.prompt.split('transcript:\n')[1]).toContain(originals[index * 2])
      const card = structuredClone(cards[index])
      if (index === 1 && requests.filter(n => n === 1).length === 1) card.selfSignals[0].excerpts[0].text = '不存在的原话。'
      if (index === 2 && requests.filter(n => n === 2).length === 1) card.riskSignals.push({ fact: '其他会话', messageIds: ['3000'] })
      return reply(io, 'extract-' + requests.length, card)
    }
    drafts++
    expect(input.systemPrompt).toBe(assembleMethodologyPrompt(options.methodology, preference))
    if (drafts === 1) {
      expect(input.prompt).toContain('按 messageId 局部回查')
      expect(input.prompt).toContain('用 citations[].messageIds 关联对应事件的消息编号')
      expect(input.prompt).not.toContain('events[].excerpts')
      expect(input.prompt).toContain(JSON.stringify(f.commits.map(({ card }) => card)))
      expect(input.prompt).toContain('会话跨度与事件密度')
      expect((await io.read({}, 4000)).page.status).toBe('invalid_request')
      for (const item of [...sections, 'added_context', 'behavior_change', 'ta 表示会公开私聊。']) expect(input.prompt).toContain(item)
    } else {
      expect(input.prompt).toContain(sections[0])
      const earlier = await io.read({ messageId: '1', before: 0, after: 0 }, 1000)
      expect(earlier.page).toMatchObject({ status: 'ok', nextCursor: null, transcript: expect.stringContaining(originals[0]) })
    }
    const output = draft(drafts === 2)
    return reply(io, 'draft-' + drafts, drafts === 1
      ? { ...output, relationship: [...output.relationship, { content: [{ text: '本段还缺引用。' }] }] } : output)
  } })
  expect(requests).toEqual([0, 1, 1, 2, 2])
  const [zero, one, oneRetry, two, twoRetry] = prompts
  for (const [previous, next] of [[zero, one], [one, two]]) {
    const sharedPrefix = Buffer.from(previous.slice(0, previous.indexOf('\n---\n') + 1))
    expect(Buffer.from(next).subarray(0, sharedPrefix.length)).toEqual(sharedPrefix)
  }
  for (const [original, retry] of [[one, oneRetry], [two, twoRetry]]) {
    expect(retry.startsWith(original + '\n\n[修正要求]\n请修正')).toBe(true)
  }
  expect(drafts).toBe(2)
  expect(f.records.filter(row => row.event === 'insight.segment.committed')).toHaveLength(3)
  expect(f.records.filter(row => row.data?.site === 'initialTimeCoverage' || row.data?.site === 'finalTimeCoverage'))
    .toMatchObject([{ data: { site: 'initialTimeCoverage', action: 'correct', timeCorrection: true, paragraphCitationCorrection: true } },
      { data: { site: 'finalTimeCoverage', action: 'accept', timeCorrection: false, paragraphCitationCorrection: false } }])
  expect(JSON.stringify(f.records)).not.toContain(originals[0])
  expect(f.commits.map(c => [c.coverage, c.card.segmentIndex, c.receiptId])).toEqual([[2, 0, 'extract-1'], [4, 1, 'extract-3'], [6, 2, 'extract-5']])
  expect(f.db().listInsightEvidenceCards(f.taskId).map(c => c.data)).toEqual(cards)
  expect(await f.db().completeAnalysis(f.taskId, report)).toMatchObject({ state: 'completed', analyzedMessages: 6,
    usage: { inputTokens: 420, outputTokens: 70 } })
  expect(await f.trace()).toMatchObject({ pipeline: 'segmented-insight-v1', totalMessages: 6,
    evidenceCards: cards.map((data, segmentIndex) => ({ segmentIndex, data })),
    timeCoverage: { initial: { segmentCitationCounts: [0, 0, 1] }, correctionTriggered: true,
      final: { segmentCitationCounts: [1, 0, 1] } } })
})

test.each(['0.2.0', '4', '5', '6', '7', '8'])('分段断点 %s 首段提交后重开资料库并换模型，复用旧卡、提取指令和授权阅读工具', async version => {
  const f = await setup()
  if (version === '0.2.0') {
    const { schemaVersion, methodology, insight } = legacySnapshots
    f.store().writer.prepare('UPDATE ai_analysis_tasks SET methodology_snapshot=? WHERE id=?')
      .run(JSON.stringify({ schemaVersion, methodology, ...insight }), f.taskId)
  } else if (version !== '8') {
    const frozen = f.options().methodology
    const { mode, instructions } = frozen.hostAdapter
    frozen.hostAdapter = { mode, instructions, version,
      ...(['6', '7'].includes(version) && { segmentInstructions: legacySegmentInstructions['6'] }) }
    frozen.fingerprint = methodologyFingerprint(frozen)
    f.store().writer.prepare('UPDATE ai_analysis_tasks SET methodology_snapshot=? WHERE id=?').run(JSON.stringify(frozen), f.taskId)
  }
  const controller = new AbortController()
  const first = f.options()
  let extractionPrompt = ''
  await expect(generateSegmentedInsight({ ...first, signal: controller.signal,
    save: async (state, receipt, card) => {
      await first.save(state, receipt, card)
      if (card) controller.abort()
    },
    run: async (input, io) => {
      extractionPrompt = input.systemPrompt
      expect(input.prompt).toContain('segmentIndex: 0\n')
      return reply(io, 'first-request', evidence(0))
    },
  })).rejects.toHaveProperty('name', 'AbortError')
  expect(await f.trace()).toMatchObject({ evidenceCards: [{ segmentIndex: 0 }] })
  await f.db().saveAnalysis(f.taskId, { state: 'stopped' })
  f.reopen()
  await f.db().resumeAnalysis(f.taskId, { modelId: 'replacement', version: 1 })
  const resumed = f.options()
  expect(resumed.checkpoint).toMatchObject({ version: 'segmented-insight-v1', requests: 1, coverage: { coveredMessageIds: ['1', '2'] } })
  const seen: number[] = []
  const report = await generateSegmentedInsight({ ...resumed, run: async (input, io) => {
    expect(input.model.id).toBe('replacement')
    if (input.insightSession?.mode !== 'segment') {
      const paged = version === '4' || version === '0.2.0'
      expect(input.insightSession?.mode).toBe(paged ? 'legacy-synthesis' : 'synthesis')
      expect((await io.read({}, 4000)).page.status).toBe(paged ? 'ok' : 'invalid_request')
      expect((await io.read({ messageId: '999' }, 4000)).page.status).toBe('out_of_scope')
      const report = draft(true)
      return reply(io, 'resumed-report', version === '8' ? report : { ...report, judgments: legacySampleJudgments() })
    }
    expect(input.systemPrompt).toBe(extractionPrompt)
    const index = Number(input.prompt.match(/segmentIndex: (\d+)/)![1])
    seen.push(index)
    expect(input.prompt).toContain(sections[0])
    return reply(io, 'resumed-' + index, evidence(index))
  } })
  expect(seen).toEqual([1, 2])
  expect(await f.db().completeAnalysis(f.taskId, report)).toMatchObject({ usage: { inputTokens: 240, outputTokens: 40 } })
  expect(f.store().reader.prepare('SELECT model_id,count(*) AS n FROM ai_request_usage GROUP BY model_id ORDER BY model_id').all())
    .toEqual([{ model_id: 'first', n: 1n }, { model_id: 'replacement', n: 3n }])
})

test.each(['{"period":', JSON.stringify(evidence(1))])('输出达到上限保留上段覆盖和本次费用，跳过同额度纠正 %#', async text => {
  const f = await setup()
  let calls = 0
  await expect(generateSegmentedInsight({ ...f.options(), run: async (_, io) => {
    calls++
    const result = await reply(io, 'length-' + calls, evidence(calls - 1))
    if (calls === 1) return result
    return { ...result, text, stopReason: 'length' as const }
  } })).rejects.toHaveProperty('code', 'MODEL_OUTPUT_LIMIT')
  expect(calls).toBe(2)
  expect(f.db().listInsightEvidenceCards(f.taskId).map(card => card.segmentIndex)).toEqual([0])
  expect(f.db().getAnalysis(f.taskId)).toMatchObject({ analyzedMessages: 2, usage: { inputTokens: 120, outputTokens: 20 } })
})

test('超窗原文逐片提取，暂停后换小模型从原偏移继续，尾片才计整条覆盖', async () => {
  const long = '甲😀乙\\'.repeat(16_000)
  const texts = [...originals]
  texts[2] = long
  const f = await setup(texts, { replacementWindow: 12_000, segmentBudget: 200 })
  let calls = 0, nextOffset = 0
  const starts: number[] = []
  const run: Parameters<typeof generateSegmentedInsight>[0]['run'] = async (input, io) => {
    const request = 'fragment-' + ++calls
    if (input.insightSession?.mode !== 'segment') return reply(io, request, draft(true))
    const match = /\[片段 (\d+)-(\d+)\/(\d+)\]: ([^\n]+)$/.exec(input.prompt)
    const data: InsightEvidenceCard = { period: '本次排期', events: [], selfSignals: [], riskSignals: [], revisions: [], openThreads: [] }
    if (match) {
      const [, from, to, length, content] = match
      expect(Number(from)).toBe(nextOffset)
      expect(Number(length)).toBe(long.length)
      expect(content).toBe(long.slice(Number(from), Number(to)))
      expect(content.isWellFormed()).toBe(true)
      expect(Buffer.byteLength(JSON.stringify(input.prompt)) / 2.5).toBeLessThan(input.model.maxInputTokens!)
      starts.push(Number(from))
      nextOffset = Number(to)
      data.events.push({ summary: '片段 ' + from, options: '', selfChoice: '', counterpartResponse: '', messageIds: ['3'] })
    }
    return reply(io, request, data)
  }
  const first = f.options()
  const controller = new AbortController()
  await expect(generateSegmentedInsight({ ...first, signal: controller.signal, run, save: async (state, receipt, card) => {
    await first.save(state, receipt, card)
    if (state.fragment) controller.abort()
  } })).rejects.toHaveProperty('name', 'AbortError')
  expect(starts).toEqual([0])
  expect(f.db().getAnalysis(f.taskId)).toMatchObject({ analyzedMessages: 2 })
  expect(f.db().listInsightEvidenceCards(f.taskId)).toHaveLength(1)
  await f.db().saveAnalysis(f.taskId, { state: 'stopped' })
  f.reopen()
  await f.db().resumeAnalysis(f.taskId, { modelId: 'replacement', version: 1 })
  const resumed = f.options()
  const checkpoint = resumed.checkpoint!, fragment = checkpoint.fragment!
  expect(fragment).toMatchObject({ offset: nextOffset, length: long.length, messageId: '3' })
  for (const corrupt of [{ ...fragment, length: long.length + 1 }, { ...fragment, offset: long.indexOf('😀') + 1 },
    { ...fragment, data: { ...fragment.data, openThreads: [{ text: '未知消息', messageIds: ['999'] }] } }]) {
    const unexpected = vi.fn()
    await expect(generateSegmentedInsight({ ...resumed, checkpoint: { ...checkpoint, fragment: corrupt }, save: async () => {}, run: unexpected }))
      .rejects.toHaveProperty('code', 'INVALID_INSIGHT_CHECKPOINT')
    expect(unexpected).not.toHaveBeenCalled()
  }
  const report = await generateSegmentedInsight({ ...resumed, run })
  expect(f.records.filter(row => row.event === 'insight.fragment.failed')).toHaveLength(3)
  expect(f.records.find(row => row.event === 'insight.segment.committed' && row.data?.length === long.length)?.data)
    .toMatchObject({ fromOffset: fragment.offset, nextOffset: long.length, fragmentCount: starts.length - 1 })
  expect(nextOffset).toBe(long.length)
  expect(starts.length).toBeGreaterThan(2)
  const saved = f.db().listInsightEvidenceCards(f.taskId).find(item => item.startMessageId === '3')!
  expect(saved.endMessageId).toBe('3')
  expect(saved.data.events.map(event => event.summary)).toEqual(starts.map(offset => '片段 ' + offset))
  expect(await f.db().completeAnalysis(f.taskId, report)).toMatchObject({ analyzedMessages: 6, usage: { inputTokens: calls * 60 } })
})

test('续跑时保留旧卡和分片进度，只移除在原文中找不到的脱敏摘录', async () => {
  const address = 'sample@example.invalid'
  const text = '邮件发给 ' + address + '。明天见。'
  const f = await setup([text, text + '周'.repeat(32_000)], { segmentBudget: 1 })
  const first = f.options()
  const readSegment = async (ids: readonly string[]) => {
    const originals = await first.read(ids)
    return { originals, sources: originals.map(source => ({ ...source, text: source.text.replaceAll(address, '[邮箱]') })) }
  }
  const visiblePrefix = text.replace(address, '[邮箱]')
  const legacyCard = (messageId: string): InsightEvidenceCard => ({
    period: '约定见面', selfSignals: [], revisions: [], openThreads: [], riskSignals: [],
    events: [{ summary: '已约时间', options: '', selfChoice: '', counterpartResponse: '', messageIds: [messageId],
      excerpts: ['邮件发给 [邮箱]', '明天见。'].map(text => ({ messageId, text })) }],
  })
  const state: SegmentedInsightCheckpoint = { version: 'segmented-insight-v1', taskId: f.taskId, checkpoint: null,
    coverage: { coveredMessageIds: ['1'], partial: {} }, segments: first.segments, processing: defaultProcessing,
    requests: 2, input: 120, output: 20, stalled: 0,
    fragment: { messageId: '2', length: visiblePrefix.length + 32_000, offset: visiblePrefix.length, data: legacyCard('2') } }
  const { index, startMessageId, endMessageId, startTimeMs, endTimeMs } = first.segments[0]
  await first.save(state, undefined, { segmentIndex: index, startMessageId, endMessageId, startTimeMs, endTimeMs, data: legacyCard('1') })
  const segmentPrompts: string[] = []
  const synthesisLeaves: (string | null)[] = []
  let calls = 0
  const run: Parameters<typeof generateSegmentedInsight>[0]['run'] = async (input, io) => {
    expect(input.prompt).not.toContain('邮件发给 [邮箱]')
    if (input.insightSession?.mode === 'segment') {
      segmentPrompts.push(input.prompt)
      return reply(io, 'restored-' + ++calls, { period: '约定见面', events: [], selfSignals: [] })
    }
    synthesisLeaves.push(input.checkpoint)
    if (!input.checkpoint) {
      for (const id of ['1', '2']) expect(input.prompt).toContain(JSON.stringify([{ messageId: id, text: '明天见。' }]))
    }
    const section = [{ content: [{ text: '双方约定次日见面', citationId: 'c' }] }]
    return reply(io, 'synthesis-' + ++calls, { aboutYou: section, relationship: section,
      citations: [{ id: 'c', messageIds: ['1', '2'] }], judgments: sampleJudgments() })
  }
  await generateSegmentedInsight({ ...f.options(), readSegment, run })
  expect(segmentPrompts[0]).toContain('[片段 ' + visiblePrefix.length + '-')
  expect(f.db().listInsightEvidenceCards(f.taskId)[1].data.events).toMatchObject([{ summary: '已约时间', excerpts: [{ messageId: '2', text: '明天见。' }] }])
  const finished = f.options().checkpoint!
  for (const [leaf, legacyExcerptSegments] of [['旧模型会话', undefined], ['已修正的模型会话', [0]]] as const) {
    const checkpoint = { ...finished, report: undefined, checkpoint: leaf, legacyExcerptSegments: legacyExcerptSegments && [...legacyExcerptSegments] }
    await generateSegmentedInsight({ ...f.options(), checkpoint, readSegment, run })
  }
  expect(synthesisLeaves).toEqual([null, null, '已修正的模型会话'])
  expect(f.records.filter(row => row.event === 'insight.excerpts.restored').map(row => row.data))
    .toContainEqual(expect.objectContaining({ checkedCards: 2, changedCards: 1, removedExcerpts: 1, checkpointReset: true }))
})

test('同段多条反斜杠原文按序列化容量重新拆分后全部送阅', async () => {
  const texts = originals.map(line => line + '\\'.repeat(24_000))
  const f = await setup(texts)
  const seen: string[] = []
  const options = f.options()
  expect(options.segments.map(segment => segment.messageCount)).toEqual([2, 2, 2])
  const report = await generateSegmentedInsight({ ...options, run: async (input, io) => {
    if (input.insightSession?.mode !== 'segment') return reply(io, 'report', draft(true))
    const transcript = input.prompt.split('transcript:\n')[1]
    const ids = [...transcript.matchAll(/^(\d+) /gm)].map(match => match[1])
    expect(ids).toHaveLength(1)
    expect(transcript).toContain(texts[Number(ids[0]) - 1])
    expect(Buffer.byteLength(JSON.stringify(input.prompt)) / 2.5).toBeLessThan(input.model.maxInputTokens!)
    seen.push(...ids)
    return reply(io, 'extract-' + ids[0], { period: '本次排期', events: [], selfSignals: [] })
  } })
  expect(seen).toEqual(['1', '2', '3', '4', '5', '6'])
  const resplits = f.records.filter(row => row.event === 'insight.segment.resplit')
  expect(resplits).toHaveLength(3)
  expect(resplits[0].data).toMatchObject({ oldCount: 3, newCount: 4, measuredTokens: expect.any(Number),
    estimatedTokens: expect.any(Number), occupiedTokens: expect.any(Number), availableTokens: expect.any(Number),
    outputReserve: expect.any(Number), budget: expect.any(Number) })
  expect(await f.db().completeAnalysis(f.taskId, report)).toMatchObject({ analyzedMessages: 6 })
})

test('重复虚构编号只纠正一次，失败回执落盘且没有任何已覆盖原文', async () => {
  const f = await setup()
  let calls = 0
  const options = f.options()
  await expect(generateSegmentedInsight({ ...options, run: async (input, io) => {
    calls++
    if (calls === 2) expect(input.prompt).toContain('请修正')
    const card = evidence(0)
    card.events[0].messageIds = ['9999']
    return reply(io, 'invalid-' + calls, card)
  } })).rejects.toHaveProperty('code', 'INVALID_EVIDENCE')
  expect(calls).toBe(2)
  expect(await options.listCards()).toEqual([])
  expect(f.db().getAnalysis(f.taskId)).toMatchObject({ analyzedMessages: 0, usage: { inputTokens: 120, outputTokens: 20 } })
  const checkpoint: SegmentedInsightCheckpoint = JSON.parse(f.db().analysisContext(f.taskId).checkpoint!)
  expect(checkpoint.coverage.coveredMessageIds).toEqual([])
})

test('新模型放不下原计划时只拆后续时段，保留早期证据编号与完整原话', async () => {
  // 给新版方法和累积旧卡留足空间，使单条能完整送阅、两条需要拆段。
  const texts = originals.map(line => line + 'x'.repeat(4200))
  const f = await setup(texts, { replacementWindow: 11_500 })
  const first = f.options()
  const controller = new AbortController()
  await expect(generateSegmentedInsight({ ...first, signal: controller.signal, run: async (_, io) => reply(io, 'first', evidence(0)),
    save: async (state, receipt, card) => {
      await first.save(state, receipt, card)
      if (card) controller.abort()
    },
  })).rejects.toHaveProperty('name', 'AbortError')
  await f.db().saveAnalysis(f.taskId, { state: 'stopped' })
  await f.db().resumeAnalysis(f.taskId, { modelId: 'replacement', version: 1 })
  const seen: string[] = []
  const report = await generateSegmentedInsight({ ...f.options(), run: async (input, io) => {
    if (input.insightSession?.mode !== 'segment') return reply(io, 'final', draft(true))
    const transcript = input.prompt.split('transcript:\n')[1]
    const id = transcript.match(/^([0-9]+) /m)![1]
    expect(transcript).toContain(texts[Number(id) - 1])
    const index = seen.push(id)
    return reply(io, 'small-' + index, { period: '第' + id + '天', events: [{ summary: originals[Number(id) - 1],
      options: '', selfChoice: '', counterpartResponse: '', messageIds: [id] }], selfSignals: [], openThreads: [], riskSignals: [],
      revisions: [{ targetSegment: 0, kind: 'added_context', priorClaim: sections[0], revisedObservation: originals[Number(id) - 1], messageIds: ['1', id] }] })
  } })
  expect(seen).toEqual(['3', '4', '5', '6'])
  expect(f.db().listInsightEvidenceCards(f.taskId).map(card => [card.segmentIndex, card.startMessageId, card.endMessageId]))
    .toEqual([[0, '1', '2'], [1, '3', '3'], [2, '4', '4'], [3, '5', '5'], [4, '6', '6']])
  expect(await f.db().completeAnalysis(f.taskId, report)).toMatchObject({ analyzedMessages: 6 })
})

test.each([
  { count: 26, initialEstimate: undefined, belowThreshold: false },
  { count: 6, initialEstimate: 325_000, belowThreshold: true },
])('大窗口执行超过 24,000 词元的自适应分段时保留原计划，分段合计低于门槛=$belowThreshold', async ({ count, initialEstimate, belowThreshold }) => {
  const texts = Array.from({ length: count }, (_, i) => originals[i % originals.length] + 'x'.repeat(31_250))
  const f = await setup(texts, { segmentBudget: 36_000, estimatedTotalTokens: initialEstimate })
  const options = f.options()
  const plans = options.segments
  expect(plans).toHaveLength(count / 2)
  expect(plans.reduce((sum, plan) => sum + plan.estimatedTokens, 0) < 288_000).toBe(belowThreshold)
  expect(plans.every(plan => plan.estimatedTokens > 24_000 && plan.estimatedTokens < 36_000)).toBe(true)
  const report = await generateSegmentedInsight({ ...options, model: { ...options.model, contextWindow: 128_000 },
    run: async (input, io) => {
      if (input.insightSession?.mode !== 'segment') return reply(io, 'report', draft(true))
      const index = Number(input.prompt.match(/\nsegmentIndex: (\d+)\n/)![1])
      const transcript = input.prompt.split('\ntranscript:\n')[1]
      const ids = [...transcript.matchAll(/^(\d+) /gm)].map(match => match[1])
      expect(ids).toEqual([plans[index].startMessageId, plans[index].endMessageId])
      return reply(io, 'extract-' + index, { period: '消息 ' + ids.join(' 至 '), events: [], selfSignals: [], riskSignals: [], revisions: [], openThreads: [] })
    },
  })
  expect(f.commits.map(({ card }) => card.endMessageId)).toEqual(plans.map(plan => plan.endMessageId))
  expect(await f.db().completeAnalysis(f.taskId, report)).toMatchObject({ analyzedMessages: texts.length })
})

test('前序卡片占用实际输入空间时优先收紧自适应预算', () => {
  const methodology = createMethodologySnapshot('insight')
  expect(methodologySegmentBudget(128_000, methodology, preference, '', 432_000)).toBe(36_000)
  const header = JSON.stringify({ segmentIndex: 0, period: 'x'.repeat(260_000) })
  const remaining = methodologySegmentBudget(128_000, methodology, preference, header, 432_000)
  expect(remaining).toBeGreaterThan(0)
  expect(remaining).toBeLessThan(24_000)
})

test('固定提示已占满 Pi 的预留空间时仍允许提交放得下的简短证据卡', async () => {
  const f = await setup()
  const options = f.options()
  const controller = new AbortController()
  await expect(generateSegmentedInsight({ ...options, signal: controller.signal,
    model: { ...options.model, contextWindow: 6400, maxInputTokens: 6000, maxTokens: 400 },
    run: (_, io) => reply(io, 'short', { period: '周三', events: [], selfSignals: [] }),
    save: async (state, receipt, card) => {
      await options.save(state, receipt, card)
      if (card) controller.abort()
    },
  })).rejects.toHaveProperty('name', 'AbortError')
  expect(f.commits).toHaveLength(1)
})

test('首段过载按退避重新请求，已存费用与进度分别保留', async () => {
  const f = await setup()
  const options = f.options()
  const controller = new AbortController()
  let calls = 0
  await expect(generateSegmentedInsight({ ...options, signal: controller.signal, run: async (input, io) => {
    expect(input.checkpoint).toBeNull()
    if (++calls === 1) {
      await io.record({ type: 'requestStart', kind: 'inference', requestId: 'overloaded' })
      await io.record({ type: 'request', kind: 'inference', requestId: 'overloaded', success: false,
        failureCode: 'INSIGHT_PROVIDER_OVERLOADED', spans: [], usage: { inputTokens: 4, outputTokens: 0 }, checkpoint: null })
      throw Object.assign(new Error('服务过载'), { code: 'INSIGHT_PROVIDER_OVERLOADED' })
    }
    return reply(io, 'retried', evidence(0))
  }, save: async (state, receipt, card) => {
    await options.save(state, receipt, card)
    if (card) controller.abort()
  } })).rejects.toHaveProperty('name', 'AbortError')
  expect(calls).toBe(2)
  expect(f.db().getAnalysis(f.taskId)).toMatchObject({ analyzedMessages: 2, usage: { inputTokens: 64, outputTokens: 10 } })
  expect(f.events.mock.calls).toContainEqual(['retry', expect.objectContaining({ attempt: 1, code: 'INSIGHT_PROVIDER_OVERLOADED' })])
})

test('达到请求、输入或输出保护上限时均阻止发出下一次分段请求', async () => {
  const f = await setup()
  const options = f.options()
  for (const field of ['requests', 'input', 'output'] as const) {
    const workload = await insightWorkload(options.model, options.snapshot, false)
    const checkpoint: SegmentedInsightCheckpoint = { version: 'segmented-insight-v1', taskId: f.taskId, requests: 0, input: 0, output: 0,
      stalled: 0, checkpoint: null, coverage: { coveredMessageIds: [], partial: {} }, processing: options.processing,
      segments: options.segments, workload, [field]: workload.protection[field] }
    await expect(generateSegmentedInsight({ ...options, checkpoint, run: async (_, io) => {
      await io.record({ type: 'requestStart', kind: 'inference', requestId: field })
      throw Error('请求超出上限')
    } })).rejects.toHaveProperty('code', 'INSIGHT_BUDGET_EXHAUSTED')
  }
  expect(f.store().reader.prepare('SELECT count(*) AS n FROM ai_request_usage').get()).toEqual({ n: 0n })
  expect(f.db().getAnalysis(f.taskId).analyzedMessages).toBe(0)
})

test('保留无效模型输出为主因，并将回执写入失败关联至首次失败', async () => {
  const f = await setup()
  const options = f.options()
  const saveError = Object.assign(new Error('Disk full'), { code: 'ENOSPC' })
  const run = generateSegmentedInsight({ ...options, run: async (_, io) => {
    const result = await reply(io, 'bad-json', {})
    return { ...result, text: '{"private-model-response-unclosed' }
  }, save: async (state, receipt) => {
    if (receipt && !receipt.usage.incomplete) throw saveError
    await options.save(state, receipt)
  } })
  await expect(run).rejects.toMatchObject({ code: 'INVALID_INSIGHT_OUTPUT' })
  const errors = f.records.filter(row => row.lvl === 'ERROR')
  expect(errors).toHaveLength(2)
  expect(errors[0]).toMatchObject({ event: 'insight.segment.failed', failureId: expect.any(String),
    data: { site: 'evidenceCard', rule: 'jsonSyntax', fieldPath: '$', segmentNo: 1, expected: 'valid JSON', observed: 'invalid JSON' } })
  expect(errors[1]).toMatchObject({ event: 'persist.failed', causedBy: errors[0].failureId, err: { code: 'ENOSPC' } })
  expect(errors[1].failureId).not.toBe(errors[0].failureId)
  expect(JSON.stringify(f.records)).not.toContain('private-model-response')
})

test('恢复断点逐项记录违反的约束及预期、实际值', async () => {
  const f = await setup(originals, { segmentBudget: 1 })
  const options = f.options()
  const segments = options.segments
  const first = segments[0]
  expect(first.messageCount).toBe(1)
  const card = { segmentIndex: 0, startMessageId: first.startMessageId, endMessageId: first.endMessageId,
    startTimeMs: first.startTimeMs, endTimeMs: first.endTimeMs, data: evidence(0) }
  const fragment = { messageId: first.startMessageId, offset: 1, length: 2, data: card.data }
  const baseline: SegmentedInsightCheckpoint = { version: 'segmented-insight-v1', taskId: f.taskId, checkpoint: null,
    coverage: { coveredMessageIds: [], partial: {} }, segments, processing: options.processing, requests: 0, input: 0, output: 0, stalled: 0 }
  const cases: [string, Partial<SegmentedInsightCheckpoint>, InsightEvidenceCardRecord[]?][] = [
    ['taskIdMismatch', { taskId: 'other' }], ['segmentsInvalid', { segments: [] }],
    ['cardsExceedSegments', {}, Array(segments.length + 1).fill(card)], ['countersInvalid', { requests: -1 }],
    ['segmentBoundsInvalid', { segments: [{ ...first, startIndex: -1 }, ...segments.slice(1)] }],
    ['cardBoundsMismatch', {}, [{ ...card, segmentIndex: 1 }]],
    ['coveragePrefixLength', {}, [card]], ['coveragePrefixMismatch', { coverage: { coveredMessageIds: ['private-id'], partial: {} } }, [card]],
    ['fragmentSegmentMismatch', { fragment: { ...fragment, messageId: 'private-id' } }],
    ['fragmentOffsetInvalid', { fragment: { ...fragment, offset: 2 } }],
  ]
  const run = vi.fn()
  for (const [rule, override, cards] of cases) {
    await expect(generateSegmentedInsight({ ...options, checkpoint: { ...baseline, ...override }, listCards: async () => cards ?? [], run }))
      .rejects.toHaveProperty('code', 'INVALID_INSIGHT_CHECKPOINT')
    expect(f.records.at(-1)).toMatchObject({ lvl: 'ERROR', event: 'insight.checkpoint.invalid',
      data: { site: 'checkProgress', rule, expected: expect.anything(), observed: expect.anything() } })
  }
  expect(run).not.toHaveBeenCalled()
  expect(JSON.stringify(f.records)).not.toContain('private-id')
})

test('区分固定提示耗尽预算与可用词元放不下一条原文分片', async () => {
  const f = await setup(originals, { segmentBudget: 1 })
  const options = f.options()
  const workload = await insightWorkload(options.model, options.snapshot, false)
  const checkpoint: SegmentedInsightCheckpoint = { version: 'segmented-insight-v1', taskId: f.taskId, modelSessionKey: options.modelSessionKey,
    requests: 0, input: 0, output: 0, stalled: 0, checkpoint: null, coverage: { coveredMessageIds: [], partial: {} },
    processing: options.processing, segments: options.segments, workload }
  workload.capacity.maxInputTokens = 1
  const run = vi.fn()
  await expect(generateSegmentedInsight({ ...options, checkpoint, save: async () => {}, run })).rejects.toHaveProperty('code', 'MODEL_CONTEXT_LIMIT')
  expect(f.records.at(-1)).toMatchObject({ event: 'insight.segment.budget_exhausted', data: { segmentNo: 1, inputLimit: 1, rule: 'positiveBudget' } })
  workload.capacity.maxInputTokens = Number(f.records.at(-1)?.data?.occupiedTokens) + 1
  await expect(generateSegmentedInsight({ ...options, checkpoint, save: async () => {}, run })).rejects.toHaveProperty('code', 'MODEL_CONTEXT_LIMIT')
  expect(f.records.at(-1)).toMatchObject({ event: 'insight.fragment.failed', data: { segmentNo: 1, sourceOrdinal: 1, length: originals[0].length,
    rule: 'noFragmentFits', fromOffset: 0, nextOffset: 0, budget: 1 } })
  expect(run).not.toHaveBeenCalled()
})

test.each([true, false])('成稿历史超出容量时仅重建一次全部证据卡与待办时段纠正，重建后可成稿=%s', async fits => {
  const f = await setup()
  const leaves: (string | null | undefined)[] = []
  const run = generateSegmentedInsight({ ...f.options(), run: async (input, io) => {
    if (input.insightSession?.mode === 'segment') {
      const index = Number(input.prompt.match(/segmentIndex: (\d+)/)![1])
      return reply(io, 'extract-' + index, evidence(index))
    }
    leaves.push(input.checkpoint)
    if (leaves.length === 1) return reply(io, 'late-only', draft(false))
    if (leaves.length === 2) throw new BoundaryError('MODEL_CONTEXT_LIMIT', '成稿会话超出容量。')
    expect(leaves).toHaveLength(3)
    expect(input.checkpoint).toBeNull()
    for (const period of sections) expect(input.prompt).toContain(period)
    expect(input.prompt).toContain('尚无引用的早期时段')
    if (!fits) throw new BoundaryError('MODEL_CONTEXT_LIMIT', '证据卡超出容量。')
    return reply(io, 'complete', draft(true))
  } })
  if (fits) await expect(run).resolves.toMatchObject({ citations: [{ id: 'c1' }, { id: 'c5' }] })
  else await expect(run).rejects.toHaveProperty('code', 'MODEL_CONTEXT_LIMIT')
  expect(leaves).toEqual([null, 'late-only', null])
  const primary = f.records.findIndex(row => row.event === 'insight.runtime.failed')
  const rebuild = f.records.findIndex(row => row.data?.site === 'rebuiltSynthesis')
  expect(primary).toBeGreaterThanOrEqual(0)
  expect(rebuild).toBeGreaterThan(primary)
  expect(f.records[primary]).toMatchObject({ lvl: 'ERROR', err: { code: 'MODEL_CONTEXT_LIMIT' } })
  expect(f.records[rebuild]).toMatchObject({ failureId: f.records[primary].failureId, data: { action: 'rebuild', hadCheckpoint: true,
    rebuiltBefore: false, rebuiltAfter: true, checkpointSaveResult: 'saved', cardsRetained: 3 } })
  expect(f.records.at(-1)?.data?.action).toBe(fits ? 'accept' : 'terminate')
  expect(f.db().getAnalysis(f.taskId).analyzedMessages).toBe(6)
  expect(f.commits).toHaveLength(3)
})

test('真实操作导出包含最初的成稿容量错误、重建决定及最终成功状态', async () => {
  const f = await setup()
  const options = f.options()
  await options.save({ version: 'segmented-insight-v1', taskId: f.taskId, checkpoint: null, processing: defaultProcessing,
    segments: options.segments, coverage: { coveredMessageIds: [], partial: {} }, requests: 0, stalled: 0, input: 0, output: 0 })
  await f.db().saveAnalysis(f.taskId, { state: 'stopped' })
  const files = temporaryStore()
  const journal = createLogJournal({ installDirectory: dirname(files.path), appVersion: 'test', buildId: 'test' })
  let drafts = 0
  const service = createAiService({ storage: (method, args) => Reflect.apply(Reflect.get(f.db(), method), f.db(), args),
    secrets: { encrypt: String, decrypt: String }, diagnostics: createJournalOperations(journal),
    log: (event, secrets) => journal.log({ ...operationContext.getStore(), ...event }, secrets),
    runtime: { run: (input, { insight }) => {
      if (input.insightSession?.mode === 'segment') {
        const index = Number(input.prompt.match(/segmentIndex: (\d+)/)![1])
        return reply(insight!, 'segment-' + index, evidence(index))
      }
      if (++drafts === 2) throw new BoundaryError('MODEL_CONTEXT_LIMIT', '成稿会话超出容量。')
      return reply(insight!, 'draft-' + drafts, draft(drafts === 3))
    } } })
  try {
    const failedNotices: string[] = []
    service.subscribe(event => {
      if (event.kind === 'analysis' && event.snapshot.state === 'failed') failedNotices.push(event.snapshot.error ?? '')
    })
    await service.continueAnalysis(f.taskId)
    await service.idle()
    expect(f.db().getAnalysis(f.taskId)).toMatchObject({ state: 'completed', analyzedMessages: 6 })
    expect(failedNotices).toEqual([])
    const [op] = await journal.listOperations()
    const exported = await readFile(await journal.exportOperation(op.opId), 'utf8')
    const rows: LogRecord[] = exported.trim().split('\n').map(line => JSON.parse(line))
    const failure = rows.find(row => row.event === 'insight.runtime.failed')
    expect(failure).toMatchObject({ opId: op.opId, lvl: 'ERROR', err: { code: 'MODEL_CONTEXT_LIMIT' } })
    const active = await readFile(join(dirname(files.path), 'logs', 'whomi.jsonl'), 'utf8')
    expect(active.trimEnd().split('\n').map(line => JSON.parse(line))).toContainEqual(failure)
    expect(rows.find(row => row.data?.site === 'rebuiltSynthesis')).toMatchObject({ opId: op.opId, failureId: failure?.failureId,
      data: { action: 'rebuild', checkpointSaveResult: 'saved', cardsRetained: 3 } })
    expect(rows.find(row => row.event === 'op.end')).toMatchObject({ opId: op.opId, data: { outcome: 'success', recoveredErrorCount: expect.any(Number) } })
    expect(exported).not.toContain(originals[0])
  } finally {
    await service.close()
    await journal.close()
    files.cleanup()
  }
})

test.each([
  [400, 'Unsupported parameter: reasoning_effort', 'Unsupported parameter: reasoning_effort'],
  [429, '请求过多，请稍后再试。', '请求过多，请稍后再试。'],
  [503, undefined, '模型服务返回 HTTP 503'],
  [200, 'Stream ended without finish_reason', '发生未知错误'],
] as const)('真实数据库保存并重新读取模型失败原因为 %s / %s', async (status, message, expected) => {
  const f = await setup()
  await f.db().saveAnalysis(f.taskId, { state: 'stopped' })
  const signal = new AbortController().signal
  const service = createAiService({ storage: (method, args) => Reflect.apply(Reflect.get(f.db(), method), f.db(), args),
    secrets: { encrypt: String, decrypt: String }, runtime: { run: async () => {
      const observation = new ProviderObservation()
      await observation.fetch(async () => status === 200 || !message ? new Response(null, { status })
        : Response.json({ error: { message, code: 'vendor.error' } }, { status }), 'https://example.invalid')
      const source = observation.failure({ stopReason: 'error', errorMessage: message }, undefined, 'MODEL_REQUEST_FAILED', signal, [])
      throw attachFailure(new BoundaryError('MODEL_REQUEST_FAILED'), source)
    } } })
  await service.continueAnalysis(f.taskId)
  await service.idle()
  expect(await service.getAnalysis(f.taskId)).toMatchObject({ state: 'failed', error: expected })
  f.reopen()
  expect(f.db().getAnalysis(f.taskId)).toMatchObject({ state: 'failed', error: expected })
})

test('证据卡纠正一次仍缺本人发言时，数据库与通知保留具体段号和规则', async () => {
  const f = await setup(), options = f.options()
  await options.save({ version: 'segmented-insight-v1', taskId: f.taskId, checkpoint: null, processing: defaultProcessing,
    segments: options.segments, coverage: { coveredMessageIds: [], partial: {} }, requests: 0, stalled: 0, input: 0, output: 0 })
  await f.db().saveAnalysis(f.taskId, { state: 'stopped' })
  let attempts = 0
  const notices: string[] = []
  const logs: LogInputRecord[] = []
  const service = createAiService({ storage: (method, args) => Reflect.apply(Reflect.get(f.db(), method), f.db(), args),
    changed: event => { if (event.kind === 'analysis' && event.snapshot.error) notices.push(event.snapshot.error) },
    log: createProcessEmitter({ bootId: 'boot', proc: 'main', procInst: 'main', pid: 1 }, record => logs.push(record)),
    secrets: { encrypt: String, decrypt: String }, runtime: { run: async (_, { insight }) => {
      if (++attempts === 1) return reply(insight!, 'first', evidence(0))
      const card = evidence(1)
      card.selfSignals[0].supportingIds = ['4']
      return reply(insight!, 'invalid-' + attempts, card)
    } } })
  await service.continueAnalysis(f.taskId)
  await service.idle()
  expect(attempts).toBe(3)
  const error = '第 2 段的证据卡已修正一次，仍有一项判断缺少本人的发言依据。'
  const failures = logs.filter(row => row.event === 'insight.segment.failed' || row.event === 'insight.failed')
  expect(failures.map(row => row.event)).toEqual(['insight.segment.failed', 'insight.segment.failed', 'insight.failed'])
  expect(presentJournalFailure(failures[0])).toBe('第 2 段的证据卡有一项判断缺少本人的发言依据。')
  for (const row of failures.slice(1)) {
    expect(row).toMatchObject({ failureId: failures[1].failureId, data: { corrected: true, segmentNo: 2 } })
    expect(presentJournalFailure(row)).toBe(error)
  }
  expect(notices).toEqual([error])
  f.reopen()
  expect(f.db().getAnalysis(f.taskId)).toMatchObject({ state: 'failed', error })
})

test.each(['retry', 'delete'])('最终写入恢复后 %s 会清除 SQLite 任务的临时失败状态', async action => {
  const f = await setup(), options = f.options()
  await options.save({ version: 'segmented-insight-v1', taskId: f.taskId, checkpoint: null, processing: defaultProcessing,
    segments: options.segments, coverage: { coveredMessageIds: [], partial: {} }, requests: 0, stalled: 0, input: 0, output: 0 })
  await f.db().saveAnalysis(f.taskId, { state: 'stopped' })
  let diskFull = true
  const started = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>()
  const failures: string[] = []
  const service = createAiService({
    storage: (method, args) => {
      if (diskFull && method === 'saveAnalysis' && (args[1] as { state?: string }).state === 'failed') {
        throw Object.assign(new Error('Disk full'), { code: 'SQLITE_FULL' })
      }
      return Reflect.apply(Reflect.get(f.db(), method), f.db(), args)
    }, secrets: { encrypt: String, decrypt: String },
    changed: event => { if (event.kind === 'analysis' && event.snapshot.state === 'failed') failures.push(event.snapshot.error!) },
    runtime: { run: async (input, { insight }) => {
      if (diskFull) throw new TypeError('Missing internal field')
      started.resolve()
      await finish.promise
      if (input.insightSession?.mode === 'segment') {
        const index = Number(input.prompt.match(/segmentIndex: (\d+)/)![1])
        return reply(insight!, 'segment-' + index, evidence(index))
      }
      return reply(insight!, 'draft', draft(true))
    } },
  })
  try {
    await service.continueAnalysis(f.taskId)
    await service.idle()
    expect(f.db().getAnalysis(f.taskId).state).toBe('running')
    expect((await service.getAnalysis(f.taskId)).state).toBe('failed')
    expect(failures).toEqual(['发生未知错误'])
    diskFull = false
    if (action === 'delete') {
      await service.deleteAnalysis(f.taskId)
      await expect(service.getAnalysis(f.taskId)).rejects.toMatchObject({ code: 'INVALID_TASK' })
      expect(await service.listAnalyses('1')).toEqual([])
    } else {
      expect((await service.continueAnalysis(f.taskId)).state).toBe('queued')
      await started.promise
      expect((await service.getAnalysis(f.taskId)).state).toBe('running')
      expect((await service.listAnalyses('1'))[0].state).toBe('running')
      finish.resolve()
      await service.idle()
      expect((await service.getAnalysis(f.taskId)).state).toBe('completed')
      expect(failures).toEqual(['发生未知错误'])
    }
  } finally { finish.resolve(); await service.close() }
})
