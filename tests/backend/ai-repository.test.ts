import { afterEach, expect, test } from 'vitest'
import Database from 'better-sqlite3'
import { openStore, type Store } from '../../electron/data/db/open'
import { schema, selfOptOutSchema, importStateSchema } from '../../electron/data/db/schema'
import { createAiRepository } from '../../electron/data/ai/repository'
import { temporaryStore } from './helpers'
import type { InsightReport } from '../../src/shared/conversation-insights'
import { currentOverviewContributions } from '../../src/shared/insight-overview'
import { createDataService } from '../../electron/data/service'
import { createDataDispatcher } from '../../electron/data/dispatch'
import { isDiagnosticIdentifier } from '../../src/shared/logging-contract'
import { validateAiCall, validateAiEvent, validateAiResult } from '../../src/shared/ai-validation'
import { aiSchema } from '../../electron/data/ai/schema'
import { purgeConversation } from '../../electron/data/db/purge'

const cleanup: (() => void)[] = []
afterEach(() => { for (const operation of cleanup.splice(0).reverse()) operation() })
async function setup() {
  const temp = temporaryStore(), store = openStore(temp.path)
  cleanup.push(() => { store.close(); temp.cleanup() })
  store.writer.exec(`INSERT INTO conversations(id,title,kind,created_at_ms) VALUES(1,'示例甲','direct',0),(2,'示例乙','direct',0);
    INSERT INTO source_conversations(id,conversation_id,platform,namespace) VALUES(1,1,'example','one'),(2,2,'example','two');
    INSERT INTO memberships(id,conversation_id,source_conversation_id,source_key,display_name) VALUES(1,1,1,'me','本人'),(2,1,1,'other','对方'),(3,2,2,'other','另一人');
    INSERT INTO self_confirmations(conversation_id,member_id,status,source) VALUES(1,1,'confirmed','user');
    INSERT INTO messages(id,conversation_id,member_id,sender_kind,sender_name,kind,text,ordinal) VALUES(1,1,1,'member','本人','text','想听听你的想法',0),(2,1,2,'member','对方','text','我需要一些时间',1),(3,2,3,'member','另一人','text','其他会话的原文',0)`)
  let queue: Promise<unknown> = Promise.resolve()
  const write = <T,>(operation: () => T | Promise<T>): Promise<T> => { const next = queue.then(operation); queue = next.catch(() => {}); return next }
  const repository = createAiRepository(store, write)
  const model = await repository.saveModel({ id: 'example', label: '示例服务', model: 'example-model', baseUrl: 'http://127.0.0.1:1234/v1', contextWindow: 4096, maxTokens: 512, enabled: true }, 'encrypted-example')
  return { store, repository, model, path: temp.path }
}
const report: InsightReport = { format: 'conversation-insights-v1', aboutYou: [], relationship: [{ content: [{ text: '你们会商量安排。' }] }],
  citations: [], limitations: ['仅依据本次聊天。'] }

test('线程排序和置顶按原会话隔离，删除只撤回该线程的回答及用量', async () => {
  const { repository, store } = await setup()
  const first = await repository.createThread('1'), second = await repository.createThread('1'), other = await repository.createThread('2')
  const turn = await repository.createTurn({ threadId: second.id, requestId: '管理', prompt: '虚构提问', referenceIds: [], modelId: 'example' })
  await repository.recordUsage({ ownerKind: 'turn', ownerId: turn.id, requestId: '管理', usage: { outputTokens: 2 } })
  await repository.arrangeThread('1', { id: first.id, targetId: second.id, placement: 'before' })
  await repository.arrangeThread('1', { id: first.id, targetId: second.id, placement: 'before' })
  expect(repository.listThreads('1').map(item => item.id)).toEqual([first.id, second.id])
  await repository.arrangeThread('1', { id: second.id, pinned: true })
  expect(repository.listThreads('1')[0]).toMatchObject({ id: second.id, pinned: true })
  await expect(repository.arrangeThread('2', { id: second.id, targetId: other.id, placement: 'after' })).rejects.toThrow()
  await expect(repository.deleteThread('2', second.id)).rejects.toThrow()
  await repository.deleteThread('1', second.id)
  expect(repository.listThreads('1').map(item => item.id)).toEqual([first.id])
  expect(repository.listThreads('2').map(item => item.id)).toEqual([other.id])
  expect(store.reader.prepare('SELECT * FROM ai_request_usage').all()).toEqual([])
  expect(store.reader.prepare('SELECT id FROM messages').all()).toHaveLength(3)
})

test('turn identity preserves its generating version after rename, disable and restart without exposing credentials', async () => {
  const { repository, store, model, path } = await setup()
  const thread = await repository.openThread('1')
  const turn = await repository.createTurn({ threadId: thread.id, requestId: 'identity', prompt: '问题', referenceIds: [], modelId: model.id })
  await repository.saveTurn(turn.id, { state: 'completed', text: '回答' })
  await repository.saveModel({ ...model, label: '新名称', model: 'changed-model', enabled: false })
  store.close()
  const reopened = openStore(path); cleanup.push(() => reopened.close())
  const restored = createAiRepository(reopened, async operation => operation())
  const value = restored.getThread(thread.id)
  expect(value.turns[0]).toMatchObject({ modelIdentity: { id: 'example', version: 1, label: '示例服务', model: 'example-model' } })
  expect(Object.keys(value.turns[0].modelIdentity!).sort()).toEqual(['id', 'label', 'model', 'version'])
  expect(() => validateAiResult('getThread', value)).not.toThrow()
  reopened.writer.prepare('DELETE FROM ai_model_versions WHERE model_id=? AND version=?').run(model.id, 1)
  expect(restored.getThread(thread.id).turns[0]).toMatchObject({ modelId: 'example', text: '回答' })
  expect(restored.getThread(thread.id).turns[0].modelIdentity).toBeUndefined()
})
async function task(repository: Awaited<ReturnType<typeof setup>>['repository'], requestId = 'confirm') {
  const preparation = await repository.prepareAnalysis({ conversationId: '1', modelId: 'example' }, 1000)
  return repository.confirmAnalysis({ token: preparation.token, requestId }, 1001)
}
function changeSelf(store: Store) { store.writer.exec("UPDATE self_confirmations SET status='revoked'; INSERT INTO self_confirmations(conversation_id,member_id,status,source) VALUES(1,2,'confirmed','user')") }

