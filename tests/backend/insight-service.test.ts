import { createInsightCheckpoint } from '../../electron/main/insight-checkpoint'
import { defaultInsightRunLimits } from '../../electron/main/insight-policy'
import { defaultInsightPrompts } from '../../electron/data/ai/insight-prompts'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, onTestFinished, test, vi } from 'vitest'
import { createAiRepository } from '../../electron/data/ai/repository'
import { openStore } from '../../electron/data/db/open'
import { purgeConversation } from '../../electron/data/db/purge'
import { temporaryStore } from './helpers'
import { sampleJudgments } from '../desktop/fixtures/pi-insight-model.mjs'
import { createAiService, type AiServiceOptions, type RuntimeInput, type RuntimeRunner } from '../../electron/main/ai-service'
import { createOperationDiagnostics } from '../../electron/main/operation-diagnostics'
import { BoundaryError } from '../../src/shared/desktop-validation'
import type { AnalysisTask } from '../../src/shared/ai-contract'
import { defaultProcessing } from '../../src/shared/settings-contract'
import { legacyPrompts } from '../../electron/data/ai/legacy-prompts'
import { createAppErrorLogs, type AppError } from '../../electron/main/app-error-logs'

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
      const section = [{ content: [{ text: '周末一起散步', citationId: 'walk' }] }]
      return { text: JSON.stringify({ aboutYou: section, relationship: section, citations: [{ id: 'walk', fragments: [{ messageIds: [entry.conversationId] }] }], judgments: sampleJudgments() }), usage: {}, checkpoint: 'write' }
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

function fixture(run?: RuntimeRunner['run'], logError?: (entry: AppError) => void,
  beforeStopWrite?: () => void, beforeElapsedWrite?: () => Promise<void>, diagnostics?: AiServiceOptions['diagnostics']) {
  const model = { id: 'm', label: '本地测试', model: 'm', baseUrl: 'http://localhost', contextWindow: 16000, maxTokens: 1000, version: 1, enabled: true, hasCredential: true }
  const task: AnalysisTask = { id: '1', scope: { kind: 'all' }, conversationId: '9', modelId: 'm', state: 'queued', analyzedMessages: 0, totalMessages: 1, skippedMessages: 0, usage: {}, valid: true, eventSequence: 1, elapsedMs: 0 }
  const message = { id: '13800138000', revision: 'revision-13800138000', sentAtMs: 1000, senderName: '示例甲', isSelf: true, text: '联系 13800138000', replyToMessageId: null }
  const snapshot = { taskId: '1', scope: { kind: 'all' }, timezone: 'Asia/Shanghai', createdAtMs: 1000, sourceStartTimeMs: 1000, sourceEndTimeMs: 1000, sources: [{ messageId: message.id, revision: message.revision }] }
  task.createdAtMs = snapshot.createdAtMs
  const saved: any[] = [], usage: any[] = [], requests: RuntimeInput[] = []
  let checkpoint = JSON.stringify(createInsightCheckpoint(task.id, model, { ...defaultInsightPrompts, reading: '自定义阅读' }, defaultInsightRunLimits))
  let completed = 0
  const storage = async (method: string, args: any[]) => {
    if (method === 'confirmAnalysis' || method === 'getAnalysis') return { ...task }
    if (method === 'resumeAnalysis') { task.state = 'queued'; return { ...task } }
    if (method === 'recover') { if (task.state === 'running') task.state = 'interrupted'; return }
    if (method === 'modelSecret') return { model, encryptedKey: 'encrypted' }
    if (method === 'analysisContext') return { task, model, snapshot, checkpoint, systemPrompts: { ...legacyPrompts, insightReading: '自定义阅读' } }
    if (method === 'readInsightSources') { expect(args[0]).toEqual({ taskId: '1', messageIds: [message.id] }); return [message] }
    if (method === 'saveAnalysis') {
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
      checkpoint = args[1]; saved.push(JSON.parse(checkpoint!)); task.analyzedMessages = args[2].length; task.elapsedMs = args[3]; return { ...task }
    }
    if (method === 'completeAnalysis') { completed++; task.state = 'completed'; task.report = args[1]; return { ...task } }
    throw new Error(method)
  }
  const createService = (diagnostics?: AiServiceOptions['diagnostics'], claimProcessing?: AiServiceOptions['claimProcessing']) => createAiService({ storage, diagnostics, logError, claimProcessing, processing: async () => ({ settings: defaultProcessing, members: [{ id: '2', displayName: '示例甲' }] }),
    secrets: { encrypt: x => x, decrypt: () => 'credential' }, runtime: { run: async (input, options) => {
      requests.push(input)
      if (run) return run(input, options)
      const payload = JSON.parse(input.prompt)
      return { text: JSON.stringify(payload.stage === 'reading' ? { observations: [], openThreads: [], candidates: [] }
        : { aboutYou: [], relationship: [], citations: [], judgments: [], limitations: ['材料有限。'] }), usage: { inputTokens: 200, outputTokens: 30 }, checkpoint: '' }
    } } })
  return { service: createService(diagnostics), createService, model, task, requests, saved, usage, message, completed: () => completed }
}

