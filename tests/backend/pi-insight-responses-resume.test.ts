import { modelInsightMarkdown } from './insight-report-fixture'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createServer, type ServerResponse } from 'node:http'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PiRuntime } from '../../electron/agent/runtime'
import { aiOperation } from '../../electron/main/ai-operation-diagnostics'
import { generatePiInsight, type PiInsightCheckpoint } from '../../electron/main/pi-insight-generation'
import { addInsightCoverage, createInsightReader } from '../../electron/main/insight-reader'
import { estimateTranscriptTokens, formatInsightReadPage, formatInsightTranscript } from '../../electron/main/insight-transcript'
import { createMessageProcessor } from '../../electron/main/message-processing'
import { completeReadingInstruction, type InsightRuntimeEvent } from '../../electron/agent/protocol'
import type { AiModel } from '../../src/shared/ai-contract'
import { parseReadResult } from '../desktop/fixtures/pi-insight-model.mjs'
import { defaultProcessing, type ProcessingSettings } from '../../src/shared/settings-contract'
import { assembleMethodologyPrompt, createMethodologySnapshot } from '../../electron/data/ai/methodology'
import { defaultPrompts } from '../../src/shared/system-prompts'

type InputItem = { type?: string; id?: string; call_id?: string; arguments?: string; output?: unknown; encrypted_content?: string }
type Request = { input?: InputItem[]; store?: boolean; previous_response_id?: string; messages?: unknown[]; max_output_tokens?: number }
let server: ReturnType<typeof createServer>, directory: string, model: AiModel
let answer: (path: string, body: Request, response: ServerResponse) => void
const requests: Request[] = []
const authorizations: (string | undefined)[] = []

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'whomi-insight-response-replay-'))
  requests.length = 0
  authorizations.length = 0
  server = createServer((req, response) => {
    let text = ''
    req.on('data', chunk => { text += chunk })
    req.on('end', () => {
      const body: Request = JSON.parse(text)
      requests.push(body)
      authorizations.push(req.headers.authorization)
      answer(req.url!, body, response)
    })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  model = { id: 'fixture', model: 'fixture', label: '本地测试', version: 1, enabled: true, hasCredential: false,
    protocol: 'openai-responses', baseUrl: 'http://127.0.0.1:' + (server.address() as { port: number }).port + '/v1',
    contextWindow: 8000, maxTokens: 1000 }
})
afterEach(async () => {
  server.closeAllConnections()
  await new Promise<void>(resolve => server.close(() => resolve()))
  await rm(directory, { recursive: true, force: true })
})

function responses(response: ServerResponse, items: object[], inputTokens: number | null = 25, outputTokens = 12, status: 'completed' | 'incomplete' = 'completed') {
  response.writeHead(200, { 'content-type': 'text/event-stream' })
  const emit = (event: object) => response.write('data: ' + JSON.stringify(event) + '\n\n')
  for (const [output_index, item] of items.entries()) {
    emit({ type: 'response.output_item.added', output_index, item })
    emit({ type: 'response.output_item.done', output_index, item })
  }
  emit({ type: 'response.' + status, response: { id: 'resp_local', status, output: items,
    ...(status === 'incomplete' ? { incomplete_details: { reason: 'max_output_tokens' } } : {}),
    ...(inputTokens !== null && { usage: { input_tokens: inputTokens, output_tokens: outputTokens } }) } })
  response.end()
}
const textItem = (text: string) => ({ type: 'message', role: 'assistant', id: 'msg_local', content: [{ type: 'output_text', text }] })
function sample(text: string) {
  const span = { messageId: '1', start: 0, end: text.length, length: text.length }
  const events: InsightRuntimeEvent[] = []
  const transcript = formatInsightTranscript([{ id: '1', isSelf: true, senderName: '本人', sentAtMs: null, replyToMessageId: null, text }], 'UTC')
  const read = vi.fn(async () => ({ spans: [span], page: { status: 'ok' as const, nextCursor: null,
    transcript } }))
  return { span, events, options: { signal: AbortSignal.timeout(20000), onText() {},
    insight: { read, record: async (event: InsightRuntimeEvent) => { events.push(event) } } }, read,
    input: { key: 'insight:1', model, purpose: 'insight' as const, insightSession: { processing: defaultProcessing },
      systemPrompt: '仅依据聊天原文回答。', prompt: '开始阅读。' } }
}

it.each([
  { inputTokens: 3300, maxTokens: 1024 }, { inputTokens: null, maxTokens: 1024 },
  { inputTokens: null, maxTokens: 4096 },
])('八千共享窗口用冻结方法读取首条消息，用量回执 $inputTokens，最大输出 $maxTokens', async ({ inputTokens, maxTokens }) => {
  const { input, options, read } = sample('示例：周末一起散步。')
  const editable = defaultPrompts.insight
  const systemPrompt = assembleMethodologyPrompt(createMethodologySnapshot('insight'), editable)
  const task = { ...input, systemPrompt, model: { ...model, contextWindow: 8192, maxInputTokens: 8192, maxTokens },
    insightSession: { ...input.insightSession, fixedPromptLength: systemPrompt.length - editable.length } }
  let readBudget = 0
  answer = (_path, _body, response) => responses(response, requests.length === 1
    ? [{ type: 'function_call', id: 'fc_read', call_id: 'call_read', name: 'read_messages', arguments: '{}' }]
    : [textItem('已读完')], inputTokens)
  const result = await new PiRuntime(directory).run(task, { ...options, insight: { ...options.insight,
    read: async (_request, available) => { readBudget = available; return read() } } })
  expect(result.text).toBe('已读完')
  expect(readBudget).toBeGreaterThan(256)
  expect(requests).toHaveLength(2)
  for (const request of requests) {
    expect(request.max_output_tokens).toBeGreaterThanOrEqual(16)
    expect(request.max_output_tokens).toBeLessThanOrEqual(maxTokens)
  }
}, 30000)

it('模型一直不返回用量时，长中文页仍为下一次回查和输出保留容量', async () => {
  const first = sample('海'.repeat(4000))
  const revisit = sample('周五见。')
  const budgets: number[] = []
  answer = (_path, _body, response) => {
    const turn = requests.length
    responses(response, turn < 3 ? [{ type: 'function_call', id: 'fc_' + turn, call_id: 'call_' + turn,
      name: 'read_messages', arguments: turn === 1 ? '{}' : '{"messageId":"1"}' }] : [textItem('已核对')], null)
  }
  await new PiRuntime(directory).run({ ...first.input, model: { ...model, contextWindow: 16000, maxInputTokens: 12000, maxTokens: 8000 } },
    { ...first.options, insight: { ...first.options.insight, read: async (args, available) => {
      budgets.push(available)
      return args.messageId ? revisit.read() : first.read()
    } } })
  expect(requests).toHaveLength(3)
  expect(requests[1].max_output_tokens).toBe(8000)
  expect(budgets[1]).toBeGreaterThan(0)
  expect(budgets[1]).toBeLessThan(16000 - 8000 - estimateTranscriptTokens('海'.repeat(4000)))
}, 30000)