test('打开对话时不取方法快照，继续提问只取当前回答和最近已完成回答的快照', async () => {
  const { repository, store } = await setup()
  const thread = await repository.openThread('1')
  const ask = (prompt: string) => repository.createTurn({ threadId: thread.id, requestId: prompt, prompt, referenceIds: ['1'], modelId: 'example' })
  const first = await ask('第一次')
  await repository.saveTurn(first.id, { state: 'completed', text: '回答一', checkpoint: 'first' })
  const latest = await ask('第二次')
  await repository.saveTurn(latest.id, { state: 'completed', text: '回答二', checkpoint: 'latest' })
  const failed = await ask('第三次')
  await repository.saveTurn(failed.id, { state: 'failed' })
  const current = await ask('第四次')

  // 临时视图记录 SQLite 实际读取的快照，不依赖查询的 SQL 写法或耗时。
  const reads: string[] = []
  store.reader.function('read_snapshot', (id, snapshot) => { reads.push(String(id)); return snapshot })
  const columns = store.reader.prepare('PRAGMA main.table_info(ai_turns)').all() as { name: string }[]
  const selection = columns.map(({ name }) => name === 'methodology_snapshot' ? 'read_snapshot(id, methodology_snapshot) AS methodology_snapshot' : name)
  store.reader.exec(`CREATE TEMP VIEW ai_turns AS SELECT ${selection.join(',')} FROM main.ai_turns`)

  expect(repository.getThread(thread.id).turns.map(turn => turn.id)).toEqual([first.id, latest.id, failed.id, current.id])
  expect(reads).toEqual([])
  const context = repository.turnContext(current.id)
  expect(context.history.map(message => message.text)).toEqual(['第一次', '回答一', '第二次', '回答二'])
  expect(context.history[0].references?.[0].id).toBe('1')
  expect(context.checkpoint).toBe('latest')
  expect(reads.sort()).toEqual([current.id, latest.id].sort())
})

test('关系来源仅采用已确认本人以外的唯一单聊成员', async () => {
  const { repository, store } = await setup()
  store.writer.exec(`UPDATE conversations SET title='我和装修进度' WHERE id=1;
    INSERT INTO accounts(id,platform,stable_account_key) VALUES(1,'example','me'),(2,'example','friend');
    UPDATE memberships SET account_id=1 WHERE id=1;
    UPDATE memberships SET account_id=2,display_name='貂蝉' WHERE id=2;
    INSERT INTO memberships(id,conversation_id,source_conversation_id,source_key,display_name,account_id) VALUES
      (4,1,1,'alias-me','本人旧称',1),(5,1,1,'alias-friend','貂蝉',2)`)
  const analysis = await task(repository)
  await repository.saveInsightCheckpoint(analysis.id, 'reading', ['1','2'])
  await repository.completeAnalysis(analysis.id, report)
  expect(repository.listAnalyses()[0]).toMatchObject({ counterpartName: '貂蝉', conversationTitle: '我和装修进度' })
  expect(() => validateAiResult('listAnalyses', repository.listAnalyses())).not.toThrow()

  store.writer.exec("UPDATE conversations SET kind='group' WHERE id=1")
  expect(repository.getAnalysis(analysis.id)).not.toHaveProperty('counterpartName')
  store.writer.exec(`UPDATE conversations SET kind='direct' WHERE id=1;
    INSERT INTO memberships(id,conversation_id,source_conversation_id,source_key,display_name) VALUES(6,1,1,'another','貂蝉')`)
  expect(repository.getAnalysis(analysis.id)).not.toHaveProperty('counterpartName')
  store.writer.exec("DELETE FROM memberships WHERE id=6; UPDATE self_confirmations SET status='revoked' WHERE conversation_id=1")
  expect(repository.getAnalysis(analysis.id)).not.toHaveProperty('counterpartName')
})

test('洞察保存来源日期和生成时模型，重启保留置顶，删除只清理指定报告', async () => {
  const { repository, store, model, path } = await setup()
  store.writer.exec('UPDATE messages SET sent_at_ms=1735603200000 WHERE id=1; UPDATE messages SET sent_at_ms=1767196800000 WHERE id=2')
  const first = await task(repository, 'vault-first')
  expect(first).toMatchObject({ createdAtMs: 1001, completedAtMs: null, sourceStartTimeMs: 1735603200000, sourceEndTimeMs: 1767196800000,
    modelIdentity: { id: model.id, version: model.version, label: model.label, model: model.model } })
  await repository.saveInsightCheckpoint(first.id, 'reading', ['1','2'])
  const completed = await repository.completeAnalysis(first.id, report)
  expect(completed.completedAtMs).toBeGreaterThanOrEqual(first.createdAtMs!)
  const second = await task(repository, 'vault-second')
  await repository.saveAnalysis(second.id, { state: 'stopped' })
  await repository.arrangeAnalysis({ id: first.id, pinned: true })
  await repository.saveModel({ ...model, label: '更名后', model: 'new-model', enabled: false })
  store.close()
  const reopened = openStore(path); cleanup.push(() => reopened.close())
  const restored = createAiRepository(reopened, async operation => operation())
  expect(restored.listAnalyses()[0]).toMatchObject({ id: first.id, pinned: true, modelIdentity: { label: model.label, model: model.model } })
  expect(() => validateAiResult('listAnalyses', restored.listAnalyses())).not.toThrow()
  await restored.deleteAnalysis(first.id)
  expect(restored.listAnalyses().map(item => item.id)).toEqual([second.id])
  expect(reopened.reader.prepare('SELECT id FROM messages').all()).toHaveLength(3)
  expect(reopened.reader.prepare('SELECT * FROM ai_analysis_coverage WHERE task_id=?').all(BigInt(first.id))).toEqual([])
  expect(reopened.reader.prepare('SELECT * FROM ai_reports WHERE task_id=?').all(BigInt(first.id))).toEqual([])
})

