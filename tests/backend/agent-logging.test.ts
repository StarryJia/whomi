import { EventEmitter } from 'node:events'
import { readdir, readFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { utilityProcess } from 'electron'
import { startAgentHost } from '../../electron/main/ai-host'
import { createProcessEmitter } from '../../src/shared/log-emitter'
import type { AgentRequest, AgentRunInput } from '../../electron/agent/protocol'
import { expect, it, onTestFinished, vi } from 'vitest'
import type { AgentSession, SessionManager } from '@earendil-works/pi-coding-agent'
import { createInsightTool, observeInsightSession } from '../../electron/agent/insight-session'
import { RunDiagnostics, ProviderObservation } from '../../electron/agent/request-diagnostics'
import { agentFailure, fromAgentFailure } from '../../electron/agent/failure-envelope'
import { captureFailure, attachFailure, type LogEvent } from '../../src/shared/log-emitter'
import { defaultProcessing } from '../../src/shared/settings-contract'
import { cherryAccountRunner, copilotBaseUrl, grokBaseUrl } from '../../electron/main/cherry-accounts-runner'
import { serializableError } from '../../src/shared/desktop-validation'
import { logPaths } from '../../electron/main/logging/paths'
import { writePendingSync } from '../../electron/main/logging/pending'
import { temporaryStore } from './helpers'
import { journalFixture, readJournalRecords } from './journal-fixture'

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
  ...[
    'Invalid value: \'ultra\'. Supported values are: ["low", "medium", "high"].',
    'Invalid parameter "tools": must not be []',
    'Error: quota exceeded\nHint: upgrade your plan',
    'The value at messages[0] must be in [0, 1).',
  ].map(message => ['text/plain', message, message]),
  ['application/json', JSON.stringify({ error: { message: 'Expected one of ["auto", "none"].' } }), 'Expected one of ["auto", "none"].'],
  ['text/plain', 'Scheduled maintenance.\nRetry in one hour.', 'Scheduled maintenance.\nRetry in one hour.'],
  ['', 'Scheduled maintenance.\nRetry with secret.', 'Scheduled maintenance.\nRetry with [redacted].'],
  ['application/json', JSON.stringify({ error: '不支持此参数' }), '不支持此参数'],
  ['text/html', '<html>private gateway body</html>', '模型服务返回 HTTP 503'],
  ['text/plain', '<html>private gateway body</html>', '模型服务返回 HTTP 503'],
  ['text/plain', JSON.stringify({ messages: ['private request'] }), '模型服务返回 HTTP 503'],
  ['text/plain', '["private request"]', '模型服务返回 HTTP 503'],
  ['text/plain', 'Upstream error: ["private request"]', '模型服务返回 HTTP 503'],
  ['text/plain', 'Upstream error: [1, "private request"]', '模型服务返回 HTTP 503'],
  ['text/plain', 'Upstream error: {"messages":["private request"]}', '模型服务返回 HTTP 503'],
  ['text/plain', 'Upstream error: [{"role":"user","content":"private request"}]', '模型服务返回 HTTP 503'],
  ['text/plain', 'Supported values are: ["low", "private request"].', '模型服务返回 HTTP 503'],
  ['text/plain', 'Supported values are: ["low", {"input":"private request"}].', '模型服务返回 HTTP 503'],
  ['text/plain', 'Expected one of ["low", ["private request"]].', '模型服务返回 HTTP 503'],
  ['application/json', JSON.stringify({ error: JSON.stringify({ messages: ['private request'] }) }), '模型服务返回 HTTP 503'],
  ['application/json', JSON.stringify({ error: { message: JSON.stringify({ type: 'message', message: 'private request' }) } }), '模型服务返回 HTTP 503'],
  ['application/json', JSON.stringify([{ type: 'message', role: 'assistant', content: [{ text: 'private request' }] }]), '模型服务返回 HTTP 503'],
  ['application/octet-stream', JSON.stringify({ error: { message: 'private request' } }), '模型服务返回 HTTP 503'],
  ['text/plain', 'POST /v1/chat/completions HTTP/1.1\nHost: example.org\n\n{"messages":["private request"]}\n    at private request (src/leak.ts:1:2)', '模型服务返回 HTTP 503'],
  ['text/plain', 'Date: Mon, 30 Nov 2026 12:00:00 GMT\nServer: private request\nVia: 1.1 internal', '模型服务返回 HTTP 503'],
  ['text/plain', 'Error: quota exceeded\nContent-Type: text/plain\nX-Debug: private request', '模型服务返回 HTTP 503'],
  ['text/plain', '', '模型服务返回 HTTP 503'],
])('reads an OpenAI SDK HTTP error from %s with body %s', async (contentType, body, expected) => {
  const logs: LogEvent[] = []
  const runner = cherryAccountRunner('copilot', async () => ({ token: 'secret', baseUrl: copilotBaseUrl }), async () =>
    new Response(contentType ? body : new TextEncoder().encode(body), { status: 503, headers: contentType ? { 'content-type': contentType } : {} }))
  const result = await runner.run(copilotInput, { signal: new AbortController().signal, onText() {}, log: event => logs.push(event) }).catch(error => error)
  expect(serializableError(result).action).toBe(expected)
  if (expected !== '模型服务返回 HTTP 503') expect(logs.at(-1)).toMatchObject({ err: { detail: expected } })
  expect(JSON.stringify([result, logs])).not.toMatch(/private prompt|private gateway body|private request|status code \(no body\)/)
})