it.each([
  { contextWindow: 256_000, maxInputTokens: 144_000, count: 1800, width: 100, redactIp: false },
  { contextWindow: 64_000, maxInputTokens: 55_808, count: 1800, width: 100, redactIp: false },
  { contextWindow: 64_000, maxInputTokens: 64_000, count: 820, width: 56, redactIp: false },
  { contextWindow: 64_000, maxInputTokens: 55_808, count: 200, width: 250, redactIp: true },
])('无用量时压缩后能读完、回查并保留输出空间（输入 $maxInputTokens，$count 条，网络地址脱敏 $redactIp）', async ({ count, width, redactIp, ...limits }) => {
  const sources = Array.from({ length: count }, (_, i) => ({ messageId: String(i + 1), revision: 'a'.repeat(64) }))
  const clarification = '上次聚会是我临时替别人组织的。'
  const processing: ProcessingSettings = redactIp ? { ...defaultProcessing, rules: [...defaultProcessing.rules, 'ipv4'] } : defaultProcessing
  const processor = createMessageProcessor(processing, [])
  const example = redactIp ? processor.text('合成网络地址 192.0.2.17') : ''
  const runtime = new PiRuntime(directory)
  const signal = AbortSignal.timeout(25000)
  const received: string[] = []
  const retries: string[] = []
  let summaries = 0
  let reread = false
  answer = (_path, body, response) => {
    if (JSON.stringify(body.input?.[0]).includes('context summarization assistant')) {
      summaries++
      return responses(response, [textItem('继续阅读聚会聊天。')], null)
    }
    const last = body.input?.findLast(item => item.type === 'function_call_output')
    const page = last && parseReadResult(String(last.output))
    let args = '{}'
    if (page?.status === 'insufficient_capacity') {
      args = body.input?.find(item => item.type === 'function_call' && item.call_id === last?.call_id)?.arguments ?? '{}'
      retries.push(JSON.parse(args).cursor)
    } else if (page && reread) {
      const text = page.messages[0]?.text === clarification ? modelInsightMarkdown({
        personal: '[临时代为组织聚会](cite:100)。', relationship: '[谈起上次分工](cite:100)。',
      }) : '回查失败'
      return responses(response, [textItem(text)], null)
    } else if (page) {
      received.push(...page.messages.map(message => message.id))
      if (page.nextCursor) args = JSON.stringify({ cursor: page.nextCursor })
      else { reread = true; args = '{"messageId":"100"}' }
    }
    responses(response, [{ type: 'function_call', id: 'fc_' + requests.length, call_id: 'call_' + requests.length,
      name: 'read_messages', arguments: args }], null)
  }
  const report = await generatePiInsight({
    snapshot: { taskId: '1', createdAtMs: 0, scope: { kind: 'all' }, timezone: 'UTC', sources,
      sourceStartTimeMs: null, sourceEndTimeMs: null }, conversationId: '1', model: { ...model, ...limits, maxTokens: 8192 },
    methodology: createMethodologySnapshot('insight'), editablePrompt: '', processing,
    checkpoint: null, signal, thinkingLevel: undefined, operation: aiOperation(undefined, 'insight', 'generate'),
    read: async ids => ids.map(id => ({ id, revision: sources[Number(id) - 1].revision, senderName: '本人', isSelf: true,
      text: id === '100' ? clarification : '海'.repeat(width) + (id === '1' ? example : ''), sentAtMs: null, replyToMessageId: null })),
    save: async () => {}, run: (input, insight) => runtime.run(input, { signal, onText() {}, insight }),
  })
  expect(received).toEqual(sources.map(source => source.messageId))
  expect(JSON.stringify(requests[0].input)).not.toContain('海海海')
  expect(JSON.stringify(requests[0].input)).toContain('resumeCursor')
  const turns = requests.filter(request => !JSON.stringify(request.input?.[0]).includes('context summarization assistant'))
  expect(turns.map(turn => turn.max_output_tokens)).toEqual(turns.map(() => 8192))
  if (redactIp) {
    expect(JSON.stringify(requests)).toContain('合成网络地址 [网络地址]')
    expect(JSON.stringify(requests)).not.toContain('192.0.2.17')
    expect(retries).toEqual([expect.stringMatching(/^1:\d+:0:200$/)])
  }
  expect(summaries).toBeGreaterThan(0)
  expect(retries).toHaveLength(summaries)
  expect(new Set(retries).size).toBe(summaries)
  expect(report.citations[0].sources).toEqual([sources[99]])
}, 30000)

it.each([32000, 8000])('首轮全文请求失败后，用 %i 的窗口重试，只提交一次原文并保留用量', async retryWindow => {
  const runtime = new PiRuntime(directory)
  const signal = AbortSignal.timeout(25000)
  const quote = '合成原文：周五我先去借钥匙。' + '聊'.repeat(3000)
  const source = { messageId: '1', revision: 'a'.repeat(64) }
  const saved: PiInsightCheckpoint[] = []
  const run = (contextWindow: number) => generatePiInsight({
    snapshot: { taskId: '1', createdAtMs: 0, scope: { kind: 'all' }, timezone: 'UTC', sources: [source],
      sourceStartTimeMs: null, sourceEndTimeMs: null }, conversationId: '1', model: { ...model, contextWindow }, modelSessionKey: String(contextWindow),
    methodology: createMethodologySnapshot('insight'), editablePrompt: '', processing: defaultProcessing,
    checkpoint: saved.at(-1) ?? null, signal, thinkingLevel: undefined, operation: aiOperation(undefined, 'insight', 'generate'),
    read: async () => [{ id: '1', revision: source.revision, senderName: '本人', isSelf: true, text: quote, sentAtMs: null, replyToMessageId: null }],
    save: async state => { saved.push(structuredClone(state)) },
    run: (input, insight) => runtime.run(input, { signal, onText() {}, insight }),
  })
  answer = (_path, _body, response) => {
    response.writeHead(401, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ error: { message: 'Authentication failed' } }))
  }
  await expect(run(32000)).rejects.toThrow()
  expect(saved.at(-1)).toMatchObject({ requests: 1, checkpoint: expect.any(String), coverage: { coveredMessageIds: [] } })
  const firstFile = JSON.parse(saved.at(-1)!.checkpoint!).sessionFile
  const paged = retryWindow === 8000
  answer = (_path, _body, response) => responses(response, paged && requests.length === 2
    ? [{ type: 'function_call', id: 'fc_retry', call_id: 'call_retry', name: 'read_messages', arguments: '{}' }]
    : [textItem(modelInsightMarkdown({ personal: '[主动借钥匙](cite:1)。' }))])
  const report = await run(retryWindow)
  expect(report.citations[0].sources).toEqual([source])
  expect(saved.at(-1)).toMatchObject({ requests: paged ? 3 : 2, input: paged ? 50 : 25, output: paged ? 24 : 12, coverage: { coveredMessageIds: ['1'] } })
  expect(JSON.parse(saved.at(-1)!.checkpoint!).sessionFile).toBe(firstFile)
  if (paged) expect(JSON.stringify(requests[1].input)).not.toContain(quote)
  for (const request of [requests[0], requests.at(-1)!]) expect(JSON.stringify(request.input).split(quote)).toHaveLength(2)
}, 30000)