test('legacy checkpoints resume with frozen sources, protected text and saved prompts through completion', async () => {
  const f = fixture()
  await f.service.confirmAnalysis({ token: 't', requestId: 'r' })
  await f.service.idle()
  expect(f.task.state).toBe('completed')
  expect(f.task.report).toMatchObject({ format: 'conversation-insights-v1' })
  expect(f.requests.map(x => JSON.parse(x.prompt).stage)).toEqual(['reading', 'writing'])
  const sent = JSON.parse(f.requests[0].prompt).messages[0]
  expect(sent.id).toBe(f.message.id)
  expect(sent.revision).toBe(f.message.revision)
  expect(sent.text).not.toContain('13800138000')
  expect(f.requests[0].systemPrompt).toContain('自定义阅读')
  expect(f.requests[0].apiKey).toBe('credential')
  expect(f.saved.at(-1).coveredMessageIds).toEqual([f.message.id])
  expect(f.usage.filter(x => x.usage.incomplete)).toHaveLength(2)
  expect(f.completed()).toBe(1)
})

test('reports the failed insight phase, saved coverage and the budget that stopped writing', async () => {
  const recorded: AppError[] = []
  const f = fixture(async request => {
    const reading = JSON.parse(request.prompt).stage === 'reading'
    return { text: JSON.stringify({ observations: [], openThreads: [], candidates: [] }),
      usage: { inputTokens: 200, outputTokens: reading ? 30 : 33_000 }, checkpoint: '' }
  }, entry => { recorded.push(entry) })
  await f.service.confirmAnalysis({ token: 't', requestId: 'budget' })
  await f.service.idle()
  expect(f.task).toMatchObject({ state: 'failed', analyzedMessages: 1, error: '生成报告失败。已达到洞察预算。请缩短日期范围后重新生成。' })
  expect(recorded).toEqual([expect.objectContaining({ area: 'insight', phase: 'writing', taskId: '1', analyzedMessages: 1,
    error: expect.objectContaining({ code: 'INSIGHT_BUDGET_EXHAUSTED' }),
    budget: { name: 'maxOutputTokens', limit: 32_768 } })])
})