it('keeps a request serialized inside error.message out of the failure banner, journal and exported operation', async () => {
  const temp = temporaryStore(), directory = dirname(temp.path)
  const { journal, operations, operation } = journalFixture(directory)
  onTestFinished(async () => { await journal.close(); temp.cleanup() })
  const opId = operations.begin('model', 'test')
  const body = { error: { code: 'vendor.rejected', rawCode: 'from D:\\会话备份\\私人文件.db', message: JSON.stringify({ messages: ['private chat'] }) } }
  const runner = cherryAccountRunner('copilot', async () => ({ token: 'secret', baseUrl: copilotBaseUrl }), async () =>
    Response.json(body, { status: 400 }))
  const result = await runner.run({ ...copilotInput, opId }, { signal: new AbortController().signal, onText() {}, log: journal.log })
    .catch(error => error)
  operations.end(opId, 'failed')
  const exported = await operation(opId)
  expect(exported.records.find(row => row.event === 'model.request.end')).toMatchObject({
    failureId: result.failureId, err: { httpStatus: 400, providerCode: 'vendor.rejected', rawCode: 'from [redacted]', detailState: 'absent' },
  })
  expect(serializableError(result).action).toBe('模型服务返回 HTTP 400')
  for (const text of [await readFile(logPaths(directory).active, 'utf8'), exported.text]) {
    expect(text).not.toMatch(/private chat|会话备份|私人文件/)
  }
})

