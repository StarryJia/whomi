import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, onTestFinished, test, vi } from 'vitest'
import { createLogJournal } from '../../electron/main/logging/journal'
import { createJournalOperations } from '../../electron/main/logging/operations'
import type { LogRecord } from '../../src/shared/logging-contract'
import { createAiRepository } from '../../electron/data/ai/repository'
import { openStore } from '../../electron/data/db/open'
import { purgeConversation } from '../../electron/data/db/purge'
import { temporaryStore } from './helpers'
import { modelInsightMarkdown } from './insight-report-fixture'
import { createMethodologySnapshot } from '../../electron/data/ai/methodology'
import { createAiService, type AiServiceOptions, type RuntimeInput, type RuntimeRunner } from '../../electron/main/ai-service'
import { journalFixture } from './journal-fixture'
import { BoundaryError } from '../../src/shared/desktop-validation'
import { attachFailure, captureFailure } from '../../src/shared/log-emitter'
import type { AnalysisTask } from '../../src/shared/ai-contract'
import { defaultProcessing } from '../../src/shared/settings-contract'
import type { LogSink, LogEvent } from '../../src/shared/log-emitter'

async function queueFixture(beforeSave?: (id: string, state: AnalysisTask['state']) => Promise<void>) {
  const temp = temporaryStore()
  const store = openStore(temp.path)
  onTestFinished(() => { store.close(); temp.cleanup() })
  store.writer.exec(`INSERT INTO conversations(id,title,kind,created_at_ms) VALUES(1,'A','direct',0),(2,'B','direct',0),(3,'C','direct',0);
    INSERT INTO source_conversations(id,conversation_id,platform,namespace) SELECT id,id,'example',title FROM conversations;
    INSERT INTO memberships(id,conversation_id,source_conversation_id,source_key,display_name) SELECT id,id,id,'me','本人' FROM conversations;
    INSERT INTO self_confirmations(conversation_id,member_id,status,source) SELECT id,id,'confirmed','user' FROM conversations;
    INSERT INTO messages(id,conversation_id,member_id,sender_kind,sender_name,kind,text,ordinal)
      SELECT id,id,id,'member','本人','text','周末一起散步',0 FROM conversations`)
  const repository = createAiRepository(store, async operation => operation())
  const requests: string[] = []
  const events: AnalysisTask[] = []
  const confirmationTokens: string[] = []
  const elapsedWrites: string[] = []
  const entries = await Promise.all(['A', 'B', 'C'].map(async (modelId, index) => {
    const conversationId = String(index + 1)
    await repository.saveModel({ id: modelId, label: modelId, model: modelId, baseUrl: 'http://localhost', contextWindow: 16000, maxTokens: 1000, enabled: true })
    const { token } = await repository.prepareAnalysis({ conversationId, modelId })
    return { modelId, conversationId, input: { token, requestId: modelId }, started: Promise.withResolvers<void>(), finish: Promise.withResolvers<void>() }
  }))
  const service = createAiService({
    changed: (_event, token) => { if (token) confirmationTokens.push(token) },
    storage: async (method, args) => {
      if (method === 'saveInsightElapsed') elapsedWrites.push(String(args[0]))
      if (method === 'saveAnalysis' && beforeSave) await beforeSave(String(args[0]), (args[1] as AnalysisTask).state)
      return Reflect.apply(Reflect.get(repository, method), repository, args)
    },
    secrets: { encrypt: String, decrypt: String },
    runtime: { run: async (input, { signal, insight }) => {
      if (!insight) { requests.push('connection'); return { text: 'OK', usage: {}, checkpoint: '' } }
      const entry = entries.find(item => item.modelId === input.model.id)!
      await insight.record({ type: 'requestStart', requestId: 'read', kind: 'inference' })
      signal.throwIfAborted()
      requests.push(entry.modelId + ':read')
      entry.started.resolve()
      const abort = () => entry.finish.reject(signal.reason)
      signal.addEventListener('abort', abort, { once: true })
      try { await entry.finish.promise } finally { signal.removeEventListener('abort', abort) }
      const page = await insight.read({}, 4000)
      await insight.record({ type: 'request', requestId: 'read', kind: 'inference', success: true, spans: page.spans, checkpoint: 'read', usage: {} })
      await insight.record({ type: 'requestStart', requestId: 'write', kind: 'inference' })
      requests.push(entry.modelId + ':write')
      await insight.record({ type: 'request', requestId: 'write', kind: 'inference', success: true, spans: [], checkpoint: 'write', usage: {} })
      const scene = '[周末一起散步](cite:' + entry.conversationId + ')。'
      return { text: modelInsightMarkdown({ personal: scene, relationship: scene }), usage: {}, checkpoint: 'write' }
    } },
  })
  onTestFinished(() => service.close())
  service.subscribe(event => { if (event.kind === 'analysis') events.push(event.snapshot) })
  const [a, b, c] = entries
  const submit = () => Promise.all(entries.map(item => service.confirmAnalysis(item.input)))
  return { service, repository, store, a, b, c, events, requests, elapsedWrites, submit, confirmationTokens }
}