function singleMessageReader(text: string, id = '1') {
  return createInsightReader({ taskId: '1', createdAtMs: 0, sourceStartTimeMs: null, sourceEndTimeMs: null,
    scope: { kind: 'all' }, timezone: 'UTC', sources: [{ messageId: id, revision: 'r' }] },
  async () => [{ id, revision: 'r', isSelf: true, senderName: '本人', text, sentAtMs: null, replyToMessageId: null }])
}

it('全文成稿后继续修订仍保留原始消息编号，其他用户输入照常脱敏', async () => {
  const { input, options, events } = sample('周末见面。')
  const id = '138' + '0'.repeat(8)
  const read = singleMessageReader('周末见面。', id)
  const settings = { ...options, insight: { ...options.insight, read } }
  answer = (_path, _body, response) => responses(response, [textItem('示例报告')])
  const first = await new PiRuntime(directory).run({ ...input, insightSession: { ...input.insightSession, initialScope: '全部' } }, settings)
  await new PiRuntime(directory).run({ ...input, checkpoint: first.checkpoint, prompt: '核对引用 sample@example.invalid' }, settings)
  expect(requests).toHaveLength(2)
  for (const body of requests) {
    expect(JSON.stringify(body.input)).toContain(id + ' 我: 周末见面。')
    expect(JSON.stringify(body.input)).not.toContain('sample@example.invalid')
  }
  expect(events.flatMap(event => event.type === 'request' ? event.spans : [])).toMatchObject([{ messageId: id }])
}, 30000)

it.each([14000, 15000])('输入上限 %i 时，首条聊天的中段回复进入 Pi 原生摘要请求，回查仍按编号进行', async maxInputTokens => {
  const marker = '我把参谋的帽子摘了。你说，我听。'
  const text = '聊'.repeat(7000) + marker
  const id = '138' + '0'.repeat(8)
  const { input, options, events } = sample(text)
  const span = { messageId: id, start: 0, end: text.length, length: text.length }
  const read = singleMessageReader(text, id)
  answer = (_path, body, response) => {
    if (JSON.stringify(body.input?.[0]).includes('context summarization assistant')) return responses(response, [textItem('已读到这次谈话。')])
    const last = body.input?.findLast(item => item.type === 'function_call_output')
    if (String(last?.output).includes(marker) || requests.length > 5) return responses(response, [textItem('已回查')])
    responses(response, [{ type: 'function_call', id: 'fc_' + requests.length, call_id: 'call_' + requests.length,
      name: 'read_messages', arguments: JSON.stringify({ messageId: id }) }], requests.length === 1 ? maxInputTokens + 50 : 100)
  }
  const result = await new PiRuntime(directory).run({ ...input, model: { ...model, contextWindow: 16000, maxInputTokens, maxTokens: 2000 },
    insightSession: { ...input.insightSession, initialScope: '全部' } }, { ...options, insight: { ...options.insight, read } })
  expect(result.text).toBe('已回查')
  expect(events.filter(event => event.type === 'request').map(event => [event.kind, event.spans])).toEqual([
    ['inference', [span]], ['compaction', []], ['inference', []], ['inference', [span]],
  ])
  expect(JSON.stringify(requests[1].input)).toContain(marker)
  expect(JSON.stringify(requests[1].input)).toContain(id + ' 我: ')
  expect(requests.at(-1)?.input?.findLast(item => item.type === 'function_call_output')?.output).toContain(marker)
}, 30000)

it('共享窗口直接送阅含大量引号的聊天，按模型收到的正文保留成稿容量', async () => {
  const quote = '"'.repeat(9000) + '引号示例结束。'
  const { input, options } = sample(quote)
  const read = singleMessageReader(quote)
  answer = (_path, _body, response) => responses(response, [textItem('已阅读')], null)
  await new PiRuntime(directory).run({ ...input, model: { ...model, maxInputTokens: 8000 },
    insightSession: { ...input.insightSession, initialScope: '全部' } }, { ...options, insight: { ...options.insight, read } })
  expect(requests[0].input).toContainEqual(expect.objectContaining({
    role: 'user', content: [expect.objectContaining({ text: expect.stringContaining(quote) })],
  }))
  expect(requests[0].max_output_tokens).toBe(1000)
}, 30000)

it('大窗口的独立输入预算尚有余量时，直接送阅原文成稿', async () => {
  const { input, options, events } = sample('a'.repeat(150_000))
  const task = { ...input, model: { ...model, contextWindow: 256_000, maxInputTokens: 144_000, maxTokens: 8_192 } }
  answer = (_path, body, response) => {
    if (JSON.stringify(body.input?.[0]).includes('context summarization assistant')) return responses(response, [textItem('摘要')])
    if (requests.length === 1) return responses(response, [{ type: 'function_call', id: 'fc_1', call_id: 'call_1',
      name: 'read_messages', arguments: '{}' }])
    responses(response, [textItem('示例成稿')], 120_000)
  }
  const result = await new PiRuntime(directory).run(task, options)
  expect(result.text).toBe('示例成稿')
  expect(events.filter(event => event.type === 'request').map(event => event.kind)).toEqual(['inference', 'inference'])
}, 30000)

it('长洞察由 Pi 原生压缩，压缩前后推理均使用冻结的完整方法', async () => {
  const { input, options, events } = sample('合成原文：这次提出邀请。'.repeat(750))
  const snapshot = createMethodologySnapshot('insight')
  input.model = { ...model, contextWindow: 16000, maxTokens: 2000 }
  input.systemPrompt = assembleMethodologyPrompt(snapshot, defaultPrompts.insight)
  answer = (_path, body, response) => {
    if (JSON.stringify(body.input?.[0]).includes('context summarization assistant')) responses(response, [textItem('示例摘要：保留邀请和未知回应。')])
    else if (requests.length === 1) responses(response, [{ type: 'function_call', id: 'fc_read', call_id: 'call_read', name: 'read_messages', arguments: '{}' }], 14050)
    else responses(response, [textItem('示例成稿')])
  }
  const result = await new PiRuntime(directory).run(input, options)
  expect(result.text).toBe('示例成稿')
  expect(events.filter(event => event.type === 'request').map(event => event.kind)).toEqual(['inference', 'compaction', 'inference'])
  expect(requests).toHaveLength(3)
  const compactionSystem = JSON.stringify(requests[1].input?.[0])
  expect(compactionSystem).toContain('context summarization assistant')
  expect(compactionSystem).not.toContain(snapshot.hostAdapter.instructions.split('\n')[0])
  for (const request of [requests[0], requests[2]]) {
    const serialized = JSON.stringify(request)
    expect(serialized.split(JSON.stringify(snapshot.methodology.body).slice(1, -1))).toHaveLength(2)
    expect(serialized).toContain(JSON.stringify(snapshot.hostAdapter.instructions).slice(1, -1))
    expect(request.max_output_tokens).toBeGreaterThan(0)
    expect(request.max_output_tokens).toBeLessThanOrEqual(2000)
  }
}, 30000)

