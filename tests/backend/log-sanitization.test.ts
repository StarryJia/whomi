import { expect, test } from 'vitest'
import { validateLogInput, validateLogRecord, type DiagnosticError, type LogRecord } from '../../src/shared/logging-contract'
import { describeJsonParseError, parsePrivateJson, sanitizeDiagnosticError, sanitizeErrorCode, sanitizeLogData, sanitizeStack,
  sanitizeText, sanitizeToolValidationError, serializeBoundedJsonlLine } from '../../src/shared/log-sanitization'

const record: LogRecord = {
  v: 1, seq: 1, ts: '2026-11-29T00:00:00.000Z', monoMs: 21.5, bootId: 'boot-1', proc: 'agent', procInst: 'agent-1',
  pid: 35, srcSeq: 1, lvl: 'ERROR', sub: 'model', event: 'model.request_failed', opId: 'op-1',
}

test.each(['Model quota exceeded.\nTry after 5 minutes.', '模型暂不可用，请在 5 分钟后重试。', ' Limite dépassée.\n'])(
  'keeps the provider wording and whitespace in detail: %s', message => {
    const err = sanitizeDiagnosticError(new Error(message))
    expect(err.detail).toBe(message)
    expect(JSON.parse(serializeBoundedJsonlLine({ ...record, err })).err.detail).toBe(message)
  })

test('replaces exact live secrets, JSON escapes and URL encodings before stripping common credentials', () => {
  const secret = 'a "斜\\线" /?&+'
  const forms = [secret, JSON.stringify(secret).slice(1, -1), encodeURIComponent(secret), new URLSearchParams({ s: secret }).toString().slice(2)]
  expect(sanitizeText(forms.join('\n'), [secret])).toBe(Array(4).fill('[redacted]').join('\n'))
  const message = [
    'Authorization: Basic private_auth', 'Cookie: session=private_session; pref=private_cookie',
    '"x-api-key": "private_key"', 'Bearer private_bearer', 'sk-private-key', 'AIzaPrivateGoogleKey',
    'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOjF9.private_jwt',
    'https://private_user:private_pass@example.test/v1?key=private_query&safe=kept&token=private_token',
    '/v1?api_key=private_api&access_token=private_access&secret=private_secret', 'mail.private+tag@example.org',
  ].join('\n')
  const text = sanitizeText(message)
  expect(text).not.toMatch(/private|AIza|eyJhb|mail\./i)
  expect(text).toContain('https://[redacted]@example.test/v1?key=[redacted]&safe=kept&token=[redacted]')
})

test('scrubs Windows, macOS and Linux home paths from text and frames', () => {
  const message = 'open "C:\\Users\\Jane Doe\\chat log.txt", /Users/olivia/doc.txt or /home/luca/db'
  expect(sanitizeText(message)).toBe('open "[redacted]", [redacted] or [redacted]')
  expect(sanitizeText('cannot read C:\\Users\\Jane Doe\\Private Files\\chat db.json now')).toBe('cannot read [redacted] now')
  expect(sanitizeStack('Error: private\n    at run (/home/luca/private.ts:17:23)')).toEqual({
    stack: [{ fn: 'run', file: '[redacted]', line: 17, column: 23 }],
  })
})

test('redacts local and network paths in error details, log data and serialized rows', () => {
  for (const path of [
    String.raw`D:\会话备份\某联系人\记录.json`, 'E:/Private Data/chat.txt',
    String.raw`"D:\My Folder\secret.db"`, String.raw`\\server\share\private\chat.json`,
    String.raw`'\\team-server\Shared Files\chat history.db'`, '//fileserver/team/file.txt',
    String.raw`'D:\O'Connor\Chat Backup\record.json'`,
    String.raw`\\?\D:\Archive\session.db`, String.raw`D:\\Archive\\record.db`,
    'D:/Archive/My Private Chat Log.json', 'D:/Archive/Private Folder',
    '/Volumes/External Drive/chat log.json', '/mnt/archive/chat.db', '/tmp/chat.db', '/var/tmp/chat.db',
  ]) {
    const expected = path.startsWith('"') ? '"[redacted]"' : path.startsWith("'") ? "'[redacted]'" : '[redacted]'
    const err = new Error('Cannot read ' + path)
    const data = { location: path }
    expect(sanitizeDiagnosticError(err).detail).toBe('Cannot read ' + expected)
    expect(sanitizeLogData(data)).toEqual({ location: expected })
    const saved = JSON.parse(serializeBoundedJsonlLine({ ...record, err, data }))
    expect(saved).toMatchObject({ err: { detail: 'Cannot read ' + expected }, data: { location: expected } })
    expect(JSON.parse(serializeBoundedJsonlLine(saved))).toEqual(saved)
  }
})