function useQueueClock() {
  vi.useFakeTimers({ now: 1000, toFake: ['Date', 'setInterval', 'clearInterval'] })
  onTestFinished(() => { vi.useRealTimers() })
}

test('三个会话按确认顺序独占洞察槽位，排队不采样，重放确认只发布一次入队事件', async () => {
  useQueueClock()
  const { service, a, b, c, events, requests, elapsedWrites, submit, confirmationTokens } = await queueFixture()
  const [first, second, third] = await submit()
  await a.started.promise
  await service.confirmAnalysis(b.input)
  await vi.advanceTimersByTimeAsync(10_000)
  expect(await service.getAnalysis(first.id)).toMatchObject({ state: 'running', elapsedMs: 10_000, elapsedSampledAtMs: 11_000 })
  for (const task of [second, third]) {
    const queued = await service.getAnalysis(task.id)
    expect(queued).toMatchObject({ state: 'queued', elapsedMs: 0 })
    expect(queued.elapsedSampledAtMs).toBeUndefined()
    expect(elapsedWrites).not.toContain(task.id)
  }
  expect(events.filter(task => task.state === 'queued').map(task => task.modelId)).toEqual(['A', 'B', 'C'])
  expect(confirmationTokens).toEqual([a.input.token, b.input.token, c.input.token])
  expect(requests).toEqual(['A:read'])
  const connection = service.testModel('A')
  a.finish.resolve()
  await connection
  await b.started.promise
  expect(await service.getAnalysis(first.id)).toMatchObject({ state: 'completed', elapsedMs: 10_000 })
  expect(await service.getAnalysis(second.id)).toMatchObject({ state: 'running', elapsedMs: 0, elapsedSampledAtMs: 11_000 })
  expect((await service.getAnalysis(third.id)).state).toBe('queued')
  b.finish.resolve()
  await c.started.promise
  expect((await service.getAnalysis(second.id)).state).toBe('completed')
  c.finish.resolve()
  await service.idle()
  expect((await service.getAnalysis(third.id)).state).toBe('completed')
  expect(requests).toEqual(['A:read', 'connection', 'A:write', 'B:read', 'B:write', 'C:read', 'C:write'])
  expect(service.isBusy()).toBe(false)
})

test.each(['stopAnalysis', 'deleteAnalysis', 'stopModelTasks', 'deleteConversation'] as const)(
  '%s 可单独移出队中的 B，A 继续运行并将槽位交给 C', async cancel => {
    useQueueClock()
    const { service, store, a, b, c, submit, events, requests } = await queueFixture()
    const [first, second, third] = await submit()
    await a.started.promise
    await vi.advanceTimersByTimeAsync(1200)
    expect(service.isBusy()).toBe(true)
    expect(service.hasModelWork([b.modelId])).toBe(true)
    if (cancel === 'stopModelTasks') await service.stopModelTasks([b.modelId])
    else if (cancel === 'deleteConversation') await service.deleteConversation(b.conversationId, async () => purgeConversation(store, b.conversationId))
    else await service[cancel](second.id)
    if (cancel === 'deleteAnalysis' || cancel === 'deleteConversation') {
      expect((await service.listAnalyses()).map(task => task.id)).not.toContain(second.id)
    } else {
      expect(await service.getAnalysis(second.id)).toMatchObject({ state: 'stopped', elapsedMs: 0 })
    }
    expect(events.filter(task => task.id === second.id).map(task => task.state)).toEqual(['queued', 'stopped'])
    expect(service.hasModelWork([b.modelId])).toBe(false)
    expect((await service.getAnalysis(first.id)).state).toBe('running')
    expect((await service.getAnalysis(third.id)).state).toBe('queued')
    a.finish.resolve()
    await c.started.promise
    c.finish.resolve()
    await service.idle()
    expect((await service.getAnalysis(first.id)).state).toBe('completed')
    expect((await service.getAnalysis(third.id)).state).toBe('completed')
    expect(requests).toEqual(['A:read', 'A:write', 'C:read', 'C:write'])
  })

