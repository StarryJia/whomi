import { createHash } from 'node:crypto'
import { afterEach, expect, test, vi } from 'vitest'
import { createAiRepository } from '../../electron/data/ai/repository'
import { createMethodologySnapshot, methodologyFingerprint } from '../../electron/data/ai/methodology'
import { restoreStoredInsightReport } from '../../electron/data/ai/stored-insight-report'
import { openStore } from '../../electron/data/db/open'
import { migrateStore } from '../../electron/data/db/migrate'
import { purgeConversation } from '../../electron/data/db/purge'
import { validateAiCall, validateAiResult } from '../../src/shared/ai-validation'
import { judgmentCitation, type InsightReport } from '../../src/shared/conversation-insights'
import { temporaryStore } from './helpers'

const cleanup: (() => void)[] = []
afterEach(() => { for (const operation of cleanup.splice(0).reverse()) operation() })

const october = { kind: 'dates', startDate: '2026-10-01', endDate: '2026-10-31', timezone: 'Asia/Shanghai' } as const
const start = Date.parse('2026-10-01T00:00:00+08:00')
const end = Date.parse('2026-10-31T23:59:59.999+08:00')
const next = Date.parse('2026-11-01T00:00:00+08:00')

async function setup() {
  const temp = temporaryStore(), store = openStore(temp.path)
  cleanup.push(() => { store.close(); temp.cleanup() })
  store.writer.exec(`INSERT INTO conversations(id,title,kind,created_at_ms) VALUES(1,'小林','direct',0),(2,'小周','direct',0);
    INSERT INTO source_conversations(id,conversation_id,platform,namespace) VALUES(1,1,'example','one'),(2,2,'example','two');
    INSERT INTO memberships(id,conversation_id,source_conversation_id,source_key,display_name) VALUES(1,1,1,'me','本人'),(2,1,1,'other','小林'),(3,2,2,'me','本人');
    INSERT INTO self_confirmations(conversation_id,member_id,status,source) VALUES(1,1,'confirmed','user'),(2,3,'confirmed','user');
    INSERT INTO messages(id,conversation_id,member_id,sender_kind,sender_name,kind,text,ordinal,sent_at_ms) VALUES
      (1,1,1,'member','本人','text','我们几点开始？',0,${start}),
      (2,1,2,'member','小林','text','十一月再联系。',1,${next}),
      (3,1,2,'member','小林','text','时间待定。',2,NULL),
      (4,1,2,'member','小林','reply','今天九点。',3,${end}),
      (5,2,3,'member','本人','text','另一会话',0,${start});
    INSERT INTO message_keys VALUES(1,'source','first',1);
    INSERT INTO message_replies(message_id,conversation_id,target_message_id,original_id,id_namespace,state) VALUES(4,1,1,'first','source','resolved')`)
  const repository = createAiRepository(store, async operation => operation())
  await repository.saveModel({ id: 'example', label: '示例服务', model: 'example-model', baseUrl: 'http://127.0.0.1:1234/v1', contextWindow: 4096, maxTokens: 512, enabled: true }, 'encrypted-example')
  const setMethodology = (taskId: string, raw: string | null) =>
    store.writer.prepare('UPDATE ai_analysis_tasks SET methodology_snapshot=? WHERE id=?').run(raw, taskId)
  return { store, repository, temp, setMethodology }
}

test.each([
  {
    label: '仅第一次返回读取零值，写入均为零',
    caches: [{ cacheReadTokens: 0, cacheWriteTokens: 0 }, { cacheWriteTokens: 0 }],
    expected: { cacheReadTokens: 0, cacheReadTokensIncomplete: true, cacheWriteTokens: 0 },
  },
  {
    label: '读取完整，写入只有第一次返回非零值',
    caches: [{ cacheReadTokens: 3, cacheWriteTokens: 5 }, { cacheReadTokens: 4 }],
    expected: { cacheReadTokens: 7, cacheWriteTokens: 5, cacheWriteTokensIncomplete: true },
  },
  {
    label: '每次都返回读取和写入零值',
    caches: [{ cacheReadTokens: 0, cacheWriteTokens: 0 }, { cacheReadTokens: 0, cacheWriteTokens: 0 }],
    expected: { cacheReadTokens: 0, cacheWriteTokens: 0 },
  },
  {
    label: '历史记录未保存缓存用量',
    caches: [{}, {}],
    expected: {},
  },
])('洞察用量区分缓存字段的报告完整性：$label', async ({ caches, expected }) => {
  const { repository } = await setup()
  const preparation = await repository.prepareAnalysis({ conversationId: '1', modelId: 'example' })
  const task = await repository.confirmAnalysis({ token: preparation.token, requestId: 'cache-usage' })
  for (const [index, cache] of caches.entries()) {
    await repository.recordUsage({ ownerKind: 'analysis', ownerId: task.id, requestId: String(index),
      usage: { inputTokens: 50, totalInputTokens: 60, outputTokens: 10, durationMs: 1000, ...cache } })
  }

  const snapshot = repository.getAnalysis(task.id)
  expect(snapshot.usage).toEqual({ inputTokens: 100, totalInputTokens: 120, outputTokens: 20,
    durationMs: 2000, outputTokensPerSecond: 10, ...expected })
  expect(() => validateAiResult('getAnalysis', snapshot)).not.toThrow()
})

test('新旧回执累计已知输入，待返回请求补齐后只计一次', async () => {
  const { repository } = await setup()
  const preparation = await repository.prepareAnalysis({ conversationId: '1', modelId: 'example' })
  const task = await repository.confirmAnalysis({ token: preparation.token, requestId: 'mixed-usage' })
  const owner = { ownerKind: 'analysis' as const, ownerId: task.id }
  await repository.recordUsage({ ...owner, requestId: 'old', usage: { inputTokens: 40, cacheReadTokens: 10 } })
  await repository.recordUsage({ ...owner, requestId: 'new', usage: { totalInputTokens: 100, inputTokens: 75, cacheReadTokens: 25 } })
  await repository.recordUsage({ ...owner, requestId: 'pending', usage: { incomplete: true } })
  expect(repository.getAnalysis(task.id).usage?.totalInputTokens).toBe(150)

  const receipt = { ...owner, requestId: 'pending', usage: { totalInputTokens: 20, inputTokens: 20, outputTokens: 5 } }
  await repository.recordUsage(receipt)
  await repository.recordUsage(receipt)
  expect(repository.getAnalysis(task.id).usage?.totalInputTokens).toBe(170)
})

test('取消准备释放完整快照，重复取消和迟到取消不删除已确认任务', async () => {
  const { repository, store } = await setup()
  const cancelled = await repository.prepareAnalysis({ conversationId: '1', modelId: 'example' })
  expect(store.reader.prepare('SELECT insight_snapshot FROM ai_preparations WHERE token=?').get(cancelled.token)).toMatchObject({ insight_snapshot: expect.any(String) })
  await repository.discardAnalysisPreparation(cancelled.token)
  await repository.discardAnalysisPreparation(cancelled.token)
  expect(store.reader.prepare('SELECT token FROM ai_preparations WHERE token=?').get(cancelled.token)).toBeUndefined()
  await expect(repository.confirmAnalysis({ token: cancelled.token, requestId: 'cancelled' })).rejects.toHaveProperty('code', 'CONFIRMATION_EXPIRED')

  const accepted = await repository.prepareAnalysis({ conversationId: '1', modelId: 'example' })
  const task = await repository.confirmAnalysis({ token: accepted.token, requestId: 'accepted' })
  await repository.discardAnalysisPreparation(accepted.token)
  expect(store.reader.prepare('SELECT insight_snapshot FROM ai_preparations WHERE token=?').get(accepted.token)).toEqual({ insight_snapshot: null })
  expect(repository.analysisContext(task.id).snapshot?.sources).toHaveLength(4)
  await expect(repository.confirmAnalysis({ token: accepted.token, requestId: 'accepted' })).resolves.toMatchObject({ id: task.id })
})

test('再次准备会清理过期快照并保留尚未过期的确认窗口', async () => {
  const { repository, store } = await setup()
  const abandoned = await repository.prepareAnalysis({ conversationId: '1', modelId: 'example' }, 1000)
  const stillOpen = await repository.prepareAnalysis({ conversationId: '1', modelId: 'example' }, abandoned.expiresAt - 1)
  const latest = await repository.prepareAnalysis({ conversationId: '1', modelId: 'example' }, abandoned.expiresAt)
  const tokens = store.reader.prepare('SELECT token FROM ai_preparations ORDER BY expires_at_ms').all()
  expect(tokens).toEqual([{ token: stillOpen.token }, { token: latest.token }])
  await expect(repository.confirmAnalysis({ token: stillOpen.token, requestId: 'still-open' }, abandoned.expiresAt)).resolves.toMatchObject({ totalMessages: 4 })
})