test('preserves provider routes, status, codes and mapped frames beside local file evidence', () => {
  const description = 'HTTP 429 at 12:30:45 on /v1/responses or https://example.com/v1/chat, err:foo/bar'
  expect(sanitizeText(description)).toBe(description)
  expect(sanitizeText('D:/Private Data/secret.db: ' + description)).toBe('[redacted]: ' + description)
  expect(sanitizeText('Temporary file D:/Archive/chat.json. Retry in one hour.'))
    .toBe('Temporary file [redacted]. Retry in one hour.')
  expect(sanitizeText('Retry D:/Archive/chat.json at https://example.org/tmp/notice.'))
    .toBe('Retry [redacted] at https://example.org/tmp/notice.')
  const relative = 'electron/main/index.ts:187:98 src/tmp/index.ts:2:3 https://example.com/var/errors https://[::1]/tmp/a'
  expect(sanitizeText(relative)).toBe(relative)
  const mapped = { file: 'electron/main/index.ts', line: 187, column: 98, mapState: 'mapped' }
  const stack = [
    { file: String.raw`D:\Private Folder\out\main\index.cjs` }, mapped,
    { file: 'src/pages+/tmp/index.ts' }, { file: '//server/share/private.js' },
  ]
  expect(sanitizeStack(stack).stack).toEqual([{ file: 'out/main/index.cjs' }, mapped,
    { file: 'src/pages+/tmp/index.ts' }, { file: '[redacted]' }])
})

test('scrubs complete credential values inside nested URLs and folded headers', () => {
  const msg = 'GET https://outer.test/?next=https://inner.test/?%74oken=a?b)c&limit=2\n' +
    'Cookie: first=private\r\n second=private\n联系 用户@例子.公司'
  expect(sanitizeText(msg)).toBe('GET https://outer.test/?next=https://inner.test/?%74oken=[redacted]&limit=2\n' +
    'Cookie: [redacted]\n联系 [redacted]')
})

test('cuts Pi arguments and transport echo blocks at their delimiter', () => {
  for (const label of ['Received arguments', 'Request headers', 'Response headers', 'Request body', 'Response body', 'Headers', 'Body']) {
    const message = 'Invalid field: expected integer\n\n' + label + ':\n{"chat":"private conversation"}\n    at fake (/private.ts:3:4)'
    expect(sanitizeToolValidationError(message)).toBe('Invalid field: expected integer')
    expect(JSON.stringify(sanitizeDiagnosticError(new Error(message)))).not.toMatch(/private conversation|fake|private\.ts/)
  }
  expect(sanitizeText('validation failed. Request body: {"chat":"sensitive"}')).toBe('validation failed.')
  expect(sanitizeText('Authorization: Basic secret\nCheck the permission.')).toBe('Authorization: [redacted]\nCheck the permission.')
})

test.each([
  'Request body: unsupported parameter reasoning_effort',
  '请求校验失败。\nRequest body: 不支持 reasoning_effort 参数。',
  'Response headers: missing quota identifier',
  'Body: request is too large',
])('preserves a provider explanation introduced by a transport label: %s', message => {
  const err = { error: { message } }
  expect(sanitizeDiagnosticError(err).detail).toBe(message)
  expect(JSON.parse(serializeBoundedJsonlLine({ ...record, err })).err.detail).toBe(message)
})

test('strips structured inline objects, arrays, newline blocks, and inline Pi argument echoes', () => {
  const prefixes = ['Failed.\nRequest body: {"messages":["private"]}', 'Failed.\nHeaders: ["private"]',
    'Failed.\nResponse body:\nprivate', 'Failed.\nReceived arguments: private']
  for (const input of prefixes) expect(sanitizeDiagnosticError(input)).toEqual({ detail: 'Failed.', detailState: 'redacted' })
})

test('reads structured SDK provider errors before their wrapper and retains a concrete standalone message', () => {
  const error = { status: 400, code: 'API_ERROR', message: 'private response wrapper payload',
    error: { code: 'TOOLS_UNSUPPORTED', message: '当前模型不接受工具参数。', input: 'private prompt' } }
  const saved = JSON.parse(serializeBoundedJsonlLine({ ...record, err: error }))
  expect(saved.err).toEqual({ detail: error.error.message, code: error.code, providerCode: error.error.code, httpStatus: 400 })
  expect(sanitizeDiagnosticError({ error: {}, message: 'Malformed request' }).detail).toBe('Malformed request')
})