test('续跑任务排队时保留已用时间，再次暂停并继续后排在 C 后面', async () => {
  useQueueClock()
  const { service, repository, a, b, c, events, requests } = await queueFixture()
  const previous = await repository.confirmAnalysis(b.input)
  await repository.saveAnalysis(previous.id, { state: 'running' })
  await repository.saveInsightElapsed(previous.id, 4250)
  await repository.saveAnalysis(previous.id, { state: 'stopped' })
  await service.confirmAnalysis(a.input)
  await a.started.promise
  await service.continueAnalysis(previous.id)
  await service.confirmAnalysis(c.input)
  await vi.advanceTimersByTimeAsync(10_000)
  const queued = await service.getAnalysis(previous.id)
  expect(queued).toMatchObject({ state: 'queued', elapsedMs: 4250 })
  expect(queued.elapsedSampledAtMs).toBeUndefined()
  expect(await service.stopAnalysis(previous.id)).toMatchObject({ state: 'stopped', elapsedMs: 4250 })
  await service.continueAnalysis(previous.id)
  expect(events.filter(task => task.id === previous.id).map(task => task.state)).toEqual(['queued', 'stopped', 'queued'])
  a.finish.resolve()
  await c.started.promise
  c.finish.resolve()
  await b.started.promise
  expect(await service.getAnalysis(previous.id)).toMatchObject({ state: 'running', elapsedMs: 4250 })
  b.finish.resolve()
  await service.idle()
  expect(requests).toEqual(['A:read', 'A:write', 'C:read', 'C:write', 'B:read', 'B:write'])
})

test.each(['stopAnalysis', 'deleteAnalysis', 'failure'] as const)(
  '运行中的 A 遇到 %s 时先保存终态，再发布 B 的运行状态', async action => {
    const saving = Promise.withResolvers<void>(), saved = Promise.withResolvers<void>()
    const { service, a, b, c, submit, events } = await queueFixture(async (_id, state) => {
      if (state === 'stopped' || state === 'failed') { saving.resolve(); await saved.promise }
    })
    onTestFinished(() => saved.resolve())
    const [first, second] = await submit()
    await a.started.promise
    let cancel: Promise<unknown> | undefined
    if (action === 'failure') a.finish.reject(new BoundaryError('INSIGHT_REASONING_UNSUPPORTED'))
    else cancel = service[action](first.id)
    await saving.promise
    try {
      await new Promise<void>(resolve => setImmediate(resolve))
      expect((await service.getAnalysis(first.id)).state).toBe('running')
      expect((await service.getAnalysis(second.id)).state).toBe('queued')
    } finally { saved.resolve() }
    await cancel
    await b.started.promise
    const terminal = events.findIndex(task => task.id === first.id && task.state === (action === 'failure' ? 'failed' : 'stopped'))
    expect(terminal).toBeGreaterThanOrEqual(0)
    expect(events.findIndex(task => task.id === second.id && task.state === 'running')).toBeGreaterThan(terminal)
    b.finish.resolve()
    await c.started.promise
    c.finish.resolve()
    await service.idle()
    expect((await service.getAnalysis(second.id)).state).toBe('completed')
  })

test('关闭时同时中止运行和排队的洞察，等待 idle 可读到已中断的任务', async () => {
  useQueueClock()
  const { service, a, submit, requests } = await queueFixture()
  const tasks = await submit()
  await a.started.promise
  await vi.advanceTimersByTimeAsync(5000)
  const idle = service.idle()
  await service.close()
  await idle
  expect(requests).toEqual(['A:read'])
  for (const task of tasks) {
    expect(await service.getAnalysis(task.id)).toMatchObject({ state: 'interrupted', elapsedMs: task.modelId === a.modelId ? 5000 : 0 })
    expect(service.hasModelWork([task.modelId])).toBe(false)
  }
  expect(service.isBusy()).toBe(false)
  expect(vi.getTimerCount()).toBe(0)
})