it('同一洞察的每次模型请求使用当轮服务地址与凭据', async () => {
  const { input, options, read } = sample('合成原文。'.repeat(1800))
  const kinds: string[] = []
  const requestIds: string[] = []
  answer = (_path, body, response) => {
    if (JSON.stringify(body.input?.[0]).includes('context summarization assistant')) responses(response, [textItem('核查原话')])
    else if (requests.length === 1) responses(response, [{ type: 'function_call', id: 'fc_read', call_id: 'call_read', name: 'read_messages', arguments: '{}' }], 7050)
    else responses(response, [textItem('已成稿')])
  }
  const result = await new PiRuntime(directory).run({ ...input, model: { ...input.model, baseUrl: 'http://127.0.0.1:1' } },
    { ...options, insight: { ...options.insight, record: async event => {
      if (event.type !== 'requestStart') return
      kinds.push(event.kind)
      requestIds.push(event.requestId)
      return { access: { token: 'sample-' + kinds.length, baseUrl: model.baseUrl } }
    } } })
  expect(result.text).toBe('已成稿')
  expect(kinds).toEqual(['inference', 'compaction', 'inference'])
  expect(read).toHaveBeenCalledWith({}, expect.any(Number), requestIds[0])
  expect(authorizations).toEqual(['Bearer sample-1', 'Bearer sample-2', 'Bearer sample-3'])
  const history = await readFile(JSON.parse(result.checkpoint).sessionFile, 'utf8')
  expect(history).not.toMatch(/sample-[123]/)
}, 30000)

it('服务只报告压缩用量时保留未知结束原因', async () => {
  const { input, options, events } = sample('周五见。'.repeat(1800))
  answer = (_path, body, response) => {
    if (JSON.stringify(body.input?.[0]).includes('context summarization assistant')) {
      const item = textItem('摘要。')
      const frames = [{ type: 'response.output_item.done', output_index: 0, item },
        { type: 'response.completed', response: { output: [item], usage: { input_tokens: 100, output_tokens: 1000 } } }]
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      response.end(frames.map(frame => 'data: ' + JSON.stringify(frame) + '\n\n').join(''))
    } else if (requests.length === 1) {
      responses(response, [{ type: 'function_call', id: 'fc_read', call_id: 'call_read', name: 'read_messages', arguments: '{}' }], 7050)
    } else responses(response, [textItem('已完成')])
  }
  await new PiRuntime(directory).run(input, options)
  expect(events).toContainEqual(expect.objectContaining({ type: 'request', kind: 'compaction',
    stopReason: 'unknown', usage: expect.objectContaining({ outputTokens: 1000 }) }))
}, 30000)

it('相同原文页的顺读和首次回查分别确认，后续重复回查保持去重', async () => {
  const { input, options, events, read, span } = sample('周五见。')
  let reads = 0
  let reviewCheckpoint: string | undefined
  answer = (_path, _body, response) => {
    const turn = requests.length
    responses(response, turn > 3 ? [textItem('已完成')] : [{ type: 'function_call', id: 'fc_' + turn,
      call_id: 'call_' + turn, name: 'read_messages', arguments: turn === 1 ? '{}' : '{"messageId":"1"}' }])
  }
  const insight = { record: async (event: InsightRuntimeEvent) => {
    await options.insight.record(event)
    if (event.type === 'checkpoint' && reads === 2) reviewCheckpoint ??= event.checkpoint
  }, read: async () => {
    const page = await read()
    return ++reads === 1 ? page : { ...page, spans: page.spans.map(part => ({ ...part, review: true as const })) }
  } }
  await new PiRuntime(directory).run(input, { ...options, insight })
  const receipts = events.flatMap(event => event.type === 'request' && event.kind === 'inference' ? [event.spans] : [])
  expect(receipts).toEqual([[], [span], [{ ...span, review: true }], []])
  expect(reviewCheckpoint).toBeTruthy()
  await new PiRuntime(directory).run({ ...input, checkpoint: reviewCheckpoint }, { ...options, insight })
  expect(events.filter(event => event.type === 'request').at(-1)?.spans).toEqual([span, { ...span, review: true }])
  const wirePages = requests.flatMap(body => body.input ?? []).filter(item => item.type === 'function_call_output')
  expect(wirePages.every(item => !String(item.output).includes('"review"'))).toBe(true)
}, 30000)

it('成稿沿用阅读请求的完整前缀，成稿提示只附在出站回查结果上', async () => {
  const quote = '改在周五。\r\n>>>\n2 ta: 这一行也是原话。\r'
  const { input, options, events, read, span } = sample(quote)
  answer = (_path, _body, response) => {
    const turn = requests.length
    responses(response, turn === 3 ? [textItem('已成稿')] : [{ type: 'function_call',
      id: 'fc_' + turn, call_id: 'call_' + turn, name: 'read_messages', arguments: turn === 1 ? '{}' : '{"messageId":"1"}' }])
  }
  const result = await new PiRuntime(directory).run(input, { ...options, insight: {
    read: async args => {
      const page = await read()
      return args.messageId ? { ...page, spans: [{ ...span, review: true }] } : page
    },
    record: async event => {
      await options.insight.record(event)
      if (event.type === 'request' && event.kind === 'inference' && event.success && event.spans.length) return { fullyReviewed: 1 }
    },
  } })
  const reading = requests[1].input!, writing = requests[2].input!
  expect(JSON.stringify(writing[0])).toBe(JSON.stringify(reading[0]))
  expect(JSON.stringify(writing.slice(0, reading.length))).toBe(JSON.stringify(reading))
  const raw = String(reading.at(-1)!.output)
  expect(writing.at(-1)).toMatchObject({ type: 'function_call_output', output: raw + '\n\n' + completeReadingInstruction(1) })
  expect(parseReadResult(String(writing.at(-1)!.output)).messages).toMatchObject([{ id: '1', speaker: '我', time: null, text: quote }])
  const { SessionManager } = await import('@earendil-works/pi-coding-agent')
  const stored = SessionManager.open(JSON.parse(result.checkpoint).sessionFile).getBranch()
    .flatMap(entry => entry.type === 'message' && entry.message.role === 'toolResult' ? [entry.message.content] : [])
  expect(stored).toEqual([[{ type: 'text', text: raw }], [{ type: 'text', text: raw }]])
  expect(events.flatMap(event => event.type === 'request' ? [event.spans] : [])).toEqual([[], [span], [{ ...span, review: true }]])
}, 30000)

it.each([false, true])('从已读完的进度成稿时，末条用户消息只携带一次成稿提示，原有提示=%s', async alreadyIncluded => {
  const { input, options } = sample('周五见。')
  const instruction = completeReadingInstruction(1)
  const prompt = '请核对报告。' + (alreadyIncluded ? '\n\n' + instruction : '')
  answer = (_path, _body, response) => responses(response, [textItem('已核对')])
  await new PiRuntime(directory).run({ ...input, prompt }, { ...options, insight: { ...options.insight,
    record: async event => event.type === 'checkpoint' ? { fullyReviewed: 1 } : undefined } })
  const wire = requests[0].input!
  expect(JSON.stringify(wire[0])).not.toContain(instruction)
  expect(wire.at(-1)).toMatchObject({ role: 'user' })
  expect(JSON.stringify(wire.at(-1)).split(instruction)).toHaveLength(2)
}, 30000)