test('恢复时清理旧版遗留的过期准备快照并保留任务来源和有效准备', async () => {
  const { repository, store } = await setup()
  const before = Date.now() - 6 * 60 * 1000
  const abandoned = await repository.prepareAnalysis({ conversationId: '1', modelId: 'example' }, before)
  const accepted = await repository.prepareAnalysis({ conversationId: '1', modelId: 'example' }, before)
  const task = await repository.confirmAnalysis({ token: accepted.token, requestId: 'recover-accepted' }, before)
  // 旧版本遗留的快照可与有效准备同时存在。
  store.writer.prepare('UPDATE ai_preparations SET expires_at_ms=? WHERE token=?').run(Date.now() + 60_000, abandoned.token)
  const stillOpen = await repository.prepareAnalysis({ conversationId: '1', modelId: 'example' })
  store.writer.prepare('UPDATE ai_preparations SET expires_at_ms=? WHERE token=?').run(before, abandoned.token)

  await repository.recover()
  expect(store.reader.prepare('SELECT token FROM ai_preparations WHERE token=?').get(abandoned.token)).toBeUndefined()
  expect(store.reader.prepare('SELECT token FROM ai_preparations WHERE token=?').get(stillOpen.token)).toEqual({ token: stillOpen.token })
  expect(repository.getAnalysis(task.id)).toMatchObject({ state: 'interrupted' })
  expect(repository.analysisContext(task.id).snapshot?.sources).toHaveLength(4)
  await expect(repository.confirmAnalysis({ token: accepted.token, requestId: 'recover-accepted' })).resolves.toMatchObject({ id: task.id })
})

test('日期范围包含上海时区首日零点和最后一日最后一毫秒', async () => {
  const { repository, store } = await setup()
  const input = { conversationId: '1', modelId: 'example', scope: october }
  expect(() => validateAiCall('prepareAnalysis', [input])).not.toThrow()
  const preparation = await repository.prepareAnalysis(input, 1000)
  expect(preparation).toMatchObject({ scope: october, timezone: 'Asia/Shanghai', totalMessages: 2, analyzableMessages: 2 })
  store.writer.exec(`INSERT INTO messages(id,conversation_id,member_id,sender_kind,sender_name,kind,text,ordinal,sent_at_ms)
    VALUES(6,1,2,'member','小林','text','补导的十月记录。',4,${start + 1})`)
  const task = await repository.confirmAnalysis({ token: preparation.token, requestId: 'oct' }, 1001)
  expect(task).toMatchObject({ title: '会话洞察', scope: october, sourceStartTimeMs: start, sourceEndTimeMs: end })
  const snapshot = repository.analysisContext(task.id).snapshot!
  expect(snapshot.sources.map(source => source.messageId)).toEqual(['1', '4'])
  expect(snapshot.sourceTextBytes).toBe(Buffer.byteLength('我们几点开始？今天九点。'))
  expect(repository.readInsightSources({ taskId: task.id, messageIds: ['4', '1'] })).toMatchObject([
    { id: '4', text: '今天九点。', sentAtMs: end, replyToMessageId: '1' },
    { id: '1', text: '我们几点开始？', sentAtMs: start, replyToMessageId: null },
  ])
  for (const messageId of ['2', '3', '5', '6']) {
    expect(() => repository.readInsightSources({ taskId: task.id, messageIds: [messageId] })).toThrow()
  }
})

test('拒绝无效日期、颠倒日期、错误时区和没有消息的日期范围', async () => {
  const { repository } = await setup()
  const base = { conversationId: '1', modelId: 'example' }
  for (const scope of [{ ...october, startDate: '2026-02-30' }, { ...october, startDate: '2026-11-01' }, { ...october, timezone: 'Asia/Nowhere' }]) {
    expect(() => validateAiCall('prepareAnalysis', [{ ...base, scope }])).toThrow()
  }
  await expect(repository.prepareAnalysis({ ...base, scope: { ...october, startDate: '2026-09-01', endDate: '2026-09-02' } })).rejects.toHaveProperty('code', 'EMPTY_INSIGHT_SCOPE')
})

test('范围预览在未确认本人时也能返回实际消息数量', async () => {
  const { repository, store } = await setup()
  store.writer.exec('DELETE FROM self_confirmations WHERE conversation_id=1')
  const input = { conversationId: '1', scope: october }
  expect(() => validateAiCall('previewInsightScope', [input])).not.toThrow()
  expect(repository.previewInsightScope(input)).toEqual({
    scope: october, timezone: 'Asia/Shanghai', totalMessages: 2, analyzableMessages: 2, sourceStartTimeMs: start, sourceEndTimeMs: end,
  })
  expect(repository.previewInsightScope({ ...input, scope: { ...october, startDate: '2026-09-01', endDate: '2026-09-30' } })).toMatchObject({
    totalMessages: 0, analyzableMessages: 0, sourceStartTimeMs: null, sourceEndTimeMs: null,
  })
})

test('省略范围时包含无日期消息，改名仅更新显示名和事件版本', async () => {
  const { repository } = await setup()
  const preparation = await repository.prepareAnalysis({ conversationId: '1', modelId: 'example' })
  const before = await repository.confirmAnalysis({ token: preparation.token, requestId: 'all' })
  expect(before).toMatchObject({ title: '会话洞察', scope: { kind: 'all' }, totalMessages: 4, timezone: preparation.timezone })
  expect(repository.listAnalyses()).toEqual([before])
  expect(() => validateAiResult('listAnalyses', [before])).not.toThrow()
  const renamed = await repository.renameAnalysis({ taskId: before.id, title: ' 那次合作 ' })
  expect(renamed.title).toBe('那次合作')
  expect(renamed.scope).toEqual(before.scope)
  expect(renamed.sourceEndTimeMs).toBe(before.sourceEndTimeMs)
  expect(renamed.eventSequence).toBe(before.eventSequence + 1)
  expect(renamed.id).toBe(before.id)
  expect(() => validateAiCall('renameAnalysis', [{ taskId: before.id, title: '😀'.repeat(80) }])).not.toThrow()
  await expect(repository.renameAnalysis({ taskId: before.id, title: '😀'.repeat(81) })).rejects.toHaveProperty('code', 'INVALID_ARGUMENT')
  expect(() => validateAiCall('renameAnalysis', [{ taskId: before.id, title: '  ' }])).toThrow()
})

test('原文指纹拦截正文、身份、时间、回复及缺失原文', async () => {
  const { repository, store } = await setup()
  const preparation = await repository.prepareAnalysis({ conversationId: '1', modelId: 'example', scope: october })
  const task = await repository.confirmAnalysis({ token: preparation.token, requestId: 'revision' })
  const read = () => repository.readInsightSources({ taskId: task.id, messageIds: ['4'] })
  expect(read()[0].revision).toMatch(/^[a-f0-9]{64}$/)
  const mutations = [
    ["UPDATE messages SET text='其他文字' WHERE id=4", "UPDATE messages SET text='今天九点。' WHERE id=4"],
    ['UPDATE messages SET member_id=1 WHERE id=4', 'UPDATE messages SET member_id=2 WHERE id=4'],
    [`UPDATE messages SET sent_at_ms=${end - 1} WHERE id=4`, `UPDATE messages SET sent_at_ms=${end} WHERE id=4`],
    ["UPDATE message_replies SET target_message_id=NULL,state='unresolved' WHERE message_id=4", "UPDATE message_replies SET target_message_id=1,state='resolved' WHERE message_id=4"],
  ]
  for (const [mutate, restore] of mutations) {
    store.writer.exec(mutate)
    expect(read).toThrow()
    store.writer.exec(restore)
  }
  store.writer.exec('DELETE FROM messages WHERE id=4')
  expect(read).toThrow()
})

test('同名的本人和对方提供独立成员编号以使用正确的匿名化名称', async () => {
  const { repository, store } = await setup()
  store.writer.exec("UPDATE memberships SET display_name='小林' WHERE id=1; UPDATE messages SET sender_name='小林' WHERE id=1")
  const preparation = await repository.prepareAnalysis({ conversationId: '1', modelId: 'example', scope: october })
  const task = await repository.confirmAnalysis({ token: preparation.token, requestId: 'same-name' })
  expect(repository.readInsightSources({ taskId: task.id, messageIds: ['1', '4'] })).toMatchObject([
    { id: '1', memberId: '1', senderName: '小林', isSelf: true },
    { id: '4', memberId: '2', senderName: '小林', isSelf: false },
  ])
})