function fixture(run?: RuntimeRunner['run'], sink?: LogSink,
  beforeStopWrite?: () => void, beforeElapsedWrite?: () => Promise<void>, diagnostics?: AiServiceOptions['diagnostics'],
  logging?: { log: AiServiceOptions['log']; failFinalWrite?: boolean; incompleteCompletion?: boolean }) {
  const model = { id: 'm', label: '本地测试', model: 'm', baseUrl: 'http://localhost', contextWindow: 16000, maxTokens: 1000, version: 1, enabled: true, hasCredential: true }
  const task: AnalysisTask = { id: '1', scope: { kind: 'all' }, conversationId: '9', modelId: 'm', state: 'queued', analyzedMessages: 0, totalMessages: 1, skippedMessages: 0, usage: {}, valid: true, eventSequence: 1, elapsedMs: 0 }
  const message = { id: '13800138000', revision: 'revision-13800138000', sentAtMs: 1000, senderName: '示例甲', isSelf: true, text: '联系 13800138000', replyToMessageId: null }
  const snapshot = { taskId: '1', scope: { kind: 'all' }, timezone: 'Asia/Shanghai', createdAtMs: 1000, sourceStartTimeMs: 1000, sourceEndTimeMs: 1000, sources: [{ messageId: message.id, revision: message.revision }] }
  task.createdAtMs = snapshot.createdAtMs
  const saved: any[] = [], usage: any[] = [], requests: RuntimeInput[] = []
  let checkpoint: string | null = null
  const methodology = createMethodologySnapshot('insight')
  const scene = '[约定联系方式](cite:' + message.id + ')。'
  const markdown = modelInsightMarkdown({ personal: scene, relationship: scene })
  let completed = 0
  const storage = async (method: string, args: any[]) => {
    if (method === 'confirmAnalysis' || method === 'getAnalysis') return { ...task }
    if (method === 'listAnalyses') return [{ ...task }]
    if (method === 'resumeAnalysis') { task.state = 'queued'; return { ...task } }
    if (method === 'recover') { if (task.state === 'running') task.state = 'interrupted'; return }
    if (method === 'modelSecret') return { model, encryptedKey: 'encrypted' }
    if (method === 'analysisContext') return { task, model, snapshot, checkpoint, methodology, systemPrompts: { insight: '自定义阅读' } }
    if (method === 'readInsightSources') { expect(args[0]).toEqual({ taskId: '1', messageIds: [message.id] }); return [message] }
    if (method === 'saveAnalysis') {
      if (logging?.failFinalWrite && args[1].state === 'failed') throw Object.assign(new Error('Failed to persist state'), { code: 'SQLITE_FULL' })
      if (args[1].state === 'stopped') beforeStopWrite?.()
      if (typeof args[2] === 'number') task.elapsedMs! += Math.max(0, Date.now() - args[2])
      Object.assign(task, args[1])
      return { ...task }
    }
    if (method === 'recordUsage') { usage.push(args[0]); return { ...task } }
    if (method === 'saveInsightElapsed') {
      await beforeElapsedWrite?.()
      if (task.state === 'running') task.elapsedMs = Math.max(task.elapsedMs!, args[1])
      return { ...task }
    }
    if (method === 'saveInsightCheckpoint') {
      if (task.state === 'stopped') return { ...task }
      if (args[4]) usage.push(args[4])
      checkpoint = args[1]; saved.push(JSON.parse(checkpoint!)); task.analyzedMessages = args[2].length; task.elapsedMs = args[3]; return { ...task }
    }
    if (method === 'completeAnalysis' && logging?.incompleteCompletion) return { ...task }
    if (method === 'completeAnalysis') { completed++; task.state = 'completed'; task.reportSummary = { dimensions: args[1].dimensions, format: args[1].format }; return { ...task } }
    throw new Error(method)
  }
  const createService = (diagnostics?: AiServiceOptions['diagnostics'], claimProcessing?: AiServiceOptions['claimProcessing']) => createAiService({ storage, diagnostics, log: logging?.log ?? sink, claimProcessing, processing: async () => ({ settings: defaultProcessing, members: [{ id: '2', displayName: '示例甲' }] }),
    secrets: { encrypt: x => x, decrypt: () => 'credential' }, runtime: { run: async (input, options) => {
      requests.push(input)
      const io = options.insight!
      const requestId = 'read-' + requests.length
      await io.record({ type: 'requestStart', requestId, kind: 'inference' })
      const page = await io.read({}, 4000)
      try {
        const result = run ? await run(input, options) : { text: markdown, usage: { inputTokens: 200, outputTokens: 30 }, checkpoint: 'leaf' }
        await io.record({ type: 'request', requestId, kind: 'inference', success: true, spans: page.spans, usage: result.usage, checkpoint: result.checkpoint })
        return result
      } catch (error) {
        await io.record({ type: 'request', requestId, kind: 'inference', success: false, spans: [], usage: {} })
        throw error
      }
    } } })
  return { service: createService(diagnostics), createService, model, task, requests, saved, usage, message, completed: () => completed }
}

