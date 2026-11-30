import { EventEmitter } from 'node:events'
import { utilityProcess } from 'electron'
import { startAgentHost } from '../../electron/main/ai-host'
import { createProcessEmitter } from '../../src/shared/log-emitter'
import type { AgentRequest, AgentRunInput } from '../../electron/agent/protocol'
import { expect, it, vi } from 'vitest'
import type { AgentSession, SessionManager } from '@earendil-works/pi-coding-agent'
import { createInsightTool, observeInsightSession } from '../../electron/agent/insight-session'
import { RunDiagnostics, ProviderObservation } from '../../electron/agent/request-diagnostics'
import { agentFailure, fromAgentFailure } from '../../electron/agent/failure-envelope'
import { captureFailure, attachFailure, type LogEvent } from '../../src/shared/log-emitter'
import { defaultProcessing } from '../../src/shared/settings-contract'
import { cherryAccountRunner, copilotBaseUrl, grokBaseUrl } from '../../electron/main/cherry-accounts-runner'
import { serializableError } from '../../src/shared/desktop-validation'

it('preserves outer SDK codes when the nested provider error contains only a message', () => {
  const observed = new ProviderObservation(), signal = new AbortController().signal
  const cause = Object.assign(new Error('Request failed'), { code: 'provider/503 busy', error: { message: '服务繁忙' } })
  expect(observed.failure(undefined, cause, 'MODEL_REQUEST_FAILED', signal, []).err).toMatchObject({
    detail: '服务繁忙', rawCode: 'provider/503 busy', codeState: 'raw', decisionCode: 'MODEL_REQUEST_FAILED' })
  const both = { ...cause, code: 'gateway.request', rawCode: 'upstream/42 test-credential' }
  expect(observed.failure(undefined, both, 'MODEL_REQUEST_FAILED', signal, ['test-credential']).err).toMatchObject({
    detail: '服务繁忙', providerCode: 'gateway.request', rawCode: 'upstream/42 [redacted]' })
})

it('preserves nested rawCode from an SDK message and a Responses stream failure', () => {
  const error = { message: 'Service rejected the request', code: 'vendor.limit', rawCode: 'upstream/42 test-credential' }
  const observed = new ProviderObservation(), signal = new AbortController().signal
  const expected = { providerCode: 'vendor.limit', rawCode: 'upstream/42 [redacted]', codeState: 'raw' }
  expect(observed.failure({ stopReason: 'error', errorMessage: JSON.stringify({ error }) }, undefined, 'MODEL_REQUEST_FAILED', signal,
    ['test-credential']).err).toMatchObject(expected)
  observed.stream({ type: 'response.failed', response: { error } })
  expect(observed.failure(undefined, undefined, 'MODEL_REQUEST_FAILED', signal, ['test-credential']).err).toMatchObject(expected)
})

it('records a Pi compaction failure before any summary request or receipt', async () => {
  const logs: LogEvent[] = []
  const subscribe = vi.fn<AgentSession['subscribe']>()
  const session = { subscribe, agent: { subscribe: vi.fn(), streamFunction: vi.fn() } } as unknown as AgentSession
  const record = vi.fn()
  const diagnostics = new RunDiagnostics({ apiKey: 'test-access', opId: 'op' }, event => logs.push(event))
  const observed = observeInsightSession(session, {} as SessionManager, { read: vi.fn(), record }, defaultProcessing, '',
    new AbortController().signal, undefined, { maxInputTokens: 1000, maxTokens: 200 }, 'openai-responses', 0, false, diagnostics)
  subscribe.mock.calls[0][0]({ type: 'compaction_end', result: undefined, reason: 'overflow', aborted: false, willRetry: true,
    errorMessage: 'summary rejected test-access' })
  await observed.flush()
  expect(logs).toMatchObject([{ sub: 'context', event: 'context.compaction.end', opId: 'op', lvl: 'ERROR', err: { detail: 'summary rejected [redacted]' },
    data: { reqNos: [], reason: 'overflow', resultPresent: false, aborted: false, willRetry: true, summaryGenerated: false, summarySaved: false } }])
  expect(record).not.toHaveBeenCalled()
})

