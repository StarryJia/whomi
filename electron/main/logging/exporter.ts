import { randomUUID } from 'node:crypto'
import { closeSync, fstatSync, futimesSync, readdirSync, readSync, renameSync, unlinkSync, writeFileSync, writeSync } from 'node:fs'
import { join } from 'node:path'
import { setImmediate as yieldToJournal } from 'node:timers/promises'
import { isLogId, LOG_FORMAT_VERSION, type ExportBootInfo, type ExportManifest, type LogRecord } from '../../../src/shared/logging-contract'
import { checkedLogFile, ensureLogDirectory, isExportName, listSegments, logPaths, openLogFile, type LogPaths } from './paths'
import { readJournalLines } from './reader'

const day = 86_400_000
const temporaryName = /^\.export-[\da-f-]{36}\.tmp$/
const activeTemporaries = new Set<string>()

function boundedManifest(manifest: ExportManifest): ExportManifest {
  const limit = 16 * 1024
  if (Buffer.byteLength(JSON.stringify(manifest)) + 1 <= limit) return manifest
  const omitted = { boots: manifest.boots.length, bootInfo: manifest.bootInfo.length, missing: manifest.missing.length }
  const result: ExportManifest = { ...manifest, complete: false, boots: [], bootInfo: [], missing: [], omitted }
  let available = limit - Buffer.byteLength(JSON.stringify(result)) - 1
  const entryBytes = (value: unknown, count: number) => Buffer.byteLength(JSON.stringify(value)) + Number(count > 0)
  for (const reason of manifest.missing) {
    const bytes = entryBytes(reason, result.missing.length)
    if (bytes > available) continue
    result.missing.push(reason)
    omitted.missing--
    available -= bytes
  }
  const targets = new Set(manifest.boots)
  for (const info of manifest.bootInfo) {
    const target = targets.has(info.bootId)
    const bytes = entryBytes(info, result.bootInfo.length) + (target ? entryBytes(info.bootId, result.boots.length) : 0)
    if (bytes > available) continue
    if (target) { result.boots.push(info.bootId); omitted.boots-- }
    result.bootInfo.push(info)
    omitted.bootInfo--
    available -= bytes
  }
  return result
}

export function pruneExports(paths: LogPaths, now: number, ttlMs = day, maxBytes = Infinity, preservePath?: string): number {
  ensureLogDirectory(paths.root)
  ensureLogDirectory(paths.exports)
  const files = readdirSync(paths.exports, { withFileTypes: true })
    .filter(item => item.isFile() && (isExportName(item.name) || temporaryName.test(item.name)))
    .map(item => {
      const path = join(paths.exports, item.name)
      return { path, stat: checkedLogFile(path) }
    }).sort((a, b) => a.stat.mtimeMs - b.stat.mtimeMs)
  // Only published exports compete with the journal. A failed temporary slice must not evict its sources.
  let total = files.reduce((sum, file) => sum + (activeTemporaries.has(file.path) ? 0 : file.stat.size), 0)
  for (const { path, stat } of files) {
    if (now - stat.mtimeMs < ttlMs && total <= maxBytes) break
    if (path === preservePath || activeTemporaries.has(path)) continue
    checkedLogFile(path)
    unlinkSync(path)
    total -= stat.size
  }
  return total
}

function completeEnd(fd: number, size: number) {
  if (!size) return 0
  const buffer = Buffer.allocUnsafe(Math.min(16 * 1024, size))
  let end = size
  while (end > 0) {
    const start = Math.max(0, end - buffer.length)
    const count = readSync(fd, buffer, 0, end - start, start)
    if (count !== end - start) throw Error('Journal changed during snapshot')
    const newline = buffer.subarray(0, count).lastIndexOf(10)
    if (newline >= 0) return start + newline + 1
    end = start
  }
  return 0
}

type Segment = { fd: number; end: number; partial: boolean }
function snapshot(paths: LogPaths) {
  // Open handles keep the snapshot valid after a rotation or retention unlink.
  const segments: Segment[] = []
  try {
    for (const path of listSegments(paths)) {
      const fd = openLogFile(path, 'r')
      const segment = { fd, end: 0, partial: false }
      segments.push(segment)
      const size = fstatSync(fd).size
      segment.end = completeEnd(fd, size)
      segment.partial = segment.end < size
    }
    return segments
  } catch (error) {
    for (const { fd } of segments) closeSync(fd)
    throw error
  }
}