test('两次服务拒绝分别关联对应的提醒、操作日志和错误摘要', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'whomi-insight-attempt-'))
  const operations = createOperationDiagnostics(directory, '1.0.0')
  const errors = createAppErrorLogs(directory, directory, '1.0.0', async () => '')
  const codes = ['INSIGHT_TOOL_REASONING_CONFLICT', 'INSIGHT_REASONING_UNSUPPORTED']
  const privateText = 'sk-test-only contact@example.test 聊天片段 https://example.test/?token=private'
  try {
    let attempt = 0
    const f = fixture(async () => { throw new BoundaryError(codes[attempt++], privateText) },
      errors.record, undefined, undefined, operations)
    await f.service.confirmAnalysis({ token: 't', requestId: 'fail' })
    const ids = new Set<string>()
    for (const [index, code] of codes.entries()) {
      if (index > 0) await f.service.continueAnalysis(f.task.id)
      await f.service.idle()
      const failed = await f.service.getAnalysis(f.task.id)
      expect(failed.error).toContain('阅读')
      expect(failed.error).not.toContain(privateText)
      expect(failed.failureAtMs).toEqual(expect.any(Number))
      const id = failed.failureOperationId!
      expect(await operations.withFile(id, path => readFile(path, 'utf8'))).toContain(code)
      ids.add(id)
    }
    expect(ids.size).toBe(2)
    await errors.flush()
    const root = join(directory, 'logs')
    const files = (await readdir(root)).filter(name => name.endsWith('.json'))
    const records = await Promise.all(files.map(async file => JSON.parse(await readFile(join(root, file), 'utf8'))))
    expect(records.map(record => record.operationId).sort()).toEqual([...ids].sort())
    expect(records.map(record => record.code).sort()).toEqual([...codes].sort())
    expect(records.every(record => record.taskId === f.task.id && record.phase === 'reading')).toBe(true)
    expect(JSON.stringify(records)).not.toContain(privateText)
  } finally { await operations.close(); await rm(directory, { recursive: true, force: true }) }
})

test.each(['getAnalysis', 'analysisContext'])('恢复时 %s 遇到资料进程退出，提醒与日志指向本次尝试', async failingRead => {
  const directory = await mkdtemp(join(tmpdir(), 'whomi-insight-unavailable-'))
  const diagnostics = createOperationDiagnostics(directory, '1.0.0')
  const logError = vi.fn()
  const task = { id: '1', conversationId: '2', state: 'interrupted', createdAtMs: 1000, analyzedMessages: 3 }
  const service = createAiService({
    diagnostics, logError, secrets: { encrypt: value => value, decrypt: value => value }, runtime: { run: vi.fn() },
    storage: async method => {
      if (method === failingRead) throw new BoundaryError('SERVICE_UNAVAILABLE', '请重新打开应用。')
      if (method === 'getAnalysis') return task
      throw new Error(method)
    },
  })
  try {
    const failure = await service.continueAnalysis(task.id).catch((error: BoundaryError) => error)
    expect(failure).toMatchObject({ code: 'SERVICE_UNAVAILABLE', action: expect.stringContaining('重新打开应用'),
      operationId: expect.any(String), failureAtMs: expect.any(Number) })
    const [operation] = await diagnostics.list()
    expect(failure).toHaveProperty('operationId', operation.id)
    expect(operation).toMatchObject({ area: 'insight', outcome: 'failed' })
    const log = await diagnostics.withFile(operation.id, path => readFile(path, 'utf8'))
    expect(log).toMatch(/准备恢复洞察.*SERVICE_UNAVAILABLE.*重新打开应用/)
    expect(log).toContain('任务编号=' + task.id)
    if (failingRead === 'getAnalysis') expect(log).not.toMatch(/任务创建时间=|累计已读=/)
    expect(logError).toHaveBeenCalledWith(expect.objectContaining({ area: 'insight', phase: 'resumePreparation',
      taskId: task.id, operationId: operation.id, analyzedMessages: failingRead === 'getAnalysis' ? undefined : task.analyzedMessages }))
  } finally { await diagnostics.close(); await rm(directory, { recursive: true, force: true }) }
})