it.each(['invalid_request', 'out_of_scope', 'source_changed', 'insufficient_capacity'] as const)('captures the %s reader status once', async status => {
  const logs: LogEvent[] = []
  const diagnostics = new RunDiagnostics({}, event => logs.push(event))
  diagnostics.begin('inference', 17)
  const { tool } = createInsightTool({ read: async () => ({ page: { status, message: 'private result' }, spans: [] }), record: vi.fn() },
    3000, vi.fn(), 'reading', diagnostics)
  const result = await tool.execute('id', {}, undefined)
  diagnostics.piToolResult('id', 'read_messages', result, true)
  expect(logs.slice(1)).toMatchObject([{ event: 'tool.end', reqNo: 17, callNo: 1, lvl: 'ERROR', failureId: expect.any(String),
    data: { availableTokens: 2872, phase: 'result', resultStatus: status, rule: status, isError: true } }])
  expect(JSON.stringify(logs)).not.toContain('private result')
})

it('preserves the read failure identity across the host reply and Pi tool result', async () => {
  const logs: LogEvent[] = []
  const diagnostics = new RunDiagnostics({}, event => logs.push(event))
  const original = Object.assign(new Error('storage busy'), { code: 'SQLITE_BUSY' })
  const root = captureFailure(original, { origin: 'system' })
  const wire = structuredClone(agentFailure(attachFailure(original, root), 'INSIGHT_READ_FAILED', 'tool'))
  const { tool } = createInsightTool({ read: async () => { throw fromAgentFailure(wire) }, record: vi.fn() }, 2000, vi.fn(), 'reading', diagnostics)
  await expect(tool.execute('id', {}, undefined)).rejects.toMatchObject({ failureId: root.failureId })
  diagnostics.piToolResult('id', 'read_messages', { content: [{ text: 'private tool result' }] }, true, true)
  expect(logs).toMatchObject([{ event: 'tool.end', failureId: root.failureId, err: { origin: 'system', code: 'SQLITE_BUSY', detail: 'storage busy', stack: expect.any(Array) },
    data: { phase: 'read', isError: true } }])
})

it('records denied segment tool calls without sharing model-provided names or arguments', () => {
  const logs: LogEvent[] = []
  const diagnostics = new RunDiagnostics({ insightSession: { mode: 'segment', processing: defaultProcessing } }, event => logs.push(event))
  diagnostics.piToolResult('call1', 'read_messages', { content: [{ text: 'private arguments' }] }, true, false)
  diagnostics.piToolResult('call2', 'private name', {}, true, false)
  expect(logs).toMatchObject([{ data: { phase: 'authorize', tool: 'read_messages', isError: true } }, { data: { phase: 'authorize', tool: 'unknown' } }])
  expect(JSON.stringify(logs)).not.toContain('private')
})

it('separates upstream abort, caller cancel, local timeout and recovered errors on successful messages', () => {
  const logs: LogEvent[] = []
  const diagnostics = new RunDiagnostics({ apiKey: 'private-access' }, event => logs.push(event))
  const observation = new ProviderObservation()
  const caller = new AbortController()
  for (const signal of [caller.signal, AbortSignal.abort(), AbortSignal.abort(new DOMException('timeout', 'TimeoutError'))]) {
    diagnostics.end('inference', 1, observation, { stopReason: 'aborted' }, undefined, signal, {})
  }
  expect(logs).toMatchObject([{ err: { decisionCode: 'UPSTREAM_ABORTED', origin: 'provider' } },
    { err: { decisionCode: 'AI_STOPPED', origin: 'whomi' } }, { err: { decisionCode: 'MODEL_TIMEOUT', origin: 'whomi' } }])
  diagnostics.end('inference', 2, observation, { stopReason: 'stop', diagnostics: [{ type: 'recovered_error', timestamp: 0,
    error: { code: 'provider.code', message: '稍后重试 private-access' }, details: { raw: 'private output' } }] }, undefined, caller.signal, {})
  expect(logs.at(-2)).toMatchObject({ event: 'model.request.recovered_error', reqNo: 2, err: { providerCode: 'provider.code', detail: '稍后重试 [redacted]' } })
  expect(logs.at(-1)).toMatchObject({ event: 'model.request.end', lvl: 'INFO' })
  expect(JSON.stringify(logs)).not.toMatch(/private-access|private output/)
})

