import { createHash, randomUUID } from 'node:crypto'
import { closeSync, fstatSync, fsyncSync, lstatSync, opendirSync, readdirSync, readSync, renameSync, unlinkSync, writeFileSync, type Stats } from 'node:fs'
import { join } from 'node:path'
import { validateLogInput, type LogInputRecord } from '../../../src/shared/logging-contract'
import { serializeBoundedJsonlLine } from '../../../src/shared/log-sanitization'
import { checkDirectory, checkedLogFile, ensureLogDirectory, isExportName, JOURNAL_MAX_BYTES, listSegments, logPaths,
  openLogFile, PENDING_MAX_BYTES, type LogPaths } from './paths'

const pendingName = /^(?:main|data|agent)-[\da-f]{32}-\d{16}-[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}\.jsonl$/
const temporaryName = /^\.pending-[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}\.tmp$/
const staleAfterMs = 60_000
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
type FileSnapshot = { path: string; stat: Stats }
type PendingFile = FileSnapshot & { temporary: boolean }

function* pendingFiles(paths: LogPaths): Generator<PendingFile> {
  ensureLogDirectory(paths.root)
  ensureLogDirectory(paths.pending)
  const directory = opendirSync(paths.pending)
  try {
    for (let item = directory.readSync(); item; item = directory.readSync()) {
      const temporary = temporaryName.test(item.name)
      if (!item.isFile() || (!temporary && !pendingName.test(item.name))) continue
      const path = join(paths.pending, item.name)
      try { yield { path, stat: checkedLogFile(path), temporary } }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
    }
  } finally { directory.closeSync() }
}

function oldestFirst(a: FileSnapshot, b: FileSnapshot) {
  return a.stat.mtimeMs - b.stat.mtimeMs || a.path.localeCompare(b.path)
}

function unchanged(a: Stats, b: Stats) {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs
}

