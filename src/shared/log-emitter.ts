import { cacheFailure, observedFailure, type FailureEvidence } from './failure-evidence'
import { presentDiagnosticFailure, presentFailure } from './failure-presentation'
export { observedFailure, validateFailureEvidence, type FailureEvidence } from './failure-evidence'
import { BoundaryError } from './boundary-error'
import { isLogId, type DiagnosticError, type LogInputRecord, type LogSeverity } from './logging-contract'
import { sanitizeDiagnosticError, serializeBoundedJsonlLine } from './log-sanitization'

export type LogEvent = Pick<LogInputRecord, 'sub' | 'event' | 'data' | 'opId' | 'prevOpId' | 'taskId' | 'reqNo' | 'callNo'
  | 'failureId' | 'msg' | 'attempt' | 'causedBy'> & { lvl?: LogSeverity; err?: unknown }
export type LogSink = (event: LogEvent, secrets?: readonly string[]) => unknown

export function captureFailure(error: unknown, options: { origin?: DiagnosticError['origin']; decisionCode?: string
  secrets?: readonly string[]; failureId?: string } = {}): FailureEvidence {
  const object = error !== null && typeof error === 'object' ? error : undefined
  const previous = observedFailure(object)
  const secrets = [...(options.secrets ?? [])]
  // Native filesystem messages repeat paths after the syscall name.
  if (object) for (const key of ['path', 'dest']) {
    const path = Object.getOwnPropertyDescriptor(object, key)?.value
    if (typeof path === 'string' && path) secrets.push(path)
  }
  const err = sanitizeDiagnosticError(previous?.err ?? error, secrets)
  if (!previous && error instanceof BoundaryError && options.origin !== 'provider') {
    err.origin = 'whomi'
    err.decisionCode ??= err.code
    // The boundary action is localized UI copy. Provider evidence is attached before wrapping.
    err.detail = 'Whomi operation failed' + (err.code ? ': ' + err.code : '')
  }
  if (options.origin && !err.origin) err.origin = options.origin
  if (options.decisionCode) err.decisionCode = options.decisionCode
  const evidence: FailureEvidence = { failureId: previous?.failureId ?? (isLogId(options.failureId) ? options.failureId : crypto.randomUUID()), err }
  // The journal has a byte limit. IPC can retain more multibyte characters within the UI's UTF-16 limit.
  if (err.origin === 'provider' && err.detailState === 'truncated') {
    const field = (value: unknown, key: string): unknown => value && typeof value === 'object' ? Object.getOwnPropertyDescriptor(value, key)?.value : undefined
    const raw = previous ? previous.providerDetail : field(field(error, 'error'), 'message') ?? field(error, 'detail') ?? field(error, 'message')
      ?? (typeof error === 'string' ? error : undefined)
    if (typeof raw === 'string') evidence.providerDetail = presentFailure({ providerDetail: raw, secrets })
  }
  if (object) cacheFailure(object, evidence)
  return evidence
}

export function attachFailure<T extends Error>(target: T, evidence: FailureEvidence): T & FailureEvidence {
  cacheFailure(target, evidence)
  if (target instanceof BoundaryError) {
    const action = presentDiagnosticFailure(target)
    Object.assign(target, { action, message: action })
  }
  return Object.assign(target, { failureId: evidence.failureId, err: evidence.err, ...(evidence.providerDetail !== undefined && { providerDetail: evidence.providerDetail }) })
}

export function createProcessEmitter(identity: Pick<LogInputRecord, 'bootId' | 'proc' | 'procInst' | 'pid'>,
  send: (record: LogInputRecord) => void, fallback?: (record: LogInputRecord) => void): LogSink {
  let srcSeq = 0
  return (event, secrets) => {
    const record: LogInputRecord = JSON.parse(serializeBoundedJsonlLine({ ...event, ...identity, srcSeq: ++srcSeq,
      ts: new Date().toISOString(), monoMs: performance.now(), lvl: event.lvl ?? 'INFO' }, secrets))
    // A fatal process may exit before the channel delivers the message. Both copies share one source identity.
    if (record.lvl === 'FATAL') fallback?.(record)
    try { send(record) } catch { if (record.lvl !== 'FATAL') fallback?.(record) }
  }
}
