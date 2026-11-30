import {
  isLogOutcome, type LogInputRecord, type LogOutcome, type LogRecord, type LogSubsystem, type OperationRecordSummary,
} from '../../../src/shared/logging-contract'

// Consecutive source events share a range even when the main writer interleaves multiple sources.
class SourceHistory {
  private ranges = new Map<string, [number, number][]>()
  private key(record: LogInputRecord) { return record.bootId + '/' + record.procInst }
  has(record: LogInputRecord) {
    return this.ranges.get(this.key(record))?.some(([low, high]) => low <= record.srcSeq && record.srcSeq <= high) ?? false
  }
  add(record: LogInputRecord) {
    const key = this.key(record), n = record.srcSeq
    let ranges = this.ranges.get(key)
    if (!ranges) { ranges = []; this.ranges.set(key, ranges) }
    const last = ranges.at(-1)
    if (!last || n > last[1] + 1) { ranges.push([n, n]); return }
    if (n === last[1] + 1) { last[1] = n; return }
    const i = ranges.findIndex(([, high]) => high + 1 >= n)
    const range = ranges[i]
    if (n < range[0] - 1) ranges.splice(i, 0, [n, n])
    else {
      range[0] = Math.min(range[0], n)
      range[1] = Math.max(range[1], n)
      const next = ranges[i + 1]
      if (next && range[1] + 1 === next[0]) { range[1] = next[1]; ranges.splice(i + 1, 1) }
    }
  }
}

type OpStart = { seq: number; at: string; prevOpId?: string; action?: string }
type OpEnd = { seq: number; at: string; outcome: LogOutcome; code?: string }
type OpFragment = { sub: LogSubsystem; start?: OpStart; end?: OpEnd; resumed?: number }
type Binding = { seq: number; opId: string }
type Segment = { sources: SourceHistory; operations: Map<string, OpFragment>; bindings: Map<string, Binding>; importReceipts: Set<string> }
const taskKey = (sub: LogSubsystem, taskId: string, createdAt: number) => [sub, taskId, createdAt].join('/')

export class JournalIndex {
  private segments = new Map<string, Segment>()
  private errors: { segment: Segment; row: LogRecord }[] = []
  private live = new Map<string, LogSubsystem>()
  private failures = new Map<string, Set<string>>()
  failureCount(id: string) { return this.failures.get(id)?.size ?? 0 }
  private bootId: string | undefined

  reset() {
    this.segments.clear()
    this.errors = []
    this.live.clear()
    this.failures.clear()
    this.bootId = undefined
  }

  observe(path: string, row: LogRecord) {
    let segment = this.segments.get(path)
    if (!segment) {
      segment = { sources: new SourceHistory(), operations: new Map(), bindings: new Map(), importReceipts: new Set() }
      this.segments.set(path, segment)
    }
    segment.sources.add(row)
    if (row.lvl === 'ERROR' || row.lvl === 'FATAL') {
      if (row.opId && row.failureId) this.failures.get(row.opId)?.add(row.failureId)
      const previous = this.errors.at(-1)
      this.errors.push({ segment, row })
      if (previous && previous.row.seq > row.seq) this.errors.sort((a, b) => a.row.seq - b.row.seq)
      if (this.errors.length > 100) this.errors.shift()
    }
    if (row.proc !== 'main') return
    if (row.sub === 'import' && row.event === 'import.failure' && typeof row.data?.receiptId === 'string') {
      segment.importReceipts.add(row.data.receiptId)
    }
    if (row.sub === 'app' && row.event === 'app.start' && row.bootId !== this.bootId) {
      this.live.clear()
      this.failures.clear()
      this.bootId = row.bootId
    }
    if (row.sub === 'app' && row.event === 'app.shutdown' && row.bootId === this.bootId) this.live.clear()
    if (!row.opId || !['op.start', 'op.bind', 'op.end', 'op.resume'].includes(row.event)) return
    const op = segment.operations.get(row.opId) ?? { sub: row.sub }
    if (row.event === 'op.start') {
      op.start = { seq: row.seq, at: row.ts, prevOpId: row.prevOpId,
        action: typeof row.data?.action === 'string' ? row.data.action : undefined }
      // A running operation can outlast its start segment. Only its identity must survive until it ends.
      if (!this.bootId || row.bootId === this.bootId) {
        this.live.set(row.opId, row.sub)
        if (row.sub === 'insight') this.failures.set(row.opId, new Set())
      }
    } else if (row.event === 'op.resume') {
      op.resumed = row.seq
      this.live.set(row.opId, row.sub)
    } else if (row.event === 'op.end') {
      op.end = { seq: row.seq, at: row.ts, code: typeof row.data?.code === 'string' ? row.data.code : undefined, outcome: isLogOutcome(row.data?.outcome) ? row.data.outcome : 'unknown' }
      this.live.delete(row.opId)
      this.failures.delete(row.opId)
    } else if (row.taskId && typeof row.data?.createdAt === 'number') {
      segment.bindings.set(taskKey(row.sub, row.taskId, row.data.createdAt), { seq: row.seq, opId: row.opId })
    }
    segment.operations.set(row.opId, op)
  }

  sealed(from: string, to: string) {
    const segment = this.segments.get(from)
    if (!segment) return
    this.segments.delete(from)
    this.segments.set(to, segment)
  }

  removed(path: string) {
    const segment = this.segments.get(path)
    if (!segment) return
    this.segments.delete(path)
    this.errors = this.errors.filter(error => error.segment !== segment)
  }

  sourcePath(row: LogInputRecord): string | undefined {
    for (const [path, segment] of this.segments) if (segment.sources.has(row)) return path
  }

  importReceiptPath(id: string): string | undefined {
    for (const [path, segment] of this.segments) if (segment.importReceipts.has(id)) return path
  }

  operation(opId: string): OperationRecordSummary | undefined {
    let sub = this.live.get(opId), start: OpStart | undefined, end: OpEnd | undefined
    let resumed = -1
    for (const segment of this.segments.values()) {
      const op = segment.operations.get(opId)
      if (!op) continue
      resumed = Math.max(resumed, op.resumed ?? -1)
      sub ??= op.sub
      if (op.start && (!start || op.start.seq < start.seq)) start = op.start
      if (op.end && (!end || op.end.seq > end.seq)) end = op.end
    }
    if (!sub) return
    if (end && resumed > end.seq) end = undefined
    return { opId, sub, action: start?.action, prevOpId: start?.prevOpId, startedAt: start?.at, endedAt: end?.at, endCode: end?.code,
      outcome: end?.outcome ?? (start || this.live.has(opId) ? 'running' : 'unknown') }
  }

  operations() {
    const ids = new Set(this.live.keys())
    for (const segment of this.segments.values()) for (const id of segment.operations.keys()) ids.add(id)
    return [...ids].map(id => this.operation(id)!)
  }

  findByTask(sub: LogSubsystem, taskId: string, createdAt: number): string | null {
    const key = taskKey(sub, taskId, createdAt)
    let latest: Binding | undefined
    for (const segment of this.segments.values()) {
      const binding = segment.bindings.get(key)
      if (binding && (!latest || binding.seq > latest.seq)) latest = binding
    }
    return latest?.opId ?? null
  }

  recentErrors(limit: number): LogRecord[] {
    if (!(limit > 0)) return []
    return this.errors.slice(-Math.min(Math.ceil(limit), 100)).reverse().map(error => structuredClone(error.row))
  }
}
