import type { DiagnosticError, DiagnosticStackFrame, LogData, LogInputRecord, LogRecord, LogValue } from './logging-contract'
import { isCodeState, isDetailState, isDiagnosticIdentifier, isDiagnosticOrigin, isLogOutcome } from './logging-contract'

const redacted = '[redacted]'
const encoder = new TextEncoder()
const detailLimit = 4096
const lineLimit = 16 * 1024
const stackLimit = 8
const byteLength = (value: string) => encoder.encode(value).length
const marker = (bytes: number) => '[truncated: original ' + bytes + ' bytes]'
const privateField = /^(?:authorization|proxyAuthorization|cookie|setCookie|headers?|requestHeaders|responseHeaders|body|requestBody|responseBody|apiKey|xApiKey|accessToken|refreshToken|token|password|secret|credentials|messages?|chatText|content|prompt|arguments|receivedArguments|toolArguments|toolResult|rawJson|payload|text)$/i

function secretForms(secrets: readonly string[]) {
  const forms = new Set<string>()
  for (const secret of secrets) {
    if (!secret) continue
    forms.add(secret)
    forms.add(JSON.stringify(secret).slice(1, -1))
    try {
      const encoded = encodeURIComponent(secret)
      const formEncoded = new URLSearchParams([['s', secret]]).toString().slice(2)
      for (const form of [encoded, formEncoded]) {
        forms.add(form)
        forms.add(form.replace(/%[0-9A-F]{2}/g, escape => escape.toLowerCase()))
      }
    } catch { /* A lone surrogate has no percent-encoded form. */ }
  }
  return [...forms].sort((a, b) => b.length - a.length)
}