test('断点及已完整读取的消息一起保存，恢复后延续覆盖率和累计耗时', async () => {
  const { repository, temp, store } = await setup()
  const preparation = await repository.prepareAnalysis({ conversationId: '1', modelId: 'example', scope: october })
  const task = await repository.confirmAnalysis({ token: preparation.token, requestId: 'checkpoint' })
  await expect(repository.saveInsightCheckpoint(task.id, 'out-of-scope', ['1', '2'], 1200)).rejects.toHaveProperty('code', 'INVALID_INSIGHT_SOURCE')
  expect(repository.analysisContext(task.id)).toMatchObject({ checkpoint: null, task: { analyzedMessages: 0 } })
  await repository.saveInsightCheckpoint(task.id, 'partial', ['1'], 1600)
  await repository.saveAnalysis(task.id, { state: 'stopped' })
  store.close()
  const reopened = openStore(temp.path)
  cleanup.push(() => reopened.close())
  const restored = createAiRepository(reopened, async operation => operation())
  expect(restored.analysisContext(task.id)).toMatchObject({ checkpoint: 'partial', task: { state: 'stopped', analyzedMessages: 1, elapsedMs: 1600 } })
  await restored.resumeAnalysis(task.id)
  await expect(restored.saveInsightCheckpoint(task.id, 'regressed', ['4'], 2000)).rejects.toHaveProperty('code', 'INVALID_INSIGHT_CHECKPOINT')
  await restored.saveInsightCheckpoint(task.id, 'complete', ['1', '4'], 2400)
  expect(restored.analysisContext(task.id)).toMatchObject({ checkpoint: 'complete', task: { analyzedMessages: 2, elapsedMs: 2400 } })
})

test('报告拒绝未完整覆盖、跨会话或版本不符的来源', async () => {
  const { repository } = await setup()
  const preparation = await repository.prepareAnalysis({ conversationId: '1', modelId: 'example', scope: october })
  const task = await repository.confirmAnalysis({ token: preparation.token, requestId: 'report-validation' })
  const source = repository.readInsightSources({ taskId: task.id, messageIds: ['1'] })[0]
  const report: InsightReport = {
    format: 'conversation-insights-v1',
    aboutYou: [{ content: [{ text: '我先询问几点开始。', citationId: 'time' }] }], relationship: [],
    citations: [{ id: 'time', conversationId: '1', sources: [{ messageId: '1', revision: source.revision }] }], limitations: [],
  }
  await expect(repository.completeAnalysis(task.id, report)).rejects.toHaveProperty('code', 'ANALYSIS_INCOMPLETE')
  await repository.saveInsightCheckpoint(task.id, 'complete', ['1', '4'], 2500)
  await expect(repository.completeAnalysis(task.id, { ...report, citations: [{ ...report.citations[0], conversationId: '2' }] }))
    .rejects.toHaveProperty('code', 'INVALID_INSIGHT_CITATION')
  for (const ref of [{ messageId: '2', revision: source.revision }, { messageId: '1', revision: '0'.repeat(64) }]) {
    const citations = [{ ...report.citations[0], sources: [ref] }]
    await expect(repository.completeAnalysis(task.id, { ...report, citations })).rejects.toHaveProperty('code', 'INVALID_INSIGHT_CITATION')
  }
  expect(repository.getAnalysis(task.id)).not.toHaveProperty('insightContentRevision')
  const clock = vi.spyOn(Date, 'now').mockReturnValue(4000)
  try {
    const completed = await repository.completeAnalysis(task.id, report, 1000)
    expect(completed).toMatchObject({ state: 'completed', elapsedMs: 5500,
      insightContentRevision: expect.stringMatching(/^[a-f0-9]{64}$/), report })
    expect(await repository.completeAnalysis(task.id, report, 1000)).toEqual(completed)
  } finally {
    clock.mockRestore()
  }
})

test('版本 17 的断点和覆盖迁移后可读取，新分段与回执一起保存并随任务及会话删除', async () => {
  const { repository, temp, store } = await setup()
  const preparation = await repository.prepareAnalysis({ conversationId: '1', modelId: 'example', scope: october })
  const oldTask = await repository.confirmAnalysis({ token: preparation.token, requestId: 'v17' })
  await repository.saveInsightCheckpoint(oldTask.id, 'pi-checkpoint', ['1'], 300)
  await repository.saveAnalysis(oldTask.id, { state: 'stopped' })
  store.writer.exec('DROP TABLE ai_insight_evidence_cards; PRAGMA user_version=17')
  store.close()

  const upgrade = vi.fn()
  const upgraded = openStore(temp.path, upgrade)
  cleanup.push(() => upgraded.close())
  expect(upgrade).toHaveBeenCalledWith(17, 18)
  const ai = createAiRepository(upgraded, async operation => operation())
  expect(ai.analysisContext(oldTask.id)).toMatchObject({ checkpoint: 'pi-checkpoint', task: { analyzedMessages: 1, elapsedMs: 300 } })
  expect(ai.listInsightEvidenceCards(oldTask.id)).toEqual([])

  const card = { segmentIndex: 0, startMessageId: '1', endMessageId: '1', startTimeMs: start, endTimeMs: start,
    data: { period: '10 月初', events: [], selfSignals: [], revisions: [], riskSignals: [], openThreads: [] } }
  const nextCard = { ...card, segmentIndex: 1, startMessageId: '4', endMessageId: '4', startTimeMs: end, endTimeMs: end }
  const receipt = { requestId: 'segment-0', usage: { inputTokens: 15, outputTokens: 3 } }
  const prep = await ai.prepareAnalysis({ conversationId: '1', modelId: 'example', scope: october })
  const task = await ai.confirmAnalysis({ token: prep.token, requestId: 'after-upgrade' })
  await expect(ai.saveInsightCheckpoint(task.id, 'bad', ['1'], 100, { ...receipt, usage: { inputTokens: -1 } }, card))
    .rejects.toHaveProperty('code', 'INVALID_USAGE')
  expect(ai.listInsightEvidenceCards(task.id)).toEqual([])
  expect(ai.analysisContext(task.id)).toMatchObject({ checkpoint: null, task: { analyzedMessages: 0, usage: {} } })
  await ai.saveInsightCheckpoint(task.id, 'first', ['1'], 100, receipt, card)
  await ai.saveInsightCheckpoint(task.id, 'first', ['1'], 100, receipt, card)
  await ai.saveInsightCheckpoint(task.id, 'second', ['1', '4'], 200, undefined, nextCard)
  await ai.saveAnalysis(task.id, { state: 'stopped' })
  upgraded.close()

  const reopened = openStore(temp.path)
  cleanup.push(() => reopened.close())
  const restored = createAiRepository(reopened, async operation => operation())
  expect(reopened.reader.pragma('user_version', { simple: true })).toBe(18n)
  expect(restored.listInsightEvidenceCards(task.id)).toEqual([card, nextCard])
  expect(restored.analysisContext(task.id)).toMatchObject({ checkpoint: 'second', task: { analyzedMessages: 2, usage: receipt.usage } })

  const otherPrep = await restored.prepareAnalysis({ conversationId: '1', modelId: 'example', scope: october })
  const other = await restored.confirmAnalysis({ token: otherPrep.token, requestId: 'purge-conversation' })
  await restored.saveInsightCheckpoint(other.id, 'first', ['1'], 100, receipt, card)
  reopened.writer.pragma('foreign_keys=OFF')
  await restored.deleteAnalysis(task.id)
  expect(restored.listInsightEvidenceCards(task.id)).toEqual([])
  expect(restored.listInsightEvidenceCards(other.id)).toEqual([card])
  purgeConversation(reopened, '1')
  expect(restored.listInsightEvidenceCards(other.id)).toEqual([])
})

