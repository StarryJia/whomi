import { performance } from 'node:perf_hooks'
import { BoundaryError } from '../../src/shared/desktop-validation'
import { isDiagnosticIdentifier } from '../../src/shared/logging-contract'
import { captureFailure, type LogSink } from '../../src/shared/log-emitter'
import { operationContext, type JournalOperations } from './logging/operations'
import type { RuntimeInput, RuntimeRunner } from './ai-service'

export const diagnosticErrorCode = (error: unknown) =>
  error instanceof BoundaryError && isDiagnosticIdentifier(error.code) ? error.code : 'OPERATION_FAILED'

export type AiDiagnostics = Pick<JournalOperations, 'begin' | 'event' | 'end' | 'bind' | 'findByTask' | 'beginAttempt' | 'discardUnstarted'>
type Fields = Record<string, unknown>

export function aiOperation(diagnostics: AiDiagnostics | undefined, area: 'model' | 'insight' | 'conversation', action: string, recoveredId?: string | null) {
  const id = recoveredId ? diagnostics?.beginAttempt(area, action, recoveredId) : diagnostics?.begin(area, action)
  return {
    id, prevOpId: id !== recoveredId ? recoveredId ?? undefined : undefined,
    discardUnstarted() { if (id) return diagnostics?.discardUnstarted(id) },
    bind(taskId: string, createdAt: number | null | undefined) {
      if (id && typeof createdAt === 'number') diagnostics?.bind(id, taskId, createdAt)
    },
    event(stage: string, fields?: Fields) {
      if (id) diagnostics?.event(id, stage, fields)
    },
    end(outcome: 'success' | 'cancelled' | 'failed' | 'interrupted', fields?: Fields) {
      if (id) diagnostics?.end(id, outcome, fields)
    },
  }
}
export type AiOperation = ReturnType<typeof aiOperation>
export type ModelRetry = { stage: 'shrink' | 'retry'; code: string }

export async function runDiagnosedModel(runtime: RuntimeRunner, input: RuntimeInput, signal: AbortSignal,
  onText: (text: string) => void, operation: AiOperation, request: Fields, retry?: ModelRetry, log?: LogSink) {
  const started = performance.now()
  if (retry) operation.event(retry.stage, { ...request, code: retry.code })
  const unknown = () => operation.event('requestUnknown', { ...request, durationMs: Math.round(performance.now() - started) })
  signal.addEventListener('abort', unknown, { once: true })
  try {
    return await runtime.run({ ...input, ...operationContext.getStore(), opId: operation.id,
      reqNo: typeof request.attempt === 'number' ? request.attempt : 1 }, { signal, log, onText })
  } catch (error) {
    captureFailure(error, { secrets: input.apiKey ? [input.apiKey] : [] })
    throw error
  } finally {
    signal.removeEventListener('abort', unknown)
  }
}
