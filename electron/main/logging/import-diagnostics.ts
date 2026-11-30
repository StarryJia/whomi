import { createHash } from 'node:crypto'
import { BoundaryError, localId } from '../../../src/shared/desktop-validation'
import { importFailurePhases, type ImportCounts, type ImportSnapshot } from '../../../src/shared/import-contract'
import { snapshotDiagnostic, type ImportDiagnostic, type ImportDiagnosticReceipt, type PersistedImportFailure } from '../../../src/shared/import-diagnostics'
import { isOperationId, operationRetentionMs } from '../../../src/shared/operation-diagnostics'
import { captureFailure } from '../../../src/shared/log-emitter'
import { isDiagnosticIdentifier } from '../../../src/shared/logging-contract'
import type { createLogJournal } from './journal'

type Journal = Pick<ReturnType<typeof createLogJournal>, 'logDurable' | 'beginOperation' | 'endOperation' | 'bindOperationTask' | 'findOperationByTask' | 'exportOperation' | 'listOperations'>
type Receipts = { find(jobId: string): Promise<PersistedImportFailure | undefined>; acknowledge(receipt: ImportDiagnosticReceipt): Promise<void> }

function safeCounts(value: ImportCounts | undefined): ImportCounts | undefined {
  if (value && [value.seen, value.validRecords, value.invalidRecords].every(n => Number.isSafeInteger(n) && n >= 0)) {
    return { seen: value.seen, validRecords: value.validRecords, invalidRecords: value.invalidRecords }
  }
}

function diagnostic(value: unknown): ImportDiagnostic {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).some(key => !['phase', 'code', 'jobId'].includes(key))) throw new BoundaryError('INVALID_ARGUMENT')
  const { code, phase, jobId } = value as ImportDiagnostic
  if (!isDiagnosticIdentifier(code) || !importFailurePhases.includes(phase) || (jobId !== undefined && !localId(jobId))) throw new BoundaryError('INVALID_ARGUMENT')
  return { code, phase, jobId }
}

export function createJournalImportDiagnostics(journal: Journal, openPath: (path: string) => Promise<string>,
  getImport: (jobId: string) => Promise<ImportSnapshot>, receipts: Receipts) {
  let queue = Promise.resolve()
  function schedule(operation: () => Promise<void>) {
    const next = queue.then(operation)
    queue = next.catch(() => {})
    return next
  }
  return {
    async report(input: unknown, counts?: ImportCounts, jobCreatedAt?: number, opId?: string) {
      const { phase, code, jobId } = diagnostic(input)
      if (opId !== undefined && !isOperationId(opId)) throw new BoundaryError('INVALID_ARGUMENT')
      return schedule(async () => {
        const stored = jobId ? await receipts.find(jobId) : undefined
        const failure = stored?.diagnostic.phase === phase && (jobCreatedAt === undefined || stored.jobCreatedAt === jobCreatedAt) ? stored : undefined
        if (failure && (failure.reported || failure.endedAt <= Date.now() - operationRetentionMs)) return
        const snapshot = jobId && (!opId || !counts) ? await getImport(jobId).catch(() => undefined) : undefined
        const createdAt = failure?.jobCreatedAt ?? jobCreatedAt ?? snapshot?.jobCreatedAt ?? 0
        const taskId = jobId ?? 'source'
        const count = safeCounts(failure?.counts ?? counts ?? snapshot?.counts)
        const latest = snapshot && snapshotDiagnostic(snapshot)
        const effectiveCode = failure?.diagnostic.code ?? (latest?.phase === phase ? latest.code : code)
        const receipt = failure?.receipt
        const receiptId = receipt && createHash('sha256').update(JSON.stringify([receipt.jobId, receipt.jobCreatedAt, receipt.signature])).digest('hex')
        const evidence = failure?.evidence ?? captureFailure({ code: effectiveCode }, { origin: 'whomi', decisionCode: 'IMPORT_FAILED',
          failureId: receiptId })
        try {
          const existing = opId ?? snapshot?.operationId ?? (jobId ? await journal.findOperationByTask('import', taskId, createdAt) : undefined)
          const id = existing ?? journal.beginOperation({ sub: 'import', action: 'importReceipt' })
          const receiptOperation = !existing || (!opId && !snapshot?.operationId &&
            (await journal.listOperations()).some(op => op.opId === id && op.action === 'importReceipt'))
          if (!existing && !await journal.bindOperationTask(id, taskId, createdAt)) throw Error('Import operation binding failed')
          const data = { phase, ...count, ...(receiptId && { receiptId }),
            ...(failure && { failedAt: failure.endedAt }) }
          if (!await journal.logDurable({ sub: 'import', event: 'import.failure', lvl: 'ERROR', opId: id, taskId, ...evidence, data })) throw Error('Journal write failed')
          if (receiptOperation && !await journal.endOperation(id, 'failed', evidence.err, [], { primaryFailureId: evidence.failureId })) throw Error('Import operation end failed')
        } catch { throw new BoundaryError('IMPORT_LOG_WRITE_FAILED', '请检查日志目录的写入权限。') }
        if (receipt) await receipts.acknowledge(receipt)
      })
    },
    async open(jobId?: unknown, opId?: string) {
      if (jobId != null && !localId(jobId) || opId !== undefined && !isOperationId(opId)) throw new BoundaryError('INVALID_ARGUMENT')
      return schedule(async () => {
        const imports = (await journal.listOperations()).filter(op => op.sub === 'import')
        const job = typeof jobId === 'string' ? await getImport(jobId).catch(() => undefined) : undefined
        const id = opId ?? job?.operationId ?? (jobId === undefined
          ? imports.filter(op => op.outcome === 'failed')
            .sort((a, b) => (b.endedAt ?? '').localeCompare(a.endedAt ?? ''))[0]?.opId
          : await journal.findOperationByTask('import', typeof jobId === 'string' ? jobId : 'source', job?.jobCreatedAt ?? 0))
        if (!id || !imports.some(op => op.opId === id)) throw new BoundaryError('IMPORT_LOG_MISSING', '找不到错误日志。')
        try {
          if (await openPath(await journal.exportOperation(id))) throw Error('Native open failed')
        } catch { throw new BoundaryError('IMPORT_LOG_OPEN_FAILED', '请检查默认文本查看应用后重试。') }
      })
    },
    flush: () => queue,
  }
}