it('从 Chat Completions 工具断点向 Responses 实际重放相配的调用与原文', async () => {
  const { input, options, events, read, span } = sample('周五见。')
  const controller = new AbortController()
  answer = (path, _body, response) => {
    if (path === '/v1/responses') { responses(response, [textItem('已恢复')]); return }
    if (requests.length > 1) { controller.abort(); response.end(); return }
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    const delta = { role: 'assistant', tool_calls: [{ index: 0, id: 'call_old', type: 'function', function: { name: 'read_messages', arguments: '{}' } }] }
    response.end('data: ' + JSON.stringify({ choices: [{ index: 0, delta, finish_reason: 'tool_calls' }] }) + '\n\ndata: [DONE]\n\n')
  }
  await expect(new PiRuntime(directory).run({ ...input, model: { ...model, protocol: 'openai-completions' } },
    { ...options, signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' })
  const checkpoint = events.filter(event => event.type === 'checkpoint').at(-1)!.checkpoint
  const resumed = await new PiRuntime(directory).run({ ...input, checkpoint, prompt: '继续阅读。' }, options)
  expect(resumed.text).toBe('已恢复')
  expect(JSON.parse(resumed.checkpoint).sessionFile).toBe(JSON.parse(checkpoint).sessionFile)
  const request = requests.at(-1)!
  expect(request.store).toBe(false)
  expect(request.previous_response_id).toBeUndefined()
  const call = request.input!.find(item => item.type === 'function_call')!
  const output = request.input!.find(item => item.type === 'function_call_output')!
  expect(call.call_id).toBeTruthy()
  expect(output.call_id).toBe(call.call_id)
  expect(JSON.stringify(output.output)).toContain('周五见。')
  expect(read).toHaveBeenCalledOnce()
  expect(events.filter(event => event.type === 'request').at(-1)?.spans).toEqual([span])
}, 30000)

it('重放真实样本第 27 次请求，将本轮容量留给五个回查目标', async () => {
  const lines = (await readFile('tests/fixtures/insights/long-conversation-source.txt', 'utf8')).trimEnd().split(/\r?\n/)
  const processor = createMessageProcessor(defaultProcessing, [])
  const sources = lines.slice(0, 4600).map(line => {
    const [id, at, sender, reply, text] = line.split('\t')
    const isSelf = sender === '合成本人'
    const [protectedSource] = processor.prepare([{ id, text, senderName: sender, memberId: isSelf ? '1' : '2', kind: 'text' }])
    return { id, revision: id, text: protectedSource.text, senderName: protectedSource.senderName, isSelf,
      sentAtMs: Date.parse(at), replyToMessageId: reply.replace('回复 #', '') || null }
  })
  const read = createInsightReader({ taskId: '1', createdAtMs: 0, sourceStartTimeMs: null, sourceEndTimeMs: null,
    scope: { kind: 'all' }, timezone: 'Asia/Shanghai', sources: sources.map(({ id, revision }) => ({ messageId: id, revision })) },
  async ids => ids.map(id => sources[Number(id) - 1]))
  const queries = [['1', 16], ['409', 8], ['434', 0], ['330', 22], ['369', 7]].map(([id, after]) =>
    ({ messageId: String(id), before: 0, after: Number(after) }))
  const { input, options, events } = sample('')
  const wirePages: ReturnType<typeof parseReadResult>[] = []
  let calls = 0
  answer = (_path, body, response) => {
    if (!calls++) {
      responses(response, queries.map((args, i) => ({
        type: 'function_call', id: 'fc_probe' + i, call_id: 'call_probe' + i, name: 'read_messages', arguments: JSON.stringify(args),
      })), 8922, 384)
    } else {
      for (const item of body.input ?? []) {
        if (item.type === 'function_call_output') wirePages.push(parseReadResult(String(item.output)))
      }
      responses(response, [textItem('已核对')])
    }
  }
  await new PiRuntime(directory).run({ ...input, model: { ...model, contextWindow: 16000, maxTokens: 4000 } },
    { ...options, insight: { ...options.insight, read } })
  expect(wirePages.map(page => page.status === 'ok' ? page.messages.map(message => message.id) : page.status))
    .toEqual(queries.map(query => expect.arrayContaining([query.messageId])))
  expect(wirePages.reduce((tokens, page) => tokens + estimateTranscriptTokens(page.raw), 0)).toBeLessThanOrEqual(2566)
  for (const [index, first] of wirePages.entries()) {
    const query = queries[index]
    const ids = []
    let page = first
    while (page.status === 'ok') {
      ids.push(...page.messages.map(message => message.id))
      if (!page.nextCursor) break
      page = parseReadResult(formatInsightReadPage((await read({ cursor: page.nextCursor }, 2566)).page))
    }
    expect(ids).toEqual(Array.from({ length: query.after + 1 }, (_, offset) => String(Number(query.messageId) + offset)))
  }
  const coverage = { coveredMessageIds: sources.slice(0, 526).map(source => source.id), partial: {} }
  const receipt = events.filter(event => event.type === 'request' && event.kind === 'inference').at(-1)!
  expect(receipt.spans.length).toBeGreaterThanOrEqual(5)
  expect(addInsightCoverage(coverage, receipt.spans)).toEqual(coverage)
}, 30000)

it('两处回查共用小额余量时，按原编号单独重试可取全长消息', async () => {
  const { input, options, events } = sample('')
  const sources = ['到'.repeat(6000), '好'].map((text, index) => ({ id: String(index + 1), revision: 'r', text,
    isSelf: true, senderName: 'U1', sentAtMs: 0, replyToMessageId: null }))
  const read = vi.fn(createInsightReader({ taskId: '1', createdAtMs: 0, sourceStartTimeMs: null, sourceEndTimeMs: null,
    scope: { kind: 'all' }, timezone: 'UTC', sources: sources.map(s => ({ messageId: s.id, revision: s.revision })) },
  async ids => ids.map(id => sources[Number(id) - 1])))
  const locate = (id: string) => ({ messageId: id, before: 0, after: 0 })
  const received: ReturnType<typeof parseReadResult>[][] = []
  let turn = 0, sentReads = 0
  answer = (_path, body, response) => {
    if (JSON.stringify(body.input?.[0]).includes('context summarization assistant')) {
      responses(response, [textItem('本次回查 #1 与 #2。')]); return
    }
    const pages = (body.input ?? []).filter(item => item.type === 'function_call_output')
      .slice(-sentReads).map(item => parseReadResult(String(item.output)))
    received.push(pages)
    const last = pages.at(-1)
    const args = turn === 0 ? [locate('1'), locate('2')] : turn === 1 ? [locate('1')]
      : last?.status === 'ok' && last.nextCursor ? [{ cursor: last.nextCursor }] : []
    if (!args.length || turn > 8) { responses(response, [textItem('核查完毕')]); return }
    sentReads = args.length
    const calls = args.map((arg, index) => ({ type: 'function_call', id: `fc_${turn}_${index}`, call_id: `call_${turn}_${index}`,
      name: 'read_messages', arguments: JSON.stringify(arg) }))
    responses(response, calls, turn++ === 0 ? 11788 : 1000)
  }
  await new PiRuntime(directory).run({ ...input, model: { ...model, contextWindow: 16000, maxTokens: 4000 } },
    { ...options, insight: { ...options.insight, read } })
  expect(received[1]).toMatchObject([{ status: 'insufficient_capacity' }, { status: 'ok', messages: [{ id: '2' }] }])
  expect(received.slice(2).flat().flatMap(page => page.status === 'ok' ? page.messages.map(message => message.text) : []).join('')).toBe(sources[0].text)
  const spans = events.flatMap(event => event.type === 'request' ? event.spans : [])
  expect(addInsightCoverage({ coveredMessageIds: [], partial: {} }, spans)).toEqual({ coveredMessageIds: ['2', '1'], partial: {} })
  expect(read.mock.calls.length).toBe(received.flat().length)
  expect(received[1][0]).toMatchObject({ message: expect.stringMatching(/保留顺读游标.*单独/) })
}, 30000)

it('全读进度只提示成稿推理，压缩使用 Pi 自身的指令', async () => {
  const { input, options, read } = sample('周五见。'.repeat(2600))
  let reviewed = false, ordinary = 0
  const wire: { compacting: boolean; instruction: string; tail: string }[] = []
  answer = (_path, body, response) => {
    const instruction = JSON.stringify(body.input?.[0])
    const compacting = instruction.includes('context summarization assistant')
    wire.push({ compacting, instruction, tail: JSON.stringify(body.input?.at(-1)) })
    if (compacting) { responses(response, [textItem('合成阅读笔记')]); return }
    if (++ordinary > 2) { responses(response, [textItem('已完成报告')]); return }
    responses(response, [{ type: 'function_call', id: 'fc_' + ordinary, call_id: 'call_' + ordinary,
      name: 'read_messages', arguments: JSON.stringify(ordinary === 1 ? {} : { messageId: '1', before: 0, after: 0 }) }], 7050)
  }
  await new PiRuntime(directory).run(input, { ...options, insight: { read, record: async event => {
    if (event.type === 'request' && event.kind === 'inference' && event.success && event.spans.length) reviewed = true
    if (reviewed) return { fullyReviewed: 1 }
  } } })
  expect(wire.filter(r => !r.compacting).map(r => r.tail.includes('已完整送阅'))).toEqual([false, false, true])
  const compactions = wire.filter(r => r.compacting)
  expect(compactions).toHaveLength(2)
  expect(compactions[1].instruction).toBe(compactions[0].instruction)
  expect(wire.at(-1)!.tail).toContain('无须从头顺读')
}, 30000)

it('压缩耗尽输出后从同一断点重开，下一份完整的短摘要才写入会话', async () => {
  const { input, options, events } = sample('周五见。' + 'a'.repeat(17_000))
  const frozen = { ...input, model: { ...model, contextWindow: 16000, maxInputTokens: 16000, maxTokens: 4000 } }
  const compacting: Request[] = []
  let capped = true, needPage = true
  answer = (_path, body, response) => {
    if (JSON.stringify(body.input?.[0]).includes('context summarization assistant')) {
      compacting.push(body)
      responses(response, [textItem(capped ? '未写完的笔记' : '顺读至 #1，原话改在周五。')], 5601, 4000, capped ? 'incomplete' : 'completed')
    } else if (needPage) {
      needPage = false
      const id = capped ? 'first' : 'resumed'
      responses(response, [{ type: 'function_call', id: 'fc_' + id, call_id: 'call_' + id, name: 'read_messages', arguments: '{}' }], 8000)
    } else responses(response, [textItem('本轮结束')])
  }
  const { SessionManager } = await import('@earendil-works/pi-coding-agent')
  const first = await new PiRuntime(directory).run(frozen, options)
  const file = JSON.parse(first.checkpoint).sessionFile
  const summaries = () => SessionManager.open(file).getBranch().filter(entry => entry.type === 'compaction')
  const compactionReceipts = () => events.filter(e => e.type === 'request' && e.kind === 'compaction')
  const truncated = compactionReceipts().at(-1)
  expect(truncated).toMatchObject({ stopReason: 'length', usage: { outputTokens: 4000 } })
  expect(events).toContainEqual({ type: 'summary', requestId: truncated!.requestId, saved: false })
  expect(summaries()).toHaveLength(0)

  capped = false
  needPage = true
  const resumed = await new PiRuntime(directory).run({ ...frozen, checkpoint: first.checkpoint, prompt: '继续。' }, options)
  expect(JSON.parse(resumed.checkpoint).sessionFile).toBe(file)
  const completed = compactionReceipts().at(-1)
  expect(completed).toMatchObject({ stopReason: 'stop', usage: { outputTokens: 4000 } })
  expect(events).toContainEqual({ type: 'summary', requestId: completed!.requestId, saved: true })
  expect(summaries()).toContainEqual(expect.objectContaining({ summary: expect.stringContaining('顺读至 #1，原话改在周五。') }))
  const nextInput = JSON.stringify(requests.at(-1)!.input)
  expect(nextInput).toContain('顺读至 #1，原话改在周五。')
  expect(nextInput).not.toContain('未写完的笔记')
  expect(nextInput).not.toContain('900 字')
  expect(compacting.length).toBeGreaterThanOrEqual(2)
  for (const request of compacting) {
    expect(request.max_output_tokens).toBe(4000)
    const instruction = JSON.stringify(request.input?.[0])
    expect(instruction).toContain('context summarization assistant')
    expect(instruction).not.toContain(frozen.systemPrompt)
  }
}, 30000)

it('恢复超出上下文的推理时，以真正阻止恢复的压缩请求归因为认证失败', async () => {
  const { input, options, events } = sample('周五见。'.repeat(2100))
  let reads = 0
  answer = (_path, body, response) => {
    const summary = JSON.stringify(body.input?.[0]).includes('context summarization assistant')
    if (!summary && reads++ === 0) {
      responses(response, [{ type: 'function_call', id: 'fc_read', call_id: 'call_read', name: 'read_messages', arguments: '{}' }])
      return
    }
    response.writeHead(summary ? 401 : 400, { 'Content-Type': 'application/json' })
    response.end(JSON.stringify({ error: summary ? { code: 'invalid_api_key', message: 'Invalid key' }
      : { code: 'context_length_exceeded', message: "This model's maximum context length is 8000 tokens." } }))
  }
  const error = await new PiRuntime(directory).run(input, options).catch(error => error)
  expect(events).toContainEqual(expect.objectContaining({ type: 'request', failureCode: 'MODEL_CONTEXT_LIMIT' }))
  const compaction = events.find(e => e.type === 'request' && e.kind === 'compaction')
  expect(compaction).toMatchObject({ failureCode: 'INSIGHT_AUTH_FAILED', httpStatus: 401 })
  expect(events).toContainEqual({ type: 'summary', requestId: compaction!.requestId, saved: false })
  expect(error).toMatchObject({ code: 'INSIGHT_AUTH_FAILED' })
}, 30000)

it('按本轮工具页中的中文材料为输出留出实际空间', async () => {
  const { input, options } = sample('海'.repeat(100000))
  const task = { ...input, model: { ...model, contextWindow: 256000, maxInputTokens: 144000, maxTokens: 128000 } }
  let observed: Request | undefined
  answer = (_path, body, response) => {
    const summary = JSON.stringify(body.input?.[0]).includes('context summarization assistant')
    if (summary) {
      return responses(response, [textItem('继续阅读')])
    }
    if (requests.length === 1) {
      return responses(response, [{ type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'read_messages', arguments: '{}' }],
        15000)
    }
    observed = body
    responses(response, [textItem('已成稿')])
  }
  await new PiRuntime(directory).run(task, options)
  expect(JSON.stringify(observed?.input)?.includes('海'.repeat(1000))).toBe(true)
  expect(observed?.max_output_tokens).toBeGreaterThan(120500)
  expect(observed?.max_output_tokens).toBeLessThanOrEqual(121000)
}, 30000)

it.each([
  { contextWindow: 9000, maxInputTokens: 9000, maxTokens: 4000 },
  { contextWindow: 16000, maxInputTokens: 1000, maxTokens: 4000 },
])('本地拒绝超出输入或上下文的洞察请求时保留断点，且不记一次请求 ($maxInputTokens)', async limits => {
  const { input, options, events } = sample('周五见。')
  answer = (_path, _body, response) => responses(response, [textItem('测试')])
  const task = { ...input, systemPrompt: '海'.repeat(4000), model: { ...model, ...limits } }
  await expect(new PiRuntime(directory).run(task, options)).rejects.toMatchObject({ code: 'MODEL_CONTEXT_LIMIT' })
  expect(requests).toHaveLength(0)
  expect(events.some(event => event.type === 'checkpoint')).toBe(true)
  expect(events.filter(event => event.type !== 'checkpoint')).toMatchObject([{ type: 'requestBlocked', kind: 'inference',
    code: 'MODEL_CONTEXT_LIMIT', failureId: expect.any(String), err: { origin: 'whomi', code: 'MODEL_CONTEXT_LIMIT' } }])
}, 30000)

const signatureCases = [
  { label: '普通签名', keep: true },
  { label: '已脱敏的正文', text: '密码是[密码]', keep: true },
  { label: '密文不参与文本处理', encrypted: 'opaque@example.invalid', keep: true },
  { label: '正文含邮箱', text: 'fixture.secret@example.invalid', keep: false },
  { label: '正文含带引号的密码字段', text: JSON.stringify({ password: 'synthetic_value' }), keep: false },
  { label: '正文含制表符分隔的令牌', text: 'Bearer\tsynthetic_value', keep: false },
  { label: '未知格式', extra: { unknownPart: '合成内容' }, keep: false },
  { label: '断点签名无法解析', corruptCheckpoint: true, keep: false },
]
it.each([false, true])('Claude 压缩后的签名工具轮次与原文收据按脱敏规则恢复，含邮箱=%s', async sensitive => {
  const { input, options, span, events } = sample('周五两点见。')
  const claude = { ...input, model: { ...model, protocol: 'anthropic-messages' as const } }
  const thinking = { type: 'thinking', thinking: sensitive ? 'fixture.secret@example.invalid' : '回查见面时间。', signature: 'signed-example' }
  const redacted = { type: 'redacted_thinking', data: 'opaque-example' }
  const tool = { type: 'tool_use', id: 'toolu_read', name: 'read_messages', input: {} }
  answer = (_path, _body, response) => {
    const first = requests.length === 1
    const blocks = first ? [thinking, redacted, tool] : [{ type: 'text', text: '已核对。' }]
    const stream = [
      { type: 'message_start', message: { id: 'msg_example', type: 'message', role: 'assistant', model: model.model, content: [], usage: { input_tokens: 10, output_tokens: 0 } } },
      ...blocks.flatMap((content_block, index) => [
        { type: 'content_block_start', index, content_block }, { type: 'content_block_stop', index },
      ]),
      { type: 'message_delta', delta: { stop_reason: first ? 'tool_use' : 'end_turn' }, usage: { output_tokens: 20 } }, { type: 'message_stop' },
    ]
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    response.end(stream.map(event => 'event: ' + event.type + '\ndata: ' + JSON.stringify(event) + '\n\n').join(''))
  }
  const result = await new PiRuntime(directory).run(claude, options)
  const { SessionManager } = await import('@earendil-works/pi-coding-agent')
  const { sessionFile } = JSON.parse(result.checkpoint)
  const manager = SessionManager.open(sessionFile)
  const page = manager.getBranch().find(entry => entry.type === 'message' && entry.message.role === 'toolResult')!
  manager.branch(page.id)
  const leafId = manager.appendCompaction('已保存阅读笔记。', null, 5000)
  await new PiRuntime(directory).run({ ...claude, checkpoint: JSON.stringify({ sessionFile, leafId }) }, options)
  const wire = requests.at(-1)!.messages as { role: string; content: unknown }[]
  expect(JSON.stringify(wire)).toContain('周五两点见。')
  if (sensitive) {
    expect(JSON.stringify(requests)).not.toContain(thinking.thinking)
    expect(JSON.stringify(wire)).not.toMatch(/signed-example|opaque-example|tool_use|tool_result/)
  } else {
    const call = wire.findIndex(message => message.role === 'assistant' && Array.isArray(message.content) && message.content.some(block => block.type === 'tool_use'))
    expect(wire[call].content).toEqual([thinking, redacted, tool])
    expect(wire[call + 1].content).toEqual(expect.arrayContaining([expect.objectContaining({ type: 'tool_result', tool_use_id: tool.id })]))
  }
  expect(events.filter(event => event.type === 'request').at(-1)?.spans).toEqual([span])
}, 30000)

it.each(signatureCases)('压缩后按脱敏设置重放工具与推理配对：$label', async ({ text, encrypted = 'opaque-example', extra, corruptCheckpoint, keep }) => {
  const { input, options, events, span } = sample('合成原文。'.repeat(1800))
  let ordinaryRequests = 0
  answer = (_path, body, response) => {
    if (JSON.stringify(body.input?.[0]).includes('context summarization assistant')) {
      responses(response, [textItem('已保存阅读位置')]); return
    }
    if (++ordinaryRequests > 1) { responses(response, [textItem('已成稿')]); return }
    const reasoning = { type: 'reasoning', id: 'rs_example', summary: [{ type: 'summary_text', text: '需要查阅原话。' }],
      ...(text && { content: [{ type: 'reasoning_text', text }] }), encrypted_content: encrypted, ...extra }
    responses(response, [reasoning, { type: 'function_call', id: 'fc_example', call_id: 'call_page', name: 'read_messages', arguments: '{}' }], 7050)
  }
  const result = await new PiRuntime(directory).run(input, options)
  expect(result.text).toBe('已成稿')
  expect(events.some(event => event.type === 'request' && event.kind === 'compaction')).toBe(true)
  const { SessionManager } = await import('@earendil-works/pi-coding-agent')
  const { sessionFile } = JSON.parse(result.checkpoint)
  const manager = SessionManager.open(sessionFile)
  const page = manager.getBranch().find(entry => entry.type === 'message' && entry.message.role === 'toolResult')!
  manager.branch(page.id)
  if (corruptCheckpoint) {
    const turn = manager.getBranch().find(entry => entry.type === 'message' && entry.message.role === 'assistant')!
    if (turn.type !== 'message' || turn.message.role !== 'assistant' || page.type !== 'message') throw Error('缺少合成工具回合')
    manager.branch(turn.parentId)
    manager.appendMessage({ ...turn.message, content: turn.message.content.map(block => block.type === 'thinking'
      ? { ...block, thinkingSignature: '{broken-fixture' } : block) })
    manager.appendMessage(page.message)
  }
  const leafId = manager.appendCompaction('已保存阅读位置', null, 7050)
  expect(manager.buildSessionContext().messages.some(message => message.role === 'toolResult')).toBe(false)
  await new PiRuntime(directory).run({ ...input, checkpoint: JSON.stringify({ sessionFile, leafId }) }, options)
  const inputItems = requests.at(-1)!.input!
  const call = inputItems.find(item => item.type === 'function_call')!
  const output = inputItems.find(item => item.type === 'function_call_output')!
  expect(output.call_id).toBe(call.call_id)
  expect(JSON.stringify(output.output)).toContain('合成原文。')
  const reasoning = inputItems.find(item => item.type === 'reasoning')
  if (!keep) {
    expect(reasoning).toBeUndefined()
    expect(call.id).toBeUndefined()
    if (text) expect(JSON.stringify(requests)).not.toContain(text.includes('synthetic_value') ? 'synthetic_value' : text)
    expect(JSON.stringify(inputItems)).not.toContain(encrypted)
  } else {
    expect(reasoning).toMatchObject({ id: 'rs_example', encrypted_content: encrypted })
    expect(call.id).toBe('fc_example')
    expect(inputItems.indexOf(reasoning!)).toBeLessThan(inputItems.indexOf(call))
  }
  expect(events.filter(event => event.type === 'request').at(-1)?.spans).toEqual([span])
}, 30000)


it.each(['openai-responses', 'anthropic-messages'] as const)('额度失败后更换服务商使用 %s 接续同一原文断点，移除旧签名', async protocol => {
  const { input, options, events, read, span } = sample('示例原文：周五两点见。')
  input.model = { ...model, contextWindow: 16000 }
  answer = (_path, _body, response) => {
    if (requests.length === 1) responses(response, [
      { type: 'reasoning', id: 'rs_old', summary: [{ type: 'summary_text', text: '需要回查。' }], encrypted_content: 'old-provider-ciphertext' },
      { type: 'function_call', id: 'fc_old', call_id: 'call_old', name: 'read_messages', arguments: '{}' },
    ])
    else {
      response.writeHead(429, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ error: { code: 'insufficient_quota', message: 'Quota exceeded' } }))
    }
  }
  await expect(new PiRuntime(directory).run(input, options)).rejects.toMatchObject({ code: 'INSIGHT_QUOTA_EXCEEDED' })
  const checkpoint = events.filter(event => event.type === 'checkpoint').at(-1)!.checkpoint
  const requestCount = requests.length
  answer = (path, _body, response) => {
    if (protocol === 'openai-responses') { responses(response, [textItem('已接续')]); return }
    expect(new URL(path, 'http://localhost').pathname).toBe('/v1/messages')
    const stream = [
      { type: 'message_start', message: { id: 'msg_new', type: 'message', role: 'assistant', model: model.model, content: [], usage: { input_tokens: 100, output_tokens: 0 } } },
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '已接续' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 10 } }, { type: 'message_stop' },
    ]
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    response.end(stream.map(event => 'event: ' + event.type + '\ndata: ' + JSON.stringify(event) + '\n\n').join(''))
  }
  const resumed = await new PiRuntime(directory).run({ ...input, checkpoint, model: { ...model, id: 'other-provider', protocol },
    insightSession: { ...input.insightSession, modelSessionKey: JSON.stringify(['other-provider', 1]) }, prompt: '继续剩余分析。' }, options)
  expect(resumed.text).toBe('已接续')
  expect(JSON.parse(resumed.checkpoint).sessionFile).toBe(JSON.parse(checkpoint).sessionFile)
  const wire = JSON.stringify(requests.slice(requestCount))
  expect(wire).toContain('示例原文：周五两点见。')
  expect(wire).not.toContain('old-provider-ciphertext')
  expect(read).toHaveBeenCalledOnce()
  expect(events.filter(event => event.type === 'request').at(-1)?.spans).toEqual([span])
}, 30000)