it.each(['http', 'stream'])('preserves the raw subscription %s error before OpenAI control mapping', async transport => {
  const token = 'sensitive-credential'
  const error = { code: 'future.code', message: '不支持此请求 ' + token }
  const logs: LogEvent[] = []
  const run = cherryAccountRunner('grok-cli', async () => ({ token, baseUrl: grokBaseUrl }), async () => transport === 'http'
    ? Response.json({ error }, { status: 503 })
    : new Response('data: ' + JSON.stringify({ type: 'response.failed', response: { error } }) + '\n\n', { headers: { 'content-type': 'text/event-stream' } }))
  const result = await run.run({ key: 'test', prompt: 'private prompt', systemPrompt: '', opId: 'op', model: { baseUrl: grokBaseUrl, model: 'test',
    id: 'test', label: 'test', enabled: true, version: 1, hasCredential: false, planAccount: 'account', planProvider: 'grok-cli', protocol: 'openai-responses' } },
  { signal: new AbortController().signal, onText() {}, log: event => logs.push(event) }).catch(error => error)
  expect(logs).toMatchObject([{ event: 'model.request.start' }, { event: 'model.request.end', opId: 'op', lvl: 'ERROR', failureId: result.failureId,
    err: { httpStatus: transport === 'http' ? 503 : 200, providerCode: 'future.code', detail: '不支持此请求 [redacted]' } }])
  expect(serializableError(result).action).toBe('不支持此请求 [redacted]')
  expect(JSON.stringify([result, logs])).not.toMatch(/sensitive-credential|private prompt/)
})

const copilotInput: AgentRunInput = {
  key: 'k', prompt: 'private prompt', systemPrompt: '', model: { id: 'm', model: 'm', label: 'test', baseUrl: copilotBaseUrl,
    enabled: true, version: 1, hasCredential: false, planAccount: 'account', planProvider: 'copilot', protocol: 'openai-completions' },
}

it.each(['malformed choices', 'onText failure'])('keeps %s on an HTTP 200 subscription stream internal', async scenario => {
  const logs: LogEvent[] = []
  const choices = scenario === 'malformed choices' ? null : [{ delta: { content: 'private completion' } }]
  const runner = cherryAccountRunner('copilot', async () => ({ token: 'secret', baseUrl: copilotBaseUrl }), async () =>
    new Response('data: ' + JSON.stringify({ choices }) + '\n\n', { headers: { 'content-type': 'text/event-stream' } }))
  const result = await runner.run(copilotInput, { signal: new AbortController().signal,
    onText() { throw new TypeError('Local callback failed') }, log: event => logs.push(event) }).catch(error => error)
  expect(serializableError(result)).toEqual({ code: 'ACCOUNT_REQUEST', action: '发生未知错误' })
  expect(logs.at(-1)).toMatchObject({ event: 'model.request.end', failureId: result.failureId,
    err: { origin: 'runtime', httpStatus: 200, name: 'TypeError', stack: expect.any(Array) } })
  expect(JSON.stringify(logs)).not.toMatch(/private completion|private prompt/)
})

it.each([
  ['text/plain', 'Request rejected: unsupported option', 'Request rejected: unsupported option'],
  ['application/json', JSON.stringify({ error: '不支持此参数' }), '不支持此参数'],
  ['text/html', '<html>private gateway body</html>', '模型服务返回 HTTP 503'],
  ['text/plain', '<html>private gateway body</html>', '模型服务返回 HTTP 503'],
  ['text/plain', JSON.stringify({ messages: ['private request'] }), '模型服务返回 HTTP 503'],
  ['application/json', JSON.stringify({ error: JSON.stringify({ messages: ['private request'] }) }), '模型服务返回 HTTP 503'],
  ['text/plain', '', '模型服务返回 HTTP 503'],
])('reads an OpenAI SDK HTTP error from %s with body %s', async (contentType, body, expected) => {
  const logs: LogEvent[] = []
  const runner = cherryAccountRunner('copilot', async () => ({ token: 'secret', baseUrl: copilotBaseUrl }), async () =>
    new Response(body, { status: 503, headers: { 'content-type': contentType } }))
  const result = await runner.run(copilotInput, { signal: new AbortController().signal, onText() {}, log: event => logs.push(event) }).catch(error => error)
  expect(serializableError(result).action).toBe(expected)
  expect(JSON.stringify([result, logs])).not.toMatch(/private prompt|private gateway body|private request|status code \(no body\)/)
})