export function removeUnchanged(file: FileSnapshot) {
  try {
    if (!unchanged(file.stat, checkedLogFile(file.path))) return false
    unlinkSync(file.path)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}

export function prunePending(paths: LogPaths) {
  const files: FileSnapshot[] = []
  let bytes = 0
  for (const file of pendingFiles(paths)) {
    bytes += file.stat.size
    if (!file.temporary && file.stat.size > 0) files.push(file)
  }
  if (bytes <= PENDING_MAX_BYTES) return bytes
  for (const file of files.sort(oldestFirst)) {
    if (bytes <= PENDING_MAX_BYTES) break
    if (removeUnchanged(file)) bytes -= file.stat.size
  }
  return bytes
}

function retainedJournalBytes(paths: LogPaths) {
  let bytes = 0
  for (const path of listSegments(paths)) bytes += checkedLogFile(path).size
  ensureLogDirectory(paths.exports)
  for (const name of readdirSync(paths.exports)) if (isExportName(name)) bytes += checkedLogFile(join(paths.exports, name)).size
  return bytes
}

function fitsBudget(paths: LogPaths, additional = 0) {
  let bytes = additional
  for (const file of pendingFiles(paths)) bytes += file.stat.size
  if (bytes > PENDING_MAX_BYTES) return false
  try { return bytes + retainedJournalBytes(paths) <= JOURNAL_MAX_BYTES }
  catch (error) {
    // Main may rotate a segment or prune an export between listing and stat.
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    return bytes + retainedJournalBytes(paths) <= JOURNAL_MAX_BYTES
  }
}

export function requiresChildLogAck(record: LogInputRecord) {
  return record.lvl === 'ERROR' || record.lvl === 'FATAL' || record.event === 'ipc.rejected'
}

function sourcePrefix(bootId: string, proc: LogInputRecord['proc'], procInst: string) {
  const source = createHash('sha256').update(bootId + '/' + procInst).digest('hex').slice(0, 32)
  return proc + '-' + source + '-'
}

function sequencePrefix(srcSeq: number) {
  return String(srcSeq).padStart(16, '0') + '-'
}

export function spoolPendingSync(installDirectory: string, record: LogInputRecord, secrets?: readonly string[]): string | undefined {
  let temporary: FileSnapshot | undefined
  try {
    if (record.proc === 'renderer') return
    const line = serializeBoundedJsonlLine(record, secrets)
    if (!validateLogInput(JSON.parse(line))) return
    const paths = logPaths(installDirectory)
    if (!fitsBudget(paths, Buffer.byteLength(line))) return
    const prefix = sourcePrefix(record.bootId, record.proc, record.procInst), id = randomUUID()
    const destination = join(paths.pending, prefix + sequencePrefix(record.srcSeq) + id + '.jsonl')
    const path = join(paths.pending, '.pending-' + id + '.tmp')
    const fd = openLogFile(path, 'wx')
    try { writeFileSync(fd, line); fsyncSync(fd) }
    finally {
      try { temporary = { path, stat: fstatSync(fd) } }
      finally { closeSync(fd) }
    }
    // Include other processes' staged bytes before making this record visible to replay.
    if (!fitsBudget(paths) || !unchanged(temporary.stat, checkedLogFile(path)) || lstatSync(destination, { throwIfNoEntry: false })) return
    renameSync(path, destination)
    temporary = undefined
    return destination
  } catch { return undefined }
  finally {
    if (temporary) {
      try { removeUnchanged(temporary) } catch { /* A later replay can collect an abandoned staging file. */ }
    }
  }
}

export function writePendingSync(installDirectory: string, record: LogInputRecord, secrets?: readonly string[]): boolean {
  return spoolPendingSync(installDirectory, record, secrets) !== undefined
}

export function removePendingSync(path: string) {
  try {
    checkedLogFile(path)
    unlinkSync(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
}

function readPending({ path, stat }: FileSnapshot) {
  if (!stat.size) return 'empty'
  if (stat.size > 16 * 1024) return 'oversized'
  let fd: number
  try { fd = openLogFile(path, 'r') }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error }
  const bytes = Buffer.allocUnsafe(stat.size)
  try {
    if (!unchanged(stat, fstatSync(fd)) || readSync(fd, bytes, 0, stat.size, 0) !== stat.size) return
  } finally { closeSync(fd) }
  if (bytes[stat.size - 1] !== 10) return 'unterminated'
  if (bytes.indexOf(10) !== stat.size - 1) return 'multipleLines'
  let text: string, record: unknown
  try { text = utf8.decode(bytes) } catch { return 'invalidUtf8' }
  try { record = JSON.parse(text) } catch { return 'invalidJson' }
  if (!validateLogInput(record)) return 'invalidRecord'
  return record.proc === 'renderer' ? 'renderer' : record
}

export function readPendingForProcess(installDirectory: string, bootId: string, proc: 'agent' | 'data', procInst: string) {
  const paths = logPaths(installDirectory)
  const prefix = sourcePrefix(bootId, proc, procInst)
  const entries: (FileSnapshot & { record: LogInputRecord })[] = []
  let names: string[]
  try {
    checkDirectory(paths.pending)
    names = readdirSync(paths.pending)
  } catch { return entries }
  for (const name of names) {
    if (!name.startsWith(prefix) || !pendingName.test(name)) continue
    const path = join(paths.pending, name)
    try {
      const stat = checkedLogFile(path)
      const record = readPending({ path, stat })
      if (record && typeof record !== 'string' && record.bootId === bootId && record.proc === proc && record.procInst === procInst &&
        name.startsWith(sequencePrefix(record.srcSeq), prefix.length)) entries.push({ path, stat, record })
    } catch { /* Other writers may remove a file while the exited child's records are being recovered. */ }
  }
  return entries.sort((a, b) => a.record.srcSeq - b.record.srcSeq)
}

export function* replayPendingBatches(paths: LogPaths, consume: (record: LogInputRecord) => boolean,
  onDamage?: (count: number, reasons: Record<string, number>) => void): Generator<void, number> {
  let replayed = 0, count = 0, inspected = 0
  const reasons: Record<string, number> = {}
  const valid: FileSnapshot[] = []
  try {
    for (const file of pendingFiles(paths)) {
      if (++inspected % 64 === 0) yield
      let result: ReturnType<typeof readPending> | 'staleTemporary'
      if (file.temporary) {
        // Staging files belong to independent processes; only expire them against the filesystem clock.
        if (Date.now() - file.stat.mtimeMs < staleAfterMs) continue
        result = 'staleTemporary'
      } else result = readPending(file)
      if (typeof result === 'string') {
        if (removeUnchanged(file)) {
          reasons[result] = (reasons[result] ?? 0) + 1
          count++
        }
      } else if (result) valid.push(file)
    }
  } finally { if (count) onDamage?.(count, reasons) }
  for (const file of valid.sort(oldestFirst)) {
    if (++inspected % 64 === 0) yield
    const record = readPending(file)
    if (record && typeof record !== 'string' && consume(record) && removeUnchanged(file)) replayed++
  }
  return replayed
}

export function replayPendingFiles(installDirectory: string, consume: (record: LogInputRecord) => boolean): number {
  const batches = replayPendingBatches(logPaths(installDirectory), consume)
  let step = batches.next()
  while (!step.done) step = batches.next()
  return step.value
}