test('完成后列表仅传输摘要，保留阅读覆盖、冻结的提示词和请求回执', async () => {
  const f = fixture()
  await f.service.confirmAnalysis({ token: 't', requestId: 'r' })
  await f.service.idle()
  expect(f.task.state).toBe('completed')
  expect(f.task.reportSummary).toMatchObject({ format: 'conversation-insights-markdown-v1' })
  expect(f.task.reportSummary).not.toHaveProperty('markdown')
  expect(f.requests[0].systemPrompt).toContain('自定义阅读')
  expect(f.requests[0].apiKey).toBe('credential')
  expect(f.saved.at(-1).coverage.coveredMessageIds).toEqual([f.message.id])
  expect(f.usage.map(receipt => receipt.usage)).toEqual([{ incomplete: true }, { inputTokens: 200, outputTokens: 30 }])
  expect(f.completed()).toBe(1)
})

test('截断稿保留已读范围并记录可诊断的输出上限', async () => {
  const recorded: LogEvent[] = []
  const f = fixture(async () => ({ text: '截断稿', stopReason: 'length', usage: {}, checkpoint: 'leaf' }), entry => { recorded.push(entry) })
  await f.service.confirmAnalysis({ token: 't', requestId: 'budget' })
  await f.service.idle()
  expect(f.task).toMatchObject({ state: 'failed', analyzedMessages: 1 })
  expect(recorded).toContainEqual(expect.objectContaining({ event: 'insight.failed', lvl: 'ERROR', taskId: '1',
    err: expect.objectContaining({ code: 'MODEL_OUTPUT_LIMIT' }) }))
  expect(f.completed()).toBe(0)
})

test('两次服务拒绝分别关联对应的提醒、操作日志和错误摘要', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'whomi-insight-attempt-'))
  const logs = journalFixture(directory)
  const codes = ['INSIGHT_TOOL_REASONING_CONFLICT', 'INSIGHT_REASONING_UNSUPPORTED']
  const reasons = ['Reasoning with tools is unsupported', '当前模型不支持指定的思考强度']
  const privateText = 'sk-test-only contact@example.test 聊天片段 https://example.test/?token=private'
  try {
    let attempt = 0
    const f = fixture(async () => {
      const index = attempt++
      const cause = captureFailure({ detail: reasons[index] + '\nReceived arguments:\n' + privateText }, { origin: 'provider', decisionCode: codes[index] })
      throw attachFailure(new BoundaryError(codes[index]), cause)
    },
      logs.journal.log, undefined, undefined, logs.operations)
    await f.service.confirmAnalysis({ token: 't', requestId: 'fail' })
    const ids = new Set<string>()
    for (const [index, code] of codes.entries()) {
      if (index > 0) await f.service.continueAnalysis(f.task.id)
      await f.service.idle()
      const failed = await f.service.getAnalysis(f.task.id)
      expect(failed.error).toBe(reasons[index])
      expect(failed.error).not.toContain(privateText)
      expect(failed.failureAtMs).toEqual(expect.any(Number))
      const id = failed.failureOperationId!
      expect((await logs.operation(id)).records.filter(row => row.event === 'insight.failed').at(-1)).toMatchObject({ opId: id, err: { decisionCode: code, detail: reasons[index] } })
      ids.add(id)
    }
    expect(ids.size).toBe(2)
    const records = (await logs.journal.recentErrors(20)).filter(row => row.event === 'insight.failed')
    expect(records.map(record => record.opId).sort()).toEqual([...ids].sort())
    expect(records.map(record => record.err?.decisionCode).sort()).toEqual([...codes].sort())
    expect(records.every(record => record.taskId === f.task.id && record.data?.phase === 'reading')).toBe(true)
    expect(JSON.stringify(records)).not.toContain(privateText)
  } finally { await logs.journal.close(); await rm(directory, { recursive: true, force: true }) }
})

