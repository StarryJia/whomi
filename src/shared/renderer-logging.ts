import { BoundaryError, isPublicFailure } from './boundary-error'
import { captureFailure, type FailureEvidence } from './log-emitter'
import { isLogId } from './logging-contract'

export const rendererErrorChannel = 'whomi:renderer-error'
export type RendererErrorEvent = 'ui.error' | 'ui.unhandled_rejection'
export function isRendererErrorEvent(value: unknown): value is RendererErrorEvent {
  return value === 'ui.error' || value === 'ui.unhandled_rejection'
}

export function captureRendererFailure(error: unknown): { evidence: FailureEvidence; operationId?: string } {
  if (!isPublicFailure(error)) {
    return { evidence: captureFailure(error instanceof Error ? error : { name: 'Error' }, { origin: 'runtime' }) }
  }
  const { code, action, operationId, failureAtMs, source, httpStatus } = error
  const evidence = source === 'provider'
    ? captureFailure({ name: 'Error', code, httpStatus, detail: action }, { origin: 'provider' })
    : captureFailure(new BoundaryError(code, action, operationId, failureAtMs, source, httpStatus))
  return { evidence, ...(isLogId(operationId) && { operationId }) }
}