test('一条已保存的引用异常时，报告列表、正文和其余引用仍可读取', async () => {
  const { repository, store } = await setup()
  const ids: string[] = []
  for (const requestId of ['damaged-report', 'intact-report']) {
    const preparation = await repository.prepareAnalysis({ conversationId: '1', modelId: 'example', scope: october })
    const task = await repository.confirmAnalysis({ token: preparation.token, requestId })
    ids.push(task.id)
    const [source] = repository.readInsightSources({ taskId: task.id, messageIds: ['1'] })
    const citation = { id: 'time', conversationId: '1', sources: [{ messageId: '1', revision: source.revision }] }
    const report: InsightReport = {
      format: 'conversation-insights-v1', aboutYou: [{ content: [{ text: '那次问时间', citationId: 'time' }, { text: '稍后又问', citationId: 'later' }] }],
      citations: [citation, { ...citation, id: 'later' }], relationship: [], limitations: [],
    }
    await repository.saveInsightCheckpoint(task.id, 'done', ['1', '4'])
    if (requestId === 'damaged-report') {
      await expect(repository.completeAnalysis(task.id, { ...report, citations: [{ ...citation, sources: [] }] }))
        .rejects.toHaveProperty('code', 'INVALID_RESPONSE')
      await expect(repository.completeAnalysis(task.id, { ...report, relationship: [{ content: [{ text: '约定见面', citationId: ' ' }] }] }))
        .rejects.toHaveProperty('code', 'INVALID_RESPONSE')
    }
    await repository.completeAnalysis(task.id, report)
  }
  const [damagedId, intactId] = ids
  const original = repository.getReport(damagedId) as InsightReport
  const bad = { ...original.citations[1], sources: [] }
  const duplicate = { ...original.citations[0], id: 'ambiguous' }
  const foreign = { ...original.citations[0], id: 'foreign', conversationId: '2' }
  const valid = { ...original.citations[0], id: 'unavailable' }
  const data = JSON.stringify({ ...original,
    aboutYou: [{ content: [...original.aboutYou[0].content, { text: '约定见面', citationId: ' ' }] }],
    relationship: [{ content: [{ text: '随后确认', citationId: 'x'.repeat(129) }, { text: '再次核对', citationId: valid.id }, { text: '。' }] }],
    citations: [original.citations[0], valid, bad, duplicate, { ...bad, id: 'ambiguous' }, foreign],
  })
  const revision = createHash('sha256').update(data).digest('hex')
  const update = store.writer.prepare('UPDATE ai_reports SET data=?,content_revision=? WHERE task_id=?')
  update.run(data, revision, damagedId)

  const listed = repository.listAnalyses()
  expect(() => validateAiResult('listAnalyses', listed)).not.toThrow()
  expect(listed.find(task => task.id === intactId)?.report).toEqual(original)
  const damaged = repository.getReport(damagedId) as InsightReport
  expect(listed.find(task => task.id === damagedId)?.report).toEqual(damaged)
  expect(damaged.citations).toEqual([original.citations[0], valid])
  expect(damaged.aboutYou[0].content).toEqual([...original.aboutYou[0].content, { text: '约定见面', citationId: expect.any(String) }])
  expect(damaged.relationship[0].content).toEqual([
    { text: '随后确认', citationId: expect.any(String) }, { text: '再次核对', citationId: valid.id }, { text: '。' },
  ])
  const read = (citationId: string) => repository.readInsightCitation({ taskId: damagedId, citationId })
  for (const part of [damaged.aboutYou[0].content[2], damaged.relationship[0].content[0]]) {
    expect(await read(part.citationId!)).toEqual({ status: 'unavailable' })
  }
  expect(await read(valid.id)).toMatchObject({ status: 'available', highlightIds: ['1'] })
  expect(await read('later')).toEqual({ status: 'unavailable' })
  expect(await read('ambiguous')).toEqual({ status: 'unavailable' })
  expect(await read('foreign')).toEqual({ status: 'unavailable' })
  expect(await read('time')).toMatchObject({ status: 'available', highlightIds: ['1'] })
  update.run(data, '0'.repeat(64), damagedId)
  expect(await read('time')).toEqual({ status: 'expired' })
})

test('读取旧报告时按原序合并引用并重新定位原话，保留数据库原文和内容校验值', async () => {
  const { repository, store, setMethodology } = await setup()
  const preparation = await repository.prepareAnalysis({ conversationId: '1', modelId: 'example', scope: october })
  const task = await repository.confirmAnalysis({ token: preparation.token, requestId: 'legacy-citations' })
  setMethodology(task.id, null)
  const [self, other] = repository.analysisContext(task.id).snapshot.sources
  const report: InsightReport = {
    format: 'conversation-insights-v1', aboutYou: [{ content: [{ text: '九点', citationId: 'time' }] }], relationship: [],
    citations: [{ id: 'time', conversationId: '1', sources: [other, self] }],
  }
  await repository.saveInsightCheckpoint(task.id, 'done', [self.messageId, other.messageId])
  await repository.completeAnalysis(task.id, report)
  const data = JSON.stringify({ ...report,
    aboutYou: [{ content: [{ text: '九点', citationId: 'time', quoteFragmentIndex: 1, quoteMessageId: self.messageId }] }],
    citations: [{ id: 'time', conversationId: '1', fragments: [{ sources: [other, other] }, { sources: [self, other] }] }],
  })
  const revision = createHash('sha256').update(data).digest('hex')
  store.writer.prepare('UPDATE ai_reports SET data=?,content_revision=? WHERE task_id=?').run(data, revision, task.id)

  expect(repository.getAnalysis(task.id)).toMatchObject({ insightContentRevision: revision, report })
  const loaded = repository.getReport(task.id)
  expect(loaded.citations).toEqual(report.citations)
  expect(loaded.aboutYou[0].content).toEqual([{ text: '九点', citationId: 'time', quoteMessageId: other.messageId }])
  expect(() => validateAiResult('getReport', loaded)).not.toThrow()
  expect(await repository.readInsightCitation({ taskId: task.id, citationId: 'time', messageId: other.messageId }))
    .toMatchObject({ status: 'available', highlightIds: [self.messageId, other.messageId] })
  expect(store.reader.prepare('SELECT data,content_revision FROM ai_reports WHERE task_id=?').get(task.id))
    .toEqual({ data, content_revision: revision })
})

test.each([2001, 10_000])('旧报告的 %i 条来源均可读取和高亮，末端定位只返回一页', async count => {
  const { repository, store } = await setup()
  const insert = store.writer.prepare("INSERT INTO messages(id,conversation_id,member_id,sender_kind,sender_name,kind,text,ordinal,sent_at_ms) VALUES(?,1,2,'member','小林','text','合成消息',?,?)")
  store.writer.transaction(() => { for (let i = 0; i < count - 2; i++) insert.run(100 + i, 10 + i, start + i + 1) })()
  const preparation = await repository.prepareAnalysis({ conversationId: '1', modelId: 'example', scope: october })
  const task = await repository.confirmAnalysis({ token: preparation.token, requestId: 'large-citation' })
  const { sources } = repository.analysisContext(task.id).snapshot
  const ids = sources.map(ref => ref.messageId)
  expect(ids).toHaveLength(count)
  await repository.saveInsightCheckpoint(task.id, 'done', ids)
  const report: InsightReport = { format: 'conversation-insights-v1', aboutYou: [{ content: [{ text: '商定时间', citationId: 'all' }] }],
    relationship: [], citations: [{ id: 'all', conversationId: '1', sources }] }
  await repository.completeAnalysis(task.id, report)
  const fragments = Array.from({ length: Math.ceil(count / 200) }, (_, i) => ({ sources: sources.slice(i * 200, (i + 1) * 200) })).reverse()
  const data = JSON.stringify({ ...report, citations: [{ id: 'all', conversationId: '1', fragments }] })
  const revision = createHash('sha256').update(data).digest('hex')
  store.writer.prepare('UPDATE ai_reports SET data=?,content_revision=? WHERE task_id=?').run(data, revision, task.id)
  expect(repository.getReport(task.id).citations[0].sources).toEqual(fragments.flatMap(group => group.sources))
  const last = ids.at(-1)!
  for (const messageId of [undefined, last]) {
    const window = await repository.readInsightCitation({ taskId: task.id, citationId: 'all', messageId })
    expect(window.status).toBe('available')
    if (window.status !== 'available') throw Error('引用不可读')
    expect(window.highlightIds).toEqual(ids)
    expect([window.startMessageId, window.endMessageId]).toEqual([ids[0], last])
    expect(window.page.items.some(item => item.id === last)).toBe(messageId === last)
    expect(window.page.items.length).toBeLessThanOrEqual(100)
    expect(() => validateAiResult('readInsightCitation', window)).not.toThrow()
  }
  expect(store.reader.prepare('SELECT data,content_revision FROM ai_reports WHERE task_id=?').get(task.id)).toEqual({ data, content_revision: revision })
})

