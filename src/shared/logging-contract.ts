export const LOG_FORMAT_VERSION = 1
const severities = ['FATAL', 'ERROR', 'WARN', 'INFO', 'DEBUG'] as const
const processes = ['main', 'data', 'agent', 'renderer'] as const
const errorOrigins = ['provider', 'tool', 'whomi', 'system', 'runtime'] as const
const detailStates = ['present', 'absent', 'redacted', 'truncated'] as const
const codeStates = ['present', 'absent', 'redacted', 'raw'] as const
const subsystems = ['app', 'process', 'journal', 'settings', 'storage', 'db', 'ipc', 'ui', 'auth', 'quota',
  'model', 'import', 'conversation', 'insight', 'tool', 'context'] as const

export type LogSeverity = typeof severities[number]
export type LogProcessRole = typeof processes[number]
export type LogSubsystem = typeof subsystems[number]
export type LogValue = null | boolean | number | string | LogValue[] | LogData
export type LogData = { [key: string]: LogValue }
export type DiagnosticStackFrame = { fn?: string; file?: string; line?: number; column?: number; mapState?: 'mapped' | 'unavailable' }
export type DiagnosticError = {
  name?: string
  origin?: typeof errorOrigins[number]
  stopReason?: string
  responseReceived?: boolean | 'unknown'
  detailState?: typeof detailStates[number]
  codeState?: typeof codeStates[number]
  code?: string
  providerCode?: string
  rawCode?: string
  decisionCode?: string
  databaseVersionDirection?: 'older' | 'newer'
  httpStatus?: number
  detail?: string
  stack?: DiagnosticStackFrame[]
  omittedFrames?: number
  cause?: DiagnosticError
}
export type LogInputRecord = {
  ts: string
  monoMs: number
  bootId: string
  proc: LogProcessRole
  procInst: string
  pid: number
  srcSeq: number
  lvl: LogSeverity
  sub: LogSubsystem
  event: string
  opId?: string
  prevOpId?: string
  taskId?: string
  reqNo?: number
  callNo?: number
  failureId?: string
  msg?: string
  attempt?: number
  causedBy?: string
  err?: DiagnosticError
  data?: LogData
}
export type LogRecord = LogInputRecord & { v: typeof LOG_FORMAT_VERSION; seq: number; appVersion?: string; buildId?: string }
const outcomes = ['running', 'success', 'failed', 'cancelled', 'interrupted', 'unknown'] as const
export type LogOutcome = typeof outcomes[number]
export type ExportBootInfo = { bootId: string; appVersion?: string; buildId?: string; firstTs: string; lastTs: string }
export type ExportManifest = {
  v: typeof LOG_FORMAT_VERSION
  event: 'export.manifest'
  scope: 'operation' | 'boot'
  opId?: string
  bootId?: string
  boots: string[]
  bootInfo: ExportBootInfo[]
  firstTs?: string
  lastTs?: string
  outcome: LogOutcome
  complete: boolean
  missing: string[]
  omitted?: { boots: number; bootInfo: number; missing: number }
  exportedAt: string
}
export type OperationRecordSummary = {
  opId: string
  sub: LogSubsystem
  action?: string
  prevOpId?: string
  startedAt?: string
  endedAt?: string
  endCode?: string
  outcome: LogOutcome
}

export function isLogId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,96}$/.test(value)
}
export function isLogOutcome(value: unknown): value is LogOutcome {
  return outcomes.some(outcome => outcome === value)
}
export function isDiagnosticIdentifier(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,96}$/.test(value)
}
export function isDiagnosticOrigin(value: unknown): value is typeof errorOrigins[number] {
  return errorOrigins.some(origin => origin === value)
}
export function isDetailState(value: unknown): value is typeof detailStates[number] {
  return detailStates.some(state => state === value)
}
export function isCodeState(value: unknown): value is typeof codeStates[number] {
  return codeStates.some(state => state === value)
}

const plain = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object'
  && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)
const count = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
const optionalCount = (value: unknown) => value === undefined || count(value)
const optionalId = (value: unknown) => value === undefined || isLogId(value)
const optionalText = (value: unknown, limit: number) => value === undefined || (typeof value === 'string' && value.length <= limit)
const optionalLine = (value: unknown, limit: number) => value === undefined
  || (typeof value === 'string' && value.length <= limit && !/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u.test(value))
const hasOnly = (record: Record<string, unknown>, names: readonly string[]) => Object.keys(record).every(key => names.includes(key))
const inputFields = ['ts', 'monoMs', 'bootId', 'proc', 'procInst', 'pid', 'srcSeq', 'lvl', 'sub', 'event', 'opId',
  'prevOpId', 'taskId', 'reqNo', 'callNo', 'failureId', 'msg', 'attempt', 'causedBy', 'err', 'data']
const recordFields = [...inputFields, 'v', 'seq', 'appVersion', 'buildId']

