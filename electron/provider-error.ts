import { parsePrivateJson, stripEchoBlocks } from '../src/shared/log-sanitization'

type ProviderErrorFields = { message?: string; providerCode?: string; rawCode?: string; echoedSecrets: string[]; rejectedMessage?: boolean }
type ErrorKind = 'model' | 'auth'

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

const serialized = /^\s*[\[{]/
const html = /<!--|<!doctype\s+html\b|<\/?[a-z][\w:-]*(?:\s[^<>]*)?\/?>/i
const httpLine = /^[ \t]*(?:HTTP\/\d|(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS|CONNECT|TRACE)\s+\S+\s+HTTP\/)/im
const header = /^[ \t]*(?:Host|Accept(?:-[\w-]+)?|User-Agent|Authorization|Proxy-Authorization|WWW-Authenticate|Cookie|Set-Cookie|Api-Key|Date|Server|Via|Cache-Control|Connection|Vary|ETag|Location|Transfer-Encoding|Keep-Alive|Expires|Pragma|Age|Retry-After|(?:Content|X|CF)-[\w-]+|data|event):/im
const payloadField = /^[ \t]*(?:messages|input|contents|prompt|access_token|refresh_token|client_secret)\s*[:=]/im
const jsonScalar = /^(?:"(?:\\.|[^"\\])*"|true|false|null|-?\d+(?:\.\d+)?(?:e[+-]?\d+)?)$/i
const payloadKeys = ['role', 'content', 'contents', 'choices', 'candidates', 'messages', 'input', 'prompt', 'output', 'delta', 'parts', 'text', 'tool_calls']
const modelOutput = /^(?:message|input_text|output_text|function_call(?:_output)?|tool_use|tool_result|response\.output[_\.].*)$/
const enumLabel = /(?:\b(?:allowed|supported|accepted|permitted|valid|possible)\s+(?:values?|options?|choices?)(?:\s+(?:are|include))?|\b(?:one of|any of|enum)|(?:可选值|允许的值|支持的值)(?:为|包括)?)\s*[:：=]?\s*$/iu
// Skip leading scalar values so a mixed list such as [1, "private text"] also needs an enum label.
const inlineArray = /\[\s*(?:(?:[-+\d.eE]+|true|false|null)\s*,\s*)*(?=["[{])/gu

function embedsPayload(prose: string) {
  if (/\{\s*(?:"|\})|\[\s*[\[{]/u.test(prose)) return true
  for (const { index } of prose.matchAll(inlineArray)) {
    if (!enumLabel.test(prose.slice(Math.max(0, index - 80), index))) return true
    const sample = prose.slice(index, index + 512)
    const end = sample.indexOf(']')
    if (end < 0) return true
    try {
      const values = parsePrivateJson(sample.slice(0, end + 1))
      if (!Array.isArray(values) || values.some(value => typeof value === 'string'
        ? !/^[\p{L}\p{M}\p{N}_.:+-]{0,64}$/u.test(value) : value !== null && typeof value === 'object')) return true
    } catch { return true }
  }
  return false
}

function safeExplanation(text: string) {
  const prose = stripEchoBlocks(text).trim()
  return prose.length > 0 && !html.test(prose) && !httpLine.test(prose) && !header.test(prose)
    && !payloadField.test(prose) && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/u.test(prose)
    && !embedsPayload(prose)
}

function codeText(value: unknown): string | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  if (typeof value === 'string' && !serialized.test(value) && safeExplanation(value)) return value
}

// Stream arrays can mix error envelopes with chat messages or model output.
export function extractProviderError(value: unknown, kind: ErrorKind = 'model', depth = 0): ProviderErrorFields {
  const result: ProviderErrorFields = { echoedSecrets: [] }
  if (Array.isArray(value)) {
    for (const item of value.slice(0, 8)) {
      const entry = record(item)
      const marked = ['error', 'code', 'providerCode', 'rawCode'].some(key => key in entry)
        || entry.type === 'error' || (kind === 'auth' && 'error_description' in entry)
      if (!marked) {
        if (typeof item === 'string' || Array.isArray(item) || 'message' in entry || payloadKeys.some(key => key in entry)) result.rejectedMessage = true
        continue
      }
      const error = extractProviderError(entry, kind, depth)
      if (error.message || error.providerCode || error.rawCode) return error
      if (error.rejectedMessage) result.rejectedMessage = true
    }
    if (value.length > 8) result.rejectedMessage = true
    return result
  }
  const outer = record(value)
  const nested = record(outer.error ?? outer)
  // An explicit error can carry an input echo beside its own message. Bare request and output records are ambiguous.
  const hasEnvelope = nested === outer.error
  if (typeof nested.type === 'string' && modelOutput.test(nested.type)
    || payloadKeys.some(key => key in nested && !(hasEnvelope && (key === 'input' || key === 'prompt')))) return { ...result, rejectedMessage: true }
  const stringError = typeof outer.error === 'string' ? outer.error : undefined
  const authCode = kind === 'auth' ? stringError : undefined
  const code = [nested.providerCode, nested.code, record(nested.details).error_code, outer.providerCode, outer.code, authCode]
  if (hasEnvelope || typeof nested.status === 'string') code.push(nested.status)
  if (outer.error || nested.message || nested.type === 'error') code.push(nested.type)
  result.providerCode = code.map(codeText).find(Boolean)
  result.rawCode = [nested.rawCode, outer.rawCode].map(codeText).find(Boolean)

  for (const source of new Set([outer, nested])) {
    for (const key of ['access_token', 'refresh_token', 'id_token', 'device_code', 'user_code', 'token']) {
      const secret = source[key]
      if (typeof secret === 'string' && secret) result.echoedSecrets.push(secret)
    }
  }
  if (Array.isArray(nested.details)) for (const item of nested.details.slice(0, 32)) {
    const info = record(item)
    if (info['@type'] !== 'type.googleapis.com/google.rpc.ErrorInfo') continue
    const key = record(info.metadata).apiKey
    if (typeof key === 'string' && key) result.echoedSecrets.push(key)
  }
  const message = kind === 'auth'
    ? record(outer.error).message ?? outer.error_description ?? outer.message ?? (stringError && serialized.test(stringError) ? stringError : undefined)
    : stringError ?? nested.message
  if (typeof message !== 'string') return result
  if (serialized.test(message)) {
    if (depth < 2 && message.length <= 128 * 1024) try {
      const inner = extractProviderError(parsePrivateJson(message), kind, depth + 1)
      result.message = inner.message
      result.providerCode = inner.providerCode ?? result.providerCode
      result.rawCode = inner.rawCode ?? result.rawCode
      result.echoedSecrets.push(...inner.echoedSecrets)
    } catch { /* Malformed or opaque messages provide no explanation. */ }
  } else if (safeExplanation(message) && !jsonScalar.test(message.trim())) result.message = message
  // Some adapters flatten a rejected structured message into an ordinary-looking exception.
  result.rejectedMessage = !result.message && Boolean(message.trim())
  return result
}

// null rules out SDK echoes of rejected bytes. An empty response can still have independent SDK evidence.
export async function readProviderErrorBody(response: Response, maxBytes: number): Promise<unknown> {
  const mediaType = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase()
  const plain = !mediaType || mediaType === 'text/plain'
  const reader = response.body?.getReader()
  if (!reader) return
  let timedOut = false
  const deadline = setTimeout(() => { timedOut = true; void reader.cancel().catch(() => {}) }, 500)
  try {
    if (!plain && mediaType !== 'text/json' && !/^application\/(?:json|[\w.+-]+\+json)$/.test(mediaType)) return null
    const chunks: Uint8Array[] = []
    let size = 0
    while (true) {
      const { value, done } = await reader.read()
      if (timedOut) return null
      if (done) break
      size += value.byteLength
      if (size > maxBytes) return null
      chunks.push(value)
    }
    const text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))
    if (!text.trim()) return
    if (serialized.test(text)) return parsePrivateJson(text)
    return plain && !jsonScalar.test(text.trim()) && safeExplanation(text) ? text : null
  } catch {
    return null
  } finally {
    clearTimeout(deadline)
    void reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}