it.each(['body', 'error.message', 'SDK message'])('extracts array-wrapped error fields and echoed credentials from the %s', async source => {
  const secret = 'credential-returned-only-by-provider'
  const error = { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'Quota exceeded for ' + secret, rawCode: 'quota/' + secret,
    details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', metadata: { apiKey: secret } }] }
  const wrapped = [{ role: 'assistant', message: 'private model output' }, { error }]
  const observed = new ProviderObservation()
  const response = source === 'SDK message' ? { errorMessage: JSON.stringify(wrapped), stopReason: 'error' as const } : undefined
  if (!response) {
    const body = source === 'body' ? wrapped : { error: { message: JSON.stringify(wrapped) } }
    await observed.fetch(async () => Response.json(body, { status: 429 }), 'https://example.org')
  }
  const evidence = observed.failure(response, undefined, 'MODEL_REQUEST_FAILED', new AbortController().signal, [])
  expect(evidence.err).toMatchObject({ origin: 'provider', detail: 'Quota exceeded for [redacted]', detailState: 'redacted',
    providerCode: '429', rawCode: 'quota/[redacted]', codeState: 'raw' })
  expect(evidence.err.httpStatus).toBe(response ? undefined : 429)
  expect(JSON.stringify(evidence)).not.toContain(secret)
  expect(JSON.stringify(evidence)).not.toContain('private model output')
})

it.each(['SDK response', 'exception'])('uses an independent %s explanation when the HTTP array has no provider error', async source => {
  const observed = new ProviderObservation(), detail = 'The billing window is closed.'
  await observed.fetch(async () => Response.json(source === 'SDK response' ? [] : [{}], { status: 429 }), 'https://example.org')
  const response = { stopReason: 'error' as const, errorMessage: source === 'SDK response' ? detail : '429 status code (no body)' }
  const cause = source === 'exception' ? new Error(detail) : undefined
  expect(observed.failure(response, cause, 'MODEL_REQUEST_FAILED', new AbortController().signal, []).err).toMatchObject({
    origin: 'provider', detail, detailState: 'present', httpStatus: 429,
  })
})

it('preserves an explicit provider error beside an echoed input and stops at the inspection limits', async () => {
  const observed = new ProviderObservation(), signal = new AbortController().signal
  const error = { error: { code: 'invalid', message: 'Unsupported option', input: 'private input' } }
  await observed.fetch(async () => Response.json(error, { status: 400 }), 'https://example.org')
  const failure = () => observed.failure(undefined, undefined, 'MODEL_REQUEST_FAILED', signal, []).err
  expect(failure()).toMatchObject({ providerCode: 'invalid', detail: 'Unsupported option' })
  expect(JSON.stringify(failure())).not.toContain('private input')
  let nested = JSON.stringify(error)
  for (let i = 0; i < 3; i++) nested = JSON.stringify({ error: { message: nested } })
  for (const body of [nested, JSON.stringify([...Array(8).fill({}), error])]) {
    await observed.fetch(async () => new Response(body, { status: 400 }), 'https://example.org')
    expect(failure()).toMatchObject({ httpStatus: 400, detailState: 'absent' })
    expect(failure().detail).toBeUndefined()
  }
})

it('rejects a request field flattened into an Anthropic SDK error message', async () => {
  const observed = new ProviderObservation()
  const body = { messages: [{ role: 'user', content: 'private prompt' }], message: 'private chat' }
  await observed.fetch(async () => Response.json(body, { status: 400 }), 'https://example.org')
  const response = { stopReason: 'error' as const, errorMessage: '400 ' + body.message }
  const evidence = observed.failure(response, undefined, 'MODEL_REQUEST_FAILED', new AbortController().signal, [])
  expect(evidence.err).toMatchObject({ origin: 'provider', detailState: 'absent', httpStatus: 400 })
  expect(JSON.stringify(evidence)).not.toMatch(/private prompt|private chat/)
})

it('preserves a string error raised by the OpenAI SSE decoder at HTTP 200', async () => {
  const runner = cherryAccountRunner('copilot', async () => ({ token: 'token-value', baseUrl: copilotBaseUrl }), async () =>
    new Response('data: {"error":"服务商拒绝了 token-value"}\n\n', { headers: { 'content-type': 'text/event-stream' } }))
  const result = await runner.run(copilotInput, { signal: new AbortController().signal, onText() {} }).catch(error => error)
  expect(serializableError(result)).toEqual({ code: 'ACCOUNT_REQUEST', action: '服务商拒绝了 [redacted]', source: 'provider' })
})

vi.mock('electron', () => ({ utilityProcess: { fork: vi.fn() } }))

it('retains the exited agent’s spooled fatal evidence if its log message never arrives and journal ingestion fails', async () => {
  const temp = temporaryStore(), directory = dirname(temp.path), paths = logPaths(directory)
  const { journal } = journalFixture(directory)
  const child = Object.assign(new EventEmitter(), { postMessage: vi.fn(), kill: vi.fn() })
  vi.mocked(utilityProcess.fork).mockReturnValueOnce(child as unknown as ReturnType<typeof utilityProcess.fork>)
  const host = startAgentHost(directory, { ...journal, installDirectory: directory, ingestChildRecord: async () => false })
  const spoolFatal = (procInst: string, detail: string) => {
    const fatal = captureFailure(new Error(detail), { origin: 'runtime' })
    expect(writePendingSync(directory, { proc: 'agent', pid: 777, bootId: journal.bootId, procInst,
      ts: new Date().toISOString(), monoMs: 1, srcSeq: 1, sub: 'process', event: 'process.uncaught_exception', lvl: 'FATAL', ...fatal })).toBe(true)
    return fatal
  }
  try {
    await journal.flush()
    const pending = host.run(copilotInput, { signal: new AbortController().signal, onText() {} })
    const fatal = spoolFatal(host.procInst, 'Agent runtime crashed')
    const unrelated = spoolFatal('other-agent', 'Another agent crashed')
    child.emit('exit', 1)
    await expect(pending).rejects.toMatchObject({ code: 'AGENT_UNAVAILABLE', failureId: fatal.failureId, err: fatal.err })
    expect(host.stackState).toBe('available')
    await journal.flush()
    expect(await readJournalRecords(paths.active)).toContainEqual(expect.objectContaining({ event: 'process.exit', failureId: fatal.failureId }))
    expect(await readdir(paths.pending)).toHaveLength(2)
    await journal.close()
    const next = journalFixture(directory).journal
    try {
      await next.flush()
      const rows = await readJournalRecords(paths.active)
      expect(rows.filter(row => row.event === 'process.uncaught_exception').map(row => row.failureId).sort())
        .toEqual([fatal.failureId, unrelated.failureId].sort())
      expect(await readdir(paths.pending)).toEqual([])
    } finally { await next.close() }
  } finally { await journal.close(); temp.cleanup() }
})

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