it('preserves a string error raised by the OpenAI SSE decoder at HTTP 200', async () => {
  const runner = cherryAccountRunner('copilot', async () => ({ token: 'token-value', baseUrl: copilotBaseUrl }), async () =>
    new Response('data: {"error":"服务商拒绝了 token-value"}\n\n', { headers: { 'content-type': 'text/event-stream' } }))
  const result = await runner.run(copilotInput, { signal: new AbortController().signal, onText() {} }).catch(error => error)
  expect(serializableError(result)).toEqual({ code: 'ACCOUNT_REQUEST', action: '服务商拒绝了 [redacted]', source: 'provider' })
})

vi.mock('electron', () => ({ utilityProcess: { fork: vi.fn() } }))

it('transports child journal records, callback evidence and the last active request across exit', async () => {
  const logs: LogEvent[] = []
  const child = Object.assign(new EventEmitter(), { postMessage: vi.fn<(message: AgentRequest) => void>(), kill: vi.fn() })
  const fork = vi.mocked(utilityProcess.fork).mockReturnValueOnce(child as unknown as ReturnType<typeof utilityProcess.fork>)
  const ingestChildRecord = vi.fn(async () => true)
  const host = startAgentHost('directory', { installDirectory: 'install', bootId: 'boot', log: event => logs.push(event), ingestChildRecord })
  expect(fork.mock.lastCall?.[2]?.env).toMatchObject({ WHOMI_LOG_ROOT: 'install', WHOMI_LOG_BOOT: 'boot', WHOMI_LOG_INSTANCE: host.procInst })
  const input: AgentRunInput = { key: 'key', opId: 'op', taskId: 'task', reqNo: 9, prompt: 'private prompt', systemPrompt: '',
    model: { id: 'm', label: 'model', model: 'm', enabled: true, version: 1, hasCredential: false, baseUrl: 'https://example.org/v1' } }
  const cause = Object.assign(new Error('disk busy'), { code: 'SQLITE_BUSY' })
  const result = host.run(input, { signal: new AbortController().signal, onText() {}, insight: {
    read: async () => { throw cause }, record: vi.fn(),
  } })
  child.emit('message', { event: 'insight', id: 1, callId: 1, call: { type: 'read', request: {}, availableTokens: 20 } })
  await vi.waitFor(() => expect(child.postMessage).toHaveBeenCalledTimes(2))
  const reply = child.postMessage.mock.lastCall![0]
  if (reply.method !== 'insightReply') throw Error('Missing callback response')
  expect(reply.error).toMatchObject({ code: 'SQLITE_BUSY', err: { code: 'SQLITE_BUSY', decisionCode: 'INSIGHT_READ_FAILED', detail: 'disk busy', stack: expect.any(Array) } })
  child.emit('message', { id: 1, error: reply.error })
  await expect(result).rejects.toMatchObject({ failureId: reply.error!.failureId, err: reply.error!.err })
  const second = host.run(input, { signal: new AbortController().signal, onText() {} })
  const fatal = captureFailure(Error('child crashed'), { origin: 'runtime' })
  createProcessEmitter({ proc: 'agent', pid: 777, bootId: 'boot', procInst: host.procInst }, record => child.emit('message', { event: 'log', record }))(
    { sub: 'process', event: 'process.uncaught_exception', lvl: 'FATAL', ...fatal })
  child.emit('exit', 1)
  await expect(second).rejects.toMatchObject({ failureId: fatal.failureId })
  expect(host).toMatchObject({ plannedShutdown: false, stackState: 'available' })
  expect(host.inFlight()).toEqual([{ opId: 'op', taskId: 'task', reqNo: 9 }])
  expect(ingestChildRecord).toHaveBeenCalledTimes(1)
  expect(logs.at(-1)).toMatchObject({ event: 'process.exit', failureId: fatal.failureId, data: { opIds: ['op'], exitCode: 1, stackState: 'available' } })
  expect(JSON.stringify(logs)).not.toContain(input.prompt)
  await host.close()
})