test('存档引用与高亮接受四十万条，仍逐组检查历史数据并限制普通提问引用', () => {
  const revision = 'a'.repeat(64)
  const ids = Array.from({ length: 400_000 }, (_, i) => String(i + 1))
  const sources = ids.map(messageId => ({ messageId, revision }))
  const identity = { id: 'all', conversationId: '1' }
  const report: InsightReport = { format: 'conversation-insights-v1', aboutYou: [], relationship: [], citations: [] }
  function restore(fragments: { sources: typeof sources }[]) {
    return restoreStoredInsightReport({ ...report, citations: [{ ...identity, fragments }] } as unknown as InsightReport)
  }
  const groups = Array.from({ length: 200 }, (_, i) => ({ sources: sources.slice(i * 2000, (i + 1) * 2000) }))
  const restored = restore(groups)
  expect(restored.citations[0].sources).toHaveLength(400_000)
  expect(restored.citations[0].sources.at(-1)).toEqual(sources.at(-1))
  expect(() => validateAiResult('getReport', restored)).not.toThrow()
  expect(() => validateAiResult('getReport', { ...report, citations: [{ ...identity, sources: [...sources, { messageId: '400001', revision }] }] })).toThrow()
  for (const malformed of [Array(201).fill({ sources: [sources[0]] }), [{ sources: sources.slice(0, 2001) }],
    [{ sources: [sources[0]] }, { sources: [{ ...sources[0], revision: 'b'.repeat(64) }] }]]) {
    expect(() => validateAiResult('getReport', restore(malformed))).toThrow()
  }
  const window = { status: 'available', conversationId: '1', startMessageId: '1', endMessageId: '400000',
    start: { id: '1', timeBucket: 0, sortTime: 0 }, end: { id: '400000', timeBucket: 0, sortTime: 1 },
    page: { items: [], beforeCursor: null, afterCursor: null, snapshotMaxId: '400000' }, rangeEndCursor: 'cursor' }
  expect(() => validateAiResult('readInsightCitation', { ...window, highlightIds: ids })).not.toThrow()
  for (const highlightIds of [[], ['1', '1', '400000'], ['1', 'bad', '400000'], ['2', '400000'], ['1', '2'], ['1', '400001', ...ids.slice(1)]]) {
    expect(() => validateAiResult('readInsightCitation', { ...window, highlightIds })).toThrow()
  }
  const turn = { threadId: '1', requestId: 'question', prompt: '核对时间', modelId: 'example' }
  expect(() => validateAiCall('sendTurn', [{ ...turn, referenceIds: ids.slice(0, 2000) }])).not.toThrow()
  expect(() => validateAiCall('sendTurn', [{ ...turn, referenceIds: ids.slice(0, 2001) }])).toThrow()
})

test('回复补全或重新确认本人后，旧报告仍能定位原文，未完任务保持原来的输入版本', async () => {
  const { repository, store } = await setup()
  store.writer.exec("UPDATE message_replies SET target_message_id=NULL,original_id=NULL,id_namespace=NULL,state='unresolved' WHERE message_id=4")
  async function begin(requestId: string) {
    const preparation = await repository.prepareAnalysis({ conversationId: '1', modelId: 'example', scope: october })
    return repository.confirmAnalysis({ token: preparation.token, requestId })
  }
  const task = await begin('completed-with-unresolved-reply')
  const source = repository.readInsightSources({ taskId: task.id, messageIds: ['4'] })[0]
  const report: InsightReport = {
    format: 'conversation-insights-v1', relationship: [{ content: [{ text: '对方说今天九点。', citationId: 'reply' }] }],
    aboutYou: [], limitations: [],
    citations: [{ id: 'reply', conversationId: '1', sources: [{ messageId: source.id, revision: source.revision }] }],
  }
  expect(repository.analysisContext(task.id).snapshot?.sources[0]).toEqual({ messageId: '1', revision: expect.any(String) })
  await repository.saveInsightCheckpoint(task.id, 'done', ['1', '4'])
  await repository.completeAnalysis(task.id, report)

  const inProgress = await begin('stopped-before-resolution')
  await repository.saveAnalysis(inProgress.id, { state: 'stopped' })
  const read = () => repository.readInsightCitation({ taskId: task.id, citationId: 'reply' })
  store.writer.exec("UPDATE message_replies SET target_message_id=1,original_id='first',id_namespace='source',state='resolved' WHERE message_id=4")
  expect(await read()).toMatchObject({ status: 'available', highlightIds: ['4'] })
  expect(() => repository.readInsightSources({ taskId: inProgress.id, messageIds: ['4'] })).toThrow()
  store.writer.exec("UPDATE self_confirmations SET status='revoked' WHERE conversation_id=1; INSERT INTO self_confirmations(conversation_id,member_id,status,source) VALUES(1,2,'confirmed','user')")
  expect(repository.getAnalysis(task.id).valid).toBe(false)
  expect(await read()).toMatchObject({ status: 'available', highlightIds: ['4'] })
  await expect(repository.resumeAnalysis(inProgress.id)).rejects.toHaveProperty('code', 'IDENTITY_CHANGED')
  store.writer.exec("UPDATE messages SET text='异常修改的正文' WHERE id=4")
  expect(await read()).toEqual({ status: 'expired' })
})

test.each([10, 12, 13])('版本 %i 升级时按真实引用识别微信撤回，已冻结的输入和报告引用仍可定位', async version => {
  const { store, repository } = await setup()
  const localType = version === 13 ? '010000' : 10000
  store.writer.prepare("UPDATE messages SET kind='reply',text='你撤回了一条消息',source_type='引用消息',extra=? WHERE id IN (1,4)")
    .run(JSON.stringify({ localType }))
  store.writer.exec(`
    INSERT INTO message_replies(message_id,conversation_id) VALUES(1,1);
    UPDATE messages SET text='他说撤回了一条消息，十一月再联系。',source_type='文本消息',extra='{"localType":10000}' WHERE id=2;
    INSERT INTO memberships(id,conversation_id,source_conversation_id,source_key,display_name) VALUES(4,1,1,'placeholder','导出占位');
    INSERT INTO messages(id,conversation_id,member_id,sender_kind,sender_name,kind,text,ordinal,source_type,extra)
      VALUES(6,1,4,'member','导出占位','text','对方撤回了一条消息',5,'文本消息','{"localType":"0010002"}');
    INSERT INTO import_jobs(id,status,created_at_ms) VALUES(1,'completed',0);
    INSERT INTO import_results(id,job_id,candidate_id,conversation_id,status,committed_at_ms) VALUES(1,1,'demo',1,'committed',0);
    INSERT INTO message_origins(message_id,conversation_id,import_result_id,file_fingerprint,source_conversation_key,ordinal,parser_id,parser_version)
      VALUES(1,1,1,'synthetic','demo',0,'echotrace','f19beeadda27b-whomi.4'),
        (2,1,1,'synthetic','demo',1,'echotrace','f19beeadda27b-whomi.4'),
        (4,1,1,'synthetic','demo',3,'echotrace','f19beeadda27b-whomi.4'),
        (6,1,1,'synthetic','demo',5,'echotrace','f19beeadda27b-whomi.4');`)
  async function begin(requestId: string) {
    const prep = await repository.prepareAnalysis({ conversationId: '1', modelId: 'example', scope: october })
    return repository.confirmAnalysis({ token: prep.token, requestId })
  }
  const ready = await begin('old-report')
  const [old] = repository.readInsightSources({ taskId: ready.id, messageIds: ['1'] })
  const report: InsightReport = { format: 'conversation-insights-v1', aboutYou: [{ content: [{ text: '旧报告的判断。', citationId: 'a' }] }],
    relationship: [], limitations: [], citations: [{ id: 'a', conversationId: '1', sources: [{ messageId: '1', revision: old.revision }] }] }
  await repository.saveInsightCheckpoint(ready.id, 'ready', ['1', '4'])
  await repository.completeAnalysis(ready.id, report)
  const stopped = await begin('old-pause')
  await repository.saveAnalysis(stopped.id, { state: 'stopped' })
  if (version === 10) store.writer.exec(`DROP VIEW visible_memberships; DROP TABLE legacy_insight_source_classification;
    ALTER TABLE ai_insight_snapshots DROP COLUMN source_text_bytes;
    ALTER TABLE ai_model_versions DROP COLUMN change_source;
    ALTER TABLE ai_analysis_tasks DROP COLUMN processing_snapshot;`)
  store.writer.exec('ALTER TABLE ai_analysis_tasks DROP COLUMN failure_operation_id; ALTER TABLE ai_analysis_tasks DROP COLUMN failure_at_ms')
  store.writer.exec('ALTER TABLE ai_analysis_tasks DROP COLUMN methodology_snapshot; ALTER TABLE ai_request_usage DROP COLUMN model_id; ALTER TABLE ai_request_usage DROP COLUMN model_version; ALTER TABLE ai_analysis_tasks DROP COLUMN model_history; ALTER TABLE ai_turns DROP COLUMN methodology_snapshot')
  store.writer.exec('DROP TABLE ai_insight_evidence_cards')
  store.writer.pragma(`user_version=${version}`)
  migrateStore(store)
  expect(store.reader.prepare('SELECT id FROM visible_memberships WHERE conversation_id=1 ORDER BY id').all()).toEqual([{ id: 1n }, { id: 2n }])
  expect(store.reader.prepare('SELECT member_id,kind FROM messages WHERE id=2').get()).toEqual({ member_id: 2n, kind: 'text' })
  expect(store.reader.prepare('SELECT member_id,kind FROM messages WHERE id=4').get()).toEqual({ member_id: 2n, kind: 'reply' })
  expect(repository.getAnalysis(ready.id).report).toEqual(report)
  expect(repository.readInsightSources({ taskId: stopped.id, messageIds: ['1'] })).toEqual([old])
  const citation = await repository.readInsightCitation({ taskId: ready.id, citationId: 'a' })
  expect(citation).toMatchObject({ status: 'available', highlightIds: ['1'] })
  if (citation.status === 'available') expect(citation.page.items.find(m => m.id === '1')).toMatchObject({
    kind: 'system', senderKind: 'system', memberId: null, senderName: '', isSelf: false, text: old.text,
  })
  const fresh = await begin('after-recall-fix')
  expect(repository.analysisContext(fresh.id).snapshot.sources.map(s => s.messageId)).toEqual(['4'])
  expect(() => repository.readInsightSources({ taskId: fresh.id, messageIds: ['1'] })).toThrow()
})

