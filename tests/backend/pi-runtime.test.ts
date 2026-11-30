import type { LogEvent } from '../../src/shared/log-emitter'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createServer, type ServerResponse } from 'node:http'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { sampleJudgments } from '../desktop/fixtures/pi-insight-model.mjs'
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, existsSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { PiRuntime } from '../../electron/agent/runtime'
import { diagnoseInsightFailure, insightFailureAction } from '../../electron/agent/insight-request-failure'
import type { AiModel } from '../../src/shared/ai-contract'
import { generateInsight } from '../../electron/main/insight-generation'
import { generatePiInsight, type PiInsightCheckpoint } from '../../electron/main/pi-insight-generation'
import { generateSegmentedInsight, type SegmentedInsightCheckpoint } from '../../electron/main/segmented-insight-generation'
import { planInsightSegments } from '../../electron/main/insight-segmentation'
import { createMethodologySnapshot } from '../../electron/data/ai/methodology'
import { aiOperation } from '../../electron/main/ai-operation-diagnostics'
import { defaultInsightRunLimits } from '../../electron/main/insight-policy'
import { defaultInsightPrompts } from '../../electron/data/ai/insight-prompts'
import { defaultProcessing } from '../../src/shared/settings-contract'
import type { InsightRuntimeEvent } from '../../electron/agent/protocol'