// Bound work before JSON serialization, including cyclic structured-clone messages.
function boundedTree(root: unknown, maxBytes = 64 * 1024) {
  let remaining = maxBytes, nodes = 2048
  function visit(value: unknown, depth: number, inData: boolean): boolean {
    if (--nodes < 0 || depth > 12 || remaining < 0) return false
    if (typeof value === 'string') {
      remaining -= value.length
      return remaining >= 0
    }
    if (value === null || typeof value === 'boolean') return true
    if (typeof value === 'number') return Number.isFinite(value)
    if (Array.isArray(value)) {
      if (value.length > 256) return false
      for (let i = 0; i < value.length; i++) {
        const item = Object.getOwnPropertyDescriptor(value, i)
        if (!item || !('value' in item) || !visit(item.value, depth + 1, inData)) return false
      }
      return true
    }
    if (!plain(value)) return false
    for (const key in value) {
      if (!Object.hasOwn(value, key)) return false
      remaining -= key.length
      const property = Object.getOwnPropertyDescriptor(value, key)
      if (remaining < 0 || key.length > 128 || !property || !('value' in property)) return false
      if (property.value === undefined && !inData) continue
      if (!visit(property.value, depth + 1, inData || (depth === 0 && key === 'data'))) return false
    }
    return true
  }
  return visit(root, 0, false) && new TextEncoder().encode(JSON.stringify(root)).length <= maxBytes
}

function validError(value: unknown, depth = 0): boolean {
  if (!plain(value) || depth > 2 || !hasOnly(value, ['name', 'code', 'providerCode', 'rawCode', 'decisionCode',
    'httpStatus', 'detail', 'stack', 'omittedFrames', 'cause', 'origin', 'stopReason', 'responseReceived', 'detailState', 'codeState', 'databaseVersionDirection'])) return false
  return optionalText(value.name, 128) && optionalText(value.detail, 64 * 1024)
    && ['code', 'providerCode', 'decisionCode', 'stopReason'].every(key => value[key] === undefined || isDiagnosticIdentifier(value[key]))
    && optionalLine(value.rawCode, 128)
    && (value.origin === undefined || isDiagnosticOrigin(value.origin))
    && (value.databaseVersionDirection === undefined || value.databaseVersionDirection === 'older' || value.databaseVersionDirection === 'newer')
    && (value.responseReceived === undefined || typeof value.responseReceived === 'boolean' || value.responseReceived === 'unknown')
    && (value.detailState === undefined || isDetailState(value.detailState)) && (value.codeState === undefined || isCodeState(value.codeState))
    && (value.httpStatus === undefined || (count(value.httpStatus) && value.httpStatus >= 100 && value.httpStatus <= 599))
    && optionalCount(value.omittedFrames) && (value.cause === undefined || validError(value.cause, depth + 1))
    && (value.stack === undefined || (Array.isArray(value.stack) && value.stack.length <= 8 && value.stack.every(frame =>
      plain(frame) && hasOnly(frame, ['fn', 'file', 'line', 'column', 'mapState']) && optionalText(frame.file, 4096)
      && (frame.mapState === undefined || frame.mapState === 'mapped' || frame.mapState === 'unavailable')
      && optionalText(frame.fn, 4096) && optionalCount(frame.line) && optionalCount(frame.column))))
}

function validEnvelope(value: Record<string, unknown>) {
  const time = typeof value.ts === 'string' && value.ts.length === 24 ? Date.parse(value.ts) : NaN
  return typeof value.ts === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value.ts)
    && Number.isFinite(time) && new Date(time).toISOString() === value.ts && typeof value.monoMs === 'number' && value.monoMs >= 0
    && count(value.pid) && count(value.srcSeq) && isLogId(value.bootId) && isLogId(value.procInst)
    && severities.some(level => level === value.lvl) && processes.some(role => role === value.proc)
    && subsystems.some(sub => sub === value.sub) && typeof value.event === 'string'
    && /^[A-Za-z][A-Za-z0-9_.-]{0,95}$/.test(value.event) && optionalId(value.opId) && optionalId(value.prevOpId)
    && optionalId(value.taskId) && optionalCount(value.reqNo) && optionalCount(value.attempt)
    && optionalCount(value.callNo) && optionalId(value.failureId) && optionalLine(value.msg, 1024)
    && optionalText(value.causedBy, 128) && (value.err === undefined || validError(value.err))
    && (value.data === undefined || plain(value.data))
}

export function validateLogInput(value: unknown, maxBytes = 64 * 1024): value is LogInputRecord {
  return plain(value) && boundedTree(value, maxBytes) && hasOnly(value, inputFields) && validEnvelope(value)
}

export function validateDiagnosticError(value: unknown): value is DiagnosticError {
  return boundedTree(value) && validError(value)
}

export function validateLogRecord(value: unknown): value is LogRecord {
  return plain(value) && boundedTree(value) && hasOnly(value, recordFields) && validEnvelope(value)
    && value.v === LOG_FORMAT_VERSION && count(value.seq) && optionalText(value.appVersion, 128) && optionalText(value.buildId, 128)
}
