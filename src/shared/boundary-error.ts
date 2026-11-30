import type { DesktopError } from './desktop-api'
import { isOperationId } from './operation-diagnostics'

export const UNKNOWN_ERROR_MESSAGE = '发生未知错误'

export class BoundaryError extends Error {
  constructor(readonly code: string, readonly action = UNKNOWN_ERROR_MESSAGE, readonly operationId?: string,
    readonly failureAtMs?: number, readonly source?: 'provider', readonly httpStatus?: number) { super(action) }
}

export function isPublicFailure(value: unknown): value is DesktopError {
  if (!value || typeof value !== 'object' || (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)) return false
  const keys = ['code', 'action', 'operationId', 'failureAtMs', 'source', 'httpStatus']
  if (!Object.entries(Object.getOwnPropertyDescriptors(value)).every(([key, field]) => keys.includes(key) && 'value' in field)) return false
  const row = value as Record<string, unknown>
  return typeof row.code === 'string' && row.code.length > 0 && row.code.length <= 128 && typeof row.action === 'string' && row.action.length <= 4096
    && (row.operationId === undefined || isOperationId(row.operationId))
    && (row.failureAtMs === undefined || typeof row.failureAtMs === 'number' && Number.isSafeInteger(row.failureAtMs) && row.failureAtMs >= 0)
    && (row.source === undefined || row.source === 'provider') && (row.httpStatus === undefined || typeof row.httpStatus === 'number'
      && Number.isInteger(row.httpStatus) && row.httpStatus >= 400 && row.httpStatus <= 599)
}
