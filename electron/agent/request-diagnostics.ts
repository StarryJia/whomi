import type { AssistantMessage } from '@earendil-works/pi-ai'
import type { AiUsage } from '../../src/shared/ai-contract'
import { captureFailure, type FailureEvidence, type LogEvent, type LogSink } from '../../src/shared/log-emitter'
import { parsePrivateJson, sanitizeErrorCode, sanitizeLogData, sanitizeToolValidationError } from '../../src/shared/log-sanitization'
import type { AgentRunInput } from './protocol'

function fields(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' ? value as Record<string, unknown> : {}
}

type ProviderErrorFields = { message?: string; providerCode?: string; rawCode?: string; echoedSecrets: string[] }
const htmlResponse = /^\s*<(?:!doctype\s+html|[a-z][\w:-]*(?:\s|\/?>))/i
// Only provider error envelopes are diagnostic sources. All other stream chunks can contain model output.
function providerError(value: unknown, sdkDepth?: number): ProviderErrorFields {
  const record = fields(value)
  const stringError = typeof record.error === 'string'
  const nested = stringError ? fields({ message: record.error }) : fields(record.error ?? record)
  const code = [nested.providerCode, nested.code, fields(nested.details).error_code, record.providerCode, record.code, nested.status, nested.type]
    .find(value => (typeof value === 'string' && value.length > 0) || (typeof value === 'number' && Number.isFinite(value)))
  const rawCode = [nested.rawCode, record.rawCode].find((value): value is string => typeof value === 'string' && value.length > 0)
  const echoedSecrets: string[] = []
  // Google's ErrorInfo may identify the invalid credential in structured metadata.
  if (Array.isArray(nested.details)) for (const item of nested.details.slice(0, 32)) {
    const info = fields(item)
    if (info['@type'] !== 'type.googleapis.com/google.rpc.ErrorInfo') continue
    const apiKey = fields(info.metadata).apiKey
    if (typeof apiKey === 'string' && apiKey) echoedSecrets.push(apiKey)
  }
  const result: ProviderErrorFields = { message: typeof nested.message === 'string' ? nested.message : undefined,
    providerCode: code === undefined ? undefined : String(code), rawCode, echoedSecrets }
  // Google may put a serialized gateway response in error.message when its content type is absent.
  if (stringError && result.message && htmlResponse.test(result.message)) delete result.message
  if ((sdkDepth !== undefined || stringError) && result.message && /^\s*(?:\{\s*"|\[\s*[{"\[])/u.test(result.message)) {
    const encoded = result.message
    delete result.message
    if ((sdkDepth ?? 0) < 2) try {
      const inner = providerError(parsePrivateJson(encoded), (sdkDepth ?? 0) + 1)
      result.message = inner.message
      result.providerCode = inner.providerCode ?? result.providerCode
      result.rawCode = inner.rawCode ?? result.rawCode
      result.echoedSecrets.push(...inner.echoedSecrets)
    } catch { /* An opaque body provides no diagnostic fields. */ }
  }
  return result
}

function sdkMessage(text: string | undefined) {
  if (!text) return {}
  const body = text.replace(/^(?:\S+ API error \(\d{3}\):\s*)?(?:[45]\d\d[:\s]+)?/i, '').trim()
  if (body.startsWith('{')) {
    try { return providerError(parsePrivateJson(body), 0) } catch { return {} }
  }
  if (htmlResponse.test(body) || /^(?:[45]\d\d\s*)?(?:\(no body\)|status code \(no body\)|\(no status code or body\))?$/i.test(body)) return {}
  return { message: text }
}

type ModelResponse = Pick<AssistantMessage, 'stopReason' | 'errorMessage' | 'rawStopReason' | 'diagnostics'>

// Pi generates these messages locally when a stream has no provider error envelope.
const transportMessages = new Set([
  'Stream ended without finish_reason', 'OpenAI Responses stream ended before a terminal response event',
  'Anthropic stream ended before message_stop', 'Anthropic stream ended without a stop reason',
  'Google stream ended without a finish reason', 'Provider returned an error stop reason', 'An unknown error occurred',
  'Request was aborted', 'Request aborted', 'terminated', 'Error reading response: malformed server-sent event JSON.',
])

export class ProviderObservation {
  httpStatus?: number
  responseReceived?: boolean
  private description?: ReturnType<typeof providerError>

  async fetch(request: typeof fetch, ...args: Parameters<typeof fetch>) {
    let response: Response
    try { response = await request(...args) } catch (error) { this.responseReceived = false; throw error }
    this.httpStatus = response.status
    this.responseReceived = true
    if (!response.ok) {
      // Adapters often discard the provider code when constructing their own exception.
      this.description = providerError({})
      const contentType = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase()
      const reader = response.clone().body?.getReader()
      if (reader) {
        const deadline = setTimeout(() => { void reader.cancel().catch(() => {}) }, 500)
        const chunks: Uint8Array[] = []
        let size = 0
        try {
          while (size <= 64 * 1024) {
            const { done, value } = await reader.read()
            if (done) {
              const body = Buffer.concat(chunks).toString('utf8')
              const trimmed = body.trim()
              if (contentType === 'text/html' || htmlResponse.test(trimmed)) break
              if (trimmed.startsWith('{') || trimmed.startsWith('[')) this.description = providerError(parsePrivateJson(body))
              else if ((!contentType || contentType === 'text/plain') && trimmed && !/[\r\n]/.test(trimmed)) {
                this.description = providerError({ message: body })
              }
              break
            }
            size += value.length
            if (size <= 64 * 1024) chunks.push(value)
          }
        } catch { /* The SDK still receives the original response. */ }
        finally { clearTimeout(deadline); void reader.cancel().catch(() => {}); reader.releaseLock() }
      }
    }
    return response
  }

  stream(value: unknown) {
    this.responseReceived = true
    const event = fields(value)
    if (event.type === 'error' || event.error) this.description = providerError(event)
    if (event.type === 'response.failed') this.description = providerError(event.response)
  }

  failure(response: Pick<AssistantMessage, 'errorMessage' | 'stopReason'> | undefined, cause: unknown, decisionCode: string,
    signal: AbortSignal, secrets: readonly string[], received = this.responseReceived): FailureEvidence {
    const raw = fields(cause)
    const thrown = providerError(raw)
    const sdkEnvelope = raw.error && (typeof raw.error === 'object' || (typeof raw.error === 'string' && response?.errorMessage !== undefined))
    const source = this.description ?? (sdkEnvelope ? thrown : undefined)
    const sdk = sdkMessage(response?.errorMessage)
    const localException = cause !== undefined && !source && response?.errorMessage === undefined
    const detail = source ? source.message : localException && typeof raw.message === 'string' ? raw.message : sdk.message
    const providerCode = localException ? undefined : this.description?.providerCode ?? thrown.providerCode ?? ('providerCode' in sdk ? sdk.providerCode : undefined)
    const rawCode = this.description?.rawCode ?? thrown.rawCode ?? ('rawCode' in sdk ? sdk.rawCode : undefined)
    const transportFailure = received === false || (!source && detail !== undefined && transportMessages.has(detail))
    return captureFailure({ name: raw.name, stack: raw.stack, message: detail, code: localException ? raw.code : undefined, providerCode, rawCode, stopReason: response?.stopReason ?? 'error',
      responseReceived: received ?? 'unknown', httpStatus: this.httpStatus ?? (localException ? undefined : raw.status),
      detailState: detail ? 'present' : 'absent', codeState: rawCode ? 'raw' : providerCode ? 'present' : 'absent' },
    { origin: signal.aborted ? 'whomi' : localException || transportFailure ? 'runtime' : 'provider', decisionCode,
      secrets: [...secrets, ...thrown.echoedSecrets, ...(this.description?.echoedSecrets ?? []), ...('echoedSecrets' in sdk ? sdk.echoedSecrets ?? [] : [])] })
  }
}

export class RunDiagnostics {
  private readonly credentials = new Set<string>()
  private requestNo: number
  private toolRequestNo?: number
  private callNo = 0
  private readonly reportedTools = new Set<string>()
  lastFailure?: FailureEvidence

  constructor(private readonly input: Pick<AgentRunInput, 'apiKey' | 'opId' | 'taskId' | 'reqNo' | 'insightSession'> = {},
    private readonly sink?: LogSink) {
    this.addSecret(input.apiKey)
    this.requestNo = (input.reqNo ?? 1) - 1
  }
  get secrets() { return [...this.credentials] }
  addSecret(token?: string) { if (token) this.credentials.add(token) }
  log(event: LogEvent) { this.sink?.({ opId: this.input.opId, taskId: this.input.taskId, reqNo: this.requestNo || undefined, ...event }, this.secrets) }

  begin(kind: string, reqNo?: number) {
    this.requestNo = reqNo ?? this.requestNo + 1
    if (kind === 'inference') {
      this.toolRequestNo = this.requestNo
      this.reportedTools.clear()
    }
    this.log({ sub: 'model', event: 'model.request.start', data: { kind } })
    return this.requestNo
  }
  end(kind: string, reqNo: number, observation: ProviderObservation, response: ModelResponse | undefined, cause: unknown,
    signal: AbortSignal, usage: AiUsage, decisionCode?: string, received = observation.responseReceived) {
    const reason = response?.stopReason ?? 'error'
    const code = signal.aborted ? (signal.reason?.name === 'TimeoutError' ? 'MODEL_TIMEOUT' : 'AI_STOPPED')
      : reason === 'length' ? 'MODEL_OUTPUT_LIMIT' : reason === 'aborted' ? 'UPSTREAM_ABORTED' : decisionCode
    const failure = code ? observation.failure(response, cause, code, signal, this.secrets, received) : undefined
    this.lastFailure = failure
    for (const diagnostic of response?.diagnostics ?? []) {
      if (!diagnostic.error) continue
      const recovered = new ProviderObservation()
      recovered.httpStatus = observation.httpStatus
      this.log({ sub: 'model', event: 'model.request.recovered_error', lvl: 'ERROR', reqNo,
        ...recovered.failure({ stopReason: 'error', errorMessage: diagnostic.error.message }, diagnostic.error, 'MODEL_REQUEST_FAILED', signal, this.secrets, received), data: { kind } })
    }
    const rawStopReason = sanitizeErrorCode(response?.rawStopReason, this.secrets)
    this.log({ sub: 'model', event: 'model.request.end', lvl: !failure ? 'INFO' : code === 'AI_STOPPED' ? 'INFO' : 'ERROR', reqNo, ...failure,
      data: { kind, stopReason: reason, ...(rawStopReason && { rawStopReason }), ...(observation.httpStatus && { httpStatus: observation.httpStatus }),
        responseReceived: received ?? 'unknown', durationMs: usage.durationMs ?? 0, usage: sanitizeLogData(usage, this.secrets) } })
    return failure
  }
  readerResult(id: string, availableTokens: number, status: string, error?: unknown) {
    const failure = status === 'ok' ? undefined : captureFailure(error ?? { code: status }, { origin: 'tool', secrets: this.secrets })
    this.toolEnd(id, 'read_messages', error ? 'read' : 'result', status, failure, availableTokens)
    return failure
  }
  piToolResult(id: string, name: string, result: unknown, isError: boolean, executed?: boolean) {
    if (!isError || this.reportedTools.has(id)) return
    const disallowed = name !== 'read_messages' || this.input.insightSession?.mode === 'segment'
    const content = fields(result).content
    const first = Array.isArray(content) ? fields(content[0]) : {}
    const text = !disallowed && typeof first.text === 'string' ? sanitizeToolValidationError(first.text, this.secrets) : undefined
    const rule = disallowed ? 'toolNotAllowed' : executed ? 'executionFailed' : 'schemaValidation'
    this.toolEnd(id, name === 'read_messages' ? name : 'unknown', disallowed ? 'authorize' : executed ? 'execute' : 'validate',
      rule, captureFailure({ detail: text, code: rule }, { origin: 'tool', secrets: this.secrets }))
  }
  private toolEnd(id: string, tool: string, phase: string, rule: string, failure?: FailureEvidence, availableTokens?: number) {
    if (this.reportedTools.has(id)) return
    this.reportedTools.add(id)
    this.log({ sub: 'tool', event: 'tool.end', lvl: failure ? 'ERROR' : 'INFO', reqNo: this.toolRequestNo, callNo: ++this.callNo, ...failure,
      data: { tool, phase, rule, resultStatus: rule, isError: !!failure, ...(availableTokens !== undefined && { availableTokens }) } })
  }
}