test('保存后引用只高亮实际证据，报告删除和整会话删除撤回各自来源', async () => {
  const { repository, store } = await setup()
  async function begin(conversationId: string, requestId: string) {
    const preparation = await repository.prepareAnalysis({ conversationId, modelId: 'example' })
    return repository.confirmAnalysis({ token: preparation.token, requestId })
  }
  function manuscript(taskId: string, conversationId: string, ids: string[]) {
    const source = repository.readInsightSources({ taskId, messageIds: ids })
    return {
      format: 'conversation-insights-v1' as const,
      aboutYou: [{ content: [{ text: '我先询问时间。', citationId: 'time' }] }],
      relationship: [], limitations: [],
      judgments: [{ dimension: 'JP' as const, direction: 'J' as const, text: '我先询问时间。', supportingSources: [{ messageId: source[0].id, revision: source[0].revision }], counterexampleSources: [], alternativeExplanations: [], limitations: [] }],
      citations: [{ id: 'time', conversationId, sources: source.map(message => ({ messageId: message.id, revision: message.revision })) }],
    }
  }
  async function complete(taskId: string, conversationId: string, ids: string[]) {
    const snapshot = repository.analysisContext(taskId).snapshot!
    const report = manuscript(taskId, conversationId, ids)
    await repository.saveInsightCheckpoint(taskId, 'checkpoint', snapshot.sources.map(source => source.messageId))
    return repository.completeAnalysis(taskId, report)
  }
  const first = await begin('1', 'first')
  const completedFirst = await complete(first.id, '1', ['1', '2'])
  const second = await begin('1', 'second')
  await complete(second.id, '1', ['1', '4'])
  const other = await begin('2', 'other')
  await complete(other.id, '2', ['5'])
  const read = () => repository.readInsightCitation({ taskId: first.id, citationId: 'time' })
  const located = await read()
  expect(located).toMatchObject({ status: 'available', highlightIds: ['1', '2'], page: { items: [{ id: '1' }, { id: '4' }, { id: '2' }, { id: '3' }] } })
  expect(() => validateAiResult('readInsightCitation', located)).not.toThrow()
  expect(() => validateAiResult('readInsightCitation', { ...located, highlightIds: ['1', '4'] })).toThrow()
  const renamed = await repository.renameAnalysis({ taskId: first.id, title: '那次合作' })
  await repository.renameAnalysis({ taskId: second.id, title: '那次合作' })
  expect(renamed).toMatchObject({ id: first.id, title: '那次合作', insightContentRevision: completedFirst.insightContentRevision, report: completedFirst.report })
  expect(await repository.readInsightCitation({ taskId: first.id, citationId: 'missing' })).toEqual({ status: 'unavailable' })
  store.writer.exec(`INSERT INTO messages(id,conversation_id,member_id,sender_kind,sender_name,kind,text,ordinal,sent_at_ms)
    VALUES(6,1,2,'member','小林','text','这条消息是后来导入的。',4,${start + 1})`)
  expect(await read()).toMatchObject({ status: 'available', highlightIds: ['1', '2'] })
  store.writer.exec('ALTER TABLE message_replies RENAME TO temporarily_unavailable')
  await expect(read()).rejects.toThrow()
  store.writer.exec('ALTER TABLE temporarily_unavailable RENAME TO message_replies')
  expect(await read()).toMatchObject({ status: 'available', highlightIds: ['1', '2'] })
  store.writer.exec("UPDATE messages SET text='测试异常' WHERE id=2")
  expect(await read()).toEqual({ status: 'expired' })
  store.writer.exec("UPDATE messages SET text='十一月再联系。' WHERE id=2")
  expect(repository.listAnalyses().map(task => task.id)).toEqual([other.id, second.id, first.id])
  await repository.deleteAnalysis(first.id)
  expect(await read()).toEqual({ status: 'unavailable' })
  expect(store.reader.prepare('SELECT COUNT(*) AS n FROM messages WHERE conversation_id=1').get()).toEqual({ n: 5n })
  purgeConversation(store, '1')
  expect(repository.listAnalyses().map(task => task.id)).toEqual([other.id])
  expect(store.reader.prepare('SELECT task_id FROM ai_reports').all()).toEqual([{ task_id: BigInt(other.id) }])
  expect(store.reader.prepare('SELECT task_id FROM ai_insight_snapshots').all()).toEqual([{ task_id: BigInt(other.id) }])
  expect(store.reader.prepare('SELECT COUNT(*) AS n FROM messages WHERE conversation_id=1').get()).toEqual({ n: 0n })
  expect(store.reader.pragma('foreign_key_check')).toEqual([])
})

test('人格观察可保留未知，依据与反例按保存的版本分别回查', async () => {
  const { repository, store, setMethodology } = await setup()
  const preparation = await repository.prepareAnalysis({ conversationId: '1', modelId: 'example', scope: october })
  const task = await repository.confirmAnalysis({ token: preparation.token, requestId: 'personality-evidence' })
  setMethodology(task.id, null)
  const [self, other] = repository.analysisContext(task.id).snapshot.sources
  await repository.saveInsightCheckpoint(task.id, 'done', [self.messageId, other.messageId])
  const narrativeId = 'mbti.0.supporting.0'
  const report: InsightReport = {
    format: 'conversation-insights-v1', aboutYou: [{ content: [{ text: '对方答复', citationId: narrativeId }] }],
    relationship: [], citations: [{ id: narrativeId, conversationId: '1', sources: [other] }], limitations: [],
    judgments: [
      { dimension: 'JP', direction: 'J', text: '你先确认了开始时间。', supportingSources: [self, other], counterexampleSources: [other], alternativeExplanations: [], limitations: [] },
      { dimension: 'EI', direction: null, text: '这些发言没有描述你独处或社交后的感受。', supportingSources: [], counterexampleSources: [], alternativeExplanations: [], limitations: [] },
    ],
  }
  await repository.completeAnalysis(task.id, report)
  const saved = repository.getReport(task.id)
  expect(saved.judgments?.[0]).toMatchObject({
    supportingSources: [{ ...self, excerpts: ['我们几点开始？'] }, { ...other, excerpts: ['今天九点。'] }],
    counterexampleSources: [{ ...other, excerpts: ['今天九点。'] }],
  })
  expect(repository.listAnalyses()[0].report?.judgments).toEqual(report.judgments)
  expect(() => validateAiResult('getReport', saved)).not.toThrow()
  const support = judgmentCitation(saved, '1', 0, 'supporting', 0)!
  const secondSupport = judgmentCitation(saved, '1', 0, 'supporting', 1)!
  const counter = judgmentCitation(saved, '1', 0, 'counterexample', 0)!
  const read = (citationId: string) => repository.readInsightCitation({ taskId: task.id, citationId })
  expect(support.id).not.toBe(narrativeId)
  expect(await read(support.id)).toMatchObject({ status: 'available', highlightIds: [self.messageId] })
  expect(await read(secondSupport.id)).toMatchObject({ status: 'available', highlightIds: [other.messageId] })
  expect(await read('mbti.0.supporting')).toMatchObject({ status: 'available', highlightIds: [self.messageId] })
  expect(await read(narrativeId)).toMatchObject({ status: 'available', highlightIds: [other.messageId] })
  expect(await read(counter.id)).toMatchObject({ status: 'available', highlightIds: [other.messageId] })
  expect(judgmentCitation(saved, '1', 1, 'supporting', 0)).toBeUndefined()
  expect(await read('mbti.0.supporting.2')).toEqual({ status: 'unavailable' })
  store.writer.prepare('UPDATE messages SET text=? WHERE id=?').run('过期原文', self.messageId)
  expect(repository.getReport(task.id).judgments?.[0].supportingSources).toEqual([self, { ...other, excerpts: ['今天九点。'] }])
  expect(repository.getReport(task.id).judgments?.[0].counterexampleSources).toMatchObject([{ excerpts: ['今天九点。'] }])
  expect(await read(support.id)).toEqual({ status: 'expired' })
  expect(await read(secondSupport.id)).toMatchObject({ status: 'available', highlightIds: [other.messageId] })
})

