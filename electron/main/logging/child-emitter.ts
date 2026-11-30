import { isLogId, validateLogInput, type LogData } from '../../../src/shared/logging-contract'
import { captureFailure, createProcessEmitter, type FailureEvidence, type LogSink } from '../../../src/shared/log-emitter'
import { readPendingForProcess, removePendingSync, removeUnchanged, requiresChildLogAck, spoolPendingSync } from './pending'

type Role = 'data' | 'agent'
export type ChildLogAck = { method: 'logAck'; srcSeq: number }
const maxPendingPaths = 1024
export type ChildHostLogging = { installDirectory: string; bootId: string; ingestChildRecord(record: unknown): Promise<boolean>; log: LogSink }
export function childLogEnvironment(logging: ChildHostLogging | undefined, procInst: string) {
  return logging ? { WHOMI_LOG_ROOT: logging.installDirectory, WHOMI_LOG_BOOT: logging.bootId, WHOMI_LOG_INSTANCE: procInst } : {}
}
export async function acceptChildLog(logging: ChildHostLogging | undefined, role: Role, procInst: string, record: unknown,
  acknowledge: (message: ChildLogAck) => void) {
  if (!logging) return
  if (!validateLogInput(record) || record.proc !== role || record.bootId !== logging.bootId || record.procInst !== procInst) {
    logging.log({ sub: 'ipc', event: 'ipc.rejected', lvl: 'WARN', data: { channel: 'log', direction: role + '.main', reason: 'invalidRecord' } })
    return
  }
  try {
    if (await logging.ingestChildRecord(record) && requiresChildLogAck(record)) acknowledge({ method: 'logAck', srcSeq: record.srcSeq })
  } catch { /* A failed write or closed channel leaves the child's copy for replay. */ }
}

export function recoverExitedChildLogs(logging: ChildHostLogging, role: Role, procInst: string) {
  const files = readPendingForProcess(logging.installDirectory, logging.bootId, role, procInst)
  let fatal: FailureEvidence | undefined
  for (const { record } of files) {
    if (record.lvl === 'FATAL' && record.failureId && record.err) fatal = { failureId: record.failureId, err: record.err }
  }
  // Queue every source record before notifying callers of the exit. A failed append or unlink leaves its copy for replay.
  const writes = Promise.allSettled(files.map(async file => {
    if (await logging.ingestChildRecord(file.record)) removeUnchanged(file)
  }))
  return { fatal, writes }
}

export function childProcessLogger(proc: Role, port: { postMessage(message: unknown): void }) {
  const { WHOMI_LOG_ROOT: root, WHOMI_LOG_BOOT: bootId, WHOMI_LOG_INSTANCE: procInst } = process.env
  const pending = new Map<number, string>()
  let log: LogSink = () => {}
  if (root && isLogId(bootId) && isLogId(procInst)) log = createProcessEmitter({ proc, bootId, procInst, pid: process.pid },
    record => {
      if (requiresChildLogAck(record)) {
        const path = spoolPendingSync(root, record)
        if (path) {
          // Evicted paths stay on disk until replay if main never acknowledges them.
          if (pending.size >= maxPendingPaths) pending.delete(pending.keys().next().value!)
          pending.set(record.srcSeq, path)
        }
      }
      port.postMessage({ event: 'log', record })
    })
  return { log, acknowledge(srcSeq: number) {
    const path = pending.get(srcSeq)
    if (path === undefined) return
    try { removePendingSync(path) } catch { /* Replay retries cleanup when the directory is writable. */ }
    pending.delete(srcSeq)
  }, fatal(error: unknown, origin: string, facts?: LogData) {
    log({ lvl: 'FATAL', sub: 'process', event: 'process.uncaught_exception', ...captureFailure(error, { origin: 'runtime' }), data: { ...facts, origin } })
  } }
}