test.each(['getAnalysis', 'analysisContext'])('恢复时 %s 遇到资料进程退出，提醒与日志指向本次尝试', async failingRead => {
  const directory = await mkdtemp(join(tmpdir(), 'whomi-insight-unavailable-'))
  const logs = journalFixture(directory)
  const task = { id: '1', conversationId: '2', state: 'interrupted', createdAtMs: 1000, analyzedMessages: 3 }
  const service = createAiService({
    diagnostics: logs.operations, log: logs.journal.log, secrets: { encrypt: value => value, decrypt: value => value }, runtime: { run: vi.fn() },
    storage: async method => {
      if (method === failingRead) throw new BoundaryError('SERVICE_UNAVAILABLE', '请重新打开应用。')
      if (method === 'getAnalysis') return task
      throw new Error(method)
    },
  })
  try {
    const failure = await service.continueAnalysis(task.id).catch((error: BoundaryError) => error)
    expect(failure).toMatchObject({ code: 'SERVICE_UNAVAILABLE', action: '发生未知错误',
      operationId: expect.any(String), failureAtMs: expect.any(Number) })
    const [operation] = await logs.operations.list()
    expect(failure).toHaveProperty('operationId', operation.id)
    expect(operation).toMatchObject({ area: 'insight', outcome: 'failed' })
    const { records } = await logs.operation(operation.id)
    expect(records.find(row => row.event === 'insight.prepare_failed')).toMatchObject({ opId: operation.id, taskId: task.id, err: { code: 'SERVICE_UNAVAILABLE' } })
    const metadata = records.find(row => row.event === 'op.end')?.data
    expect(metadata).toMatchObject({ phase: 'resumePreparation', code: 'SERVICE_UNAVAILABLE' })
    if (failingRead === 'getAnalysis') expect(metadata).not.toHaveProperty('readCount')
    else expect(metadata?.readCount).toBe(task.analyzedMessages)
  } finally { await logs.journal.close(); await rm(directory, { recursive: true, force: true }) }
})

test('失败日志保留请求阶段和已读范围，导出内容不包含聊天文本', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'whomi-insight-timeout-'))
  const logs = journalFixture(directory)
  try {
    const f = fixture(async () => { throw new BoundaryError('MODEL_TIMEOUT') },
      logs.journal.log, undefined, undefined, logs.operations)
    await f.service.confirmAnalysis({ token: 't', requestId: 'timeout' })
    await f.service.idle()
    expect(f.task.state).toBe('failed')
    const [operation] = await logs.operations.list()
    const { records, text } = await logs.operation(operation.id)
    expect(records.find(row => row.event === 'insight.runtime.failed')).toMatchObject({ err: { code: 'MODEL_TIMEOUT' } })
    expect(text).not.toContain(f.message.text)
  } finally { await logs.journal.close(); await rm(directory, { recursive: true, force: true }) }
})

test.each([false, true])('恢复中断的洞察时保留原请求记录及每次已知的失败结果（准备连续失败：%s）', async failPreparation => {
  const directory = await mkdtemp(join(tmpdir(), 'whomi-insight-resume-'))
  let logs = journalFixture(directory)
  const started = Promise.withResolvers<void>()
  let first = true
  try {
    const f = fixture(async (input, options) => {
      if (first) {
        first = false
        started.resolve()
        return new Promise((_resolve, reject) => options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true }))
      }
      const scene = '[约定联系方式](cite:13800138000)。'
      return { text: modelInsightMarkdown({ personal: scene, relationship: scene }), usage: {}, checkpoint: 'leaf' }
    }, (event, secrets) => logs.journal.log(event, secrets), undefined, undefined, logs.operations)
    await f.service.confirmAnalysis({ token: 't', requestId: 'interrupted' })
    await started.promise
    await f.service.close()
    const [original] = await logs.operations.list()
    expect(original.outcome).toBe('interrupted')
    await logs.journal.close()
    logs = journalFixture(directory)
    const claim = vi.fn(async () => {})
    if (failPreparation) claim.mockRejectedValueOnce(new BoundaryError('DATA_PROCESS_GONE')).mockRejectedValueOnce(new BoundaryError('MODEL_CHANGED'))
    const reopened = f.createService(logs.operations, claim)
    if (failPreparation) {
      await expect(reopened.continueAnalysis(f.task.id)).rejects.toMatchObject({
        code: 'DATA_PROCESS_GONE', operationId: expect.not.stringMatching(original.id), failureAtMs: expect.any(Number),
      })
      await expect(reopened.continueAnalysis(f.task.id)).rejects.toMatchObject({
        code: 'MODEL_CHANGED', operationId: expect.not.stringMatching(original.id),
      })
      expect(f.task.state).toBe('interrupted')
    }
    await reopened.continueAnalysis(f.task.id)
    await reopened.idle()
    const operations = await logs.operations.list()
    expect(operations).toHaveLength(failPreparation ? 4 : 2)
    const completed = operations.find(item => item.outcome === 'success')!
    expect(completed.id).not.toBe(original.id)
    const { records, manifest } = await logs.operation(completed.id)
    expect(manifest).toMatchObject({ complete: true, outcome: 'success' })
    expect(f.saved.at(-1).coverage.coveredMessageIds).toEqual([f.message.id])
    expect(records).toContainEqual(expect.objectContaining({ event: 'op.saved', opId: completed.id }))
    expect(records).toContainEqual(expect.objectContaining({ event: 'op.recovered', opId: completed.id }))
    expect(records.filter(row => row.event === 'insight.prepare_failed').map(row => row.err?.code)).toEqual(failPreparation ? ['DATA_PROCESS_GONE', 'MODEL_CHANGED'] : [])
  } finally { await logs.journal.close(); await rm(directory, { recursive: true, force: true }) }
})