test('isolates malformed private JSON and never copies a quoted snippet from a SyntaxError', () => {
  const invalid = '{"message": private_conversation}'
  expect(parsePrivateJson('{"count":2}')).toEqual({ count: 2 })
  expect(() => parsePrivateJson(invalid)).toThrow(/^Invalid JSON$/)
  let error: unknown
  try { JSON.parse(invalid) } catch (cause) { error = cause }
  expect(describeJsonParseError(error)).toBe('Invalid JSON')
  expect(sanitizeDiagnosticError(error).detail).toBe('Invalid JSON')
  expect(JSON.stringify(sanitizeDiagnosticError({ name: 'SyntaxError', message: invalid }))).not.toContain('private_conversation')
})

test('preserves unknown provider, raw and decision codes as separate evidence and rejects unsafe identifiers', () => {
  const codes = { code: 'quota.plan:203', rawCode: 'new-vendor.9', providerCode: 'CAPACITY:S1', decisionCode: 'MODEL_REQUEST_FAILED' }
  expect(sanitizeDiagnosticError(codes)).toEqual(codes)
  expect(sanitizeErrorCode('q'.repeat(96))).toBe('q'.repeat(96))
  for (const code of ['', 'x'.repeat(97), 'bad code', 'bad\ncode', 'provider.liveSecret', 'sk-dummy', '错误']) {
    expect(sanitizeErrorCode(code, ['liveSecret'])).toBeUndefined()
  }
})

test('keeps unindexable codes in rawCode while scrubbing supplied credentials and normalizing controls', () => {
  const received = { code: 'upstream/502 bad_gw', providerCode: 'upstream.new_rule', decisionCode: 'MODEL_REQUEST_FAILED' }
  expect(sanitizeDiagnosticError(received)).toEqual({
    rawCode: 'upstream/502 bad_gw', providerCode: received.providerCode, decisionCode: received.decisionCode, codeState: 'raw',
  })
  for (const source of [{ providerCode: 'err code 42' }, { error: { code: 'err code 42' } }]) {
    expect(sanitizeDiagnosticError(source)).toEqual({ rawCode: 'err code 42', codeState: 'raw' })
  }
  const bounded = sanitizeDiagnosticError({ code: 'upstream/\u0000\t\u2028token=abcdef\n42', decisionCode: 'err code', stopReason: 'abcdef' }, ['abcdef'])
  expect(bounded).toEqual({ rawCode: 'upstream/ token=[redacted] 42', codeState: 'raw' })
  expect(sanitizeDiagnosticError(bounded, ['abcdef'])).toEqual(bounded)
  const secretId = sanitizeDiagnosticError({ providerCode: 'opaque-secret' }, ['opaque-secret'])
  expect(secretId).toEqual({ codeState: 'redacted' })
  expect(sanitizeDiagnosticError({ rawCode: '诊'.repeat(128) }).rawCode).toBe('诊'.repeat(128))
  expect(sanitizeDiagnosticError({ code: '诊'.repeat(127) + '😀' }).rawCode).toBe('诊'.repeat(127))
})

