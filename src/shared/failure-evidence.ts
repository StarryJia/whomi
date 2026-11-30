import { isLogId, validateDiagnosticError, type DiagnosticError } from './logging-contract'

export type FailureEvidence = { failureId: string; err: DiagnosticError; providerDetail?: string }
const failures = new WeakMap<object, FailureEvidence>()

export function cacheFailure(target: object, evidence: FailureEvidence): void { failures.set(target, evidence) }

export function observedFailure(value: unknown): FailureEvidence | undefined {
  if (!value || typeof value !== 'object') return
  return failures.get(value) ?? (validateFailureEvidence(value) ? value : undefined)
}

export function validateFailureEvidence(value: unknown): value is FailureEvidence {
  if (!value || typeof value !== 'object' || !isLogId(Object.getOwnPropertyDescriptor(value, 'failureId')?.value)) return false
  const err: unknown = Object.getOwnPropertyDescriptor(value, 'err')?.value
  const detail: unknown = Object.getOwnPropertyDescriptor(value, 'providerDetail')?.value
  return validateDiagnosticError(err) && (detail === undefined || (err.origin === 'provider' && err.detailState === 'truncated'
    && typeof detail === 'string' && detail.length <= 4096))
}