test('任务缺失的历史时间保持未知，跨会话排序和直接删除活动任务被拒绝', async () => {
  const { repository, store } = await setup()
  const first = await task(repository)
  await expect(repository.deleteAnalysis(first.id)).rejects.toHaveProperty('code', 'ANALYSIS_BUSY')
  await repository.saveAnalysis(first.id, { state: 'stopped' })
  store.writer.prepare('UPDATE ai_analysis_tasks SET created_at_ms=NULL,completed_at_ms=NULL WHERE id=?').run(BigInt(first.id))
  expect(repository.getAnalysis(first.id)).toMatchObject({ createdAtMs: null, completedAtMs: null })
  await expect(repository.arrangeAnalysis({ id: first.id, targetId: '999', placement: 'before' })).rejects.toHaveProperty('code', 'INVALID_LIST_ITEM')
  expect(() => validateAiCall('arrangeAnalysis', [{ id: first.id, pinned: 'yes' }])).toThrow()
  expect(() => validateAiCall('deleteAnalysis', ['../1'])).toThrow()
})

test('independent threads keep their own history, metadata and conversation scope after restart', async () => {
  const { store, repository, path } = await setup()
  expect(repository.listThreads('1')).toEqual([])
  const first = await repository.createThread('1'), second = await repository.createThread('1'), other = await repository.createThread('2')
  expect(new Set([first.id, second.id, other.id]).size).toBe(3)
  const turn = await repository.createTurn({ threadId: first.id, requestId: 'first', prompt: '  我怎样\n 表达关心？  ', referenceIds: ['1'], modelId: 'example' })
  await repository.saveTurn(turn.id, { state: 'completed', text: '第一段回答', checkpoint: 'first-checkpoint' })
  const secondTurn = await repository.createTurn({ threadId: second.id, requestId: 'first', prompt: '另一段独立提问', referenceIds: ['2'], modelId: 'example' })
  expect(repository.turnContext(secondTurn.id)).toMatchObject({ history: [], checkpoint: null, conversationId: '1' })
  expect(repository.listThreads('1').map(thread => thread.id)).toEqual([second.id, first.id])
  expect(repository.listThreads('2').map(thread => thread.id)).toEqual([other.id])
  expect(repository.getThread(first.id)).toMatchObject({ title: '我怎样 表达关心？', createdAtMs: expect.any(Number), updatedAtMs: expect.any(Number), turns: [{ id: turn.id, text: '第一段回答' }] })
  await expect(repository.createTurn({ threadId: other.id, requestId: 'bad', prompt: '跨会话引用', referenceIds: ['1'], modelId: 'example' })).rejects.toHaveProperty('code', 'INVALID_REFERENCE')
  store.close()
  const reopened = openStore(path)
  cleanup.push(() => reopened.close())
  const restored = createAiRepository(reopened, async operation => operation())
  expect(restored.getThread(first.id).turns[0].text).toBe('第一段回答')
  expect(restored.listThreads('1')).toHaveLength(2)
  expect((await restored.openThread('1')).id).toBe(second.id)
  expect(() => validateAiResult('listThreads', restored.listThreads('1'))).not.toThrow()
  expect(() => validateAiResult('createThread', restored.getThread(first.id))).not.toThrow()
})

test('thread titles remain the first prompt and the compatibility opener creates only one initial thread', async () => {
  const { repository } = await setup()
  const opened = await Promise.all([repository.openThread('1'), repository.openThread('1')])
  expect(opened[0].id).toBe(opened[1].id)
  const turn = await repository.createTurn({ threadId: opened[0].id, requestId: 'long', prompt: '😀'.repeat(45), referenceIds: [], modelId: 'example' })
  expect(repository.getThread(opened[0].id).title).toBe('😀'.repeat(40) + '…')
  await repository.saveTurn(turn.id, { state: 'completed', text: '完成' })
  await repository.createTurn({ threadId: opened[0].id, requestId: 'next', prompt: '后续问题', referenceIds: [], modelId: 'example' })
  expect(repository.getThread(opened[0].id).title).toBe('😀'.repeat(40) + '…')
  expect(() => repository.listThreads('999')).toThrow()
  await expect(repository.createThread('999')).rejects.toThrow()
})

test('schema four thread migration preserves original ids, turns, usage and deleted-id high water mark', async () => {
  const temp = temporaryStore(), old = new Database(temp.path)
  cleanup.push(() => temp.cleanup())
  old.exec(schema); old.exec(selfOptOutSchema); old.exec(importStateSchema); old.exec(aiSchema)
  old.exec(`PRAGMA user_version=4;
    INSERT INTO conversations(id,title,kind,created_at_ms) VALUES(1,'旧会话','direct',0);
    INSERT INTO ai_models VALUES('example',1,'{}',NULL);
    INSERT INTO ai_threads(id,conversation_id) VALUES(7,1);
    INSERT INTO ai_turns(id,thread_id,request_id,prompt,reference_ids,model_id,model_version,self_fingerprint,text,state) VALUES(11,7,'old','旧的第一条提问','[]','example',1,'old','旧回答','completed');
    INSERT INTO ai_request_usage VALUES('turn',11,'old','{"inputTokens":3,"outputTokens":4}');
    UPDATE sqlite_sequence SET seq=90 WHERE name='ai_threads'`)
  old.close()
  const store = openStore(temp.path); cleanup.push(() => store.close())
  const repository = createAiRepository(store, async operation => operation())
  expect(repository.getThread('7')).toMatchObject({ id: '7', conversationId: '1', title: '旧的第一条提问', createdAtMs: 0, updatedAtMs: 0, turns: [{ id: '11', text: '旧回答', usage: { inputTokens: 3, outputTokens: 4 } }] })
  expect(BigInt((await repository.createThread('1')).id)).toBeGreaterThan(90n)
  expect(repository.listThreads('1')).toHaveLength(2)
  expect(store.writer.pragma('foreign_key_check')).toEqual([])
  expect(store.writer.pragma('foreign_keys', { simple: true })).toBe(1n)
})

