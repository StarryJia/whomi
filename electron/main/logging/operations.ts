import { AsyncLocalStorage } from 'node:async_hooks'
import type { OperationArea, OperationOutcome, OperationSummary } from '../../../src/shared/operation-diagnostics'
import { sanitizeLogData } from '../../../src/shared/log-sanitization'
import type { createLogJournal } from './journal'

export const operationContext = new AsyncLocalStorage<{ opId?: string; taskId?: string }>()
export type JournalOperations = ReturnType<typeof createJournalOperations>
type Journal = ReturnType<typeof createLogJournal>
const subsystem = (area: OperationArea) => area === 'startup' ? 'app' : area
export function createJournalOperations(journal: Journal) {
  return {
    begin: (area: OperationArea, action: string, opId?: string) => journal.beginOperation({ sub: subsystem(area), action, opId }),
    beginAttempt: (area: OperationArea, action: string, prevOpId: string) => journal.beginOperation({ sub: subsystem(area), action, prevOpId }),
    event(opId: string, stage: string, fields?: Record<string, unknown>) {
      void journal.recordOperationEvent(opId, { event: 'op.' + stage, data: sanitizeLogData(fields) })
    },
    bind(opId: string, taskId: string, createdAt: number) { void journal.bindOperationTask(opId, taskId, createdAt) },
    resume(opId: string) { void journal.recordOperationEvent(opId, { event: 'op.resume' }) },
    async discardUnstarted(opId: string) { await journal.endOperation(opId, 'cancelled', undefined, undefined, { reason: 'alreadySubmitted' }) },
    end(opId: string, outcome: Exclude<OperationOutcome, 'running'>, fields?: Record<string, unknown>) {
      void journal.endOperation(opId, outcome, undefined, undefined, sanitizeLogData(fields))
    },
    findByTask: (area: OperationArea, id: string, createdAt: number) => journal.findOperationByTask(subsystem(area), id, createdAt),
    async list(): Promise<OperationSummary[]> {
      return (await journal.listOperations()).map(op => ({
        id: op.opId, area: (op.sub === 'app' ? 'startup' : op.sub) as OperationArea, action: op.action ?? 'operation',
        outcome: op.outcome, endCode: op.endCode, startedAt: Date.parse(op.startedAt ?? ''), endedAt: op.endedAt ? Date.parse(op.endedAt) : null,
        lastAt: Date.parse(op.endedAt ?? op.startedAt ?? ''), complete: !!op.startedAt && !!op.endedAt,
      }))
    },
  }
}