test('round-trips optional wire fields, bounded redacted messages and provenance', () => {
  const { seq: _seq, v: _v, ...child } = record
  const envelope = { ...child, callNo: 0, failureId: 'failure-1', msg: 'Rejected\u0000\u2028 opaque-secret\nRetry',
    err: { origin: 'provider', responseReceived: false, stopReason: 'tool_use', codeState: 'present', detailState: 'present',
      code: 'odd.upstream', detail: '模型不支持工具调用。' } } as const
  const line = serializeBoundedJsonlLine(envelope, ['opaque-secret'])
  const sanitized = JSON.parse(line)
  expect(sanitized).toEqual({ ...envelope, msg: 'Rejected  [redacted] Retry' })
  expect(validateLogInput(sanitized)).toBe(true)
  expect(serializeBoundedJsonlLine(sanitized, ['opaque-secret'])).toBe(line)
  const headers = serializeBoundedJsonlLine({ ...child, msg: 'Bearer\u2028unlisted_token',
    err: { rawCode: 'ref "x-api-key":"private", code 509', msg: 'unused' } })
  expect(headers).not.toMatch(/unlisted_token|private|unused/)
  expect(JSON.parse(headers).err.rawCode).toBe('ref "x-api-key":"[redacted]", code 509')
  expect(serializeBoundedJsonlLine(JSON.parse(headers))).toBe(headers)
  const many = '诊'.repeat(1024)
  expect(JSON.parse(serializeBoundedJsonlLine({ ...child, msg: many })).msg).toBe(many)
  expect(JSON.parse(serializeBoundedJsonlLine({ ...child, msg: '诊'.repeat(1023) + '😀' })).msg).toBe('诊'.repeat(1023))
  for (const origin of ['provider', 'tool', 'whomi', 'system', 'runtime']) {
    for (const responseReceived of [true, false, 'unknown']) {
      expect(sanitizeDiagnosticError({ origin, responseReceived })).toEqual({ origin, responseReceived })
    }
  }
  for (const state of ['present', 'absent', 'redacted', 'truncated']) {
    const err = { detailState: state }
    expect(sanitizeDiagnosticError(err)).toEqual(err)
    expect(validateLogInput({ ...child, err })).toBe(true)
  }
  for (const state of ['present', 'absent', 'redacted', 'raw']) {
    const err = { codeState: state }
    expect(sanitizeDiagnosticError(err)).toEqual(err)
    expect(validateLogInput({ ...child, err })).toBe(true)
  }
  for (const err of [{ origin: 'outside' }, { responseReceived: 'yes' }, { detailState: 'original_not_exported' },
    { codeState: 'unknown' }, { stopReason: 'not an identifier' }, { decisionCode: 'not an identifier' }]) {
    expect(sanitizeDiagnosticError(err)).toEqual({})
    expect(validateLogInput({ ...child, err })).toBe(false)
  }
})

