import { utilityProcess } from 'electron'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { BoundaryError, validateError, validateSnapshot } from '../../src/shared/desktop-validation'
import type { ImportSnapshot } from '../../src/shared/import-contract'
import { acceptChildLog, childLogEnvironment, recoverExitedChildLogs, type ChildHostLogging } from './logging/child-emitter'
import { attachFailure, captureFailure, validateFailureEvidence, type FailureEvidence } from '../../src/shared/log-emitter'
import { validateLogInput } from '../../src/shared/logging-contract'

export interface DataHost {
  request<T>(method: string, payload: unknown, opId?: string): Promise<T>
  close(): Promise<void>
  procInst: string
  readonly plannedShutdown: boolean
  readonly stackState: 'available' | 'unavailable'
  inFlight(): { reqNo: number; opId?: string }[]
  onEvent(listener: (snapshot: ImportSnapshot) => void): () => void
}

function dataExitError(evidence?: FailureEvidence) {
  if (!evidence) return new BoundaryError('SERVICE_UNAVAILABLE')
  const unsupported = evidence.err.decisionCode === 'DB_VERSION_UNSUPPORTED' || evidence.err.code === 'DB_VERSION_UNSUPPORTED'
  return attachFailure(new BoundaryError(unsupported ? 'DB_VERSION_UNSUPPORTED' : 'SERVICE_UNAVAILABLE'), evidence)
}

export function startDataHost(userDataPath: string, onUpgrade?: (fromVersion: number, toVersion: number) => void, logging?: ChildHostLogging): DataHost {
  const procInst = randomUUID()
  const probeEnabled = process.argv.includes('--whomi-runtime-test') && process.env.WHOMI_RUNTIME_TEST === userDataPath
  // Windows 桌面启动时，标准输出的位置可能存放显示器句柄。
  const stdout = process.platform === 'win32' ? 'ignore' : 'inherit'
  const child = utilityProcess.fork(join(__dirname, 'data/entry.cjs'), [userDataPath, ...(probeEnabled ? ['--runtime-probe'] : [])], {
    serviceName: 'Whomi Data', stdio: ['ignore', stdout, 'pipe'], env: { ...process.env, ...childLogEnvironment(logging, procInst) },
  })
  // Windows utility processes can lose inherited terminal output.
  child.stderr?.pipe(process.stderr, { end: false })
  let sequence = 0
  let closed = false
  let plannedShutdown = false, fatal: FailureEvidence | undefined
  let exitingRequests: { reqNo: number; opId?: string }[] = []
  const pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void; opId?: string }>()
  const inFlight = () => Array.from(pending, ([reqNo, request]) => ({ reqNo, opId: request.opId }))
  const listeners = new Set<(snapshot: ImportSnapshot) => void>()
  const exited = new Promise<void>((resolve) => child.once('exit', async (exitCode) => {
    closed = true
    exitingRequests = inFlight()
    const recovery = !plannedShutdown && logging ? recoverExitedChildLogs(logging, 'data', procInst) : undefined
    fatal ??= recovery?.fatal
    const evidence = fatal ?? captureFailure({ code: 'DATA_PROCESS_GONE' }, { origin: 'runtime', decisionCode: 'SERVICE_UNAVAILABLE' })
    logging?.log({ sub: 'process', event: 'process.exit', lvl: plannedShutdown ? 'INFO' : 'ERROR', ...(!plannedShutdown && evidence),
      data: { role: 'data', procInst, exitCode, plannedShutdown, stackState: fatal?.err.stack?.length ? 'available' : 'unavailable',
        reqNos: exitingRequests.map(request => request.reqNo), opIds: exitingRequests.flatMap(request => request.opId ? [request.opId] : []) } })
    for (const request of pending.values()) request.reject(dataExitError(evidence))
    pending.clear()
    listeners.clear()
    if (recovery) await recovery.writes
    resolve()
  }))
  const rejected = (reason: string, reqNo?: number) => logging?.log({ sub: 'ipc', event: 'ipc.rejected', lvl: 'WARN', reqNo,
    data: { channel: 'data', direction: 'data.main', reason } })
  child.on('message', (message: { id: number; result?: unknown; error?: unknown; event?: string; value?: unknown; record?: unknown }) => {
    if (!message || typeof message !== 'object') { rejected('invalidEnvelope'); return }
    if (message.event === 'log') {
      const row = message.record
      if (logging && validateLogInput(row) && row.proc === 'data' && row.procInst === procInst && row.bootId === logging.bootId
        && row.lvl === 'FATAL' && row.failureId && row.err) fatal = { failureId: row.failureId, err: row.err }
      void acceptChildLog(logging, 'data', procInst, row, ack => { if (!closed) child.postMessage(ack) })
      return
    }
    if (message?.event === 'databaseUpgrade') {
      const value = message.value as { fromVersion?: number; toVersion?: number } | undefined
      if (value && Number.isSafeInteger(value.fromVersion) && Number.isSafeInteger(value.toVersion)) {
        onUpgrade?.(value.fromVersion!, value.toVersion!)
      } else rejected('invalidUpgrade')
      return
    }
    if (message?.event === 'import') {
      try { validateSnapshot(message.value) } catch { rejected('invalidSnapshot'); return }
      for (const listener of listeners) { try { listener(message.value) } catch { /* A consumer cannot stop the data host. */ } }
      return
    }
    const request = pending.get(message.id)
    if (!request) { rejected('unknownRequest'); return }
    pending.delete(message.id)
    if (message.error) {
      try {
        const wire = message.error as Record<string, unknown>
        const failure = { code: wire.code, action: wire.action }
        validateError(failure)
        const evidence = { failureId: wire.failureId, err: wire.err, providerDetail: wire.providerDetail }
        if (!validateFailureEvidence(evidence)) throw new Error('Invalid failure evidence')
        request.reject(attachFailure(new BoundaryError(failure.code, failure.action), evidence))
      } catch { rejected('invalidError', message.id); request.reject(new BoundaryError('INVALID_RESPONSE', '请重新打开应用。')) }
    } else if (Object.hasOwn(message, 'result')) request.resolve(message.result)
    else { rejected('missingResult', message.id); request.reject(new BoundaryError('INVALID_RESPONSE', '请重新打开应用。')) }
  })
  return {
    procInst, get plannedShutdown() { return plannedShutdown }, get stackState() { return fatal?.err.stack?.length ? 'available' : 'unavailable' },
    inFlight: () => pending.size ? inFlight() : exitingRequests,
    request<T>(method: string, payload: unknown, opId?: string): Promise<T> {
      if (closed) return Promise.reject(dataExitError(fatal))
      return new Promise<T>((resolve, reject) => {
        const id = ++sequence
        pending.set(id, { resolve: resolve as (value: unknown) => void, reject, opId })
        try { child.postMessage({ id, method, payload, opId }) } catch (error) {
          pending.delete(id)
          const evidence = captureFailure(error, { origin: 'runtime', decisionCode: 'SERVICE_UNAVAILABLE' })
          logging?.log({ sub: 'ipc', event: 'ipc.send.failed', lvl: 'ERROR', reqNo: id, opId, ...evidence,
            data: { channel: 'data', direction: 'main.data' } })
          reject(attachFailure(new BoundaryError('SERVICE_UNAVAILABLE'), evidence))
        }
      })
    },
    onEvent(listener) { listeners.add(listener); return () => { listeners.delete(listener) } },
    async close() {
      if (!closed) { plannedShutdown = true; closed = true; child.kill() }
      await exited
    },
  }
}