test('已保存的人格观察可按单条依据打开第 201 个来源', async () => {
  const { repository, store } = await setup()
  const insert = store.writer.prepare(`INSERT INTO messages(id,conversation_id,member_id,sender_kind,sender_name,kind,text,ordinal,sent_at_ms)
    VALUES(?,1,1,'member','本人','text','合成安排',?,?)`)
  store.writer.transaction(() => {
    for (let index = 0; index < 201; index++) insert.run(100 + index, 10 + index, start + 1 + index)
  })()
  const preparation = await repository.prepareAnalysis({ conversationId: '1', modelId: 'example', scope: october })
  const task = await repository.confirmAnalysis({ token: preparation.token, requestId: 'long-personality-evidence' })
  const { sources } = repository.analysisContext(task.id).snapshot
  const report: InsightReport = {
    format: 'conversation-insights-v1', aboutYou: [], relationship: [], citations: [], limitations: [],
    judgments: [{ dimension: 'JP', direction: 'J', text: '安排时间', supportingSources: sources.filter(ref => Number(ref.messageId) >= 100),
      counterexampleSources: [], alternativeExplanations: [], limitations: [] }],
  }
  await repository.saveInsightCheckpoint(task.id, 'done', sources.map(ref => ref.messageId))
  await repository.completeAnalysis(task.id, report)
  const citation = judgmentCitation(report, '1', 0, 'supporting', 200)!
  expect(await repository.readInsightCitation({ taskId: task.id, citationId: citation.id }))
    .toMatchObject({ status: 'available', highlightIds: ['300'] })
})

test('存档的短引文必须逐字来自对应消息，打开报告时保留写作者选择的片段', async () => {
  const { repository, setMethodology } = await setup()
  const preparation = await repository.prepareAnalysis({ conversationId: '1', modelId: 'example', scope: october })
  const task = await repository.confirmAnalysis({ token: preparation.token, requestId: 'verified-quote' })
  setMethodology(task.id, null)
  const [self, other] = repository.analysisContext(task.id).snapshot.sources
  await repository.saveInsightCheckpoint(task.id, 'done', [self.messageId, other.messageId])
  const report: InsightReport = { format: 'conversation-insights-v1', aboutYou: [], relationship: [], citations: [], limitations: [],
    judgments: [{ dimension: 'JP', direction: 'J', text: '你说「我们」，并问了「几点开始」。', supportingSources: [{ ...self, excerpts: ['我们', '今天九点'] }],
      counterexampleSources: [], alternativeExplanations: [], limitations: [] }] }
  await expect(repository.completeAnalysis(task.id, report)).rejects.toMatchObject({ code: 'INVALID_INSIGHT_JUDGMENT' })
  report.judgments![0].supportingSources[0].excerpts = ['我们', '几点开始']
  await repository.completeAnalysis(task.id, report)
  expect(repository.getReport(task.id)).toEqual(report)
  expect(judgmentCitation(report, '1', 0, 'supporting', 0)?.sources).toEqual([self])
})

test.each(['7', '8'])('同一正文仅在第 7 版定位唯一命中的原话，第 %s 版保留整处来源', async version => {
  const { repository, store, setMethodology } = await setup()
  store.writer.prepare('UPDATE messages SET text=? WHERE id=1').run('今天我们几点开始？')
  const preparation = await repository.prepareAnalysis({ conversationId: '1', modelId: 'example', scope: october })
  const task = await repository.confirmAnalysis({ token: preparation.token, requestId: 'body-source' })
  if (version === '7') {
    const frozen = createMethodologySnapshot('insight')
    frozen.hostAdapter = { ...frozen.hostAdapter, version, instructions: '使用分组来源定位逐字引文。' }
    frozen.fingerprint = methodologyFingerprint(frozen)
    setMethodology(task.id, JSON.stringify(frozen))
  }
  const [self, other] = repository.analysisContext(task.id).snapshot.sources
  await repository.saveInsightCheckpoint(task.id, 'done', [self.messageId, other.messageId])
  const report: InsightReport = { format: 'conversation-insights-v1', aboutYou: [{ content: [
    { text: '今天', citationId: 'c' }, { text: '你们商量了时间', citationId: 'c' },
  ] }], relationship: [{ content: [{ text: '九点', citationId: 'c' }] }],
    citations: [{ id: 'c', conversationId: '1', sources: [self, other] }], limitations: [] }
  await repository.completeAnalysis(task.id, report)
  const loaded = repository.getReport(task.id)
  expect(loaded.relationship[0].content[0]).toEqual({ text: '九点', citationId: 'c', ...(version === '7' && { quoteMessageId: other.messageId }) })
  expect(await repository.readInsightCitation({ taskId: task.id, citationId: 'c' }))
    .toMatchObject({ status: 'available', highlightIds: [self.messageId, other.messageId] })
  expect(loaded.aboutYou).toEqual(report.aboutYou)
  expect(() => validateAiResult('getReport', loaded)).not.toThrow()
  const forged = { ...report, aboutYou: [{ content: [{ text: '不存在的原句', citationId: 'c', quoteMessageId: self.messageId }] }] }
  const data = JSON.stringify(forged)
  store.writer.prepare('UPDATE ai_reports SET data=?,content_revision=? WHERE task_id=?').run(data, createHash('sha256').update(data).digest('hex'), task.id)
  expect(repository.getReport(task.id).aboutYou[0].content[0]).toEqual({ text: '不存在的原句', citationId: 'c' })
  expect(repository.listAnalyses()[0].report?.aboutYou[0].content[0]).toEqual({ text: '不存在的原句', citationId: 'c' })
  store.writer.prepare('UPDATE messages SET text=? WHERE id=4').run('后来改成了别的时间')
  expect(repository.getReport(task.id).relationship[0].content[0]).not.toHaveProperty('quoteMessageId')
})

