import { BoundaryError } from '../../src/shared/desktop-validation'
import { attachFailure, captureFailure, validateFailureEvidence, type LogSink } from '../../src/shared/log-emitter'
import type { LogData } from '../../src/shared/logging-contract'
import { extractProviderError, readProviderErrorBody } from '../provider-error'

const fields = (value: unknown) => value && typeof value === 'object' ? value as Record<string, unknown> : {}
export function authRequestSecrets(init: RequestInit) {
  const authorization = new Headers(init.headers).get('Authorization')?.replace(/^(?:Bearer|token)\s+/i, '')
  const form = init.body instanceof URLSearchParams ? init.body : undefined
  return [authorization, ...['code', 'device_code', 'refresh_token', 'code_verifier', 'token'].map(key => form?.get(key))]
    .filter((s): s is string => Boolean(s))
}

export function authHttpError(mapped: BoundaryError, status: number | undefined, body: unknown, secrets: readonly string[] = []) {
  const { message, providerCode, rawCode, echoedSecrets } = extractProviderError(body, 'auth')
  const evidence = captureFailure({ httpStatus: status, responseReceived: true, providerCode, rawCode, stack: mapped.stack,
    detail: message, detailState: message ? 'present' : 'absent', codeState: rawCode ? 'raw' : providerCode ? 'present' : 'absent',
  }, { origin: 'provider', decisionCode: mapped.code, secrets: [...secrets, ...echoedSecrets] })
  return attachFailure(mapped, evidence)
}

export async function authResponseError(mapped: BoundaryError | ((error: Record<string, unknown>) => BoundaryError), response: Response, secrets: readonly string[] = []) {
  let body = await readProviderErrorBody(response, 128 * 1024)
  const error = typeof mapped === 'function' ? mapped(fields(body)) : mapped
  if (typeof body === 'string') {
    // The quota sign-in notice displays a denial reason only from a structured error field.
    const quotaDenied = error.code === 'CODEX_QUOTA_RESPONSE' && (response.status === 401 || response.status === 403)
    body = quotaDenied ? undefined : { message: body }
  }
  return authHttpError(error, response.status, body, secrets)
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
