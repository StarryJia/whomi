import { modelInsightMarkdown } from './insight-report-fixture'
import { beforeAll, expect, onTestFinished, test, vi } from 'vitest'
import { BoundaryError } from '../../src/shared/desktop-validation'
import { defaultProcessing } from '../../src/shared/settings-contract'
import { attachFailure } from '../../src/shared/log-emitter'
import { ProviderObservation } from '../../electron/agent/request-diagnostics'
import { createAiRepository } from '../../electron/data/ai/repository'
import { openStore } from '../../electron/data/db/open'
import { createAiService } from '../../electron/main/ai-service'
import { temporaryStore } from './helpers'

beforeAll(async () => { await import('@earendil-works/pi-coding-agent') }, 30000)

const originals = ['这周我来约。', '周三可以。', '先看时间，再定。', '再不答应，我就把私聊发出去。', '这次交给你来约。', '那我来联系。']

async function setup() {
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
  originals.forEach((original, i) => insert.run(i + 1, i % 2 + 1, i % 2 ? '对方' : '本人', original, i, i * 86400000))
  const model = { id: 'first', model: 'local', label: '本机模拟', baseUrl: 'http://localhost/v1', contextWindow: 32000, maxTokens: 1000, enabled: true }
  await db.saveModel(model, 'example')
  const prepared = await db.prepareAnalysis({ conversationId: '1', modelId: 'first' })
  const task = await db.confirmAnalysis({ token: prepared.token, requestId: 'direct-test' })
  const taskId = task.id
  return { taskId, db: () => db,
    reopen() { store.close(); store = openStore(temp.path); db = connect() } }
}

const checkpoint = {
  version: 'pi-insight-v1', taskId: '1', checkpoint: 'saved-leaf', processing: defaultProcessing,
  coverage: { coveredMessageIds: ['1'], partial: {} }, requests: 1, input: 100, output: 20, stalled: 0,
}

test.each([
  ['旧分段', { version: 'segmented-insight-v1' }], ['未知版本', { version: 'unknown-version' }],
  ['缺少版本', { version: undefined }], ['内容损坏', null], ['任务不符', { taskId: '2' }],
  ['缺少阅读进度', { coverage: undefined }], ['缺少计数', { requests: undefined }],
  ['缺少隐私快照', { processing: undefined }], ['隐私快照损坏', { processing: { ...defaultProcessing, anonymize: 'yes' } }],
  ['重复计数', { coverage: { coveredMessageIds: ['1', '1'], partial: {} } }],
] as const)('重开资料库时识别不兼容的断点并保留原有进度，%s', async (_, change) => {
  const f = await setup()
  const saved = change === null ? '{' : JSON.stringify({ ...checkpoint, taskId: f.taskId, ...change })
  await f.db().saveInsightCheckpoint(f.taskId, saved, ['1'])
  await f.db().saveAnalysis(f.taskId, { state: 'stopped' })
  f.reopen()
  const progress = { state: 'stopped', analyzedMessages: 1, restartRequired: true }
  expect(f.db().getAnalysis(f.taskId)).toMatchObject(progress)
  expect(f.db().listAnalyses('1')).toMatchObject([progress])
  const run = vi.fn()
  const service = createAiService({ storage: (method, args) => Reflect.apply(Reflect.get(f.db(), method), f.db(), args),
    secrets: { encrypt: String, decrypt: String }, runtime: { run } })
  try {
    for (const replacement of [undefined, { modelId: 'first', version: 1 }]) {
      await expect(service.continueAnalysis(f.taskId, replacement)).rejects.toMatchObject({
        code: 'INVALID_INSIGHT_CHECKPOINT', action: '请在原会话中选择「再次洞察」。',
      })
    }
    expect(run).not.toHaveBeenCalled()
    expect(f.db().analysisContext(f.taskId)).toMatchObject({ task: { state: 'stopped', analyzedMessages: 1 }, checkpoint: saved })
  } finally { await service.close() }
})

test('重开资料库时尚无断点，也要检查任务创建时的隐私规则', async () => {
  const f = await setup()
  await f.db().saveAnalysis(f.taskId, { state: 'stopped' })
  f.reopen()
  const run = vi.fn()
  const service = createAiService({ storage: (method, args) => Reflect.apply(Reflect.get(f.db(), method), f.db(), args),
    processing: async () => ({ settings: { ...defaultProcessing, rules: ['url'] }, members: [] }),
    secrets: { encrypt: String, decrypt: String }, runtime: { run } })
  try {
    await expect(service.continueAnalysis(f.taskId)).rejects.toMatchObject({ code: 'PROCESSING_CHANGED' })
    expect(run).not.toHaveBeenCalled()
    expect(f.db().getAnalysis(f.taskId).state).toBe('stopped')
  } finally { await service.close() }
})

test.each([null, 'pi-insight-v1'])('隐私快照保护更强时仍按原规则接续，版本 %s', async version => {
  const f = await setup()
  if (version) await f.db().saveInsightCheckpoint(f.taskId, JSON.stringify({ ...checkpoint, taskId: f.taskId }), ['1'])
  await f.db().saveAnalysis(f.taskId, { state: 'stopped' })
  expect(f.db().getAnalysis(f.taskId).restartRequired).toBeFalsy()
  expect(f.db().listAnalyses('1')[0].restartRequired).toBeFalsy()
  const run = vi.fn().mockRejectedValue(new Error('合成模型拒绝请求'))
  const service = createAiService({ storage: (method, args) => Reflect.apply(Reflect.get(f.db(), method), f.db(), args),
    processing: async () => ({ settings: { ...defaultProcessing, anonymize: false, rules: ['email'] }, members: [] }),
    secrets: { encrypt: String, decrypt: String }, runtime: { run } })
  try {
    expect((await service.continueAnalysis(f.taskId)).state).toBe('queued')
    await service.idle()
    expect(run.mock.calls[0][0].checkpoint).toBe(version ? checkpoint.checkpoint : null)
    expect(run.mock.calls[0][0].insightSession.processing).toEqual(defaultProcessing)
  } finally { await service.close() }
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

test.each(['retry', 'delete'])('最终写入恢复后 %s 会清除 SQLite 任务的临时失败状态', async action => {
  const f = await setup()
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
    runtime: { run: async (_, { insight }) => {
      if (diskFull) throw new TypeError('Missing internal field')
      started.resolve()
      await finish.promise
      const page = await insight!.read({}, 4000)
      await insight!.record({ type: 'requestStart', kind: 'inference', requestId: 'report' })
      await insight!.record({ type: 'request', kind: 'inference', requestId: 'report', success: true, spans: page.spans,
        usage: {}, checkpoint: 'report' })
      const scene = '[后来请 ta 联系](cite:5)。'
      return { text: modelInsightMarkdown({ personal: scene, relationship: scene }), usage: {}, checkpoint: 'report' }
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
