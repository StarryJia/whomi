import { isLogId, validateLogInput } from '../../../src/shared/logging-contract'
import { captureFailure, createProcessEmitter, type LogSink } from '../../../src/shared/log-emitter'
import { writePendingSync } from './pending'

type Role = 'data' | 'agent'
export type ChildHostLogging = { installDirectory: string; bootId: string; ingestChildRecord(record: unknown): Promise<boolean>; log: LogSink }
export function childLogEnvironment(logging: ChildHostLogging | undefined, procInst: string) {
  return logging ? { WHOMI_LOG_ROOT: logging.installDirectory, WHOMI_LOG_BOOT: logging.bootId, WHOMI_LOG_INSTANCE: procInst } : {}
}
export function acceptChildLog(logging: ChildHostLogging | undefined, role: Role, procInst: string, record: unknown) {
  if (!logging) return
  if (validateLogInput(record) && record.proc === role && record.bootId === logging.bootId && record.procInst === procInst) {
    void logging.ingestChildRecord(record)
  } else logging.log({ sub: 'ipc', event: 'ipc.rejected', lvl: 'WARN', data: { channel: 'log', direction: role + '.main', reason: 'invalidRecord' } })
}
export function childProcessLogger(proc: Role, port: { postMessage(message: unknown): void }) {
  const { WHOMI_LOG_ROOT: root, WHOMI_LOG_BOOT: bootId, WHOMI_LOG_INSTANCE: procInst } = process.env
  let connected = true
  const transport = port as typeof port & { once?(event: 'close', listener: () => void): unknown }
  transport.once?.('close', () => { connected = false })
  let log: LogSink = () => {}
  if (root && isLogId(bootId) && isLogId(procInst)) log = createProcessEmitter({ proc, bootId, procInst, pid: process.pid },
    record => {
      if (!connected || process.connected === false) throw Error('Parent channel closed')
      port.postMessage({ event: 'log', record })
    }, record => writePendingSync(root, record))
  return { log, fatal(error: unknown, origin: string) {
    log({ lvl: 'FATAL', sub: 'process', event: 'process.uncaught_exception', ...captureFailure(error, { origin: 'runtime' }), data: { origin } })
  } }
}
