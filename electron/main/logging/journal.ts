import { randomUUID } from 'node:crypto'
import { closeSync, fstatSync, fsyncSync, lstatSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import {
  isLogId, LOG_FORMAT_VERSION, validateLogInput, validateLogRecord,
  type LogData, type LogInputRecord, type LogOutcome, type LogRecord, type LogSubsystem,
} from '../../../src/shared/logging-contract'
import { sanitizeDiagnosticError, sanitizeLogData, serializeBoundedJsonlLine } from '../../../src/shared/log-sanitization'
import { createLogExporter, pruneExports } from './exporter'
import { JournalIndex } from './journal-index'
import { checkedLogFile, ensureLogDirectory, JOURNAL_MAX_BYTES, listSegments, logPaths, openLogFile } from './paths'
import { prunePending, replayPendingBatches, requiresChildLogAck, writePendingSync } from './pending'
import { readJournalLines } from './reader'
import { createStackResolver } from './source-map'

const day = 86_400_000
const mib = 1024 * 1024
type Options = {
  installDirectory: string; appVersion: string; buildId: string; bootId?: string; procInst?: string
  appStartData?: LogData; appRoot?: string
  maxSegmentBytes?: number; maxTotalBytes?: number; targetTotalBytes?: number; retentionMs?: number
  exportTtlMs?: number; now?: () => number; onWriteFailure?: (action: string) => void
}
type LocalEvent = Pick<LogInputRecord, 'sub' | 'event' | 'data' | 'opId' | 'prevOpId' | 'taskId' | 'reqNo' | 'callNo'
  | 'failureId' | 'attempt' | 'causedBy' | 'msg'>
  & { lvl?: LogInputRecord['lvl']; err?: unknown }
type StartOperation = { sub: LogSubsystem; action: string; opId?: string; prevOpId?: string }
type Damage = { path: string; offset: number; bytes: number; lines: number; tail: boolean; missingBytes: number | null }

export function createLogJournal(options: Options) {
  const { appVersion, buildId } = options
  const bootId = options.bootId ?? randomUUID(), procInst = options.procInst ?? randomUUID()
  const now = options.now ?? Date.now, paths = logPaths(options.installDirectory)
  const { installDirectory } = paths
  const maximum = options.maxTotalBytes ?? JOURNAL_MAX_BYTES
  const maxSegment = Math.min(options.maxSegmentBytes ?? 8 * mib, maximum)
  const target = options.targetTotalBytes ?? Math.floor(maximum * 7 / 8)
  const retention = options.retentionMs ?? 30 * day, exportTtl = options.exportTtlMs ?? day
  const appStartData = options.appStartData && sanitizeLogData(options.appStartData)
  if (!isLogId(bootId) || !isLogId(procInst) || !appVersion || !buildId || appVersion.length > 128 || buildId.length > 128
    || ![maxSegment, maximum, target, retention, exportTtl].every(n => Number.isSafeInteger(n) && n >= 0)
    || !maxSegment || !maximum || target > maximum) throw Error('Invalid journal options')

  const exporter = createLogExporter(installDirectory, now)
  const stackResolver = createStackResolver(options.appRoot)
  const bootBuilds = new Map<string, string>()
  const exporting = new Set<Promise<string>>()
  const flushListeners = new Set<() => void>()
  const index = new JournalIndex()
  const started = new Map<string, number>(), stopped = new Set<string>(), reported = new Set<string>()
  let seq = 0, srcSeq = 0, activeBytes = 0, activeDay = '', headroom = 0
  let lastArchivePrefix = '', lastArchiveOrdinal = 0
  let ready = false, closed = false, debugEnabled = false, missed = 0, failureReported = false
  const missedByOperation = new Map<string | undefined, { count: number; first: string; last: string }>()
  const queue: (() => void)[] = []
  let loading: Generator<void> | undefined
  let scheduled = false

  function drain(synchronous = false) {
    if (queue.length && !ready && !closed) {
      try {
        if (!advanceStartup(synchronous)) {
          setImmediate(drain)
          return
        }
      } catch { failed(false) }
    }
    const count = synchronous ? queue.length : Math.min(32, queue.length)
    for (const work of queue.splice(0, count)) work()
    if (queue.length) {
      if (synchronous) drain(true)
      else setImmediate(drain)
      return
    }
    scheduled = false
  }
  function enqueue<T>(work: () => T): Promise<Awaited<T>> {
    return new Promise((resolve, reject) => {
      queue.push(() => { try { resolve(Promise.resolve(work())) } catch (error) { reject(error) } })
      if (!scheduled) { scheduled = true; queueMicrotask(drain) }
    })
  }
  function failed(missedRecord: boolean, opId?: string) {
    if (missedRecord) {
      missed++
      // A prolonged disk outage must not allocate one entry for every new operation indefinitely.
      const scope = missedByOperation.has(opId) || missedByOperation.size < 256 ? opId : undefined
      const time = new Date(now()).toISOString(), gap = missedByOperation.get(scope)
      if (gap) { gap.count++; gap.last = time }
      else missedByOperation.set(scope, { count: 1, first: time, last: time })
    }
    if (failureReported) return
    failureReported = true
    try { options.onWriteFailure?.('无法写入日志。请检查安装目录的写入权限和磁盘空间。') }
    catch { /* A failed notification cannot take down the writer. */ }
  }
  function local(event: LocalEvent) {
    return { ...event, lvl: event.lvl ?? 'INFO', ts: new Date(now()).toISOString(), monoMs: performance.now(), bootId,
      proc: 'main' as const, procInst, pid: process.pid, srcSeq: 0 }
  }
  function observe(path: string, row: LogRecord) {
    index.observe(path, row)
    seq = Math.max(seq, row.seq)
    if (row.proc === 'main' && row.procInst === procInst && row.bootId === bootId) srcSeq = Math.max(srcSeq, row.srcSeq)
    if (row.proc === 'main' && row.sub === 'app' && row.event === 'app.start') started.set(row.bootId, row.seq)
    if (row.proc === 'main' && row.buildId && (row.event === 'app.start' || row.event === 'journal.segment')) bootBuilds.set(row.bootId, row.buildId)
    if (row.proc === 'main' && row.sub === 'app' && row.event === 'app.shutdown') stopped.add(row.bootId)
    if (row.proc === 'main' && row.sub === 'journal' && row.event === 'journal.previous_shutdown_not_observed'
      && typeof row.data?.previousBootId === 'string') {
      reported.add(row.data.previousBootId)
    }
  }

  function seal() {
    const activeStat = checkedLogFile(paths.active)
    let second = now()
    const startOfDay = Date.parse(activeDay + 'T00:00:00.000Z'), endOfDay = startOfDay + day - 1
    const delayed = endOfDay < second
    // Retention follows the segment's UTC day even if the app reopens weeks later.
    if (delayed) {
      const mtime = activeStat.mtimeMs
      second = mtime >= startOfDay && mtime <= endOfDay ? mtime : endOfDay
    }
    const existing = listSegments(paths).map(path => basename(path))
    let step = 1000
    while (true) {
      const stamp = new Date(second).toISOString().slice(0, 19).replaceAll(':', '') + 'Z'
      const prefix = 'whomi.' + stamp + '.'
      let previous = prefix === lastArchivePrefix ? lastArchiveOrdinal : 0
      // Retention may have removed low ordinals while newer files from this same second survive.
      for (const name of existing) if (name.startsWith(prefix)) previous = Math.max(previous, Number(name.split('.')[2]))
      const ordinal = previous + 1
      if (ordinal > 999) {
        if (delayed && second + step > endOfDay) step = -1000
        second += step
        if (delayed && second < startOfDay) throw Error('No available archive name on segment day')
        continue
      }
      const path = join(paths.root, prefix + String(ordinal).padStart(3, '0') + '.jsonl')
      const fd = openLogFile(paths.active, 'a')
      try {
        fsyncSync(fd)
        renameSync(paths.active, path)
        lastArchivePrefix = prefix; lastArchiveOrdinal = ordinal
        index.sealed(paths.active, path)
        activeBytes = 0; activeDay = ''; headroom = 0
      } finally { closeSync(fd) }
      return path
    }
  }

  function prune(preserveExport?: string) {
    const time = now()
    const pendingBytes = prunePending(paths)
    if (preserveExport && checkedLogFile(preserveExport).size + activeBytes + pendingBytes > maximum) {
      unlinkSync(preserveExport)
      throw Error('导出文件超出日志容量上限。请选择较小的操作范围。')
    }
    const exportBytes = pruneExports(paths, time, exportTtl, Infinity, preserveExport)
    const archives = listSegments(paths).filter(path => path !== paths.active).map(path => {
      const name = basename(path), size = checkedLogFile(path).size
      const iso = name.split('.')[1].replace(/T(\d\d)(\d\d)(\d\d)Z$/, 'T$1:$2:$3Z')
      return { path, size, expired: Date.parse(iso) <= time - retention }
    })
    let total = activeBytes + pendingBytes + exportBytes + archives.reduce((sum, file) => sum + file.size, 0)
    const reachedCapacity = total >= maximum
    for (const archive of archives) {
      if (!archive.expired && (!reachedCapacity || total <= target)) continue
      checkedLogFile(archive.path)
      unlinkSync(archive.path)
      index.removed(archive.path)
      total -= archive.size
    }
    if (reachedCapacity && total > target && exportBytes) {
      total += pruneExports(paths, time, exportTtl, Math.max(0, target - (total - exportBytes)), preserveExport) - exportBytes
    }
    headroom = maximum - total
  }

  function prepare(input: Omit<LogInputRecord, 'err'> & { err?: unknown }, secrets?: readonly string[], version?: { appVersion: string; buildId: string }, alreadyMapped = false) {
    const knownBuild = bootBuilds.get(input.bootId)
    const err = input.err == null || alreadyMapped ? input.err
      : stackResolver.resolveError(sanitizeDiagnosticError(input.err, secrets), input.bootId === bootId || (buildId !== 'unknown' && knownBuild === buildId))
    // Reserve the longest possible main sequence number before the line budget is enforced.
    const line = serializeBoundedJsonlLine({ ...input, err, v: LOG_FORMAT_VERSION, seq: Number.MAX_SAFE_INTEGER,
      srcSeq: Number.MAX_SAFE_INTEGER, ...version }, secrets)
    const record: unknown = JSON.parse(line)
    if (!validateLogRecord(record)) throw Error('Invalid log record')
    record.srcSeq = input.srcSeq
    return record
  }
  function persist(record: LogRecord, create: boolean, durable: boolean, assignSource: boolean) {
    const fd = openLogFile(paths.active, create ? 'wx' : 'a')
    try {
      if (fstatSync(fd).size !== activeBytes) throw Error('Active journal size changed')
      record.seq = seq + 1
      if (assignSource) record.srcSeq = ++srcSeq
      if (!Number.isSafeInteger(record.seq) || !Number.isSafeInteger(record.srcSeq)) throw Error('Journal sequence exhausted')
      const line = JSON.stringify(record) + '\n'
      writeFileSync(fd, line, 'utf8')
      if (durable) fsyncSync(fd)
      activeBytes += Buffer.byteLength(line)
      headroom -= Buffer.byteLength(line)
      observe(paths.active, record)
    } catch (error) {
      // A failed write may already have appended a prefix. Reinspect before the next append.
      ready = false
      throw error
    } finally { closeSync(fd) }
  }
  function startSegment(today: string) {
    const header = prepare(local({ sub: 'journal', event: 'journal.segment' }), undefined, { appVersion, buildId })
    // An empty file can survive a failed exclusive create.
    persist(header, !lstatSync(paths.active, { throwIfNoEntry: false }), false, true)
    activeDay = today
  }
  function append(record: LogRecord, assignSource: boolean, durable = false) {
    const today = new Date(now()).toISOString().slice(0, 10)
    if (activeBytes && (activeBytes >= maxSegment || today !== activeDay)) seal()
    if (!activeBytes) startSegment(today)
    const shutdown = record.proc === 'main' && record.sub === 'app' && record.event === 'app.shutdown'
    persist(record, false, durable || record.lvl === 'FATAL' || shutdown, assignSource)
    if (activeBytes >= maxSegment) {
      // The event is acknowledged once appended, even if opening the next segment fails.
      try { seal(); startSegment(today) } catch { failed(false) }
    }
  }
  function internal(event: LocalEvent, version?: { appVersion: string; buildId: string }) {
    append(prepare(local(event), undefined, version), true)
  }
  function sourcePersisted(input: LogInputRecord, durable: boolean) {
    return alreadyWritten(index.sourcePath(input), durable)
  }
  function alreadyWritten(existing: string | undefined, durable: boolean) {
    if (!existing) return false
    if (durable) {
      try {
        checkedLogFile(existing)
        if (existing === paths.active) {
          // A previous flush can fail even after the complete line becomes readable.
          const fd = openLogFile(existing, 'a')
          try {
            if (fstatSync(fd).size !== activeBytes) throw Error('Active journal size changed')
            fsyncSync(fd)
          } finally { closeSync(fd) }
        }
      } catch (error) { ready = false; throw error }
    }
    return true
  }

  function* loadHistory() {
    ensureLogDirectory(paths.root)
    // Scan before pruning: a retained emergency record may already exist in the oldest segment.
    index.reset(); started.clear(); stopped.clear(); reported.clear(); bootBuilds.clear()
    activeDay = ''; activeBytes = 0
    let scanned = 0
    const damage: Damage[] = [], reportedDamage = new Set<string>()
    for (const path of listSegments(paths)) {
      const fd = openLogFile(path, 'r')
      let middle: Damage | undefined
      try {
        const size = fstatSync(fd).size
        if (path === paths.active) activeBytes = size
        for (const line of readJournalLines(fd, size)) {
          // Startup may cover 128 MiB. Keep the main event loop available between batches.
          if (++scanned % 256 === 0) yield
          if (!line.record) {
            const tail = line.offset + line.bytes === size
            // Aggregate malformed middle lines so one damaged file cannot flood its replacement.
            if (!tail && middle) {
              middle.bytes += line.bytes
              middle.lines++
            } else {
              const item = { path, offset: line.offset, bytes: line.bytes, lines: 1, tail, missingBytes: line.missingBytes ?? null }
              damage.push(item)
              if (!tail) middle = item
            }
            continue
          }
          const row = line.record
          if (!line.offset && path === paths.active) activeDay = row.ts.slice(0, 10)
          if (row.proc === 'main' && row.sub === 'journal' && ['journal.partial_tail', 'journal.corrupt_line'].includes(row.event)) {
            reportedDamage.add(row.data?.file + '/' + row.data?.offset)
          }
          observe(path, row)
        }
      } finally { closeSync(fd) }
    }
    if (damage.some(item => item.path === paths.active)) {
      const archived = seal()
      for (const item of damage) if (item.path === paths.active) item.path = archived
    }
    for (const item of damage) {
      const file = basename(item.path)
      if (!reportedDamage.has(file + '/' + item.offset)) {
        internal({ lvl: 'WARN', sub: 'journal', event: item.tail ? 'journal.partial_tail' : 'journal.corrupt_line',
          data: { file, offset: item.offset, damagedBytes: item.bytes, damagedLines: item.lines, missingBytes: item.missingBytes } })
      }
    }
    yield* replayPendingBatches(paths, input => {
      if (!sourcePersisted(input, true)) append(prepare(input), false, true)
      // The current child's exit callback still needs its fatal evidence if the port dropped the message.
      return !(input.bootId === bootId && input.proc !== 'main' && input.lvl === 'FATAL')
    }, (count, reasons) => {
      internal({ sub: 'journal', event: 'journal.pending_corrupt', lvl: 'WARN', data: { count, reasons } })
    })
    const prior = [...started].filter(([id]) => id !== bootId).sort((a, b) => b[1] - a[1])[0]?.[0]
    if (prior && !stopped.has(prior) && !reported.has(prior)) {
      internal({ sub: 'journal', event: 'journal.previous_shutdown_not_observed', lvl: 'WARN', data: { previousBootId: prior } })
    }
    if (!started.has(bootId)) internal({ sub: 'app', event: 'app.start', data: appStartData }, { appVersion, buildId })
    prune()
    ready = true
  }
  function advanceStartup(synchronous: boolean) {
    if (ready) return true
    loading ??= loadHistory()
    try {
      do {
        if (loading.next().done) { loading = undefined; return true }
      } while (synchronous)
      return false
    } catch (error) { loading = undefined; throw error }
  }
  function initialize() { advanceStartup(true) }
  function reportRecovery() {
    if (!failureReported) return
    if (!missedByOperation.size) internal({ sub: 'journal', event: 'journal.write_recovered', lvl: 'WARN', data: { missedRecords: 0 } })
    for (const [opId, gap] of missedByOperation) {
      internal({ sub: 'journal', event: 'journal.write_recovered', lvl: 'WARN', opId,
        data: { missedRecords: gap.count, firstMissedAt: gap.first, lastMissedAt: gap.last } })
      missedByOperation.delete(opId)
    }
    failureReported = false
    missed = 0
  }
  function write(action: () => void, opId?: string) {
    if (closed) return false
    try {
      initialize()
      action()
    } catch { failed(true, opId); return false }
    try {
      if (headroom <= 0) prune()
      reportRecovery()
    } catch { failed(false) }
    return true
  }

  function log(event: LocalEvent, secrets: readonly string[] = [], durable = false) {
    if (closed || (event.lvl === 'DEBUG' && !debugEnabled)) return Promise.resolve(false)
    // Capture the caller's evidence and credentials before deferring the physical append.
    let record: LogRecord
    try { record = prepare(local(event), secrets) } catch { return Promise.resolve(false) }
    return enqueue(() => write(() => {
      // SQLite acknowledges this receipt in a separate transaction. A restart can land between the two writes.
      const receiptId = record.sub === 'import' && record.event === 'import.failure' ? record.data?.receiptId : undefined
      if (durable && typeof receiptId === 'string' && alreadyWritten(index.importReceiptPath(receiptId), true)) return
      append(record, true, durable)
    }, record.opId))
  }
  function fatalSync(event: LocalEvent, secrets?: readonly string[]) {
    const record = prepare(local({ ...event, lvl: 'FATAL' }), secrets)
    if (!closed) {
      drain(true)
      if (write(() => append(record, true, true), record.opId)) return
    }
    const { v: _version, seq: _seq, ...input } = record
    // Replay performs the mapping once it knows the originating boot's build.
    if (event.err != null) input.err = sanitizeDiagnosticError(event.err, secrets)
    if (!input.srcSeq) input.srcSeq = ++srcSeq
    writePendingSync(installDirectory, input)
  }
  function ingestChildRecord(input: unknown, secrets: readonly string[] = []) {
    if (closed || !validateLogInput(input) || input.proc === 'main' || input.procInst === procInst
      || (input.lvl === 'DEBUG' && !debugEnabled)) return Promise.resolve(false)
    let record: LogRecord
    try { record = prepare(input, secrets) } catch { return Promise.resolve(false) }
    const durable = record.proc === 'renderer' ? record.lvl === 'FATAL' : requiresChildLogAck(record)
    return enqueue(() => write(() => { if (!sourcePersisted(record, durable)) append(record, false, durable) }, record.opId))
  }
  function beginOperation({ sub, action, opId = randomUUID(), prevOpId }: StartOperation) {
    if (closed) throw Error('Journal is closed')
    if (!isLogId(opId) || (prevOpId !== undefined && !isLogId(prevOpId))) throw Error('Invalid operation ID')
    const record = prepare(local({ sub, event: 'op.start', opId, prevOpId, data: { action } }))
    void enqueue(() => write(() => { if (!index.operation(opId)) append(record, true) }, opId))
    return opId
  }
  function operationEvent(opId: string, event: Omit<LocalEvent, 'sub'>, secrets?: readonly string[]) {
    if (!isLogId(opId) || closed) return Promise.resolve(false)
    let record: LogRecord
    // Reserve room for the longest subsystem until the queued operation start supplies its actual value.
    try { record = prepare(local({ ...event, sub: 'conversation', opId }), secrets) } catch { return Promise.resolve(false) }
    return enqueue(() => {
      try { initialize() } catch { failed(true, opId); return false }
      const op = index.operation(opId)
      if (!op) return false
      if (op.endedAt && record.event !== 'op.resume') return record.event === 'op.end' && op.outcome === record.data?.outcome
      if (record.event === 'op.bind' && record.taskId && typeof record.data?.createdAt === 'number'
        && index.findByTask(op.sub, record.taskId, record.data.createdAt) === opId) return true
      record.sub = op.sub
      if (op.sub === 'insight' && record.event === 'op.end' && record.data?.outcome === 'success') {
        record = prepare({ ...record, data: { ...record.data, recoveredErrorCount: index.failureCount(opId) } }, secrets, undefined, true)
      }
      return write(() => append(record, true), opId)
    })
  }
  const bindOperationTask = (opId: string, taskId: string, createdAt: number) =>
    isLogId(taskId) && Number.isSafeInteger(createdAt) && createdAt >= 0
      ? operationEvent(opId, { event: 'op.bind', taskId, data: { createdAt } }) : Promise.resolve(false)
  const endOperation = (opId: string, outcome: Exclude<LogOutcome, 'running'>, err?: unknown, secrets?: readonly string[], data?: LogData) =>
    operationEvent(opId, { event: 'op.end', lvl: outcome === 'failed' ? 'ERROR' : 'INFO', data: { ...data, outcome }, err }, secrets)
  const findOperationByTask = (sub: LogSubsystem, taskId: string, createdAt: number) =>
    enqueue(() => { initialize(); return index.findByTask(sub, taskId, createdAt) })
  const recentErrors = (limit: number) => enqueue(() => {
    initialize()
    return index.recentErrors(limit)
  })
  function flushLogSummaries() { for (const listener of flushListeners) listener() }
  function exportSlice(scope: 'boot' | 'operation', id: string) {
    flushLogSummaries()
    const result = enqueue(() => {
      initialize()
      return scope === 'boot' ? exporter.exportBoot(id) : exporter.exportOperation(id)
    }).then(path => enqueue(() => {
      if (!closed) prune(path)
      return path
    }))
    exporting.add(result)
    void result.then(() => exporting.delete(result), () => exporting.delete(result))
    return result
  }
  function shutdownSync() {
    if (closed) return
    clearInterval(cleanupTimer)
    flushLogSummaries()
    drain(true)
    write(() => { reportRecovery(); internal({ sub: 'app', event: 'app.shutdown' }) })
    closed = true
  }
  const cleanupTimer = setInterval(() => {
    if (!ready || closed) return
    void enqueue(() => {
      if (ready && !closed) {
        try { prune() } catch { failed(false) }
      }
    })
  }, Math.max(1000, Math.min(day, exportTtl, retention))).unref()
  void enqueue(() => { try { initialize() } catch { failed(false) } })
  return {
    bootId, procInst, get missedRecords() { return missed }, log, ingestChildRecord, beginOperation, bindOperationTask,
    endOperation, findOperationByTask, recentErrors, fatalSync,
    logDurable: (event: LocalEvent, secrets?: readonly string[]) => log(event, secrets, true),
    listOperations: () => enqueue(() => { initialize(); return index.operations() }),
    recordOperationEvent: operationEvent,
    exportOperation: (opId: string) => exportSlice('operation', opId), exportBoot: (id: string) => exportSlice('boot', id),
    setDebugEnabled(enabled: boolean) { debugEnabled = enabled },
    openLogDirectory: (openPath: (path: string) => Promise<string>) => enqueue(async () => {
      const path = ensureLogDirectory(paths.root)
      if (await openPath(path)) throw Error('无法打开日志目录。请检查目录是否可访问。')
      return path
    }),
    onFlush(listener: () => void) { flushListeners.add(listener); return () => { flushListeners.delete(listener) } },
    flush() { flushLogSummaries(); return enqueue(() => { if (!closed) initialize() }) },
    shutdownSync, async close() { shutdownSync(); await Promise.allSettled(exporting) },
  }
}