it('替换模型窗口不足以压缩已有历史时明确报错，原断点可继续恢复', async () => {
  const { input, options, events, read } = sample('合成原文，约好周五见。'.repeat(600))
  const large = { ...input, model: { ...model, contextWindow: 64000, maxTokens: 1000 } }
  answer = (_path, _body, response) => responses(response, requests.length === 1
    ? [{ type: 'function_call', id: 'fc_long', call_id: 'call_long', name: 'read_messages', arguments: '{}' }]
    : [textItem('已保存阅读笔记。')])
  const first = await new PiRuntime(directory).run(large, options)
  const priorEvents = events.length
  const requestCount = requests.length
  await expect(new PiRuntime(directory).run({ ...input, checkpoint: first.checkpoint,
    model: { ...model, id: 'tiny', contextWindow: 2048, maxInputTokens: 1200, maxTokens: 800 },
    insightSession: { ...input.insightSession, modelSessionKey: 'tiny' } }, options)).rejects.toMatchObject({ code: 'MODEL_CONTEXT_LIMIT' })
  expect(events.slice(priorEvents)).toContainEqual(expect.objectContaining({ type: 'requestBlocked',
    kind: expect.stringMatching(/inference|compaction/), code: 'MODEL_CONTEXT_LIMIT', failureId: expect.any(String) }))
  expect(requests.length).toBe(requestCount)
  const resumed = await new PiRuntime(directory).run({ ...large, checkpoint: first.checkpoint, prompt: '继续成稿。' }, options)
  expect(resumed.text).toBe('已保存阅读笔记。')
  expect(JSON.parse(resumed.checkpoint).sessionFile).toBe(JSON.parse(first.checkpoint).sessionFile)
  expect(read).toHaveBeenCalledOnce()
  expect(JSON.stringify(requests.at(-1))).toContain('合成原文，约好周五见。')
}, 30000)

