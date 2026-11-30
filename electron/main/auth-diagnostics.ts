import { BoundaryError } from '../../src/shared/desktop-validation'
import { attachFailure, captureFailure, validateFailureEvidence, type LogSink } from '../../src/shared/log-emitter'
import { parsePrivateJson } from '../../src/shared/log-sanitization'
import type { LogData } from '../../src/shared/logging-contract'

const fields = (value: unknown) => value && typeof value === 'object' ? value as Record<string, unknown> : {}
export function authRequestSecrets(init: RequestInit) {
  const authorization = new Headers(init.headers).get('Authorization')?.replace(/^(?:Bearer|token)\s+/i, '')
  const form = init.body instanceof URLSearchParams ? init.body : undefined
  return [authorization, ...['code', 'device_code', 'refresh_token', 'code_verifier', 'token'].map(key => form?.get(key))]
    .filter((s): s is string => Boolean(s))
}

export function authHttpError(mapped: BoundaryError, status: number | undefined, body: unknown, secrets: readonly string[] = []) {
  const value = fields(body), nested = fields(value.error)
  const code = nested.code ?? value.code ?? (typeof value.error === 'string' ? value.error : undefined)
  const detail = nested.message ?? value.error_description ?? value.message
  const returnedTokens = ['access_token', 'refresh_token', 'id_token', 'device_code', 'user_code', 'token']
    .map(key => value[key]).filter((s): s is string => typeof s === 'string' && Boolean(s))
  const evidence = captureFailure({ httpStatus: status, responseReceived: true, providerCode: code, stack: mapped.stack,
    detail: typeof detail === 'string' ? detail : undefined }, { origin: 'provider', decisionCode: mapped.code, secrets: [...secrets, ...returnedTokens] })
  return attachFailure(mapped, evidence)
}

// An unsuccessful auth response may also contain credentials. Only its defined error fields leave this boundary.
export async function authResponseError(mapped: BoundaryError | ((error: Record<string, unknown>) => BoundaryError), response: Response, secrets: readonly string[] = []) {
  let body: unknown
  const reader = response.body?.getReader()
  if (reader) {
    // Returning a known HTTP failure must not wait for a stalled error body.
    const deadline = setTimeout(() => { void reader.cancel().catch(() => {}) }, 500)
    const chunks: Uint8Array[] = []
    let bytes = 0
    try {
      while (bytes <= 128 * 1024) {
        const { value, done } = await reader.read()
        if (done) { body = parsePrivateJson(Buffer.concat(chunks).toString('utf8')); break }
        bytes += value.byteLength
        if (bytes <= 128 * 1024) chunks.push(value)
      }
    } catch { /* A status alone remains evidence for empty and malformed error bodies. */ }
    finally { clearTimeout(deadline); void reader.cancel().catch(() => {}); reader.releaseLock() }
  }
  return authHttpError(typeof mapped === 'function' ? mapped(fields(body)) : mapped, response.status, body, secrets)
}

export function accountError(mapped: Error, error: unknown, secrets: readonly string[] = []) {
  const existing = validateFailureEvidence(error)
  const evidence = captureFailure(error, { secrets, origin: error instanceof BoundaryError ? 'whomi' : 'system',
    decisionCode: mapped instanceof BoundaryError ? mapped.code : undefined })
  if (error instanceof BoundaryError && !existing) evidence.err.detail = 'Account operation failed: ' + (evidence.err.code ?? 'unknown')
  return attachFailure(mapped, evidence)
}

export function accountDiagnostics(provider: string, log?: LogSink, sub: 'auth' | 'quota' = 'auth') {
  function end(stage: string, data: LogData = {}) {
    log?.({ sub, event: sub + '.' + stage + '.end', data: { provider, ...data } })
  }
  function failed(stage: string, error: unknown, mapped: Error, secrets: readonly string[] = []) {
    const failure = accountError(mapped, error, secrets)
    log?.({ sub, event: sub + '.' + stage + '.failed', lvl: 'ERROR', data: { provider }, failureId: failure.failureId, err: failure.err })
    return failure
  }
  async function observe<T>(stage: string, call: () => Promise<T>, success: (result: T) => LogData = () => ({})) {
    try { const result = await call(); end(stage, success(result)); return result }
    catch (error) { throw failed(stage, error, error instanceof Error ? error : new Error('Account operation failed')) }
  }
  return { end, failed, observe }
}
