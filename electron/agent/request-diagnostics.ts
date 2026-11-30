import type { AssistantMessage } from '@earendil-works/pi-ai'
import type { AiUsage } from '../../src/shared/ai-contract'
import { captureFailure, type FailureEvidence, type LogEvent, type LogSink } from '../../src/shared/log-emitter'
import { sanitizeErrorCode, sanitizeLogData, sanitizeToolValidationError, stackWithoutMessage } from '../../src/shared/log-sanitization'
import { extractProviderError, readProviderErrorBody } from '../provider-error'
import type { AgentRunInput } from './protocol'

function fields(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' ? value as Record<string, unknown> : {}
}

function sdkMessage(text: string | undefined) {
  const body = text?.replace(/^(?:\S+ API error \(\d{3}\):\s*)?(?:[45]\d\d[:\s]+)?/i, '')
  if (!body || /^(?:[45]\d\d\s*)?(?:\(no body\)|status code \(no body\)|\(no status code or body\))?$/i.test(body.trim())) return
  return extractProviderError({ message: body })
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
  private description?: ReturnType<typeof extractProviderError>

  async fetch(request: typeof fetch, ...args: Parameters<typeof fetch>) {
    let response: Response
    this.description = undefined
    this.httpStatus = undefined
    try { response = await request(...args) } catch (error) { this.responseReceived = false; throw error }
    this.httpStatus = response.status
    this.responseReceived = true
    if (!response.ok) {
      // Adapters often discard the provider code when constructing their own exception.
      const body = await readProviderErrorBody(response.clone(), 64 * 1024)
      this.description = body === null ? { echoedSecrets: [], rejectedMessage: true }
        : extractProviderError(typeof body === 'string' ? { message: body } : body)
    }
    return response
  }

  stream(value: unknown) {
    this.responseReceived = true
    const event = fields(value)
    if (event.type === 'error' || event.error) this.description = extractProviderError(event)
    if (event.type === 'response.failed') this.description = extractProviderError(event.response)
  }

  failure(response: Pick<AssistantMessage, 'errorMessage' | 'stopReason'> | undefined, cause: unknown, decisionCode: string,
    signal: AbortSignal, secrets: readonly string[], received = this.responseReceived): FailureEvidence {
    const raw = fields(cause)
    const thrown = this.description?.rejectedMessage ? undefined : extractProviderError(raw)
    const sdkEnvelope = raw.error && (typeof raw.error === 'object' || (typeof raw.error === 'string' && response?.errorMessage !== undefined))
    const localException = cause !== undefined && !this.description && !sdkEnvelope && response?.errorMessage === undefined
    // A wrapper derived from a rejected envelope is not an independent explanation.
    const allowFallback = !this.description?.rejectedMessage && !(sdkEnvelope && thrown?.rejectedMessage)
    const sdk = allowFallback ? sdkMessage(response?.errorMessage) : undefined
    const exception = allowFallback && !sdk?.message && this.description && !sdkEnvelope && typeof raw.message === 'string'
      && raw.message !== response?.errorMessage ? sdkMessage(raw.message) : undefined
    const detail = this.description?.message ?? (sdkEnvelope || localException ? thrown?.message : undefined) ?? sdk?.message ?? exception?.message
    const sources = [this.description, thrown, sdk, exception]
    const providerCode = localException ? undefined : sources.find(source => source?.providerCode)?.providerCode
    const rawCode = sources.find(source => source?.rawCode)?.rawCode
    const transportFailure = received === false || (!this.description && !sdkEnvelope && detail !== undefined && transportMessages.has(detail))
    return captureFailure({ name: raw.name, stack: stackWithoutMessage(raw), message: detail, code: localException ? raw.code : undefined, providerCode, rawCode, stopReason: response?.stopReason ?? 'error',
      responseReceived: received ?? 'unknown', httpStatus: this.httpStatus ?? (localException ? undefined : raw.status),
      detailState: detail ? 'present' : 'absent', codeState: rawCode ? 'raw' : providerCode ? 'present' : 'absent' },
    { origin: signal.aborted ? 'whomi' : localException || transportFailure ? 'runtime' : 'provider', decisionCode,
      secrets: [...secrets, ...sources.flatMap(source => source?.echoedSecrets ?? [])] })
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