test('deleting an imported conversation removes every AI thread and preserves other conversations', async () => {
  const { repository, store } = await setup()
  const first = await repository.createThread('1'), second = await repository.createThread('1'), other = await repository.createThread('2')
  for (const thread of [first, second, other]) {
    const turn = await repository.createTurn({ threadId: thread.id, requestId: 'one', prompt: '示例问题', referenceIds: [], modelId: 'example' })
    await repository.recordUsage({ ownerKind: 'turn', ownerId: turn.id, requestId: 'one', usage: { outputTokens: 5 } })
  }
  purgeConversation(store, '1')
  expect(store.reader.prepare('SELECT id FROM ai_threads').all()).toEqual([{ id: BigInt(other.id) }])
  expect(repository.getThread(other.id).turns).toHaveLength(1)
  expect(store.reader.prepare('SELECT count(*) AS n FROM ai_request_usage').get()).toEqual({ n: 1n })
  expect(store.writer.pragma('foreign_key_check')).toEqual([])
})

test('unknown model capacity stays unset across validation, storage and version snapshots', async () => {
  const { repository, model } = await setup()
  const input = { id: model.id, label: model.label, model: model.model, baseUrl: model.baseUrl, enabled: true, contextWindow: null, maxTokens: null, maxInputTokens: 16000 }
  expect(() => validateAiCall('saveModel', [input])).not.toThrow()
  const saved = await repository.saveModel(input as never)
  expect(saved).toMatchObject({ contextWindow: null, maxTokens: null, maxInputTokens: 16000 })
  expect(repository.modelSecret(model.id, saved.version).model).toEqual(saved)
  expect(() => validateAiResult('listModels', [saved])).not.toThrow()
})

test('generation statistics preserve reported total input and attempt timestamps', async () => {
  const { repository } = await setup(), thread = await repository.openThread('1')
  const turn = await repository.createTurn({ threadId: thread.id, requestId: 'usage', prompt: '示例提问', referenceIds: [], modelId: 'example' })
  const usage = { inputTokens: 200, totalInputTokens: 1000, outputTokens: 100, cacheReadTokens: 800, firstTokenMs: 9000, durationMs: 10000, startedAt: 1000, completedAt: 11000 }
  await repository.recordUsage({ ownerKind: 'turn', ownerId: turn.id, requestId: 'usage', usage })
  const result = repository.getThread(thread.id)
  expect(result.turns[0].usage).toMatchObject(usage)
  expect(() => validateAiResult('getThread', result)).not.toThrow()
})

test('analysis preparation is local and confirmations are idempotent with a fixed source snapshot', async () => {
  const { store, repository } = await setup()
  const preparation = await repository.prepareAnalysis({ conversationId: '1', modelId: 'example' }, 1000)
  expect(repository.listAnalyses()).toEqual([])
  store.writer.exec("INSERT INTO messages(id,conversation_id,sender_kind,sender_name,kind,text,ordinal) VALUES(4,1,'unknown','','text','后来导入',2)")
  const first = await repository.confirmAnalysis({ token: preparation.token, requestId: 'same' }, 1001)
  expect((await repository.confirmAnalysis({ token: preparation.token, requestId: 'same' }, 999999)).id).toBe(first.id)
  expect(first.totalMessages).toBe(2)
  expect(repository.analysisContext(first.id).snapshot.sources.map(source => source.messageId)).toEqual(['1', '2'])
  await expect(repository.confirmAnalysis({ token: preparation.token, requestId: 'different' }, 1002)).rejects.toHaveProperty('code')
  const another = await repository.prepareAnalysis({ conversationId: '1', modelId: 'example' }, 1002)
  await expect(repository.confirmAnalysis({ token: another.token, requestId: 'second' }, 1003)).rejects.toMatchObject({ code: 'ANALYSIS_BUSY' })
})

test('超限范围显示实际条数，按日期缩小至 50,000 条可以准备并确认', async () => {
  const { store, repository } = await setup()
  const input = { conversationId: '1', modelId: 'example' }
  store.writer.exec(`UPDATE messages SET sent_at_ms=0 WHERE id=1;
    WITH RECURSIVE extra(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM extra WHERE n<49999)
    INSERT INTO messages(conversation_id,member_id,sender_kind,sender_name,kind,text,ordinal,sent_at_ms)
    SELECT 1,1,'member','本人','text','示例消息',n+1,0 FROM extra`)
  expect(repository.previewInsightScope({ conversationId: '1' }).analyzableMessages).toBe(50_001)
  await expect(repository.prepareAnalysis(input)).rejects.toMatchObject({
    code: 'INSIGHT_SCOPE_TOO_LARGE', action: '单次洞察最多支持 50,000 条消息，请缩小日期范围后分段分析。',
  })
  const scope = { kind: 'dates', startDate: '1970-01-01', endDate: '1970-01-01', timezone: 'UTC' } as const
  const preparation = await repository.prepareAnalysis({ ...input, scope })
  expect(preparation.analyzableMessages).toBe(50_000)
  await expect(repository.confirmAnalysis({ token: preparation.token, requestId: 'at-limit' }))
    .resolves.toMatchObject({ totalMessages: 50_000, scope, state: 'queued' })
}, 30_000)