type Scope = ExportManifest['scope']
type Outcome = ExportManifest['outcome']
type Window = { first: string; last: string; state?: { seq: number; open: boolean } }
type Attempt = { start: boolean; end: boolean; stateSeq: number; previous?: string; outcome: Outcome; windows: Map<string, Window>; segments: Set<Segment> }
type EventRef = Pick<LogRecord, 'opId' | 'bootId' | 'ts' | 'event' | 'sub' | 'data'>

function endOutcome(value: unknown): Outcome {
  switch (value) {
    case 'success': case 'failed': case 'interrupted': case 'cancelled': return value
    default: return 'unknown'
  }
}

function addOperation(map: Map<string, Attempt>, row: LogRecord, id: string, segment: Segment) {
  const attempt: Attempt = map.get(id) ?? { start: false, end: false, stateSeq: -1, outcome: 'unknown', windows: new Map(), segments: new Set() }
  map.set(id, attempt)
  if (!attempt.start && !attempt.previous) attempt.previous = row.prevOpId
  if (row.proc === 'main' && row.event === 'op.start') { attempt.start = true; attempt.previous = row.prevOpId }
  // A writer may recover long after the operation ended. Extend its window only over the actual gap.
  const gap = row.sub === 'journal' && row.event === 'journal.write_recovered' ? row.data : undefined
  const first = typeof gap?.firstMissedAt === 'string' ? gap.firstMissedAt : row.ts
  const last = typeof gap?.lastMissedAt === 'string' ? gap.lastMissedAt : row.ts
  const window: Window = attempt.windows.get(row.bootId) ?? { first, last }
  if (first < window.first) window.first = first
  if (last > window.last) window.last = last
  if (row.proc === 'main' && (row.event === 'op.start' || row.event === 'op.resume' || row.event === 'op.end')) {
    const open = row.event !== 'op.end'
    if (row.seq > (window.state?.seq ?? -1)) window.state = { seq: row.seq, open }
    if (row.seq > attempt.stateSeq) {
      attempt.stateSeq = row.seq
      attempt.end = !open
      attempt.outcome = open ? 'running' : endOutcome(row.data?.outcome)
    }
  }
  attempt.windows.set(row.bootId, window)
  attempt.segments.add(segment)
}

const bootContext = new Set(['app.start', 'db.ready', 'journal.segment'])
const lifecycle = /(?:^|[._])(?:start|started|spawn|spawned|stop|stopped|exit|exited|killed|crash|crashed|gone|disconnect|disconnected|restart|shutdown|rotate|rotation|gap|dropped|partial|corrupt|recovered)(?:[._]|$)/
const gap = /(?:^|[._])(?:gap|dropped|partial_tail|corrupt_line|pending_corrupt|write_recovered)(?:[._]|$)/

function previousShutdown(row: LogRecord) {
  if (row.proc === 'main' && row.sub === 'journal' && row.event === 'journal.previous_shutdown_not_observed'
    && typeof row.data?.previousBootId === 'string') return row.data.previousBootId
}