test('the fourth reading batch times out once, retries in the same operation and exports its final result without private input', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'whomi-insight-timeout-'))
  const diagnostics = createOperationDiagnostics(directory, 'test')
  let readings = 0
  try {
    const f = fixture(async input => {
      const reading = JSON.parse(input.prompt).stage === 'reading'
      if (reading && ++readings === 4) throw new BoundaryError('MODEL_TIMEOUT', '私密服务商返回文本')
      const reply = reading ? { observations: [], openThreads: [], candidates: [] }
        : { aboutYou: [], relationship: [], citations: [], judgments: [], limitations: ['材料有限。'] }
      return { text: JSON.stringify(reply), usage: { inputTokens: 123, outputTokens: 10 }, checkpoint: '' }
    }, undefined, undefined, undefined, diagnostics)
    f.model.contextWindow = 8_000
    f.message.text = 'PRIVATE_CONTENT'.repeat(1_600)
    await f.service.confirmAnalysis({ token: 't', requestId: 'fourth-batch' })
    await f.service.idle()
    expect(f.task.state).toBe('completed')
    await f.service.confirmAnalysis({ token: 't', requestId: 'fourth-batch' })
    const operations = await diagnostics.list()
    expect(operations).toHaveLength(1)
    expect(await readdir(join(directory, 'logs', 'operations'))).toHaveLength(1)
    expect(f.completed()).toBe(1)
    const preview = await diagnostics.withFile(operations[0].id, path => readFile(path, 'utf8'))
    expect(preview).toMatch(/请求失败[^\n]*当前批次=4[^\n]*MODEL_TIMEOUT/)
    expect(preview).toMatch(/重试[^\n]*当前批次=4[^\n]*MODEL_TIMEOUT/)
    expect(preview).toMatch(/请求已返回[^\n]*当前批次=4[^\n]*尝试次数=5/)
    expect(preview).toContain('已保存')
    expect(preview).not.toMatch(/PRIVATE_CONTENT|私密服务商|13800138000|本地测试|credential|localhost/)
  } finally { await diagnostics.close(); await rm(directory, { recursive: true, force: true }) }
})

test.each([false, true])('恢复中断的洞察时保留原请求记录及每次已知的失败结果（准备连续失败：%s）', async failPreparation => {
  const directory = await mkdtemp(join(tmpdir(), 'whomi-insight-resume-'))
  let diagnostics = createOperationDiagnostics(directory, 'test')
  const started = Promise.withResolvers<void>()
  let first = true
  try {
    const f = fixture(async (input, options) => {
      if (first) {
        first = false
        started.resolve()
        return new Promise((_resolve, reject) => options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true }))
      }
      const reading = JSON.parse(input.prompt).stage === 'reading'
      const reply = reading ? { observations: [], openThreads: [], candidates: [] }
        : { aboutYou: [], relationship: [], citations: [], judgments: [], limitations: ['材料有限。'] }
      return { text: JSON.stringify(reply), usage: {}, checkpoint: '' }
    }, undefined, undefined, undefined, diagnostics)
    await f.service.confirmAnalysis({ token: 't', requestId: 'interrupted' })
    await started.promise
    await f.service.close()
    const [original] = await diagnostics.list()
    expect(original.outcome).toBe('interrupted')
    await diagnostics.close()
    diagnostics = createOperationDiagnostics(directory, 'test')
    const claim = vi.fn(async () => {})
    if (failPreparation) claim.mockRejectedValueOnce(new BoundaryError('DATA_PROCESS_GONE')).mockRejectedValueOnce(new BoundaryError('MODEL_CHANGED'))
    const reopened = f.createService(diagnostics, claim)
    if (failPreparation) {
      await expect(reopened.continueAnalysis(f.task.id)).rejects.toMatchObject({
        code: 'DATA_PROCESS_GONE', operationId: original.id, failureAtMs: expect.any(Number),
      })
      await expect(reopened.continueAnalysis(f.task.id)).rejects.toMatchObject({
        code: 'MODEL_CHANGED', operationId: expect.not.stringMatching(original.id),
      })
      expect(f.task.state).toBe('interrupted')
    }
    await reopened.continueAnalysis(f.task.id)
    await reopened.idle()
    const operations = await diagnostics.list()
    expect(operations).toHaveLength(failPreparation ? 3 : 1)
    const preview = await diagnostics.withFile(original.id, path => readFile(path, 'utf8'))
    expect(preview).toContain('尚未确认返回')
    if (failPreparation) {
      expect(preview).toContain('结果：失败')
      expect(preview).toContain('DATA_PROCESS_GONE')
      const otherFailure = operations.find(item => item.id !== original.id && item.outcome === 'failed')!
      const second = await diagnostics.withFile(otherFailure.id, path => readFile(path, 'utf8'))
      expect(second).toContain('结果：失败')
      expect(second).toContain('MODEL_CHANGED')
    }
    const completed = operations.find(item => item.outcome === 'success')!
    expect(completed.id === original.id).toBe(!failPreparation)
    const completedLog = await diagnostics.withFile(completed.id, path => readFile(path, 'utf8'))
    expect(completedLog).toContain('已恢复')
    expect(completedLog).toContain('已保存')
  } finally { await diagnostics.close(); await rm(directory, { recursive: true, force: true }) }
})