test.each(['准备条数', '快照来源'])('确认时拒绝超限的%s，不创建任务', async field => {
  const { store, repository } = await setup()
  const { token } = await repository.prepareAnalysis({ conversationId: '1', modelId: 'example' })
  if (field === '准备条数') {
    store.writer.prepare("UPDATE ai_preparations SET data=json_set(data,'$.analyzableMessages',50001,'$.totalMessages',50001) WHERE token=?").run(token)
  } else {
    const { source } = store.reader.prepare("SELECT json_extract(insight_snapshot,'$.sources[0]') AS source FROM ai_preparations WHERE token=?").get(token) as { source: string }
    const sources = Array(50_001).fill(JSON.parse(source))
    store.writer.prepare("UPDATE ai_preparations SET insight_snapshot=json_set(insight_snapshot,'$.sources',json(?)) WHERE token=?").run(JSON.stringify(sources), token)
  }
  await expect(repository.confirmAnalysis({ token, requestId: 'oversized' })).rejects.toMatchObject({
    code: 'INSIGHT_SCOPE_TOO_LARGE', action: '单次洞察最多支持 50,000 条消息，请缩小日期范围后分段分析。',
  })
  expect(repository.listAnalyses()).toEqual([])
})

test('超限错误可写入诊断日志', () => {
  expect(isDiagnosticIdentifier('INSIGHT_SCOPE_TOO_LARGE')).toBe(true)
})

test('超限的存量任务仍可查看、列出、读取报告和继续洞察', async () => {
  const { store, repository } = await setup()
  const completed = await task(repository, 'legacy-report')
  await repository.saveInsightCheckpoint(completed.id, 'reading', ['1', '2'])
  await repository.completeAnalysis(completed.id, report)
  const paused = await task(repository, 'legacy-paused')
  await repository.saveAnalysis(paused.id, { state: 'stopped' })

  const sources = Array.from({ length: 50_001 }, (_, i) => ({ messageId: String(i + 1), revision: 'saved', originalRevision: 'original' }))
  store.writer.prepare('UPDATE ai_insight_snapshots SET sources=?').run(JSON.stringify(sources))
  store.writer.exec('UPDATE ai_analysis_tasks SET total_messages=50001')
  expect(repository.getAnalysis(paused.id)).toMatchObject({ state: 'stopped', totalMessages: 50_001 })
  expect(repository.listAnalyses()).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: completed.id, totalMessages: 50_001 }),
    expect.objectContaining({ id: paused.id, totalMessages: 50_001 }),
  ]))
  expect(repository.getReport(completed.id)).toEqual(report)
  await expect(repository.resumeAnalysis(paused.id)).resolves.toMatchObject({ state: 'queued', totalMessages: 50_001 })
})
test('changed identity, configuration and expired confirmations require preparing again', async () => {
  for (const change of ['identity', 'model', 'expiry'] as const) {
    const { store, repository, model } = await setup()
    const preparation = await repository.prepareAnalysis({ conversationId: '1', modelId: 'example' }, 1000)
    if (change === 'identity') changeSelf(store)
    if (change === 'model') await repository.saveModel({ ...model, label: '已更改' })
    await expect(repository.confirmAnalysis({ token: preparation.token, requestId: 'confirm' }, change === 'expiry' ? 999999 : 1001)).rejects.toHaveProperty('code')
    expect(repository.listAnalyses()).toEqual([])
  }
})
test('turns reject cross-conversation references and store original sources with idempotent user turns', async () => {
  const { repository } = await setup(), thread = await repository.openThread('1')
  await expect(repository.createTurn({ threadId: thread.id, requestId: 'bad', prompt: '解释这段', referenceIds: ['3'], modelId: 'example' })).rejects.toMatchObject({ code: 'INVALID_REFERENCE' })
  const input = { threadId: thread.id, requestId: 'good', prompt: '解释这段', referenceIds: ['1'], modelId: 'example' }
  const turn = await repository.createTurn(input)
  expect((await repository.createTurn(input)).id).toBe(turn.id)
  expect(repository.getThread(thread.id).turns).toHaveLength(1)
  expect(repository.turnContext(turn.id).references[0]).toMatchObject({ text: '想听听你的想法', isSelf: true })
})
test('checkpoints count unique source coverage and replace cumulative request usage', async () => {
  const { repository } = await setup(), analysis = await task(repository)
  await repository.recordUsage({ ownerKind: 'analysis', ownerId: analysis.id, requestId: 'failed-request', usage: { outputTokens: 10 } })
  await repository.recordUsage({ ownerKind: 'analysis', ownerId: analysis.id, requestId: 'failed-request', usage: { outputTokens: 20 } })
  for (let attempt = 0; attempt < 2; attempt++) {
    await repository.recordUsage({ ownerKind: 'analysis', ownerId: analysis.id, requestId: 'retry-request', usage: { outputTokens: 30 } })
    await repository.saveInsightCheckpoint(analysis.id, 'partial', ['1'])
  }
  expect(repository.getAnalysis(analysis.id)).toMatchObject({ analyzedMessages: 1, usage: { outputTokens: 50 } })
  await repository.saveInsightCheckpoint(analysis.id, 'reading', ['1', '2'])
  expect(repository.getAnalysis(analysis.id).analyzedMessages).toBe(2)
  expect(repository.getAnalysis(analysis.id).usage.outputTokens).toBe(50)
})
test('invalid reports never publish completion or overwrite the previous valid result', async () => {
  const { repository } = await setup(), analysis = await task(repository)
  await expect(repository.completeAnalysis(analysis.id, report)).rejects.toHaveProperty('code')
  await repository.saveInsightCheckpoint(analysis.id, 'reading', ['1', '2'])
  await expect(repository.completeAnalysis(analysis.id, { ...report, relationship: [{ content: [{ text: '未绑定的引用', citationId: 'missing' }] }] })).rejects.toHaveProperty('code')
  expect(repository.getAnalysis(analysis.id).state).not.toBe('completed')
  await repository.completeAnalysis(analysis.id, report)
  expect(repository.getReport(analysis.id)).toEqual(report)
  const second = await task(repository, 'second')
  await repository.saveAnalysis(second.id, { state: 'failed' })
  expect(repository.getReport(analysis.id)).toEqual(report)
})