test('preserves a terminal outcome when the diagnostics entry limit or JSON line budget is exhausted', () => {
  for (const facts of [
    Object.fromEntries(Array.from({ length: 256 }, (_, i) => ['fact' + i, i])),
    Object.fromEntries(Array.from({ length: 20 }, (_, i) => ['reason' + i, '诊'.repeat(400)])),
  ]) {
    const line = serializeBoundedJsonlLine({ ...record, event: 'op.end', data: { ...facts, outcome: 'failed' } }, ['failed'])
    const parsed = JSON.parse(line)
    expect(parsed.data.outcome).toBe('failed')
    expect(parsed.data.truncated).toMatch(/^\[truncated/)
    expect(Buffer.byteLength(line)).toBeLessThanOrEqual(16 * 1024)
    expect(validateLogRecord(parsed)).toBe(true)
  }
})

test('redacts before counting detail bytes and truncates at a whole code point within both ceilings', () => {
  const secret = 'long-live-secret-should-not-be-split'
  // A prefix of this secret would fit in the final line without redaction.
  const text = 'x'.repeat(4056) + secret + '𐐷'.repeat(30)
  const detail = sanitizeDiagnosticError({ message: text }, [secret]).detail!
  const expectedBytes = Buffer.byteLength(text.replace(secret, '[redacted]'))
  expect(detail).toMatch(new RegExp('\\[truncated: original ' + expectedBytes + ' bytes\\]$'))
  expect(detail).not.toContain('long-live')
  for (const source of [detail, ...['𐐷', '名', 'a'].map(char => sanitizeDiagnosticError({ message: char.repeat(5000) }).detail!)]) {
    expect(Buffer.byteLength(source)).toBeLessThanOrEqual(4096)
    expect(source.length).toBeLessThanOrEqual(4096)
    expect(Buffer.from(source).toString()).toBe(source)
  }
  expect(sanitizeDiagnosticError('a'.repeat(4096)).detail).toHaveLength(4096)
})

test('retains eight frames, reports omissions, bounds nested causes, and handles circular errors', () => {
  const stack = 'Error: injected text\n' + Array.from({ length: 11 }, (_, n) => '    at read (src/foo.ts:' + n + ':8)').join('\n')
  const cause = new Error('outer', { cause: new Error('middle', { cause: new Error('inner', { cause: new Error('private') }) }) })
  cause.stack = stack
  const err = sanitizeDiagnosticError(cause)
  expect(err.stack).toHaveLength(8)
  expect(err.stack?.at(-1)).toEqual({ fn: 'read', file: 'src/foo.ts', line: 7, column: 8 })
  expect(err.omittedFrames).toBe(3)
  expect(err.cause?.cause?.detail).toBe('inner')
  expect(err.cause?.cause?.cause).toBeUndefined()
  cause.cause = cause
  expect(sanitizeDiagnosticError(cause).cause).toBeUndefined()
})

test('accepts structured diagnostic facts while omitting known private payloads, credentials and secret field names', () => {
  const data = { count: 2, phase: 'parsing', nested: [{ access_token: 'private', 'x-api-key': 'private', note: 'ask foo@example.test' }],
    chatText: 'private', response_body: 'private', toolArguments: { private: true }, liveSecretMetric: 1 }
  expect(sanitizeLogData(data, ['liveSecret'])).toEqual({ count: 2, phase: 'parsing', nested: [{ note: 'ask [redacted]' }] })
})

test('outputs one complete UTF-8 JSON line and preserves a small error when oversized data must be trimmed', () => {
  const data = Object.fromEntries(Array.from({ length: 40 }, (_, n) => ['field' + n, '名'.repeat(200)]))
  const opts = { ...record, data, err: { detail: 'bad\r\nstate: api@example.test' } }
  const line = serializeBoundedJsonlLine(opts)
  expect(line.split('\n')).toHaveLength(2)
  expect(line.endsWith('\n')).toBe(true)
  expect(Buffer.byteLength(line)).toBeLessThanOrEqual(16 * 1024)
  expect(JSON.parse(line)).toMatchObject({ ...record, data: { truncated: expect.stringContaining('[truncated: original ') },
    err: { detail: 'bad\r\nstate: [redacted]' } })
  expect(opts.data).toEqual(data)
})

test('redacts runtime tokens in routing identifiers without emitting an invalid record', () => {
  const line = serializeBoundedJsonlLine({ ...record, opId: 'liveSecret-op', data: { cause: 'liveSecret' } }, ['liveSecret'])
  expect(line).not.toContain('liveSecret')
  expect(validateLogRecord(JSON.parse(line))).toBe(true)
})

test('progressively bounds oversized stacks and escaped details across the entire cause chain', () => {
  const frame = { fn: 'f'.repeat(200), file: 'p'.repeat(500), line: 200, column: 50 }
  const long: DiagnosticError = { stack: Array(8).fill(frame), omittedFrames: 7, detail: '\u0001'.repeat(6000) }
  const line = serializeBoundedJsonlLine({ ...record, err: { ...long, cause: { ...long, cause: { ...long } } } })
  expect(Buffer.byteLength(line)).toBeLessThanOrEqual(16 * 1024)
  const parsed = JSON.parse(line)
  expect(validateLogRecord(parsed)).toBe(true)
  expect(parsed.err.omittedFrames).toBe(15)
  expect(parsed.err.detailState).toBe('truncated')
  expect(sanitizeDiagnosticError(parsed.err)).toEqual(parsed.err)
  expect(parsed.err.detail).toMatch(/\[truncated: original 6000 bytes\]$/)
  expect(parsed.err.cause.cause.detail).toMatch(/\[truncated: original 6000 bytes\]$/)
  const receiptId = 'b'.repeat(64)
  const receipt = serializeBoundedJsonlLine({ ...record, sub: 'import', event: 'import.failure', data: { receiptId }, err: { ...long, cause: long } })
  expect(JSON.parse(receipt).data).toMatchObject({ receiptId, truncated: expect.any(String) })
})

test('checks child envelopes before assigning a journal sequence number', () => {
  const { seq, v, ...child } = record
  expect(validateLogInput(child)).toBe(true)
  expect(validateLogInput({ ...child, opId: undefined, err: undefined })).toBe(true)
  expect(validateLogInput({ ...child, data: { key: undefined } })).toBe(false)
  for (const change of [{ seq }, { v }, { lvl: 'VERBOSE' }, { proc: 'external' }, { sub: '日志' }, { srcSeq: -1 },
    { event: 'model\nbad' }, { data: { large: 'x'.repeat(65536) } }, { err: { rawCode: 'bad\ncode' } },
    { err: { rawCode: 'x'.repeat(129) } }, { err: { rawCode: 'raw\u007fcode' } }, { err: { providerCode: 'unindexed code' } },
    { msg: 'tab\tmsg' }, { msg: 'x'.repeat(1025) }, { msg: 'separator\u2029msg' }, { callNo: -1 }, { failureId: 'not/an/id' },
    { opId: '../escape' }, { taskId: {} }, { extra: true }]) {
    expect(validateLogInput({ ...child, ...change })).toBe(false)
  }
  const cycle: Record<string, unknown> = {}
  cycle.self = cycle
  expect(validateLogInput({ ...child, data: cycle })).toBe(false)
})
