import { createHash, randomUUID } from 'node:crypto'
import { closeSync, fstatSync, fsyncSync, readdirSync, readSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { validateLogInput, type LogInputRecord } from '../../../src/shared/logging-contract'
import { serializeBoundedJsonlLine } from '../../../src/shared/log-sanitization'
import { checkedLogFile, ensureLogDirectory, isExportName, JOURNAL_MAX_BYTES, listSegments, logPaths,
  openLogFile, PENDING_MAX_BYTES, type LogPaths } from './paths'

const pendingName = /^(?:main|data|agent)-[\da-f]{32}-\d{16}-[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}\.jsonl$/

function pendingFiles(paths: LogPaths) {
  ensureLogDirectory(paths.root)
  ensureLogDirectory(paths.pending)
  const files = []
  for (const item of readdirSync(paths.pending, { withFileTypes: true })) {
    if (!item.isFile() || !pendingName.test(item.name)) continue
    const path = join(paths.pending, item.name)
    try { files.push({ path, stat: checkedLogFile(path) }) }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
  }
  return files.sort((a, b) => a.stat.mtimeMs - b.stat.mtimeMs || a.path.localeCompare(b.path))
}

export function prunePending(paths: LogPaths) {
  const files = pendingFiles(paths)
  let bytes = files.reduce((sum, file) => sum + file.stat.size, 0)
  for (const file of files) {
    if (bytes <= PENDING_MAX_BYTES) break
    checkedLogFile(file.path)
    unlinkSync(file.path)
    bytes -= file.stat.size
  }
  return bytes
}

function fitsBudget(paths: LogPaths, additional = 0) {
  let bytes = pendingFiles(paths).reduce((sum, file) => sum + file.stat.size, additional)
  if (bytes > PENDING_MAX_BYTES) return false
  // The main writer may already be gone when the last child tries to spool a crash.
  for (const path of listSegments(paths)) bytes += checkedLogFile(path).size
  ensureLogDirectory(paths.exports)
  for (const name of readdirSync(paths.exports)) if (isExportName(name)) bytes += checkedLogFile(join(paths.exports, name)).size
  return bytes <= JOURNAL_MAX_BYTES
}

export function writePendingSync(installDirectory: string, record: LogInputRecord, secrets?: readonly string[]): boolean {
  let created: string | undefined
  try {
    if (record.proc === 'renderer') return false
    const line = serializeBoundedJsonlLine(record, secrets)
    if (!validateLogInput(JSON.parse(line))) return false
    const paths = logPaths(installDirectory)
    if (!fitsBudget(paths, Buffer.byteLength(line))) return false
    // A source may survive the main process. Publish individual records so replay never unlinks its open append stream.
    const source = createHash('sha256').update(record.bootId + '/' + record.procInst).digest('hex').slice(0, 32)
    const sequence = String(record.srcSeq).padStart(16, '0')
    const path = join(paths.pending, [record.proc, source, sequence, randomUUID()].join('-') + '.jsonl')
    const fd = openLogFile(path, 'wx')
    created = path
    try { writeFileSync(fd, line); fsyncSync(fd) }
    finally { closeSync(fd) }
    // Independent processes may both have passed the budget check before either write.
    if (!fitsBudget(paths)) throw Error('Pending log budget exceeded')
    return true
  } catch {
    if (created) {
      try { checkedLogFile(created); unlinkSync(created) } catch { /* Replay may have already consumed it. */ }
    }
    return false
  }
}

export function replayPendingFiles(installDirectory: string, consume: (record: LogInputRecord) => boolean): number {
  let replayed = 0
  for (const { path, stat } of pendingFiles(logPaths(installDirectory))) {
    if (stat.size < 1 || stat.size > 16 * 1024) continue
    const fd = openLogFile(path, 'r')
    let record: unknown
    try {
      const opened = fstatSync(fd)
      if (opened.size !== stat.size || opened.ino !== stat.ino || opened.dev !== stat.dev) continue
      const bytes = Buffer.allocUnsafe(stat.size)
      if (readSync(fd, bytes, 0, stat.size, 0) !== stat.size || bytes.indexOf(10) !== stat.size - 1) continue
      record = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
    } catch { continue }
    finally { closeSync(fd) }
    if (!validateLogInput(record) || record.proc === 'renderer' || !consume(record)) continue
    const current = checkedLogFile(path)
    if (current.ino !== stat.ino || current.dev !== stat.dev || current.size !== stat.size) continue
    unlinkSync(path)
    replayed++
  }
  return replayed
}