test.each(['第 8 版', '空快照', '损坏快照'])('%s 的内联四维保留场景和整处引用，清除存档中的伪造定位与摘录', async mode => {
  const { repository, store, setMethodology } = await setup()
  const preparation = await repository.prepareAnalysis({ conversationId: '1', modelId: 'example', scope: october })
  const task = await repository.confirmAnalysis({ token: preparation.token, requestId: 'judgment-scene' })
  const sources = repository.analysisContext(task.id).snapshot.sources
  const content = [{ text: '几点开始', citationId: 'schedule' }]
  const report: InsightReport = { format: 'conversation-insights-v1',
    aboutYou: [{ content }], relationship: [], citations: [{ id: 'schedule', conversationId: '1', sources }],
    judgments: [{ dimension: 'JP', direction: 'J', confidence: 'mild', text: content[0].text, content,
      supportingSources: sources, counterexampleSources: [], alternativeExplanations: [], limitations: [] }] }
  await repository.saveInsightCheckpoint(task.id, 'done', sources.map(source => source.messageId))
  const [judgment] = report.judgments!
  await expect(repository.completeAnalysis(task.id, { ...report, judgments: [{ ...judgment,
    content: [{ ...content[0], citationId: 'missing' }] }] })).rejects.toMatchObject({ code: 'INVALID_INSIGHT_CITATION' })
  await repository.completeAnalysis(task.id, report)
  if (mode !== '第 8 版') setMethodology(task.id, mode === '空快照' ? null : '{}')
  const reads = vi.spyOn(store.reader, 'prepare')
  try {
    expect(repository.getReport(task.id)).toEqual(report)
    expect(reads.mock.calls.some(([sql]) => /FROM (messages|ai_insight_snapshots)\b/i.test(sql))).toBe(false)
  } finally { reads.mockRestore() }
  expect(await repository.readInsightCitation({ taskId: task.id, citationId: 'schedule' }))
    .toMatchObject({ status: 'available', highlightIds: sources.map(source => source.messageId) })

  const data = JSON.stringify({ ...report, aboutYou: [{ content: [{ ...content[0], quoteMessageId: sources[1].messageId }] }],
    judgments: [{ ...judgment, supportingSources: sources.map(ref => ({ ...ref, excerpts: ['未核验的摘录'] })),
      counterexampleSources: [{ ...sources[1], excerpts: ['未核验的反例'] }], content: [
        { ...content[0], quoteFragmentIndex: 0, quoteMessageId: sources[0].messageId },
        { text: '另一次安排', citationId: 'mbti.0.supporting.0' },
      ] }] })
  const revision = createHash('sha256').update(data).digest('hex')
  store.writer.prepare('UPDATE ai_reports SET data=?,content_revision=? WHERE task_id=?').run(data, revision, task.id)
  const loaded = repository.getReport(task.id)
  expect(loaded.aboutYou).toEqual(report.aboutYou)
  expect(loaded.judgments![0].supportingSources).toEqual(sources)
  expect(loaded.judgments![0].counterexampleSources).toEqual([sources[1]])
  expect(loaded.judgments![0].content).toEqual([...content, { text: '另一次安排', citationId: 'unavailable' }])
  expect(await repository.readInsightCitation({ taskId: task.id, citationId: 'unavailable' })).toEqual({ status: 'unavailable' })
  expect(store.reader.prepare('SELECT data,content_revision FROM ai_reports WHERE task_id=?').get(task.id)).toEqual({ data, content_revision: revision })
  if (mode === '损坏快照') {
    const legacyShape = JSON.parse(data)
    delete legacyShape.judgments[0].content
    const raw = JSON.stringify(legacyShape)
    store.writer.prepare('UPDATE ai_reports SET data=?,content_revision=? WHERE task_id=?').run(raw, createHash('sha256').update(raw).digest('hex'), task.id)
    const detail = repository.getReport(task.id)
    expect(detail.aboutYou).toEqual(report.aboutYou)
    expect(detail.judgments![0].supportingSources).toEqual(sources)
    expect(await repository.readInsightCitation({ taskId: task.id, citationId: 'schedule' }))
      .toMatchObject({ status: 'available', highlightIds: sources.map(ref => ref.messageId) })
    store.writer.prepare('UPDATE messages SET text=? WHERE id=?').run('来源已更新', sources[0].messageId)
    expect(await repository.readInsightCitation({ taskId: task.id, citationId: 'schedule' })).toEqual({ status: 'expired' })
  }
})

test('旧判断优先匹配分析里的引语，完整展示短消息，过长的原文只保留入口', async () => {
  const { repository, store, setMethodology } = await setup()
  const selfText = '收到。聊完我反而有精神了。'
  const otherText = '先应一声。' + '接着聊起别的话题。'.repeat(50)
  store.writer.prepare('UPDATE messages SET text=? WHERE id=?').run(selfText, 1)
  store.writer.prepare('UPDATE messages SET text=? WHERE id=?').run(otherText, 4)
  const preparation = await repository.prepareAnalysis({ conversationId: '1', modelId: 'example', scope: october })
  const task = await repository.confirmAnalysis({ token: preparation.token, requestId: 'legacy-phrases' })
  setMethodology(task.id, null)
  const [self, other] = repository.analysisContext(task.id).snapshot.sources
  await repository.saveInsightCheckpoint(task.id, 'done', [self.messageId, other.messageId])
  const report: InsightReport = { format: 'conversation-insights-v1', aboutYou: [], relationship: [], citations: [], limitations: [],
    judgments: [{ dimension: 'EI', direction: 'E', text: '你说‘聊完我反而有精神了’。', supportingSources: [self], counterexampleSources: [other], alternativeExplanations: [], limitations: [] },
      { dimension: 'JP', direction: null, text: '你在聊天中回复了对方。', supportingSources: [self], counterexampleSources: [], alternativeExplanations: [], limitations: [] }] }
  await repository.completeAnalysis(task.id, report)
  const [first, second] = repository.getReport(task.id).judgments!
  expect(first.supportingSources[0]).toEqual({ ...self, excerpts: ['聊完我反而有精神了'] })
  expect(first.counterexampleSources[0]).toEqual({ ...other, excerpts: [] })
  expect(second.supportingSources[0]).toEqual({ ...self, excerpts: [selfText] })
})

test('短消息中已保护的内容不随旧报告展开，同一消息的普通原话仍可核对', async () => {
  const { repository, store, setMethodology } = await setup()
  store.writer.prepare('UPDATE messages SET text=? WHERE id=1').run('资料发到 sample@example.invalid，你来定时间。')
  const preparation = await repository.prepareAnalysis({ conversationId: '1', modelId: 'example', scope: october })
  const task = await repository.confirmAnalysis({ token: preparation.token, requestId: 'masked-legacy-source' })
  setMethodology(task.id, null)
  const [self, other] = repository.analysisContext(task.id).snapshot.sources
  await repository.saveInsightCheckpoint(task.id, 'done', [self.messageId, other.messageId])
  const report: InsightReport = { format: 'conversation-insights-v1', aboutYou: [], relationship: [{ content: [
    { text: '你来定时间', citationId: 'c' }, { text: 'sample@example.invalid', citationId: 'c' },
  ] }], citations: [{ id: 'c', conversationId: '1', sources: [self] }], limitations: [],
    judgments: [{ dimension: 'JP', direction: null, text: '你交给对方安排。', supportingSources: [self], counterexampleSources: [], alternativeExplanations: [], limitations: [] }] }
  await repository.completeAnalysis(task.id, report)
  const selected = repository.getReport(task.id)
  expect(selected.judgments?.[0].supportingSources[0]).toEqual({ ...self, excerpts: [] })
  expect(selected.relationship[0].content).toEqual([{ text: '你来定时间', citationId: 'c', quoteMessageId: self.messageId }, { text: 'sample@example.invalid', citationId: 'c' }])
})

test('同一引用内相隔百条的原话可直接定位，引用外的本会话和其他会话消息不能作为落点', async () => {
  const { repository, store, setMethodology } = await setup()
  store.writer.prepare('UPDATE messages SET text=? WHERE id=1').run('今天几点开始？')
  const insert = store.writer.prepare(`INSERT INTO messages(id,conversation_id,member_id,sender_kind,sender_name,kind,text,ordinal,sent_at_ms)
    VALUES(?,1,2,'member','小林','text','中间的消息。',?,?)`)
  store.writer.transaction(() => {
    for (let i = 0; i < 120; i++) insert.run(100 + i, i + 10, start + i + 1)
  })()
  const preparation = await repository.prepareAnalysis({ conversationId: '1', modelId: 'example', scope: october })
  const task = await repository.confirmAnalysis({ token: preparation.token, requestId: 'body-message-anchor' })
  setMethodology(task.id, null)
  const { sources } = repository.analysisContext(task.id).snapshot
  const [first, middle] = sources
  const last = sources.at(-1)!
  await repository.saveInsightCheckpoint(task.id, 'done', sources.map(ref => ref.messageId))
  const report: InsightReport = { format: 'conversation-insights-v1', aboutYou: [{ content: [{ text: '今天', citationId: 'when' }] }], relationship: [{ content: [{ text: '九点', citationId: 'when' }] }],
    citations: [{ id: 'when', conversationId: '1', sources: [first, last] }], limitations: [] }
  await repository.completeAnalysis(task.id, report)
  const loaded = repository.getReport(task.id)
  expect(loaded.relationship[0].content[0]).toEqual({ text: '九点', citationId: 'when', quoteMessageId: last.messageId })
  expect(loaded.aboutYou).toEqual(report.aboutYou)
  const input = { taskId: task.id, citationId: 'when' }
  const defaultWindow = await repository.readInsightCitation(input)
  const anchored = await repository.readInsightCitation({ ...input, messageId: last.messageId })
  expect(defaultWindow.status === 'available' && defaultWindow.page.items.some(message => message.id === last.messageId)).toBe(false)
  expect(anchored).toMatchObject({ status: 'available', startMessageId: first.messageId, endMessageId: last.messageId, highlightIds: [first.messageId, last.messageId] })
  expect(anchored.status === 'available' && anchored.page.items.some(message => message.id === last.messageId)).toBe(true)
  expect(() => validateAiResult('readInsightCitation', anchored)).not.toThrow()
  for (const messageId of [middle.messageId, '5']) {
    expect(await repository.readInsightCitation({ ...input, messageId })).toEqual({ status: 'unavailable' })
  }
})
