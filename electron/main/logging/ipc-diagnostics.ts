import { BoundaryError } from '../../../src/shared/desktop-validation'
import { captureFailure, validateFailureEvidence, type LogSink } from '../../../src/shared/log-emitter'

const reported = new WeakMap<object, LogSink>()

export function ipcRejected(log: LogSink | undefined, channel: string, method: string, direction: string, reason: string, error: unknown) {
  if (!log) return
  const key = error && typeof error === 'object' ? error : undefined
  // The outer Electron handler also catches pre-dispatch failures.
  if (key && method === 'invoke' && reported.get(key) === log) return
  if (key) reported.set(key, log)
  const failed = reason === 'serviceFailed' || reason === 'deliveryFailed'
  const evidence = captureFailure(error)
  if (!failed && error instanceof BoundaryError && !validateFailureEvidence(error)) {
    delete evidence.err.detail
    evidence.err.origin = 'whomi'
  }
  log({ sub: 'ipc', event: failed ? 'ipc.call.failed' : 'ipc.rejected', lvl: failed ? 'ERROR' : 'WARN',
    ...evidence, data: { channel, method, direction, reason } })
}