test('an exhausted output budget stops the writing retry before it is recorded as dispatched', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'whomi-insight-retry-budget-'))
  const diagnostics = createOperationDiagnostics(directory, 'test')
  try {
    const f = fixture(async input => {
      if (JSON.parse(input.prompt).stage === 'writing') throw new BoundaryError('MODEL_TIMEOUT')
      return { text: JSON.stringify({ observations: [], openThreads: [], candidates: [] }), usage: { outputTokens: 10 }, checkpoint: '' }
    }, undefined, undefined, undefined, diagnostics)
    f.model.contextWindow = 100_000
    f.model.maxTokens = 40_000
    await f.service.confirmAnalysis({ token: 'token', requestId: 'budget' })
    await f.service.idle()
    expect(f.requests.map(input => JSON.parse(input.prompt).stage)).toEqual(['reading', 'writing'])
    const [operation] = await diagnostics.list()
    const log = await diagnostics.withFile(operation.id, path => readFile(path, 'utf8'))
    expect(log).toContain('maxOutputTokens')
    expect(log).not.toContain('自动重试')
  } finally { await diagnostics.close(); await rm(directory, { recursive: true, force: true }) }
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
    expect(reserved).toMatchObject({ elapsedMs: 0, coveredMessageIds: [], callsReserved: 1 })
    await vi.advanceTimersByTimeAsync(5000)
    expect(f.task.elapsedMs).toBe(5000)
    expect(await f.service.getAnalysis('1')).toMatchObject({ state: 'running', elapsedMs: 5000, elapsedSampledAtMs: 6000 })
    await vi.advanceTimersByTimeAsync(5000)
    expect(f.task.elapsedMs).toBe(10000)
    expect(f.saved.at(-1)).toBe(reserved)

    await vi.advanceTimersByTimeAsync(500)
    expect(await f.service.stopAnalysis('1')).toMatchObject({ state: 'stopped', elapsedMs: 10500 })
    expect(f.saved.at(-1)).toMatchObject({ elapsedMs: 10500, callsReserved: 1, attempts: [{ status: 'failed' }] })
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
      const stage = JSON.parse(request.prompt).stage
      if (stage === 'reading') {
        modelStarted.resolve()
        await reading.promise
      }
      return {
        text: JSON.stringify(stage === 'reading' ? { observations: [], openThreads: [], candidates: [] }
          : { aboutYou: [], relationship: [], citations: [], judgments: [], limitations: ['材料有限。'] }),
        usage: { inputTokens: 200, outputTokens: 30 }, checkpoint: '',
      }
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
    expect(f.saved.at(-1)).toMatchObject({ elapsedMs: 11000, callsReserved: 2 })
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
    expect(f.saved.at(-1).attempts.at(-1).status).toBe('failed')
    expect(f.saved.at(-1).elapsedMs).toBe(3000)
    expect(f.completed()).toBe(0)
  } finally {
    clock.mockRestore()
  }
})