test('identity changes invalidate results and prevent old source history from entering the next context', async () => {
  const { store, repository } = await setup(), analysis = await task(repository)
  await repository.saveInsightCheckpoint(analysis.id, 'reading', ['1', '2'])
  await repository.completeAnalysis(analysis.id, report)
  const thread = await repository.openThread('1'), first = await repository.createTurn({ threadId: thread.id, requestId: 'one', prompt: '看看这段', referenceIds: ['1'], modelId: 'example' })
  await repository.saveTurn(first.id, { state: 'completed', text: '曾引用旧身份原文', checkpoint: 'native-old' })
  changeSelf(store)
  expect(repository.getAnalysis(analysis.id).valid).toBe(false)
  expect(repository.getReport(analysis.id)).toEqual(report)
  expect(currentOverviewContributions(repository.listAnalyses())).toEqual([])
  const next = await repository.createTurn({ threadId: thread.id, requestId: 'two', prompt: '重新讨论', referenceIds: [], modelId: 'example' })
  expect(repository.turnContext(next.id)).toMatchObject({ history: [], profile: null, checkpoint: null })
})

test('删除会话只撤回该会话的洞察判断，暂停和失败任务不影响已保存报告', async () => {
  const { store, repository } = await setup()
  store.writer.exec("INSERT INTO self_confirmations(conversation_id,member_id,status,source) VALUES(2,3,'confirmed','user')")
  for (const conversationId of ['1', '2']) {
    const prep = await repository.prepareAnalysis({ conversationId, modelId: 'example' })
    const saved = await repository.confirmAnalysis({ token: prep.token, requestId: 'report-' + conversationId })
    const { sources } = repository.analysisContext(saved.id).snapshot
    const { messageId, revision } = sources[0]
    await repository.saveInsightCheckpoint(saved.id, 'complete', sources.map(source => source.messageId))
    await repository.completeAnalysis(saved.id, { ...report, judgments: [{ dimension: 'JP', direction: 'J', text: '会先商量安排。',
      supportingSources: [{ messageId, revision }], counterexampleSources: [], alternativeExplanations: [], limitations: [] }] })
  }
  const before = currentOverviewContributions(repository.listAnalyses())
  expect(before.map(entry => entry.conversationId)).toEqual(['1', '2'])
  const next = await task(repository, 'next')
  await repository.saveAnalysis(next.id, { state: 'stopped' })
  expect(currentOverviewContributions(repository.listAnalyses())).toEqual(before)
  await repository.resumeAnalysis(next.id)
  await repository.saveAnalysis(next.id, { state: 'failed' })
  expect(currentOverviewContributions(repository.listAnalyses())).toEqual(before)
  purgeConversation(store, '1')
  expect(currentOverviewContributions(repository.listAnalyses())).toEqual([before[1]])
})

test('旧任务的未知失败指引在重读时统一展示，原始记录仍可追溯', async () => {
  const { repository, store } = await setup()
  const analysis = await task(repository)
  const legacy = '保存报告失败。模型请求失败，原因未知。请查看本次操作记录，核对服务状态后重试。'
  await repository.saveAnalysis(analysis.id, { state: 'failed', error: legacy })
  expect(repository.getAnalysis(analysis.id).error).toBe('发生未知错误')
  const saved = store.reader.prepare('SELECT error FROM ai_analysis_tasks WHERE id=?').get(analysis.id)
  expect(saved).toEqual({ error: legacy })
})

test.each([2001, 4096])('洞察和对话错误在数据库和进程边界均保留 %i 个 UTF-16 单元', async length => {
  const { repository } = await setup()
  const analysis = await task(repository)
  const thread = await repository.openThread('1')
  const turn = await repository.createTurn({ threadId: thread.id, requestId: 'error-length', prompt: '示例', referenceIds: [], modelId: 'example' })
  const error = '错'.repeat(length - 2) + '😀'
  const overLimit = 'x'.repeat(4097)
  await expect(repository.saveAnalysis(analysis.id, { error: overLimit })).rejects.toHaveProperty('code', 'INVALID_ARGUMENT')
  await expect(repository.saveTurn(turn.id, { error: overLimit })).rejects.toHaveProperty('code', 'INVALID_ARGUMENT')
  const failedAnalysis = await repository.saveAnalysis(analysis.id, { state: 'failed', error })
  const failedTurn = await repository.saveTurn(turn.id, { state: 'failed', error })
  for (const [kind, method, snapshot] of [['analysis', 'getAnalysis', failedAnalysis], ['turn', 'sendTurn', failedTurn]] as const) {
    expect(snapshot.error).toBe(error)
    expect(() => validateAiResult(method, snapshot)).not.toThrow()
    expect(() => validateAiEvent({ kind, snapshot })).not.toThrow()
    expect(() => validateAiResult(method, { ...snapshot, error: overLimit })).toThrow()
    expect(() => validateAiEvent({ kind, snapshot: { ...snapshot, error: overLimit } })).toThrow()
  }
})