export function stripEchoBlocks(text: string) {
  // These delimiters introduce a verbatim payload. Nothing after one is diagnostic evidence.
  const echo = /\bReceived[ \t]+arguments[ \t]*:|(?:(?:^|[\r\n;])[ \t]*(?:(?:request|response|http)[ \t]+)?|\b(?:request|response)[ \t]+)(?:headers?|body)[ \t]*:[ \t]*(?=[{\[\r\n])/i.exec(text)
  return echo ? text.slice(0, echo.index).trimEnd() : text
}

function redactQueryValues(text: string) {
  const parameter = /[?&]([^?&#=\s"'<>]+)=/g
  const value = /[^&#\s"'<>]*/y
  let result = '', copied = 0
  for (let match = parameter.exec(text); match; match = parameter.exec(text)) {
    let key: string
    try { key = decodeURIComponent(match[1]) } catch { continue }
    if (!/^(?:key|token|api_key|access_token|secret)$/i.test(key)) continue
    value.lastIndex = parameter.lastIndex
    value.exec(text)
    result += text.slice(copied, parameter.lastIndex) + redacted
    copied = parameter.lastIndex = value.lastIndex
  }
  return result + text.slice(copied)
}

// A new absolute path or URL after whitespace starts a separate diagnostic fact.
const pathWord = /(?![a-z][\w+.-]*:[\\/])[^\s\\/:"<>|][^\s:"<>|]*/.source
const unquotedPath = new RegExp('^' + pathWord + '(?:[ \\t]+' + pathWord + ')*', 'i')

function redactFilePaths(text: string) {
  // Bare POSIX routes can be provider endpoints. Match common local roots only at a path boundary.
  const root = /(?<![\w.@+~%\]\\/-])(?:file:\/\/\/?(?:[a-z]:[\\/]+)?|(?:\\\\\?\\)?[a-z]:[\\/]+|(?:\\{2,}|(?<!:)\/\/)(?=[^\s\\/:"'<>|]+[\\/])|\/(?:home|users|root|volumes|mnt|tmp|var)(?=\/|[\s"',);]|$)\/?)/gi
  let result = '', copied = 0
  for (let match = root.exec(text); match; match = root.exec(text)) {
    const quote = text[match.index - 1]
    const quoted = quote === '"' || quote === "'"
    const tail = quote === '"' ? /^[^"\r\n]*/ : quote === "'" ? /^(?:[^'\r\n]|'(?=[\p{L}\p{N}\\/_-]))*/u : unquotedPath
    const rest = tail.exec(text.slice(root.lastIndex))?.[0] ?? ''
    let end = root.lastIndex + rest.length
    if (!quoted) {
      // Spaces can belong to the final filename. Keep trailing prose after a recognizable extension.
      const leaf = rest.slice(Math.max(rest.lastIndexOf('/'), rest.lastIndexOf('\\')) + 1)
      const filename = /^.*\.[\p{L}\p{N}]{1,16}(?=[.,;!?)]*(?:[ \t]|$)|[。！？，；])/u.exec(leaf)
      if (filename) end -= leaf.length - filename[0].length
    }
    result += text.slice(copied, match.index) + redacted
    copied = root.lastIndex = end
  }
  return result + text.slice(copied)
}

function redact(text: string, forms: readonly string[]) {
  let clean = stripEchoBlocks(text)
  for (const form of forms) clean = clean.replaceAll(form, redacted)
  clean = redactQueryValues(clean)
    .replace(/(\b(?:authorization|proxy-authorization|(?:set-)?cookie|x-api-key)["']?[ \t]*[:=][ \t]*)(?:"(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*'|[^\r\n]*)(?:\r?\n[ \t]+[^\r\n]*)*/gi,
      (match, field: string) => {
        const quote = match[field.length]
        // Keep quoted header boundaries intact on replay and on a second redaction pass.
        return field + (quote === '"' || quote === "'" ? quote + redacted + quote : redacted)
      })
    .replace(/(:\/\/)[^\s/?#"'<>]+@/g, '$1' + redacted + '@')
    .replace(/\bBearer[ \t]+[A-Za-z0-9_~+./=-]+/gi, 'Bearer ' + redacted)
    .replace(/\b(?:sk-[A-Za-z0-9_-]+|AIza[A-Za-z0-9_-]+|eyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*)/g, redacted)
    .replace(/(?<![\p{L}\p{M}\p{N}_.%+-])[\p{L}\p{M}\p{N}_.%+-]+@[\p{L}\p{M}\p{N}_-]+(?:\.[\p{L}\p{M}\p{N}_-]+)+/gu, redacted)
  return redactFilePaths(clean)
}

export function sanitizeText(text: string, secrets: readonly string[] = []): string {
  return redact(text, secretForms(secrets))
}

export function sanitizeToolValidationError(message: string, secrets: readonly string[] = []): string {
  return sanitizeText(message, secrets)
}

export function describeJsonParseError(_error?: unknown): string {
  // Engine messages can quote bytes from the private document.
  return 'Invalid JSON'
}

export function parsePrivateJson(source: string): unknown {
  try { return JSON.parse(source) as unknown }
  catch (error) { throw new SyntaxError(describeJsonParseError(error)) }
}

function bounded(text: string, max = detailLimit, previousMarker?: string) {
  const bytes = byteLength(text)
  if (bytes <= max && text.length <= max) return text
  const suffix = previousMarker ?? marker(bytes)
  let units = 0, usedBytes = 0
  for (const point of text) {
    const count = point.length === 2 ? 4 : point.charCodeAt(0) < 0x80 ? 1 : point.charCodeAt(0) < 0x800 ? 2 : 3
    if (usedBytes + count + suffix.length > max || units + point.length + suffix.length > max) break
    units += point.length
    usedBytes += count
  }
  return text.slice(0, units) + suffix
}

function cleanCode(value: unknown, forms: readonly string[]) {
  if (isDiagnosticIdentifier(value) && redact(value, forms) === value) return value
}

function singleLine(text: string, maxUnits: number, forms: readonly string[]) {
  const scrubbed = redact(text, forms)
  const joined = scrubbed.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/gu, ' ')
  // Joining lines can form a credential such as "Bearer <token>".
  const clean = joined === scrubbed ? joined : redact(joined, forms)
  if (clean.length <= maxUnits) return clean
  const last = clean.charCodeAt(maxUnits - 1)
  return clean.slice(0, last >= 0xd800 && last <= 0xdbff ? maxUnits - 1 : maxUnits)
}

export function sanitizeErrorCode(value: unknown, secrets: readonly string[] = []): string | undefined {
  return cleanCode(value, secretForms(secrets))
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function count(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return value
}

function frameFromLine(line: string): DiagnosticStackFrame | undefined {
  const call = /^\s*at\s+(.+)$/.exec(line)
  if (!call) return
  const named = /^(.+?) \((.+)\)$/.exec(call[1])
  const location = (named?.[2] ?? call[1]).replace(/^async (?=file:\/\/|[a-z]:[\\/]|\/)/i, '')
  const position = /^(.+):(\d+):(\d+)$/.exec(location)
  if (position) return { fn: named?.[1], file: position[1], line: Number(position[2]), column: Number(position[3]) }
}

// Keep the bundle identity before home-directory redaction removes the full location.
export function bundleStackPath(file: string): string | undefined {
  let path = file.replaceAll('\\', '/')
  if (path.startsWith('file:///')) path = path.slice('file://'.length)
  else if ((/^[a-z][\w+.-]*:/i.test(path) && !/^[a-z]:\//i.test(path)) || path.startsWith('//')) return
  if (/(?:^|\/)\.\.?(?:\/|$)/.test(path)) return
  const bundle = /(?:^|\/)(out\/(?:main|preload|renderer)\/(?:[a-z\d_-][\w.-]*\/)*[a-z\d_-][\w.-]*\.(?:cjs|mjs|js))$/i.exec(path)?.[1]
  if (bundle && bundle.length <= 512) return bundle
}

export function safeStackPath(file: string): string {
  const bundle = bundleStackPath(file)
  if (bundle) return bundle
  if (/^node:[\w./-]+$/.test(file)) return file
  return /^(?:[\\/]|[a-z][\w+.-]*:)|(?:^|[\\/])\.\.(?:[\\/]|$)/i.test(file) ? redacted : file
}

function cleanStack(raw: unknown, forms: readonly string[]): Pick<DiagnosticError, 'stack' | 'omittedFrames'> {
  const frames: DiagnosticStackFrame[] = []
  let omitted = 0
  const candidates: unknown[] = typeof raw === 'string' ? stripEchoBlocks(raw).split('\n').map(frameFromLine) : Array.isArray(raw) ? raw : []
  for (const candidate of candidates) {
    if (!isObject(candidate) || typeof candidate.file !== 'string' && typeof candidate.fn !== 'string') continue
    if (frames.length === stackLimit) { omitted++; continue }
    const frame: DiagnosticStackFrame = {}
    if (typeof candidate.file === 'string') frame.file = bounded(redact(safeStackPath(candidate.file), forms), 512)
    if (typeof candidate.fn === 'string') frame.fn = bounded(redact(candidate.fn, forms), 256)
    if (count(candidate.line) !== undefined) frame.line = Number(candidate.line)
    if (count(candidate.column) !== undefined) frame.column = Number(candidate.column)
    if (candidate.mapState === 'mapped' || candidate.mapState === 'unavailable') frame.mapState = candidate.mapState
    frames.push(frame)
  }
  return { ...(frames.length && { stack: frames }), ...(omitted && { omittedFrames: omitted }) }
}

export function sanitizeStack(stack: unknown, secrets: readonly string[] = []) {
  return cleanStack(stack, secretForms(secrets))
}

export function stackWithoutMessage(error: Record<string, unknown>) {
  const stack = error.stack
  if (typeof stack === 'string' && typeof error.message === 'string') {
    // Multiline exception messages can contain fake "at ..." lines.
    const prefix = (typeof error.name === 'string' ? error.name : 'Error') + ': ' + error.message
    if (stack.startsWith(prefix)) return stack.slice(prefix.length)
  }
  return stack
}

function cleanError(error: unknown, forms: readonly string[], depth = 0, seen = new Set<object>()): DiagnosticError {
  if (typeof error === 'string') error = { message: error }
  if (!isObject(error) || seen.has(error)) return {}
  seen.add(error)
  const result: DiagnosticError = {}
  if (isDiagnosticOrigin(error.origin)) result.origin = error.origin
  if (error.databaseVersionDirection === 'older' || error.databaseVersionDirection === 'newer') result.databaseVersionDirection = error.databaseVersionDirection
  if (isDetailState(error.detailState)) result.detailState = error.detailState
  if (isCodeState(error.codeState)) result.codeState = error.codeState
  if (typeof error.responseReceived === 'boolean' || error.responseReceived === 'unknown') result.responseReceived = error.responseReceived
  for (const key of ['name', 'code', 'providerCode', 'decisionCode', 'stopReason'] as const) {
    const id = cleanCode(error[key], forms)
    if (id) result[key] = id
  }
  const syntaxError = error instanceof SyntaxError || error.name === 'SyntaxError'
  // Some SDKs serialize the entire response into the wrapper's message.
  const providerError = isObject(error.error) ? error.error : undefined
  const outerMessage = typeof error.detail === 'string' ? error.detail : error.message
  const message = typeof providerError?.message === 'string' ? providerError.message : outerMessage
  const providerCode = cleanCode(providerError?.code, forms)
  if (providerCode && !result.providerCode) result.providerCode = providerCode
  const codes = [error.code, error.providerCode, providerError?.code]
  const unindexed = codes.find((value): value is string => typeof value === 'string' && value.length > 0 && !isDiagnosticIdentifier(value))
  const rawCode = typeof error.rawCode === 'string' && error.rawCode.length ? error.rawCode : unindexed
  if (rawCode) {
    result.rawCode = singleLine(rawCode, 128, forms)
    if (unindexed !== undefined) result.codeState = 'raw'
    if (!result.rawCode.trim() || result.rawCode === redacted) result.codeState = 'redacted'
  } else if (codes.some(code => isDiagnosticIdentifier(code) && cleanCode(code, forms) === undefined)) {
    result.codeState = 'redacted'
  }
  if (syntaxError) {
    result.detail = describeJsonParseError()
    result.detailState = 'redacted'
  } else if (typeof message === 'string') {
    const clean = redact(message, forms)
    result.detail = bounded(clean)
    if (result.detail !== clean) result.detailState = 'truncated'
    else if (clean !== message && result.detailState !== 'truncated') result.detailState = 'redacted'
  }
  const status = count(error.httpStatus ?? error.status)
  if (status !== undefined && status >= 100 && status <= 599) result.httpStatus = status

  Object.assign(result, cleanStack(stackWithoutMessage(error), forms))
  if (count(error.omittedFrames)) result.omittedFrames = Math.min(Number.MAX_SAFE_INTEGER, (result.omittedFrames ?? 0) + Number(error.omittedFrames))
  if (depth < 2 && error.cause != null && !seen.has(error.cause as object)) {
    result.cause = cleanError(error.cause, forms, depth + 1, seen)
  }
  return result
}

export function sanitizeDiagnosticError(error: unknown, secrets: readonly string[] = []): DiagnosticError {
  return cleanError(error, secretForms(secrets))
}

function cleanData(input: unknown, forms: readonly string[]): LogData {
  const ancestors = new Set<object>()
  let entries = 0
  function visit(value: unknown, depth: number): LogValue {
    if (value === null || typeof value === 'boolean') return value
    if (typeof value === 'string') return bounded(redact(value, forms))
    if (typeof value === 'number') return Number.isFinite(value) ? value : null
    if (!value || typeof value !== 'object') return null
    if (depth >= 6 || ancestors.has(value)) return '[truncated]'
    ancestors.add(value)
    let result: LogValue
    if (Array.isArray(value)) {
      const list: LogValue[] = []
      for (const item of value) {
        if (++entries > 256) { list.push('[truncated]'); break }
        list.push(visit(item, depth + 1))
      }
      result = list
    } else {
      const fields: LogData = Object.create(null)
      for (const key of Object.keys(value)) {
        if (++entries > 256) { fields.truncated = '[truncated]'; break }
        if (!/^[A-Za-z][A-Za-z0-9_.-]{0,95}$/.test(key) || privateField.test(key.replace(/[._-]/g, '')) || redact(key, forms) !== key) continue
        const property = Object.getOwnPropertyDescriptor(value, key)
        if (property && 'value' in property) fields[key] = visit(property.value, depth + 1)
      }
      result = fields
    }
    ancestors.delete(value)
    return result
  }
  return isObject(input) ? visit(input, 0) as LogData : {}
}

export function sanitizeLogData(input: unknown, secrets: readonly string[] = []): LogData {
  return cleanData(input, secretForms(secrets))
}

type SerializableRecord = (Omit<LogRecord, 'err'> | Omit<LogInputRecord, 'err'>) & { err?: unknown }

export function serializeBoundedJsonlLine(record: SerializableRecord, secrets: readonly string[] = []): string {
  const forms = secretForms(secrets)
  const fields: Record<string, unknown> = { ts: record.ts, lvl: record.lvl, proc: record.proc, sub: record.sub }
  for (const key of ['event', 'bootId', 'procInst', 'opId', 'prevOpId', 'taskId', 'failureId'] as const) {
    const id = record[key]
    if (id !== undefined) fields[key] = id.length <= 96 && redact(id, forms) === id ? id : 'redacted'
  }
  if (record.causedBy !== undefined) fields.causedBy = bounded(redact(record.causedBy, forms), 128)
  if (record.msg !== undefined) fields.msg = singleLine(record.msg, 1024, forms)
  for (const key of ['monoMs', 'pid', 'srcSeq', 'reqNo', 'callNo', 'attempt'] as const) {
    if (typeof record[key] === 'number') fields[key] = record[key]
  }
  if ('seq' in record) {
    fields.seq = record.seq
    fields.v = record.v
    if (record.appVersion) fields.appVersion = bounded(redact(record.appVersion, forms), 128)
    if (record.buildId) fields.buildId = bounded(redact(record.buildId, forms), 128)
  }
  // Manifest outcomes and durable SQLite receipt identities must survive data truncation.
  const outcome = record.event === 'op.end' && record.data ? Object.getOwnPropertyDescriptor(record.data, 'outcome')?.value : undefined
  const essential: LogData = isLogOutcome(outcome) ? { outcome } : {}
  if (record.data) {
    const clean = cleanData(record.data, forms)
    if (record.sub === 'import' && record.event === 'import.failure' && typeof clean.receiptId === 'string' && /^[a-f0-9]{64}$/.test(clean.receiptId)) {
      essential.receiptId = clean.receiptId
    }
    fields.data = { ...clean, ...essential }
  }
  const err = record.err == null ? undefined : cleanError(record.err, forms)
  if (err) fields.err = err
  const line = () => JSON.stringify(fields) + '\n'
  let output = line()
  if (byteLength(output) <= lineLimit) return output
  if (fields.data) {
    fields.data = { ...essential, truncated: marker(byteLength(JSON.stringify(fields.data))) }
    output = line()
    if (byteLength(output) <= lineLimit) return output
  }
  for (let cause = err; cause; cause = cause.cause) {
    if (cause.stack) {
      cause.omittedFrames = (cause.omittedFrames ?? 0) + cause.stack.length
      delete cause.stack
    }
  }
  output = line()
  if (byteLength(output) <= lineLimit) return output
  for (let cause = err; cause; cause = cause.cause) {
    if (cause.detail) {
      // Keep the original byte count when JSON escaping forces a second reduction.
      const suffix = /\[truncated: original \d{1,16} bytes\]$/.exec(cause.detail)?.[0]
      const shortened = bounded(cause.detail, 256, suffix)
      if (shortened !== cause.detail) cause.detailState = 'truncated'
      cause.detail = shortened
    }
  }
  output = line()
  if (byteLength(output) > lineLimit) throw new Error('Invalid log envelope')
  return output
}