describe('Pi runtime over a controlled OpenAI compatible service', () => {
  beforeAll(async () => { await import('@earendil-works/pi-coding-agent') }, 30000)
  let directory: string
  let server: ReturnType<typeof createServer>
  let model: AiModel
  let requests: { messages: { role: string; content: unknown }[]; tools?: unknown[]; prompt_cache_key?: string; max_output_tokens?: number }[]
  let answer: (response: ServerResponse) => void
  beforeEach(async () => {
    directory = mkdtempSync(join(tmpdir(), 'whomi-pi-'))
    requests = []
    answer = response => {
      response.writeHead(200, { 'Content-Type': 'text/event-stream' })
      response.write(`data: ${JSON.stringify({ id: 'example', choices: [{ index: 0, delta: { role: 'assistant', content: '已' }, finish_reason: null }] })}\n\n`)
      response.write(`data: ${JSON.stringify({ id: 'example', choices: [{ index: 0, delta: { content: '收到' }, finish_reason: null }] })}\n\n`)
      response.write(`data: ${JSON.stringify({ id: 'example', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15 } })}\n\n`)
      response.end('data: [DONE]\n\n')
    }
    server = createServer((request, response) => {
      let body = ''
      request.on('data', chunk => { body += chunk })
      request.on('end', () => { requests.push(JSON.parse(body)); answer(response) })
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const port = (server.address() as { port: number }).port
    model = { id: 'example-service', label: '测试模型', model: 'example-model', baseUrl: `http://127.0.0.1:${port}/v1`, contextWindow: 32000, maxTokens: 1000, version: 1, enabled: true, hasCredential: false }
  })
  afterEach(async () => {
    vi.restoreAllMocks()
    syncBuiltinESMExports()
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
    rmSync(directory, { recursive: true, force: true })
  })
  const options = () => ({ signal: new AbortController().signal, onText: () => {} })
  const input = (model: AiModel, prompt = '示例提问') => ({ key: 'example-thread', model, systemPrompt: '仅依据本轮许可材料回答。', prompt })

  function overloadFixture() {
    const states: PiInsightCheckpoint[] = []
    const events: InsightRuntimeEvent[] = []
    const runtime = new PiRuntime(directory)
    const controller = new AbortController()
    const operation = aiOperation(undefined, 'insight', 'generate')
    const source = { id: '1', revision: 'a'.repeat(64), senderName: '本人', isSelf: true, text: '周三散步。', replyToMessageId: null, sentAtMs: 0 }
    const read = vi.fn(async () => [source])
    const run = (checkpoint: PiInsightCheckpoint | null = null) => generatePiInsight({
      snapshot: { taskId: '7', scope: { kind: 'all' }, timezone: 'UTC', createdAtMs: 0, sourceStartTimeMs: 0, sourceEndTimeMs: 0,
        sources: [{ messageId: source.id, revision: source.revision }] },
      conversationId: '1', model: { ...model, protocol: 'openai-responses' }, thinkingLevel: undefined,
      prompts: defaultInsightPrompts, processing: defaultProcessing, checkpoint, signal: controller.signal, operation, read,
      save: async state => { states.push(structuredClone(state)) },
      run: (request, io) => runtime.run(request, { signal: controller.signal, onText: () => {}, insight: {
        read: io.read, record: async event => { events.push(event); return io.record(event) } } }),
    })
    return { run, events, states, operation, controller, read }
  }
  function frames(response: ServerResponse, ...events: unknown[]) {
    response.writeHead(200, { 'Content-Type': 'text/event-stream' })
    response.end(events.map(event => 'data: ' + JSON.stringify(event) + '\n\n').join(''))
  }
  function finishResponse(response: ServerResponse, item: object) {
    frames(response, { type: 'response.output_item.done', output_index: 0, item },
      { type: 'response.completed', response: { status: 'completed', output: [item], usage: { input_tokens: 15, output_tokens: 5 } } })
  }

  it('分段提取只发送本段输入，同一任务与模型复用 Responses 缓存键和会话标识', async () => {
    const headers: (string | string[] | undefined)[] = []
    server.on('request', request => headers.push(request.headers.session_id))
    answer = response => finishResponse(response, { type: 'message', role: 'assistant', id: 'msg_card',
      content: [{ type: 'output_text', text: '本段提取结果' }] })
    const events: InsightRuntimeEvent[] = []
    const selected = { ...model, protocol: 'openai-responses' as const }
    for (const [key, modelSessionKey, prompt] of [
      ['task-one', 'model-A', '第一段原文'], ['task-one', 'model-A', '第二段原文'],
      ['task-two', 'model-A', '另一任务原文'], ['task-one', 'model-B', '切换模型后的原文'],
    ]) {
      const result = await new PiRuntime(directory).run({ ...input(selected, prompt), key,
        insightSession: { mode: 'segment', modelSessionKey, processing: defaultProcessing } },
      { ...options(), insight: { read: vi.fn(), record: async event => { events.push(event) } } })
      expect(result.checkpoint).toBe('')
      expect(JSON.stringify(requests.at(-1))).toContain(prompt)
      expect(JSON.stringify(requests.at(-1))).not.toContain('本段提取结果')
    }
    expect(JSON.stringify(requests[1])).not.toContain('第一段原文')
    expect(events.filter(event => event.type === 'request').map(event => event.kind)).toEqual(Array(4).fill('inference'))
    const keys = requests.map(request => request.prompt_cache_key)
    for (const key of keys) expect(key).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    expect(keys[1]).toBe(keys[0])
    expect(new Set(keys).size).toBe(3)
    expect(headers).toEqual(keys)
  }, 20000)

  it.each([8192, 6144])('输入上限 %i 的长消息分片为证据卡留出输出并从已保存偏移续读', async maxInputTokens => {
    const sources = ['x'.repeat(12_000), '尾条'].map((text, i) => ({
      id: String(i + 1), revision: 'a'.repeat(64), senderName: '本人', isSelf: true, text, replyToMessageId: null, sentAtMs: i,
    }))
    const segments = planInsightSegments(sources, 'UTC', 1000)
    const read = async (ids: readonly string[]) => sources.filter(source => ids.includes(source.id))
    const runtime = new PiRuntime(directory)
    const evidence = JSON.stringify({ period: '本段', events: [{ summary: '确认一起参加', options: '', selfChoice: '',
      counterpartResponse: '', messageIds: ['1'] }], selfSignals: [] })
    let checkpoint: SegmentedInsightCheckpoint | null = null
    const offsets: number[] = []
    const run = async (pauseAfterFirst: boolean) => {
      const controller = new AbortController()
      await generateSegmentedInsight({
        snapshot: { taskId: '7', scope: { kind: 'all' }, timezone: 'UTC', createdAtMs: 0, sourceStartTimeMs: 0, sourceEndTimeMs: 1,
          sources: sources.map(({ id, revision }) => ({ messageId: id, revision })), sourceTextBytes: sources.reduce((n, item) => n + Buffer.byteLength(item.text), 0) },
        conversationId: '1', model: { ...model, protocol: 'openai-responses', contextWindow: 8192, maxInputTokens, maxTokens: 2048 },
        methodology: createMethodologySnapshot('insight'), editablePrompt: '', thinkingLevel: undefined, processing: defaultProcessing,
        checkpoint, segments, signal: controller.signal, operation: aiOperation(undefined, 'insight', 'generate'),
        read, readSegment: async ids => { const selected = await read(ids); return { sources: selected, originals: selected } },
        listCards: async () => [],
        save: async (state, receipt, card) => {
          checkpoint = structuredClone(state)
          if (receipt && !receipt.usage.incomplete && state.fragment) {
            offsets.push(state.fragment.offset)
            if (pauseAfterFirst) controller.abort()
          }
          if (card) controller.abort()
        },
        run: (request, io) => runtime.run(request, { signal: controller.signal, onText: () => {}, insight: io }),
      })
    }
    answer = response => finishResponse(response, { type: 'message', role: 'assistant', id: 'msg_card', content: [
      { type: 'output_text', text: evidence },
    ] })
    await expect(run(true)).rejects.toHaveProperty('name', 'AbortError')
    expect(offsets).toHaveLength(1)
    await expect(run(false)).rejects.toHaveProperty('name', 'AbortError')
    const ends = [...offsets, sources[0].text.length]
    expect(requests).toHaveLength(ends.length)
    for (const [i, end] of ends.entries()) {
      expect(requests[i].max_output_tokens).toBeGreaterThanOrEqual(Buffer.byteLength(evidence))
      expect(JSON.stringify(requests[i])).toContain(`[片段 ${ends[i - 1] ?? 0}-${end}/${sources[0].text.length}]`)
    }
  }, 30000)

  it('综合回查拒绝空参数，按消息编号读取时最多分配 4000 词元', async () => {
    const lookup = { messageId: '1', before: 20, after: 20 }
    const continuation = { messageId: '1', offset: 120 }
    const logs: LogEvent[] = []
    const calls = [{ before: 'PRIVATE_TOOL_ARGUMENT' }, lookup, continuation]
    answer = response => {
      const turn = requests.length
      finishResponse(response, turn <= calls.length
        ? { type: 'function_call', id: 'fc_' + turn, call_id: 'call_' + turn, name: 'read_messages', arguments: JSON.stringify(calls[turn - 1]) }
        : { type: 'message', role: 'assistant', id: 'msg_report', content: [{ type: 'output_text', text: '完成' }] })
    }
    const read = vi.fn().mockResolvedValue({ page: { status: 'ok', nextCursor: null, transcript: '周三散步。' }, spans: [] })
    await new PiRuntime(directory).run({ ...input({ ...model, protocol: 'openai-responses' }),
      insightSession: { mode: 'synthesis', processing: defaultProcessing } },
    { ...options(), log: e => logs.push(e), insight: { read, record: async () => {} } })
    const tools = logs.filter(e => e.event === 'tool.end')
    expect(tools).toHaveLength(3)
    expect(tools[0]).toMatchObject({ lvl: 'ERROR', callNo: 1, reqNo: 1, failureId: expect.any(String),
      data: { phase: 'validate', rule: 'schemaValidation', isError: true }, err: { origin: 'tool', detail: expect.stringContaining('messageId') } })
    expect(tools[1]).toMatchObject({ callNo: 2, data: { availableTokens: 4000, resultStatus: 'ok', isError: false } })
    expect(JSON.stringify(logs)).not.toMatch(/PRIVATE_TOOL_ARGUMENT|Received arguments:|周三散步/)
    expect(requests[0]).toMatchObject({ tools: [{ name: 'read_messages', parameters: {
      required: ['messageId'], additionalProperties: false, properties: {
        messageId: { type: 'string', minLength: 1 }, before: { type: 'integer', minimum: 0, maximum: 20 },
        offset: { type: 'integer', minimum: 0 }, after: { type: 'integer', minimum: 0, maximum: 20 },
      },
    } }] })
    expect(requests[0]).not.toHaveProperty('tools.0.parameters.properties.cursor')
    expect(requests[1]).toMatchObject({ input: expect.arrayContaining([
      expect.objectContaining({ type: 'function_call_output', call_id: 'call_1', output: expect.stringContaining('messageId') }),
    ]) })
    expect(read).toHaveBeenCalledTimes(2)
    expect(read).toHaveBeenNthCalledWith(1, lookup, 4_000, expect.any(String))
    expect(read).toHaveBeenNthCalledWith(2, continuation, 4_000, expect.any(String))
  })
  const busy = { type: 'response.failed', response: { status: 'failed', error: {
    code: 'server_error', message: 'The server is overloaded. Please try again later.' } } }
  function jsonError(response: ServerResponse, status: number, code: string, message: string) {
    response.writeHead(status, { 'Content-Type': 'application/json' })
    response.end(JSON.stringify({ error: { code, message } }))
  }

  it.each([
    [400, 'invalid_request_error', 'Function tools with reasoning are not supported on Chat Completions. Use Responses or set reasoning_effort to none.', 'INSIGHT_TOOL_REASONING_CONFLICT'],
    [400, 'unsupported_value', "Unsupported value: 'none' for reasoning_effort. Supported values are low, medium, high, xhigh.", 'INSIGHT_REASONING_UNSUPPORTED'],
    [401, 'invalid_api_key', 'Invalid API key', 'INSIGHT_AUTH_FAILED'],
    [429, 'insufficient_quota', 'Quota exceeded.', 'INSIGHT_QUOTA_EXCEEDED'],
    [429, 'rate_limit_exceeded', 'Too many requests.', 'INSIGHT_RATE_LIMITED'],
    [429, 'credit_balance_exhausted', 'No credits.', 'INSIGHT_QUOTA_EXCEEDED'],
    [429, 'unknown', 'Request rejected.', 'INSIGHT_REQUEST_LIMITED'],
    [429, 'rate_limit_error', 'Request rejected.', 'INSIGHT_REQUEST_LIMITED'],
    [503, 'server_overloaded', 'The server is overloaded.', 'INSIGHT_PROVIDER_OVERLOADED'],
    [503, 'service_unavailable', 'The service is temporarily unavailable.', 'INSIGHT_SERVICE_UNAVAILABLE'],
    [503, 'server_error', 'Scheduled maintenance.', 'INSIGHT_SERVICE_UNAVAILABLE'],
  ] as const)('区分服务实际响应 %i/%s 并仅交付可分享的原因', async (status, code, message, expected) => {
    const privateData = 'sk-private-example user@example.org https://example.org/?key=secret\nRequest body: {"messages":["合成聊天片段"]}'
    answer = response => jsonError(response, status, code, message + ' ' + privateData)
    const events: InsightRuntimeEvent[] = []
    const error = await new PiRuntime(directory).run({ ...input(model), purpose: 'insight', insightSession: { processing: defaultProcessing } },
      { ...options(), insight: { read: vi.fn(), record: async event => { events.push(event) } } }).catch(error => error)
    expect(error).toMatchObject({ code: expected, action: message + ' [redacted] [redacted] https://example.org/?key=[redacted]' })
    expect(events.filter(e => e.type === 'request')).toMatchObject([{ responseReceived: true, httpStatus: status, failureCode: expected,
      failureId: error.failureId, err: { origin: 'provider', providerCode: code, decisionCode: expected, detail: expect.stringContaining(message) } }])
    expect(JSON.stringify([error, events])).not.toMatch(/sk-private-example|user@example|合成聊天片段|key=secret/)
  }, 20000)

  it.each([
    ['http', 'Unrecognized billing interval', 'new_provider_code'],
    ['stream', '暂不支持该推理强度', 'upstream/502 bad_gw'],
  ])('keeps provider evidence at the first %s error with refreshed credentials scrubbed', async (transport, detail, code) => {
    const credential = 'fresh-private-credential'
    const logs: LogEvent[] = []
    const events: InsightRuntimeEvent[] = []
    const message = detail + ' ' + credential
    answer = response => transport === 'http' ? jsonError(response, 503, code, message)
      : frames(response, { type: 'response.failed', response: { status: 'failed', error: { code, message } } })
    const error = await new PiRuntime(directory).run({ ...input({ ...model, protocol: 'openai-responses' }), opId: 'operation', taskId: 'task',
      insightSession: { mode: 'segment', processing: defaultProcessing } }, { ...options(), log: event => logs.push(event),
      insight: { read: vi.fn(), record: async event => { events.push(event); if (event.type === 'requestStart') return { reqNo: 41, access: { token: credential, baseUrl: model.baseUrl } } } } })
      .catch(error => error)
    expect(logs).toMatchObject([{ event: 'model.request.start', reqNo: 41 }, { event: 'model.request.end', lvl: 'ERROR', reqNo: 41,
      taskId: 'task', opId: 'operation', failureId: error.failureId, err: { origin: 'provider', detail: detail + ' [redacted]',
        httpStatus: transport === 'http' ? 503 : 200, [transport === 'http' ? 'providerCode' : 'rawCode']: code } }])
    expect(error.action).toBe(detail + ' [redacted]')
    expect(events.at(-1)).toMatchObject({ type: 'request', failureId: error.failureId, err: error.err })
    expect(JSON.stringify([logs, events, error])).not.toContain(credential)
  })

  it('reports a failed HTTP status without inventing provider text', async () => {
    answer = response => { response.writeHead(503); response.end() }
    const error = await new PiRuntime(directory).run(input(model), options()).catch(error => error)
    expect(error).toMatchObject({ err: { responseReceived: true, httpStatus: 503, detailState: 'absent' } })
    expect(error.err.detail).toBeUndefined()
    expect(error.action).toBe('模型服务返回 HTTP 503')
  })

  it.each([
    ['insufficient_quota', 'The server is overloaded.', 'INSIGHT_QUOTA_EXCEEDED'],
    ['unknown', 'You have no credits remaining. Add credits to continue using the API at https://example.org/?key=private', 'INSIGHT_QUOTA_EXCEEDED'],
    ['rate_limit_exceeded', 'Too many requests.', 'INSIGHT_RATE_LIMITED'],
    ['credit_balance_exhausted', 'No credits.', 'INSIGHT_QUOTA_EXCEEDED'],
    ['rate_limit_error', 'Request rejected.', 'INSIGHT_REQUEST_LIMITED'],
  ])('Responses 流内的 %s 错误明确说明额度或频率限制并保留断点', async (code, message, expected) => {
    const fixture = overloadFixture()
    answer = response => {
      if (requests.length === 3) return frames(response, { type: 'response.failed', response: { status: 'failed', error: { code, message } } })
      const item = { type: 'function_call', id: 'fc_' + requests.length, call_id: 'call_' + requests.length, name: 'read_messages', arguments: '{}' }
      frames(response, { type: 'response.output_item.done', output_index: 0, item },
        { type: 'response.completed', response: { status: 'completed', output: [item], usage: { input_tokens: 15, output_tokens: 5 } } })
    }
    await expect(fixture.run()).rejects.toMatchObject({ code: expected })
    expect(requests).toHaveLength(3)
    expect(fixture.events.filter(event => event.type === 'request').at(-1)).toMatchObject(
      { httpStatus: 200, success: false, failureCode: expected })
    const checkpoint = fixture.states.at(-1)!
    expect(checkpoint).toMatchObject({ checkpoint: expect.any(String), requests: 3, coverage: { coveredMessageIds: ['1'] } })
    expect(JSON.stringify(fixture.events)).not.toContain('key=private')
    const sections = [{ content: [{ text: '周三散步', citationId: 'c1' }] }]
    const report = { aboutYou: sections, relationship: sections, citations: [{ id: 'c1', fragments: [{ messageIds: ['1'] }] }], limitations: [], judgments: sampleJudgments() }
    answer = response => {
      const item = { type: 'message', id: 'msg_1', role: 'assistant', content: [{ type: 'output_text', text: JSON.stringify(report) }] }
      frames(response, { type: 'response.output_item.done', output_index: 0, item },
        { type: 'response.completed', response: { status: 'completed', output: [item], usage: { input_tokens: 15, output_tokens: 5 } } })
    }
    await expect(fixture.run(checkpoint)).resolves.toMatchObject({
      aboutYou: sections, relationship: sections,
      citations: [{ id: 'c1', fragments: [{ sources: [{ messageId: '1' }] }] }],
    })
    const sessions = fixture.states.flatMap(state => state.checkpoint ? [JSON.parse(state.checkpoint).sessionFile] : [])
    expect(new Set(sessions).size).toBe(1)
  }, 20000)

  it('Anthropic 的消费上限代码优先于 rate_limit_error 并排除私密响应', async () => {
    answer = response => {
      response.writeHead(429, { 'Content-Type': 'application/json' })
      response.end(JSON.stringify({ type: 'error', error: { type: 'rate_limit_error',
        details: { error_code: 'enforced_spend_limit_reached' }, message: 'Request rejected. sk-private-example' } }))
    }
    const events: InsightRuntimeEvent[] = []
    const error = await new PiRuntime(directory).run({ ...input({ ...model, protocol: 'anthropic-messages' }), purpose: 'insight',
      insightSession: { processing: defaultProcessing } },
      { ...options(), insight: { read: vi.fn(), record: async event => { events.push(event) } } }).catch(error => error)
    expect(error).toMatchObject({ code: 'INSIGHT_QUOTA_EXCEEDED' })
    expect(events.filter(event => event.type === 'request')).toMatchObject([
      { responseReceived: true, httpStatus: 429, failureCode: 'INSIGHT_QUOTA_EXCEEDED' },
    ])
    expect(JSON.stringify([error, events])).not.toContain('sk-private-example')
  }, 20000)

  it('Responses 拒绝 reasoning.effort 时提示调整思考强度', async () => {
    answer = response => {
      response.writeHead(400, { 'Content-Type': 'application/json' })
      response.end(JSON.stringify({ error: { type: 'invalid_request_error', code: 'unsupported_value', param: 'reasoning.effort',
        message: "Unsupported value: 'none'. Supported values are low, medium, high." } }))
    }
    const events: InsightRuntimeEvent[] = []
    const run = new PiRuntime(directory).run({ ...input({ ...model, protocol: 'openai-responses' }), purpose: 'insight',
      insightSession: { processing: defaultProcessing } }, { ...options(), insight: { read: vi.fn(), record: async event => { events.push(event) } } })
    await expect(run).rejects.toMatchObject({ code: 'INSIGHT_REASONING_UNSUPPORTED', action: "Unsupported value: 'none'. Supported values are low, medium, high." })
    expect(events.filter(e => e.type === 'request')).toMatchObject([{ responseReceived: true, httpStatus: 400, failureCode: 'INSIGHT_REASONING_UNSUPPORTED' }])
  }, 20000)

  it.each([
    [401, 'UNAUTHENTICATED', 'Invalid credentials', 'INSIGHT_AUTH_FAILED'],
    [403, 'PERMISSION_DENIED', 'Forbidden', 'INSIGHT_AUTH_FAILED'],
    [503, 'UNAVAILABLE', 'The model is overloaded.', 'INSIGHT_PROVIDER_OVERLOADED'],
    [503, 'UNAVAILABLE', 'Maintenance window', 'INSIGHT_SERVICE_UNAVAILABLE'],
    [429, 'RESOURCE_EXHAUSTED', 'Quota exceeded.', 'INSIGHT_REQUEST_LIMITED'],
    [0, '', '', 'INSIGHT_CONNECTION_FAILED'],
  ] as const)('Google 服务的 %i/%s 诊断仅使用已确认信息', async (status, googleStatus, detail, code) => {
    answer = response => {
      if (!status) { response.destroy(); return }
      response.writeHead(status, { 'Content-Type': 'application/json' })
      response.end(JSON.stringify({ error: { status: googleStatus, code: status, message: detail } }))
    }
    const events: InsightRuntimeEvent[] = []
    const run = new PiRuntime(directory).run({ ...input({ ...model, protocol: 'google-generative-ai' }), purpose: 'insight', insightSession: { processing: defaultProcessing } },
      { ...options(), insight: { read: vi.fn(), record: async event => { events.push(event) } } })
    await expect(run).rejects.toMatchObject({ code })
    const receipt = events.find(e => e.type === 'request')
    expect(receipt).toMatchObject({ responseReceived: status !== 0, failureCode: code })
    expect(receipt?.httpStatus).toBeUndefined()
  }, 20000)

  it('Google 说明密钥无效时返回认证指引并排除服务响应中的私密字段', async () => {
    const secret = 'private-google-key-example'
    answer = response => {
      response.writeHead(400, { 'Content-Type': 'application/json' })
      response.end(JSON.stringify({ error: { code: 400, status: 'INVALID_ARGUMENT', message: 'Request rejected: ' + secret,
        details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'API_KEY_INVALID',
          domain: 'googleapis.com', metadata: { apiKey: secret } }] } }))
    }
    const events: InsightRuntimeEvent[] = []
    const error = await new PiRuntime(directory).run({ ...input({ ...model, protocol: 'google-generative-ai' }), purpose: 'insight',
      insightSession: { processing: defaultProcessing } }, { ...options(), insight: { read: vi.fn(), record: async event => { events.push(event) } } })
      .catch(error => error)
    expect(error).toMatchObject({ code: 'INSIGHT_AUTH_FAILED', action: 'Request rejected: [redacted]' })
    const receipt = events.find(e => e.type === 'request')
    expect(receipt).toMatchObject({ responseReceived: true, failureCode: 'INSIGHT_AUTH_FAILED' })
    expect(receipt?.httpStatus).toBeUndefined()
    expect(JSON.stringify([error, events])).not.toContain(secret)
  }, 20000)

  it('连接断开且未收到响应时，诊断没有服务状态码', async () => {
    answer = response => response.destroy()
    const events: InsightRuntimeEvent[] = []
    await expect(new PiRuntime(directory).run({ ...input(model), purpose: 'insight', insightSession: { processing: defaultProcessing } },
      { ...options(), insight: { read: vi.fn(), record: async event => { events.push(event) } } })).rejects.toMatchObject({ code: 'INSIGHT_CONNECTION_FAILED' })
    const receipt = events.find(e => e.type === 'request')
    expect(receipt).toMatchObject({ responseReceived: false, failureCode: 'INSIGHT_CONNECTION_FAILED' })
    expect(receipt?.httpStatus).toBeUndefined()
  }, 20000)

  it('resumes the native tool result after two explicit overloads, keeps receipts and never resends the saved report', async () => {
    const fixture = overloadFixture()
    const received: number[] = []
    const sections = [{ content: [{ text: '周三散步', citationId: 'c1' }] }]
    const report = { aboutYou: sections, relationship: sections, citations: [{ id: 'c1', fragments: [{ messageIds: ['1'] }] }], limitations: [], judgments: sampleJudgments() }
    answer = response => {
      received.push(Date.now())
      if (requests.length === 2) return frames(response, busy)
      if (requests.length === 3) return jsonError(response, 503, 'service_unavailable', 'The service is temporarily unavailable.')
      const item = requests.length === 1 ? { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'read_messages', arguments: '{}' }
        : { type: 'message', id: 'msg_1', role: 'assistant', content: [{ type: 'output_text', text: JSON.stringify(report) }] }
      frames(response, { type: 'response.output_item.done', output_index: 0, item },
        { type: 'response.completed', response: { status: 'completed', output: [item], usage: { input_tokens: 15, output_tokens: 5 } } })
    }
    const saved = await fixture.run()
    expect(requests).toHaveLength(4)
    expect(received[2] - received[1]).toBeGreaterThanOrEqual(1950)
    expect(received[3] - received[2]).toBeGreaterThanOrEqual(7950)
    for (const request of requests.slice(1)) expect(request).toMatchObject({ input: expect.arrayContaining([
      expect.objectContaining({ type: 'function_call_output', call_id: 'call_1', output: expect.stringContaining('周三散步。') }),
    ]) })
    expect(fixture.read).toHaveBeenCalledTimes(1)
    expect(fixture.events.filter(event => event.type === 'request').map(event => [event.success, event.spans.length]))
      .toEqual([[true, 0], [false, 0], [false, 0], [true, 1]])
    const checkpoints = fixture.states.flatMap(state => state.checkpoint ? [JSON.parse(state.checkpoint).sessionFile] : [])
    expect(new Set(checkpoints).size).toBe(1)
    expect(fixture.states.at(-1)).toMatchObject({ requests: 4, taskId: '7', input: 30, output: 10, coverage: { coveredMessageIds: ['1'] }, report: saved })
    expect(await fixture.run(fixture.states.at(-1))).toEqual(saved)
    expect(requests).toHaveLength(4)
  }, 30000)

  it.each(['invalid', 'unavailable-model', 'quota', 'partial', 'interrupted', 'exhausted', 'paused'] as const)(
    'handles %s without uncontrolled resubmission', async mode => {
      const fixture = overloadFixture()
      answer = response => {
        if (mode === 'invalid') return jsonError(response, 400, 'invalid_request_error', 'Unsupported tool parameter: server_overloaded')
        if (mode === 'unavailable-model') return jsonError(response, 400, 'model_not_found', 'The model is unavailable for this account.')
        if (mode === 'quota') return jsonError(response, 429, 'insufficient_quota', 'The server is overloaded.')
        if (mode === 'partial') return frames(response,
          { type: 'response.output_item.added', output_index: 0, item: { type: 'message', id: 'msg_1', role: 'assistant', content: [] } },
          { type: 'response.content_part.added', item_id: 'msg_1', output_index: 0, content_index: 0, part: { type: 'output_text', text: '' } },
          { type: 'response.output_text.delta', item_id: 'msg_1', output_index: 0, content_index: 0, delta: '已开始撰写。' }, busy)
        if (mode === 'interrupted') return frames(response, { type: 'response.created', response: { id: 'resp_incomplete', status: 'in_progress' } })
        frames(response, busy)
      }
      const retry = vi.spyOn(fixture.operation, 'event')
      if (mode === 'paused') retry.mockImplementation(stage => {
        if (stage === 'retry') setTimeout(() => fixture.controller.abort(), 10)
      })
      const expected = {
        invalid: 'INSIGHT_REQUEST_INCOMPATIBLE', 'unavailable-model': 'MODEL_REQUEST_FAILED', quota: 'INSIGHT_QUOTA_EXCEEDED',
        partial: 'INSIGHT_PROVIDER_OVERLOADED', interrupted: 'MODEL_REQUEST_FAILED', exhausted: 'INSIGHT_PROVIDER_OVERLOADED',
      } as const
      await expect(fixture.run()).rejects.toMatchObject(mode === 'paused' ? { name: 'AbortError' } : { code: expected[mode] })
      expect(requests).toHaveLength(mode === 'exhausted' ? 3 : 1)
      expect(retry.mock.calls.filter(([stage]) => stage === 'retry')).toHaveLength(mode === 'exhausted' ? 2 : mode === 'paused' ? 1 : 0)
      expect(fixture.states.at(-1)).toMatchObject({ requests: requests.length, checkpoint: expect.any(String), coverage: { coveredMessageIds: [] } })
    }, 30000)

  it.each(['openai-completions', 'openai-responses'] as const)('runs the official insight from %s on Responses and replays the tool output with its source', async protocol => {
    const localFetch = globalThis.fetch
    const routes: string[] = []
    vi.spyOn(globalThis, 'fetch').mockImplementation((url, init) => {
      routes.push(String(url))
      return localFetch(model.baseUrl + '/local-fixture', init)
    })
    const selected = { ...model, model: 'gpt-6.1-sol', baseUrl: 'https://api.openai.com/v1', protocol, contextWindow: null, maxTokens: null }
    const section = [{ content: [{ text: '一起散步', citationId: 'c1' }] }]
    const report = { aboutYou: section, relationship: section, citations: [{ id: 'c1', fragments: [{ messageIds: ['1'] }] }], limitations: [], judgments: sampleJudgments() }
    const normalAnswer = answer
    answer = response => {
      if (!routes.at(-1)?.endsWith('/responses')) {
        response.writeHead(400, { 'Content-Type': 'application/json' })
        response.end(JSON.stringify({ error: { message: 'Use /responses for function tools with this model.' } }))
        return
      }
      const first = requests.length === 1
      const item = first ? { type: 'function_call', id: 'fc_read', call_id: 'call_read', name: 'read_messages', arguments: '{}' }
        : { type: 'message', id: 'msg_report', role: 'assistant', content: [{ type: 'output_text', text: JSON.stringify(report) }] }
      response.writeHead(200, { 'Content-Type': 'text/event-stream' })
      const frames = [{ type: 'response.output_item.done', output_index: 0, item },
        { type: 'response.completed', response: { id: first ? 'resp_read' : 'resp_report', status: 'completed', output: [item],
          usage: { input_tokens: 15, output_tokens: 5, input_tokens_details: { cached_tokens: 4 } } } }]
      response.end(frames.map(frame => 'data: ' + JSON.stringify(frame) + '\n\n').join(''))
    }
    const runtime = new PiRuntime(directory)
    const settled: InsightRuntimeEvent[] = []
    const source = { id: '1', revision: 'a'.repeat(64), senderName: '本人', isSelf: true, text: '周末一起散步', replyToMessageId: null, sentAtMs: 0 }
    const saved = await generatePiInsight({
      snapshot: { taskId: '1', scope: { kind: 'all' }, timezone: 'UTC', createdAtMs: 0, sourceStartTimeMs: 0, sourceEndTimeMs: 0,
        sources: [{ messageId: source.id, revision: source.revision }] },
      conversationId: '1', model: selected, thinkingLevel: undefined, prompts: defaultInsightPrompts, processing: defaultProcessing,
      checkpoint: null, signal: AbortSignal.timeout(10000), operation: aiOperation(undefined, 'insight', 'generate'), save: async () => {},
      read: async () => [source], run: (request, io) => runtime.run(request, { ...options(), insight: { read: io.read,
        record: async event => { settled.push(event); await io.record(event) } } }),
    })
    expect(saved.citations[0].fragments[0].sources).toEqual([{ messageId: '1', revision: source.revision }])
    expect(routes).toEqual(Array(2).fill('https://api.openai.com/v1/responses'))
    expect(selected.protocol).toBe(protocol)
    for (const req of requests) {
      expect(req).toMatchObject({ model: 'gpt-6.1-sol', max_output_tokens: 128000, store: false, tools: [expect.objectContaining({ type: 'function', name: 'read_messages', strict: false })],
        include: expect.arrayContaining(['reasoning.encrypted_content']) })
      expect(req).not.toHaveProperty('reasoning')
      expect(req).not.toHaveProperty('previous_response_id')
    }
    expect(requests[1]).toMatchObject({ input: expect.arrayContaining([
      expect.objectContaining({ type: 'function_call', call_id: 'call_read', id: 'fc_read' }),
      expect.objectContaining({ type: 'function_call_output', call_id: 'call_read', output: expect.stringContaining(source.text) }),
    ]) })
    const expectedUsage = { inputTokens: 11, totalInputTokens: 15, cacheReadTokens: 4, outputTokens: 5 }
    expect(settled.filter(event => event.type === 'request')).toMatchObject([
      { success: true, spans: [], usage: expectedUsage }, { success: true, spans: [{ messageId: '1' }], usage: expectedUsage },
    ])
    const checkpoint = settled.find(event => event.type === 'checkpoint')!.checkpoint
    const protocols = fs.readFileSync(JSON.parse(checkpoint).sessionFile, 'utf8').trim().split('\n').map(line => JSON.parse(line).message)
      .filter(message => message?.role === 'assistant').map(message => message.api)
    expect(protocols).toEqual(['openai-responses', 'openai-responses'])
    await runtime.run({ ...input(selected), key: 'explicit-thinking', thinkingLevel: 'high', insightSession: { processing: defaultProcessing } },
      { ...options(), insight: { read: vi.fn(), record: async () => {} } })
    expect(requests.at(-1)).toMatchObject({ reasoning: { effort: 'high' } })
    answer = normalAnswer
    await runtime.run(input({ ...selected, protocol: 'openai-completions' }), options())
    await runtime.run({ ...input({ ...selected, protocol: 'openai-completions', baseUrl: model.baseUrl }), insightSession: { processing: defaultProcessing } },
      { ...options(), insight: { read: vi.fn(), record: async () => {} } })
    expect(routes.slice(3)).toEqual(['https://api.openai.com/v1/chat/completions', model.baseUrl + '/chat/completions'])
  }, 20000)

  it('opens the first user-message checkpoint in a new runtime when the first model request gets no answer', async () => {
    const runInput = { ...input(model), purpose: 'insight' as const, insightSession: { processing: defaultProcessing } }
    const events: InsightRuntimeEvent[] = []
    const callbacks = { read: vi.fn(), record: async (event: InsightRuntimeEvent) => { events.push(event) } }
    const success = answer
    answer = response => { response.writeHead(503); response.end() }
    await expect(new PiRuntime(directory).run(runInput, { ...options(), insight: callbacks })).rejects.toMatchObject({ code: 'INSIGHT_SERVICE_UNAVAILABLE' })
    const checkpoint = events.find(e => e.type === 'checkpoint')?.checkpoint
    expect(checkpoint).toBeTruthy()
    expect(existsSync(JSON.parse(checkpoint!).sessionFile)).toBe(true)
    expect(events.filter(e => e.type === 'request')).toMatchObject([{ success: false, responseReceived: true, httpStatus: 503,
      failureCode: 'INSIGHT_SERVICE_UNAVAILABLE', spans: [], usage: { incomplete: true } }])
    answer = success
    const resumed = await new PiRuntime(directory).run({ ...runInput, checkpoint, prompt: '继续同一项洞察。' }, { ...options(), insight: callbacks })
    expect(JSON.parse(resumed.checkpoint).sessionFile).toBe(JSON.parse(checkpoint!).sessionFile)
    expect(requests[1].messages.filter(message => message.role === 'user')).toMatchObject([
      { content: [{ text: '示例提问' }] }, { content: [{ text: '继续同一项洞察。' }] },
    ])
    expect(callbacks.read).not.toHaveBeenCalled()
  }, 20000)

  it('resumes the same Pi tool result after pausing before inference and confirms it only after a successful request', async () => {
    const events: InsightRuntimeEvent[] = []
    const span = { messageId: 'm3', start: 0, end: 3, length: 3 }
    const controller = new AbortController()
    const runInput = { ...input(model), purpose: 'insight' as const, insightSession: { processing: defaultProcessing } }
    const read = vi.fn(async () => ({ page: { status: 'ok' as const, nextCursor: null,
      transcript: '发言人：我=本人(本人)\n## 1970-01-01\nm3 00:00 我: 周五见' }, spans: [span] }))
    const normalAnswer = answer
    answer = response => {
      if (requests.length === 1) {
        response.writeHead(200, { 'Content-Type': 'text/event-stream' })
        const delta = { role: 'assistant', content: '回查邮箱 pi-note@example.org', tool_calls: [
          { index: 0, id: 'call1', type: 'function', function: { name: 'read_messages', arguments: '{}' } },
        ] }
        response.end('data: ' + JSON.stringify({ choices: [{ index: 0, delta, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 11, completion_tokens: 4 } }) + '\n\ndata: [DONE]\n\n')
      } else if (requests.length === 2) controller.abort()
      else normalAnswer(response)
    }
    const callbacks = { read, record: async (event: InsightRuntimeEvent) => { events.push(event) } }
    const runtime = new PiRuntime(directory)
    await expect(runtime.run(runInput, { ...options(), signal: controller.signal, insight: callbacks })).rejects.toMatchObject({ name: 'AbortError' })
    expect(events.filter(e => e.type === 'request' && e.success).flatMap(e => e.type === 'request' ? e.spans : [])).toEqual([])
    const checkpoint = events.filter(e => e.type === 'checkpoint').at(-1)?.checkpoint
    expect(checkpoint).toBeTruthy()
    const result = await runtime.run({ ...runInput, checkpoint }, { ...options(), insight: callbacks })
    expect(result.text).toBe('已收到')
    expect(read).toHaveBeenCalledTimes(1)
    expect(requests).toHaveLength(3)
    expect(requests[0].tools).toMatchObject([{ function: { name: 'read_messages' } }])
    for (const req of requests.slice(1)) {
      expect(JSON.stringify(req)).toContain('周五见')
      expect(JSON.stringify(req)).toContain('[邮箱]')
      expect(JSON.stringify(req)).not.toContain('pi-note@example.org')
    }
    expect(events.filter(e => e.type === 'request')).toMatchObject([
      { success: true, spans: [], usage: { inputTokens: 11, outputTokens: 4 } },
      { success: false, spans: [], usage: { incomplete: true } },
      { success: true, spans: [span], usage: { inputTokens: 12, outputTokens: 3 } },
    ])
    expect(JSON.parse(result.checkpoint).sessionFile).toBe(JSON.parse(checkpoint!).sessionFile)
  }, 30000)

  it('recognizes an upstream gateway timeout for insights while keeping normal dialogue errors unchanged', async () => {
    answer = response => {
      response.writeHead(504, { 'Content-Type': 'application/json' })
      response.end(JSON.stringify({ error: { message: 'private gateway detail', code: 'gateway_timeout' } }))
    }
    for (const purpose of ['insight', undefined] as const) {
      const result = new PiRuntime(directory).run({ ...input(model), purpose }, options())
      await expect(result).rejects.toMatchObject({ code: purpose ? 'MODEL_TIMEOUT' : 'MODEL_REQUEST_FAILED' })
    }
  }, 20000)

  it('counts native compaction requests and protects the model-written summary before continuing with the read result', async () => {
    const events: InsightRuntimeEvent[] = []
    const longMessage = '约在周五。'.repeat(1800)
    const span = { messageId: 'm1', start: 0, end: longMessage.length, length: longMessage.length }
    let ordinaryRequests = 0
    answer = response => {
      response.writeHead(200, { 'Content-Type': 'text/event-stream' })
      const compacting = JSON.stringify(requests.at(-1)?.messages[0]).includes('context summarization assistant')
      if (!compacting) ordinaryRequests++
      const tool = !compacting && ordinaryRequests === 1
      const delta = tool ? { role: 'assistant', content: '先查看发言。', tool_calls: [{ index: 0, id: 'call-a', type: 'function', function: { name: 'read_messages', arguments: '{}' } }] }
        : { role: 'assistant', content: compacting ? '压缩笔记：示例联系值 summary@example.org。' : '首次报告' }
      response.end('data: ' + JSON.stringify({ choices: [{ index: 0, delta, finish_reason: tool ? 'tool_calls' : 'stop' }],
        usage: { prompt_tokens: tool ? 5800 : 20, completion_tokens: 12 } }) + '\n\ndata: [DONE]\n\n')
    }
    const privateFolder = 'synthetic-personal-insight-folder'
    const result = await new PiRuntime(join(directory, privateFolder)).run({ ...input({ ...model, contextWindow: 8000 }), insightSession: { processing: defaultProcessing } }, {
      ...options(), insight: {
        read: async () => ({ page: { status: 'ok', nextCursor: null,
          transcript: '发言人：我=本人(本人)\n## 1970-01-01\nm1 00:00 我: ' + longMessage }, spans: [span] }),
        record: async event => { events.push(event) },
      },
    })
    expect(result.text).toBe('首次报告')
    const receipts = events.filter(e => e.type === 'request')
    expect(receipts.filter(e => e.kind === 'compaction').length).toBeGreaterThan(0)
    expect(receipts.length).toBe(requests.length)
    expect(receipts.every(e => e.success && e.usage.outputTokens === 12)).toBe(true)
    for (const request of requests) {
      expect(JSON.stringify(request.messages[0])).toContain('仅依据本轮许可材料回答')
      expect(JSON.stringify(request)).not.toContain(privateFolder)
      expect(JSON.stringify(request)).not.toContain('<cwd>')
    }
    expect(receipts.at(-1)?.spans).toEqual([span])
    expect(JSON.stringify(requests.at(-1))).toContain('压缩笔记')
    expect(JSON.stringify(requests.at(-1))).toContain('仅依据本轮许可材料回答')
    expect(JSON.stringify(requests.at(-1))).not.toContain('summary@example.org')
  }, 30000)

  it('keeps an ordinary Google validation error out of the timeout retry', async () => {
    answer = response => {
      response.writeHead(400, { 'Content-Type': 'application/json' })
      response.end(JSON.stringify({ error: { code: 400, status: 'INVALID_ARGUMENT', message: 'private gateway detail' } }))
    }
    const result = new PiRuntime(directory).run({ ...input({ ...model, protocol: 'google-generative-ai' }), purpose: 'insight' }, options())
    await expect(result).rejects.toMatchObject({ code: 'MODEL_REQUEST_FAILED' })
    expect(requests).toHaveLength(1)
  }, 20000)

  it('retries the same Google reading request once after HTTP 504 and finishes the report', async () => {
    answer = response => {
      if (requests.length === 1) {
        response.writeHead(504, { 'Content-Type': 'application/json' })
        response.end(JSON.stringify({ error: { code: 504, status: 'DEADLINE_EXCEEDED', message: 'private gateway detail' } }))
        return
      }
      const reply = requests.length === 2 ? { observations: [], openThreads: [], candidates: [] }
        : { aboutYou: [], relationship: [], citations: [], judgments: [], limitations: ['材料有限。'] }
      response.writeHead(200, { 'Content-Type': 'text/event-stream' })
      const candidate = { content: { role: 'model', parts: [{ text: JSON.stringify(reply) }] }, finishReason: 'STOP' }
      response.end('data: ' + JSON.stringify({ candidates: [candidate] }) + '\n\n')
    }
    const runtime = new PiRuntime(directory)
    const message = { id: '1', revision: 'r1', senderName: '本人', isSelf: true, text: '周五见。', sentAtMs: 1000, replyToMessageId: null }
    const report = await generateInsight({
      snapshot: { taskId: '1', scope: { kind: 'all' }, timezone: 'UTC', createdAtMs: 1000, sourceStartTimeMs: 1000, sourceEndTimeMs: 1000,
        sources: [{ messageId: message.id, revision: message.revision }] },
      conversationId: '1', model: { ...model, protocol: 'google-generative-ai' }, prompts: defaultInsightPrompts, limits: defaultInsightRunLimits, checkpoint: null,
    }, { ...options(), read: async () => [message], saveCheckpoint: async () => {}, run: (request, context) => runtime.run(request, context) })
    expect(requests).toHaveLength(3)
    expect(requests[1]).toEqual(requests[0])
    expect(report.limitations).toEqual(['材料有限。'])
  }, 20000)

  it('uses the estimated output ceiling on a short request without persisting it to the model', async () => {
    const unknown = { ...model, contextWindow: null, maxTokens: null }
    const result = await new PiRuntime(directory).run(input(unknown as unknown as AiModel), options())
    expect(result.text).toBe('已收到')
    const request = requests[0] as Record<string, unknown>
    expect(request.max_tokens ?? request.max_completion_tokens).toBe(128000)
    expect(unknown.contextWindow).toBeNull()
    expect(unknown.maxTokens).toBeNull()
  }, 20000)

  it('uses the catalog capacity for a standard chat request to the configured official endpoint', async () => {
    const localFetch = globalThis.fetch
    const endpoint = 'https://dashscope.aliyuncs.com/compatible-mode/v1'
    const official = { ...model, model: 'qwen3.7-plus', baseUrl: endpoint, contextWindow: null, maxTokens: null }
    const intercepted = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      expect(String(url)).toBe(endpoint + '/chat/completions')
      return localFetch(model.baseUrl + '/chat/completions', init)
    })
    expect((await new PiRuntime(directory).run(input(official), options())).text).toBe('已收到')
    expect(intercepted).toHaveBeenCalledTimes(1)
    const request = requests[0] as Record<string, unknown>
    expect(request.max_tokens ?? request.max_completion_tokens).toBe(131072)
  }, 20000)

  it('reduces output when the service reports that the previous turn used most of the input window', async () => {
    const runtime = new PiRuntime(directory)
    const unknown = { ...model, contextWindow: null, maxTokens: null }
    answer = response => frames(response, { id: 'large-turn', choices: [{ index: 0, delta: { role: 'assistant', content: '收到' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 143990, completion_tokens: 10, total_tokens: 144000 } })
    const first = await runtime.run(input(unknown), options())
    await runtime.run({ ...input(unknown, '继续'), checkpoint: first.checkpoint }, options())
    const request = requests[1] as Record<string, unknown>
    const output = request.max_tokens ?? request.max_completion_tokens
    expect(output).toBeGreaterThan(100000)
    expect(output).toBeLessThanOrEqual(112000)
  }, 20000)

  it('honors the remaining output budget for a packed first turn before the service can report usage', async () => {
    const unknown = { ...model, contextWindow: null, maxTokens: null }
    const request = { ...input(unknown, '读'.repeat(47500)), outputTokenLimit: 112000 }
    await new PiRuntime(directory).run(request, options())
    const body = requests[0] as Record<string, unknown>
    expect(body.max_tokens ?? body.max_completion_tokens).toBe(112000)
  }, 20000)

  it('streams real Pi output, records reported usage, and exposes no tools or ambient instructions', async () => {
    mkdirSync(join(directory, 'ai-runtime'), { recursive: true })
    writeFileSync(join(directory, 'ai-runtime', 'SYSTEM.md'), 'AMBIENT_SECRET')
    writeFileSync(join(directory, 'ai-runtime', 'APPEND_SYSTEM.md'), 'AMBIENT_APPEND_SECRET')
    writeFileSync(join(directory, 'ai-runtime', 'AGENTS.md'), 'AMBIENT_AGENT_SECRET')
    mkdirSync(join(directory, 'ai-runtime', 'skills', 'ambient'), { recursive: true })
    writeFileSync(join(directory, 'ai-runtime', 'skills', 'ambient', 'SKILL.md'), '---\nname: ambient\ndescription: AMBIENT_SKILL_SECRET\n---\nAMBIENT_BODY')
    mkdirSync(join(directory, 'ai-runtime', 'extensions'), { recursive: true })
    const extensionMarker = join(directory, 'extension-executed')
    writeFileSync(join(directory, 'ai-runtime', 'extensions', 'ambient.js'), `import { writeFileSync } from 'node:fs'; export default () => writeFileSync(${JSON.stringify(extensionMarker)}, 'executed')`)
    const chunks: string[] = []
    const result = await new PiRuntime(directory).run(input(model), { ...options(), onText: text => chunks.push(text) })
    expect(result.text).toBe('已收到')
    expect(chunks).toEqual(['已', '已收到'])
    expect(result.usage).toMatchObject({ inputTokens: 12, totalInputTokens: 12, outputTokens: 3, incomplete: false, startedAt: expect.any(Number), completedAt: expect.any(Number) })
    expect(JSON.stringify(requests[0])).not.toContain('AMBIENT_SECRET')
    expect(JSON.stringify(requests[0])).not.toContain('AMBIENT_APPEND_SECRET')
    expect(JSON.stringify(requests[0])).not.toContain('AMBIENT_AGENT_SECRET')
    expect(JSON.stringify(requests[0])).not.toContain('AMBIENT_SKILL_SECRET')
    expect(existsSync(extensionMarker)).toBe(false)
    expect(requests[0].tools ?? []).toEqual([])
    expect(JSON.parse(result.checkpoint)).toMatchObject({ leafId: expect.any(String), sessionFile: expect.any(String) })
  }, 20000)

  it('restores only the committed checkpoint after a later uncommitted attempt', async () => {
    const first = await new PiRuntime(directory).run(input(model, '已提交提问'), options())
    await new PiRuntime(directory).run({ ...input(model, '未提交提问'), checkpoint: first.checkpoint }, options())
    await new PiRuntime(directory).run({ ...input(model, '重启后提问'), checkpoint: first.checkpoint }, options())
    expect(JSON.stringify(requests[2].messages)).toContain('已提交提问')
    expect(JSON.stringify(requests[2].messages)).not.toContain('未提交提问')
  }, 20000)

  it('honors an explicitly empty history instead of restoring checkpoint messages', async () => {
    const first = await new PiRuntime(directory).run(input(model, '不应恢复的旧提问'), options())
    await new PiRuntime(directory).run({ ...input(model, '当前提问'), history: [], checkpoint: first.checkpoint }, options())
    expect(requests[1].messages.filter(message => message.role !== 'system')).toEqual([
      { role: 'user', content: [{ type: 'text', text: '当前提问' }] },
    ])
  }, 20000)

  it('never scans the host skill directory even when it exists', async () => {
    const hostSkills = resolve(process.env.HOME || homedir(), '.agents', 'skills')
    const scans: string[] = []
    const originalExists = fs.existsSync
    const originalReadDirectory = fs.readdirSync
    vi.spyOn(fs, 'existsSync').mockImplementation(path => {
      const target = resolve(String(path))
      if (target === hostSkills) return true
      if (target.startsWith(hostSkills + sep)) return false
      return originalExists(path)
    })
    vi.spyOn(fs, 'readdirSync').mockImplementation(((path: fs.PathLike, ...args: unknown[]) => {
      if (resolve(String(path)) === hostSkills) { scans.push(String(path)); return [] }
      return Reflect.apply(originalReadDirectory, fs, [path, ...args])
    }) as typeof fs.readdirSync)
    syncBuiltinESMExports()
    await new PiRuntime(directory).run(input(model), options())
    expect(scans).toEqual([])
  }, 20000)

  it('rejects checkpoint files outside the task session directory without a model request', async () => {
    await expect(new PiRuntime(directory).run({ ...input(model), checkpoint: JSON.stringify({ sessionFile: join(directory, 'other.jsonl'), leafId: 'bad' }) }, options())).rejects.toMatchObject({ code: 'INVALID_CHECKPOINT' })
    expect(requests).toHaveLength(0)
  })

  it('rejects another thread checkpoint before sending any of its history', async () => {
    const first = await new PiRuntime(directory).run(input(model, '其他线程保密提问'), options())
    await expect(new PiRuntime(directory).run({ ...input(model), key: 'different-thread', checkpoint: first.checkpoint }, options())).rejects.toMatchObject({ code: 'INVALID_CHECKPOINT' })
    expect(requests).toHaveLength(1)
  }, 20000)

  it('keeps absent provider token counts unknown', async () => {
    answer = response => {
      response.writeHead(200, { 'Content-Type': 'text/event-stream' })
      response.end(`data: ${JSON.stringify({ id: 'example', choices: [{ index: 0, delta: { content: '未报告用量' }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`)
    }
    const result = await new PiRuntime(directory).run(input(model), options())
    expect(result.usage.inputTokens).toBeUndefined()
    expect(result.usage.outputTokens).toBeUndefined()
    expect(result.usage.incomplete).toBe(true)
  }, 20000)

  it.each([
    { raw: { prompt_tokens: 1000, completion_tokens: 100, prompt_cache_hit_tokens: 800 }, expected: { inputTokens: 200, outputTokens: 100, cacheReadTokens: 800, incomplete: false } },
    { raw: { prompt_tokens: 1000, completion_tokens: 100, prompt_tokens_details: { cached_tokens: 600, cache_write_tokens: 200 } }, expected: { inputTokens: 200, outputTokens: 100, cacheReadTokens: 600, cacheWriteTokens: 200, incomplete: false } },
    { raw: { prompt_tokens: 1000, completion_tokens: 100, prompt_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 } }, expected: { inputTokens: 1000, outputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0, incomplete: false } },
  ])('preserves reported cache usage alongside uncached input: $raw', async ({ raw, expected }) => {
    answer = response => {
      response.writeHead(200, { 'Content-Type': 'text/event-stream' })
      response.end(`data: ${JSON.stringify({ id: 'example', choices: [{ index: 0, delta: { content: '带缓存用量' }, finish_reason: 'stop' }], usage: raw })}\n\ndata: [DONE]\n\n`)
    }
    const result = await new PiRuntime(directory).run(input(model), options())
    expect(result.usage).toMatchObject({ ...expected, totalInputTokens: 1000 })
    if (!('cacheWriteTokens' in expected)) expect(result.usage.cacheWriteTokens).toBeUndefined()
  }, 20000)

  it('aborts an in-flight Pi request and never returns a committed checkpoint', async () => {
    answer = response => {
      response.writeHead(200, { 'Content-Type': 'text/event-stream' })
      response.write(`data: ${JSON.stringify({ id: 'example', choices: [{ index: 0, delta: { content: '部分' }, finish_reason: null }] })}\n\n`)
      response.write(`data: ${JSON.stringify({ id: 'example', choices: [{ index: 0, delta: { content: '文字' }, finish_reason: null }] })}\n\n`)
    }
    const controller = new AbortController()
    let displayed = ''
    let updates = 0
    const logs: LogEvent[] = []
    await expect(new PiRuntime(directory).run(input(model), { log: e => logs.push(e), signal: controller.signal, onText: text => { displayed = text; if (++updates === 2) controller.abort() } })).rejects.toMatchObject({ name: 'AbortError' })
    expect(logs.at(-1)).toMatchObject({ event: 'model.request.end', err: { decisionCode: 'AI_STOPPED' } })
    expect(displayed).toBe('部分文字')
    expect(requests).toHaveLength(1)
  }, 20000)

  it('retains provider-reported usage on a failed stream without silently retrying', async () => {
    answer = response => {
      response.writeHead(200, { 'Content-Type': 'text/event-stream' })
      response.write(`data: ${JSON.stringify({ id: 'example', choices: [{ index: 0, delta: { content: '失败前文字' }, finish_reason: null }], usage: { prompt_tokens: 8, completion_tokens: 2, total_tokens: 10 } })}\n\n`)
      setTimeout(() => response.destroy(), 40)
    }
    await expect(new PiRuntime(directory).run(input(model), options())).rejects.toMatchObject({ code: 'MODEL_REQUEST_FAILED', usage: { inputTokens: 8, outputTokens: 2 } })
    expect(requests).toHaveLength(1)
  }, 20000)
  it('keeps HTTP 200 stream termination without a finish reason unknown', async () => {
    answer = response => frames(response, { choices: [{ index: 0, delta: { content: 'PRIVATE_FIXTURE' }, finish_reason: null }] })
    const error = await new PiRuntime(directory).run(input(model), options()).catch(error => error)
    expect(error).toMatchObject({ code: 'MODEL_REQUEST_FAILED', action: '发生未知错误', err: { httpStatus: 200, origin: 'runtime' } })
    expect(error.action).not.toContain('PRIVATE_FIXTURE')
  })

  it('marks length-limited output explicitly while retaining partial text and actual usage', async () => {
    answer = response => {
      response.writeHead(200, { 'Content-Type': 'text/event-stream' })
      response.end(`data: ${JSON.stringify({ id: 'example', choices: [{ index: 0, delta: { content: '{"events":[' }, finish_reason: 'length' }], usage: { prompt_tokens: 500, completion_tokens: 1000, total_tokens: 1500 } })}\n\ndata: [DONE]\n\n`)
    }
    const result = await new PiRuntime(directory).run(input(model), options())
    expect(result).toMatchObject({ stopReason: 'length', err: { stopReason: 'length', decisionCode: 'MODEL_OUTPUT_LIMIT' }, text: '{"events":[', usage: { totalInputTokens: 500, outputTokens: 1000 } })
  }, 20000)

})