test('同一洞察连续失败时重开资料库仍可定位本次操作记录', async () => {
  const { repository, store, path } = await setup()
  const analysis = await task(repository)
  const first = { failureOperationId: crypto.randomUUID(), failureAtMs: 1000 }
  await repository.saveAnalysis(analysis.id, { state: 'failed', error: '请检查模型连接。', ...first })
  store.close()
  const reopened = openStore(path)
  cleanup.push(() => reopened.close())
  const restored = createAiRepository(reopened, async operation => operation())
  const failed = restored.getAnalysis(analysis.id)
  expect(failed).toMatchObject(first)
  expect(() => validateAiResult('getAnalysis', failed)).not.toThrow()
  const resumed = await restored.resumeAnalysis(analysis.id)
  expect(resumed.failureOperationId).toBeUndefined()
  expect(resumed.failureAtMs).toBeUndefined()
  const second = { failureOperationId: crypto.randomUUID(), failureAtMs: 2000 }
  await restored.saveAnalysis(analysis.id, { state: 'failed', error: '请检查模型密钥。', ...second })
  expect(restored.listAnalyses()[0]).toMatchObject(second)
})

test('restart preserves saved coverage, interrupts active work and ignores late terminal callbacks', async () => {
  const { store, repository } = await setup(), analysis = await task(repository)
  await repository.saveInsightCheckpoint(analysis.id, 'reading', ['1'])
  const thread = await repository.openThread('1'), turn = await repository.createTurn({ threadId: thread.id, requestId: 'one', prompt: '继续', referenceIds: [], modelId: 'example' })
  await repository.saveTurn(turn.id, { state: 'running', text: '部分文字' })
  const fresh = createAiRepository(store, async operation => operation())
  await fresh.recover()
  expect(fresh.getAnalysis(analysis.id)).toMatchObject({ state: 'interrupted', analyzedMessages: 1 })
  expect(fresh.getThread(thread.id).turns[0]).toMatchObject({ state: 'interrupted', text: '部分文字' })
  await fresh.saveAnalysis(analysis.id, { state: 'running' })
  await fresh.saveTurn(turn.id, { state: 'completed', text: '过期回调' })
  expect(fresh.getAnalysis(analysis.id).state).toBe('interrupted')
  expect(fresh.getThread(thread.id).turns[0].text).toBe('部分文字')
})
test('schema three upgrades preserve imported sources and failed upgrades roll back', async () => {
  for (const conflict of [false, true]) {
    const temp = temporaryStore(), old = new Database(temp.path)
    old.exec(schema); old.exec(selfOptOutSchema); old.exec(importStateSchema)
    old.exec("PRAGMA user_version=3; INSERT INTO conversations(id,title,kind,created_at_ms) VALUES(1,'保留', 'direct',0); INSERT INTO messages(conversation_id,sender_kind,sender_name,kind,text,ordinal) VALUES(1,'unknown','','text','保留原文',0)")
    if (conflict) old.exec('CREATE TABLE ai_models(marker TEXT)')
    old.close()
    try {
      if (conflict) {
        expect(() => openStore(temp.path)).toThrow()
        const unchanged = new Database(temp.path)
        expect(unchanged.pragma('user_version', { simple: true })).toBe(3)
        expect(unchanged.prepare('SELECT text FROM messages').get()).toEqual({ text: '保留原文' }); unchanged.close()
      } else {
        const upgraded = openStore(temp.path)
        expect(upgraded.reader.prepare('SELECT text FROM messages').get()).toEqual({ text: '保留原文' })
        expect(upgraded.writer.pragma('foreign_key_check')).toEqual([]); upgraded.close()
      }
    } finally { temp.cleanup() }
  }
})

test('internal storage dispatch rejects unknown operations and shares the import writer queue', async () => {
  const { store, repository, path } = await setup()
  const service = createDataService({ store, appDataDirectory: path })
  await service.ready
  const dispatch = createDataDispatcher(store, service, repository)
  expect(await dispatch('aiStorage', ['listModels', []])).toHaveLength(1)
  for (const payload of [['constructor', []], ['modelSecret', []], ['recover', ['extra']], ['listModels', [], 'extra']]) {
    await expect(dispatch('aiStorage', payload)).rejects.toHaveProperty('code')
  }
  await service.write(() => { store.writer.prepare("UPDATE conversations SET title='队列中修改' WHERE id=1").run() })
  expect((await repository.prepareAnalysis({ conversationId: '1', modelId: 'example' })).title).toBe('队列中修改')
})

test('identity changes during a response reject its completion and preserve the previous text', async () => {
  const { store, repository } = await setup(), thread = await repository.openThread('1')
  const turn = await repository.createTurn({ threadId: thread.id, requestId: 'one', prompt: '解释选区', referenceIds: ['1'], modelId: 'example' })
  await repository.saveTurn(turn.id, { state: 'running', text: '已返回文字' })
  changeSelf(store)
  await expect(repository.saveTurn(turn.id, { state: 'completed', text: '晚到的旧身份回答' })).rejects.toMatchObject({ code: 'IDENTITY_CHANGED' })
  expect(repository.getThread(thread.id).turns[0].text).toBe('已返回文字')
})

test('confirmations and interrupted analysis cannot mix results from different prompt versions', async () => {
  const { store, repository } = await setup()
  const preparation = await repository.prepareAnalysis({ conversationId: '1', modelId: 'example' }, 1000)
  store.writer.prepare('UPDATE ai_preparations SET prompt_version=? WHERE token=?').run('previous-instructions', preparation.token)
  await expect(repository.confirmAnalysis({ token: preparation.token, requestId: 'stale-confirmation' }, 1001)).rejects.toMatchObject({ code: 'PROMPT_CHANGED' })
  expect(repository.listAnalyses()).toEqual([])
  const analysis = await task(repository)
  await repository.saveInsightCheckpoint(analysis.id, 'reading', ['1'])
  await repository.saveAnalysis(analysis.id, { state: 'interrupted' })
  store.writer.prepare('UPDATE ai_analysis_tasks SET prompt_version=? WHERE id=?').run('previous-instructions', BigInt(analysis.id))
  expect(() => repository.analysisContext(analysis.id)).toThrowError(expect.objectContaining({ code: 'PROMPT_CHANGED' }))
  await expect(repository.resumeAnalysis(analysis.id)).rejects.toMatchObject({ code: 'PROMPT_CHANGED' })
  expect(repository.getAnalysis(analysis.id)).toMatchObject({ state: 'interrupted', analyzedMessages: 1 })
})