test('durably samples elapsed time during a stalled model request and counts it once when stopped', async () => {
  vi.useFakeTimers({ now: 1000, toFake: ['Date', 'setInterval', 'clearInterval'] })
  try {
    let markStarted!: () => void
    const started = new Promise<void>(resolve => { markStarted = resolve })
    const f = fixture(async (_input, options) => new Promise((_resolve, reject) => {
      options.signal.addEventListener('abort', () => reject(new DOMException('停止', 'AbortError')), { once: true })
      markStarted()
    }))
    await f.service.confirmAnalysis({ token: 't', requestId: 'sample' })
    await started

    const reserved = f.saved.at(-1)
    expect(reserved).toMatchObject({ coverage: { coveredMessageIds: [] }, requests: 1 })
    await vi.advanceTimersByTimeAsync(5000)
    expect(f.task.elapsedMs).toBe(5000)
    expect(await f.service.getAnalysis('1')).toMatchObject({ state: 'running', elapsedMs: 5000, elapsedSampledAtMs: 6000 })
    await vi.advanceTimersByTimeAsync(5000)
    expect(f.task.elapsedMs).toBe(10000)
    expect(f.saved.at(-1)).toBe(reserved)

    await vi.advanceTimersByTimeAsync(500)
    expect(await f.service.stopAnalysis('1')).toMatchObject({ state: 'stopped', elapsedMs: 10500 })
    expect(f.saved.at(-1)).toMatchObject({ requests: 1, coverage: { coveredMessageIds: [] } })
    expect(vi.getTimerCount()).toBe(0)
    await vi.advanceTimersByTimeAsync(5000)
    expect(f.task.elapsedMs).toBe(10500)
  } finally {
    vi.useRealTimers()
  }
})

test('a delayed elapsed write cannot overtake a model checkpoint or keep writing after completion', async () => {
  vi.useFakeTimers({ now: 1000, toFake: ['Date', 'setInterval', 'clearInterval'] })
  try {
    const reading = Promise.withResolvers<void>()
    const modelStarted = Promise.withResolvers<void>()
    const elapsedWrite = Promise.withResolvers<void>()
    const elapsedStarted = Promise.withResolvers<void>()
    const f = fixture(async request => {
      modelStarted.resolve()
      await reading.promise
      const scene = '[一起散步](cite:13800138000)。'
      return { text: modelInsightMarkdown({ personal: scene, relationship: scene }),
        usage: { inputTokens: 200, outputTokens: 30 }, checkpoint: 'leaf' }
    }, undefined, undefined, () => {
      elapsedStarted.resolve()
      return elapsedWrite.promise
    })
    await f.service.confirmAnalysis({ token: 't', requestId: 'delayed-sample' })
    await modelStarted.promise
    const reserved = f.saved.at(-1)
    await vi.advanceTimersByTimeAsync(5000)
    await elapsedStarted.promise
    await vi.advanceTimersByTimeAsync(1000)
    reading.resolve()
    await vi.advanceTimersByTimeAsync(5000)
    expect(f.saved.at(-1)).toBe(reserved)
    expect(f.task.state).toBe('running')

    elapsedWrite.resolve()
    await f.service.idle()
    expect(f.task).toMatchObject({ state: 'completed', elapsedMs: 11000, analyzedMessages: 1 })
    expect(f.saved.at(-1)).toMatchObject({ requests: 1, coverage: { coveredMessageIds: [f.message.id] } })
    expect(vi.getTimerCount()).toBe(0)
  } finally {
    vi.useRealTimers()
  }
})

