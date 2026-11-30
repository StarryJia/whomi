export const operationRetentionMs = 30 * 86_400_000

export type OperationArea = 'import' | 'conversation' | 'model' | 'insight' | 'startup' | 'settings' | 'storage'
export type OperationOutcome = 'running' | 'success' | 'cancelled' | 'failed' | 'interrupted' | 'unknown'
export type OperationSummary = {
  id: string
  area: OperationArea
  action: string
  startedAt: number
  endedAt: number | null
  lastAt: number
  outcome: OperationOutcome
  endCode?: string
  complete: boolean
}

export function isOperationId(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)
}

export type OperationFailure = { operationId: string; failureAtMs: number }
export function operationFailure(value: unknown): OperationFailure | undefined {
  if (!value || typeof value !== 'object' || !('operationId' in value) || !isOperationId(value.operationId)
    || !('failureAtMs' in value) || typeof value.failureAtMs !== 'number' || !Number.isSafeInteger(value.failureAtMs) || value.failureAtMs < 0) return
  return { operationId: value.operationId, failureAtMs: value.failureAtMs }
}