test('更换服务商保留断点与进度，并冻结每笔用量所属的模型版本', async () => {
  const { repository, store } = await setup()
  const original = await task(repository, 'switch-provider')
  const checkpoint = JSON.stringify({ version: 'pi-insight-v1', taskId: original.id, checkpoint: 'saved-leaf', coverage: { coveredMessageIds: ['1'], partial: {} } })
  await repository.saveInsightCheckpoint(original.id, checkpoint, ['1'], 2000)
  await repository.recordUsage({ ownerKind: 'analysis', ownerId: original.id, requestId: 'old-request', usage: { totalInputTokens: 100, outputTokens: 10 } })
  await repository.saveAnalysis(original.id, { state: 'failed', error: '额度耗尽' })
  const replacement = await repository.saveModel({ id: 'other-provider', label: '另一服务商', model: 'example-model', baseUrl: 'http://localhost:9876/v1', contextWindow: 2048, maxTokens: 512, enabled: true }, 'encrypted-other')
  await repository.resumeAnalysis(original.id, { modelId: replacement.id, version: replacement.version, thinkingLevel: 'low' })
  expect(repository.getAnalysis(original.id)).toMatchObject({ id: original.id, modelId: replacement.id, thinkingLevel: 'low', analyzedMessages: 1, elapsedMs: 2000, state: 'queued' })
  expect(repository.analysisContext(original.id)).toMatchObject({ checkpoint, model: replacement, modelSessionKey: JSON.stringify([replacement.id, replacement.version, 'low']) })
  await repository.recordUsage({ ownerKind: 'analysis', ownerId: original.id, requestId: 'new-request', usage: { totalInputTokens: 50, outputTokens: 5 } })
  expect(store.reader.prepare('SELECT request_id,model_id,model_version FROM ai_request_usage ORDER BY request_id').all()).toEqual([
    { request_id: 'new-request', model_id: replacement.id, model_version: 1n }, { request_id: 'old-request', model_id: 'example', model_version: 1n },
  ])
  const history = store.reader.prepare('SELECT model_history FROM ai_analysis_tasks WHERE id=?').get(original.id) as { model_history: string }
  expect(JSON.parse(history.model_history).map((entry: { id: string }) => entry.id)).toEqual(['example', replacement.id])
})

test('无效或已更新的替换模型不会改变原任务与断点', async () => {
  const { repository } = await setup()
  const original = await task(repository, 'invalid-switch')
  await repository.saveInsightCheckpoint(original.id, 'saved-checkpoint', ['1'], 2000)
  await repository.saveAnalysis(original.id, { state: 'failed', error: '额度耗尽' })
  const before = repository.getAnalysis(original.id)
  await expect(repository.resumeAnalysis(original.id, { modelId: 'missing', version: 1 })).rejects.toMatchObject({ code: 'INVALID_MODEL' })
  await expect(repository.resumeAnalysis(original.id, { modelId: 'example', version: 999 })).rejects.toMatchObject({ code: 'MODEL_CHANGED' })
  expect(repository.getAnalysis(original.id)).toEqual(before)
  expect(repository.analysisContext(original.id).checkpoint).toBe('saved-checkpoint')
  expect(() => validateAiCall('continueAnalysis', [original.id, { modelId: 'example', version: 2, thinkingLevel: 'low' }])).not.toThrow()
  for (const version of [undefined, 0, -1, 1.5, '2']) {
    expect(() => validateAiCall('continueAnalysis', [original.id, { modelId: 'example', version }])).toThrow()
  }
})


test('相同模型再次切换思考强度产生新的容量标识', async () => {
  const { repository } = await setup()
  const original = await task(repository, 'switch-thinking')
  await repository.saveAnalysis(original.id, { state: 'failed' })
  await repository.resumeAnalysis(original.id, { modelId: 'example', version: 1, thinkingLevel: 'off' })
  const first = repository.analysisContext(original.id).modelSessionKey
  await repository.saveAnalysis(original.id, { state: 'stopped' })
  await repository.resumeAnalysis(original.id, { modelId: 'example', version: 1, thinkingLevel: 'high' })
  expect(repository.analysisContext(original.id).modelSessionKey).not.toBe(first)
})

test('升级旧资料库为已有请求补齐原模型归属，断点和用量保持原值', async () => {
  const { repository, store, path } = await setup()
  const analysis = await task(repository, 'migration-model-attribution')
  await repository.saveInsightCheckpoint(analysis.id, 'saved-v16-checkpoint', ['1'], 1234)
  await repository.recordUsage({ ownerKind: 'analysis', ownerId: analysis.id, requestId: 'original', usage: { totalInputTokens: 100, outputTokens: 10 } })
  await repository.saveAnalysis(analysis.id, { state: 'failed' })
  store.writer.exec('DROP TABLE ai_insight_evidence_cards; ALTER TABLE ai_request_usage DROP COLUMN model_id; ALTER TABLE ai_request_usage DROP COLUMN model_version; ALTER TABLE ai_analysis_tasks DROP COLUMN model_history; PRAGMA user_version=16;')
  store.close()
  const reopened = openStore(path); cleanup.push(() => reopened.close())
  const restored = createAiRepository(reopened, async operation => operation())
  expect(restored.analysisContext(analysis.id).checkpoint).toBe('saved-v16-checkpoint')
  expect(restored.getAnalysis(analysis.id)).toMatchObject({ analyzedMessages: 1, elapsedMs: 1234, usage: { totalInputTokens: 100, outputTokens: 10 } })
  expect(reopened.reader.prepare('SELECT model_id,model_version FROM ai_request_usage').get()).toEqual({ model_id: 'example', model_version: 1n })
})