test('pausing an insight persists its cancelled attempt before locking the task as stopped', async () => {
  const clock = vi.spyOn(Date, 'now').mockReturnValue(1000)
  try {
    const f = fixture(async (_input, options) => new Promise((_resolve, reject) => {
      options.signal.addEventListener('abort', () => reject(new DOMException('停止', 'AbortError')), { once: true })
    }), undefined, () => clock.mockReturnValue(4500))
    await f.service.confirmAnalysis({ token: 't', requestId: 'r' })
    await expect.poll(() => f.requests.length).toBe(1)
    expect(await f.service.getAnalysis('1')).toMatchObject({ state: 'running', elapsedMs: 0, elapsedSampledAtMs: 1000 })
    clock.mockReturnValue(4000)
    const stopped = await f.service.stopAnalysis('1')
    clock.mockReturnValue(7000)
    expect(stopped).not.toHaveProperty('elapsedSampledAtMs')
    expect(await f.service.getAnalysis('1')).toMatchObject({ state: 'stopped', elapsedMs: 3500 })
    expect(f.saved.at(-1).coverage.coveredMessageIds).toEqual([])
    expect(f.usage.at(-1).requestId).toBe('read-1')
    expect(f.completed()).toBe(0)
  } finally {
    clock.mockRestore()
  }
})


test.each([true, false])('exports the primary failure and the result of persisting the failed task (write fails: %s)', async failFinalWrite => {
  const directory = await mkdtemp(join(tmpdir(), 'whomi-analysis-log-'))
  const journal = createLogJournal({ installDirectory: directory, appVersion: 'test', buildId: 'dev' })
  try {
    const f = fixture(undefined, undefined, undefined, undefined, createJournalOperations(journal),
      { log: journal.log, failFinalWrite, incompleteCompletion: true })
    const events: AnalysisTask[] = []
    f.service.subscribe(event => { if (event.kind === 'analysis') events.push(event.snapshot) })
    await f.service.confirmAnalysis({ token: 't', requestId: 'persist' })
    await f.service.idle()
    const [op] = await journal.listOperations()
    const exported = await readFile(await journal.exportOperation(op.opId), 'utf8')
    const rows: LogRecord[] = exported.trimEnd().split('\n').slice(1).map(line => JSON.parse(line))
    const primary = rows.find(row => row.event === 'insight.failed')
    expect(primary).toMatchObject({ taskId: '1', opId: op.opId, err: { code: 'INSIGHT_SAVE_FAILED' } })
    const end = rows.find(row => row.event === 'op.end')
    expect(end?.data).toMatchObject({ outcome: 'failed', statePersisted: !failFinalWrite, primaryFailureId: primary?.failureId })
    const secondary = rows.find(row => row.event === 'persist.failed')
    const notice = events.at(-1)!
    expect(notice).toMatchObject({ state: 'failed', error: '保存报告后，任务仍未完成。', failureOperationId: op.opId, failureAtMs: expect.any(Number) })
    expect(await f.service.getAnalysis(f.task.id)).toEqual(notice)
    expect(await f.service.listAnalyses(f.task.conversationId)).toEqual([notice])
    if (failFinalWrite) {
      expect(f.task.state).toBe('running')
      expect(notice.eventSequence).toBeGreaterThan(events.at(-2)!.eventSequence)
      expect(secondary).toMatchObject({ causedBy: primary?.failureId, err: { code: 'SQLITE_FULL' } })
      expect(secondary!.seq).toBeGreaterThan(primary!.seq)
      expect(end!.seq).toBeGreaterThan(secondary!.seq)
    } else expect(secondary).toBeUndefined()
    expect(exported).not.toContain(f.message.text)
    expect(exported).not.toContain(f.requests[0].systemPrompt)
  } finally { await journal.close(); await rm(directory, { recursive: true, force: true }) }
})