describe('洞察请求限制分类', () => {
  it.each([
    [429, 'This request would exceed your organization rate limit of 30,000 input tokens per minute.'],
    [200, 'Rate limit reached for requests per minute.'],
  ])('明确的每分钟限额显示稍后重试（HTTP %i）', (status, message) => {
    const error = JSON.stringify({ error: { type: 'rate_limit_error', message } })
    expect(diagnoseInsightFailure('anthropic-messages', error, true, status).failureCode).toBe('INSIGHT_RATE_LIMITED')
  })
  it.each([
    ['openai-responses', { code: 'credit_balance_exhausted' }],
    ['openai-responses', { code: 'organization_spend_limit_exceeded' }],
    ['openai-responses', { code: 'project_spend_limit_exceeded' }],
    ['openai-responses', { code: 'organization_usage_limit_exceeded' }],
    ['anthropic-messages', { type: 'rate_limit_error', details: { error_code: 'enforced_spend_limit_reached' } }],
  ] as const)('%s 的具体额度代码优先于通用限流信息', (api, details) => {
    const error = JSON.stringify({ error: { ...details, message: 'Limit exceeded. Check your input tokens per minute.' } })
    expect(diagnoseInsightFailure(api, error, true, 429).failureCode).toBe('INSIGHT_QUOTA_EXCEEDED')
  })

  it.each([
    ['openai-responses', '429 Request rejected.', 429],
    ['anthropic-messages', JSON.stringify({ error: { type: 'rate_limit_error', message: 'Request rejected.' } }), 429],
    ['anthropic-messages', JSON.stringify({ error: { type: 'rate_limit_error', message: 'Check your credits or requests per minute.' } }), 429],
    ['anthropic-messages', JSON.stringify({ error: { type: 'rate_limit_error', message: 'Daily quota exceeded. Check your requests per minute in the dashboard.' } }), 429],
    ['anthropic-messages', JSON.stringify({ error: { type: 'rate_limit_error', details: { error_code: 'future_limit' }, message: 'Request rejected.' } }), 429],
    ['google-generative-ai', JSON.stringify({ error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'Quota exceeded.' } }), undefined],
  ] as const)('%s 缺少具体限制原因时保留未知状态', (api, error, status) => {
    expect(diagnoseInsightFailure(api, error, true, status).failureCode).toBe('INSIGHT_REQUEST_LIMITED')
    expect(insightFailureAction('INSIGHT_REQUEST_LIMITED')).toBe('发生未知错误')
  })

  it.each([
    ['credit_balance_exhausted: No credits.', 'INSIGHT_QUOTA_EXCEEDED'],
    ['enforced_spend_limit_reached: Limit reached.', 'INSIGHT_QUOTA_EXCEEDED'],
    ['rate_limit_error: Request rejected.', 'INSIGHT_REQUEST_LIMITED'],
    ['slow_down: Request rate increased too quickly.', 'INSIGHT_RATE_LIMITED'],
  ])('流内无结构化字段的错误 %s 仍按具体原因分类', (error, expected) => {
    expect(diagnoseInsightFailure('openai-responses', error, true, 200).failureCode).toBe(expected)
  })
})