async function exportSelection(paths: LogPaths, segments: Segment[], scope: Scope, id: string, exportedAt: number) {
  const operations = new Map<string, Attempt>()
  const gaps: EventRef[] = []
  const damage = new Map<Segment, Set<string>>()
  const targetSegments = new Set<Segment>()
  const shutdownObservers = new Map<string, Set<string>>()
  const segmentHeaders = new Map<Segment, string>()
  const versions = new Map<string, Pick<LogRecord, 'appVersion' | 'buildId'>>()
  const snapshotTime = new Date(exportedAt).toISOString()
  let bootStarted = false, bootEnded = false, visited = 0
  for (const segment of segments) {
    const problems = new Set<string>()
    if (segment.partial) problems.add('journal.partial_tail')
    for (const { record, offset } of readJournalLines(segment.fd, segment.end)) {
      if (++visited % 256 === 0) await yieldToJournal()
      if (!record) { problems.add('journal.corrupt_line'); continue }
      const start = record.proc === 'main' && record.sub === 'app' && record.event === 'app.start'
      const header = record.proc === 'main' && record.sub === 'journal' && record.event === 'journal.segment'
      if (start || header) {
        const version = versions.get(record.bootId) ?? {}
        if (record.appVersion && (start || !version.appVersion)) version.appVersion = record.appVersion
        if (record.buildId && (start || !version.buildId)) version.buildId = record.buildId
        versions.set(record.bootId, version)
        if (header && !offset && !record.opId) segmentHeaders.set(segment, record.bootId)
      }
      const previous = previousShutdown(record)
      if (previous !== undefined) {
        const observers = shutdownObservers.get(previous) ?? new Set<string>()
        observers.add(record.bootId)
        shutdownObservers.set(previous, observers)
      }
      if (scope === 'operation' && record.opId && previous === undefined) addOperation(operations, record, record.opId, segment)
      if (scope === 'boot' && record.bootId === id) {
        targetSegments.add(segment)
        if (record.proc === 'main' && record.event === 'app.start') bootStarted = true
        if (record.proc === 'main' && record.event === 'app.shutdown') bootEnded = true
      }
      if ((record.sub === 'process' || record.sub === 'journal') && gap.test(record.event)) {
        const { bootId, opId, ts, event, sub, data } = record
        gaps.push({ bootId, opId, ts, event, sub, data })
      }
    }
    damage.set(segment, problems)
  }

  const ids = new Set<string>(), boots = new Set<string>(), missing = new Set<string>()
  const openBoots = new Set<string>()
  const windows = new Map<string, Window[]>()
  let outcome: Outcome = 'unknown'
  if (scope === 'operation') {
    let current: string | undefined = id
    while (current) {
      if (ids.has(current)) { missing.add('prevOpId.cycle'); break }
      ids.add(current)
      const attempt = operations.get(current)
      if (!attempt?.start) missing.add('op.start')
      if (!attempt?.end) missing.add('op.end')
      if (!attempt) break
      if (current === id) {
        if (attempt.end) outcome = attempt.outcome
        else if (attempt.start) outcome = [...attempt.windows.keys()].every(boot => shutdownObservers.has(boot)) ? 'interrupted' : 'running'
      }
      for (const [boot, window] of attempt.windows) {
        boots.add(boot)
        if (window.state?.open) openBoots.add(boot)
        const entries = windows.get(boot) ?? []
        const open = window.state?.open ?? !attempt.end
        entries.push(open && window.last < snapshotTime ? { ...window, last: snapshotTime } : window)
        windows.set(boot, entries)
      }
      for (const segment of attempt.segments) targetSegments.add(segment)
      current = attempt.previous
    }
  } else {
    if (targetSegments.size) boots.add(id)
    if (!bootStarted) missing.add('app.start')
    if (!bootEnded) missing.add('app.shutdown')
    if (!targetSegments.size) missing.add('boot.version')
    outcome = bootEnded ? 'success' : shutdownObservers.has(id) ? 'interrupted' : bootStarted ? 'running' : 'unknown'
  }

  function selected(row: EventRef) {
    if (scope === 'boot') return row.bootId === id
    if (row.opId) return ids.has(row.opId)
    if (!boots.has(row.bootId)) return false
    if (bootContext.has(row.event)) return true
    if (row.event === 'journal.write_recovered' || row.event === 'journal.renderer_dropped') {
      const dropped = row.event === 'journal.renderer_dropped'
      const first = dropped ? row.data?.firstDroppedAt : row.data?.firstMissedAt
      const last = dropped ? row.data?.lastDroppedAt : row.data?.lastMissedAt
      if (typeof first === 'string' && typeof last === 'string') {
        return windows.get(row.bootId)?.some(window => window.first <= last && first <= window.last)
      }
    }
    return (row.sub === 'process' || row.sub === 'journal') && lifecycle.test(row.event)
      && windows.get(row.bootId)?.some(window => window.first <= row.ts && row.ts <= window.last)
  }

  function includeRecord(row: LogRecord, segment: Segment, offset: number) {
    // A same-day restart can share a physical segment with the previous boot.
    if (!offset && row.event === 'journal.segment' && segmentHeaders.has(segment) && targetSegments.has(segment)) return true
    const previous = previousShutdown(row)
    if (previous !== undefined) {
      if (scope === 'operation') return openBoots.has(previous)
      if (previous === id) return true
    }
    return selected(row)
  }

  for (const record of gaps) if (selected(record)) missing.add(record.event)
  for (const segment of targetSegments) for (const problem of damage.get(segment) ?? []) missing.add(problem)
  const includedBoots = new Set(boots)
  for (const segment of targetSegments) {
    const header = segmentHeaders.get(segment)
    if (header) includedBoots.add(header)
  }
  for (const previous of scope === 'boot' ? [id] : openBoots) {
    for (const observer of shutdownObservers.get(previous) ?? []) includedBoots.add(observer)
  }
  const emptyRange = { firstTs: '9999-12-31T23:59:59.999Z', lastTs: '0000-01-01T00:00:00.000Z' }
  const bootInfo = new Map<string, ExportBootInfo>()
  for (const bootId of includedBoots) {
    const version = versions.get(bootId)
    if (!version?.appVersion || !version.buildId) missing.add('boot.version')
    bootInfo.set(bootId, { bootId, ...version, ...emptyRange })
  }
  const manifest = boundedManifest({
    v: LOG_FORMAT_VERSION, event: 'export.manifest', scope, ...(scope === 'boot' ? { bootId: id } : { opId: id }),
    boots: [...boots], bootInfo: [...bootInfo.values()], ...(bootInfo.size ? emptyRange : {}),
    outcome, complete: missing.size === 0, missing: [...missing], exportedAt: snapshotTime,
  })
  const destination = join(paths.exports, scope + '-' + id + '.jsonl')
  const temporary = join(paths.exports, '.export-' + randomUUID() + '.tmp')
  const fd = openLogFile(temporary, 'wx')
  activeTemporaries.add(temporary)
  try {
    try {
      // UTC timestamps have fixed width. Reserve the exact header length and fill its ranges while streaming the body.
      const reserved = Buffer.from(JSON.stringify(manifest) + '\n')
      writeFileSync(fd, reserved)
      for (const segment of segments) {
        for (const { record, offset } of readJournalLines(segment.fd, segment.end)) {
          if (record && includeRecord(record, segment, offset)) {
            const info = bootInfo.get(record.bootId)!
            if (record.ts < manifest.firstTs!) manifest.firstTs = record.ts
            if (record.ts > manifest.lastTs!) manifest.lastTs = record.ts
            if (record.ts < info.firstTs) info.firstTs = record.ts
            if (record.ts > info.lastTs) info.lastTs = record.ts
            writeFileSync(fd, JSON.stringify(record) + '\n')
          }
          if (++visited % 256 === 0) await yieldToJournal()
        }
      }
      const header = Buffer.from(JSON.stringify(manifest) + '\n')
      if (header.length !== reserved.length) throw Error('Export manifest size changed')
      let written = 0
      while (written < header.length) {
        const count = writeSync(fd, header, written, header.length - written, written)
        if (!count) throw Error('Could not write export manifest')
        written += count
      }
      futimesSync(fd, exportedAt / 1000, exportedAt / 1000)
    } finally { closeSync(fd) }
    ensureLogDirectory(paths.exports)
    try { checkedLogFile(destination) }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
    checkedLogFile(temporary)
    renameSync(temporary, destination)
    return destination
  } finally {
    activeTemporaries.delete(temporary)
    try { checkedLogFile(temporary); unlinkSync(temporary) }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
  }
}

export function createLogExporter(installDirectory: string, now: () => number = Date.now) {
  const paths = logPaths(installDirectory)
  const writing = new Map<string, Promise<string>>()
  async function generate(scope: Scope, id: string) {
    if (!isLogId(id)) throw Error('Invalid export identifier')
    ensureLogDirectory(paths.root)
    ensureLogDirectory(paths.exports)
    const at = now(), segments = snapshot(paths), key = scope + '-' + id
    // The most recent request owns the final cached path, including concurrent requests for one ID.
    const result = (writing.get(key) ?? Promise.resolve()).catch(() => {}).then(() => exportSelection(paths, segments, scope, id, at))
    writing.set(key, result)
    try { return await result }
    finally {
      for (const { fd } of segments) closeSync(fd)
      if (writing.get(key) === result) writing.delete(key)
    }
  }
  return { exportOperation: (id: string) => generate('operation', id), exportBoot: (id: string) => generate('boot', id) }
}