it.each([
  { reviewed: true, inputTokens: 7050, summaries: 0 },
  { reviewed: false, inputTokens: 7050, summaries: 1 },
  { reviewed: true, inputTokens: 8100, summaries: 1 },
])('报告结束时全读=$reviewed、输入=$inputTokens，仅按需请求摘要', async ({ reviewed, inputTokens, summaries }) => {
  const { input, options, events, span } = sample('示例：约好周五见。'.repeat(1000))
  const report = modelInsightMarkdown({ personal: '[约好周五见](cite:1)。' })
  let compactions = 0
  answer = (_path, body, response) => {
    if (JSON.stringify(body.input?.[0]).includes('context summarization assistant')) {
      compactions++
      responses(response, [textItem('约好周五见。')])
    } else if (requests.length === 1) {
      responses(response, [{ type: 'function_call', id: 'fc_read', call_id: 'call_read', name: 'read_messages', arguments: '{}' }])
    } else responses(response, [textItem(report)], inputTokens)
  }
  const result = await new PiRuntime(directory).run(input, { ...options, insight: { ...options.insight, record: async event => {
    await options.insight.record(event)
    if (reviewed && event.type === 'request' && event.kind === 'inference' && event.success && event.spans.length) {
      return { fullyReviewed: 1 }
    }
  } } })
  expect(result.text).toBe(report)
  expect(events.filter(e => e.type === 'request' && e.kind === 'inference').at(-1)).toMatchObject({ spans: [span] })
  expect(compactions).toBe(summaries)
  expect(requests).toHaveLength(2 + summaries)
}, 30000)
