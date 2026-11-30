import { appendFileSync, existsSync, fsyncSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, rmdirSync, statSync, symlinkSync, unlinkSync, truncateSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, test, vi } from 'vitest'
import { createLogExporter, pruneExports } from '../../electron/main/logging/exporter'
import { checkedLogFile, ensureLogDirectory, logPaths, openLogFile } from '../../electron/main/logging/paths'
import { prunePending, readPendingForProcess, removeUnchanged, replayPendingFiles, spoolPendingSync, writePendingSync } from '../../electron/main/logging/pending'
import { createLogJournal } from '../../electron/main/logging/journal'
import { acceptChildLog, childProcessLogger, recoverExitedChildLogs } from '../../electron/main/logging/child-emitter'
import { validateLogInput, type ExportManifest, type LogInputRecord, type LogRecord } from '../../src/shared/logging-contract'
import { sanitizeDiagnosticError } from '../../src/shared/log-sanitization'

vi.mock('node:fs', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs')>()
  return { ...fs, fsyncSync: vi.fn(fs.fsyncSync), readdirSync: vi.fn(fs.readdirSync) }
})

const fixtureRoots: string[] = []
const epoch = Date.parse('2026-01-01T00:00:00.000Z')
function journalFixture() {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'whomi-journal-')))
  fixtureRoots.push(root)
  return root
}
afterEach(() => {
  for (const root of fixtureRoots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function input(seq: number, event: string, overrides: Partial<LogInputRecord> = {}): LogInputRecord {
  return { srcSeq: seq, ts: new Date(epoch + seq).toISOString(), monoMs: seq, pid: 42, procInst: 'instance',
    proc: 'main', bootId: 'boot-a', lvl: 'INFO', sub: 'app', event, ...overrides }
}
function row(seq: number, event: string, overrides: Partial<LogRecord> = {}): LogRecord {
  return { ...input(seq, event), v: 1, seq, ...overrides }
}
const asLines = (records: LogRecord[]) => records.map(record => JSON.stringify(record) + '\n').join('')
function exportContents(path: string) {
  const lines = readFileSync(path, 'utf8').trimEnd().split('\n')
  return { manifest: JSON.parse(lines[0]) as ExportManifest, records: lines.slice(1).map(line => JSON.parse(line) as LogRecord) }
}

test('pending writes use private bounded JSONL and wait for a successful journal append before unlinking', () => {
  const root = journalFixture(), paths = logPaths(root)
  const fallback = input(1, 'process.exit', { sub: 'process', proc: 'agent', err: { detail: '供应商拒绝 ABCDE123!' } })
  expect(writePendingSync(root, fallback, ['ABCDE123'])).toBe(true)
  expect(writePendingSync(root, { ...fallback, proc: 'renderer' })).toBe(false)
  const spool = join(paths.pending, readdirSync(paths.pending)[0])
  expect(readFileSync(spool, 'utf8')).toContain('供应商拒绝')
  expect(readFileSync(spool, 'utf8')).not.toContain('ABCDE123')
  expect(replayPendingFiles(root, () => false)).toBe(0)
  expect(existsSync(spool)).toBe(true)
  const observed: LogInputRecord[] = []
  expect(replayPendingFiles(root, record => { observed.push(record); return true })).toBe(1)
  expect(observed).toEqual([expect.objectContaining({ bootId: 'boot-a', procInst: 'instance', srcSeq: 1 })])
  expect(readdirSync(paths.pending)).toEqual([])
})

test('the 8 MiB pending sub-cap rejects excess crash writes and prunes oversized older spools', () => {
  const root = journalFixture(), paths = logPaths(root)
  expect(writePendingSync(root, input(1, 'app.error'))).toBe(true)
  const spool = join(paths.pending, readdirSync(paths.pending)[0])
  truncateSync(spool, 8 * 1024 ** 2)
  expect(prunePending(paths)).toBe(8 * 1024 ** 2)
  expect(writePendingSync(root, input(2, 'app.error'))).toBe(false)
  truncateSync(spool, 8 * 1024 ** 2 + 1)
  expect(prunePending(paths)).toBe(0)
})

test('exit recovery reads only matching child spools in source order and preserves replacements during cleanup', () => {
  const root = journalFixture()
  const record = (seq: number, fields: Partial<LogInputRecord> = {}) =>
    input(seq, 'process.error', { proc: 'data', lvl: 'ERROR', ...fields })
  const read = () => readPendingForProcess(root, 'boot-a', 'data', 'instance')
  expect(read()).toEqual([])
  expect(existsSync(logPaths(root).root)).toBe(false)
  const later = spoolPendingSync(root, record(8))!, earlier = spoolPendingSync(root, record(2))!
  const corrupt = spoolPendingSync(root, record(1))!, linked = spoolPendingSync(root, record(3))!
  const forged = spoolPendingSync(root, record(4))!, wrongSequence = spoolPendingSync(root, record(5))!
  const foreign = spoolPendingSync(root, record(6, { procInst: 'other' }))!
  expect(writePendingSync(root, record(7, { proc: 'agent' }))).toBe(true)
  expect(writePendingSync(root, record(9, { bootId: 'earlier-boot' }))).toBe(true)
  writeFileSync(foreign, JSON.stringify(record(6)) + '\n')
  writeFileSync(forged, JSON.stringify(record(4, { procInst: 'other' })) + '\n')
  writeFileSync(wrongSequence, JSON.stringify(record(3)) + '\n')
  writeFileSync(corrupt, 'invalid JSON\n')
  linkSync(linked, join(root, 'other-name'))
  const entries = read()
  expect(entries.map(entry => [entry.path, entry.record])).toEqual([[earlier, record(2)], [later, record(8)]])
  writeFileSync(later, 'replacement\n')
  expect(removeUnchanged(entries[1])).toBe(false)
  expect(readFileSync(later, 'utf8')).toBe('replacement\n')
  expect(removeUnchanged(entries[0])).toBe(true)
  expect(removeUnchanged(entries[0])).toBe(false)
  expect([foreign, corrupt, linked, forged, wrongSequence].every(path => existsSync(path))).toBe(true)
})

test('exit recovery skips a redirected pending directory', () => {
  const root = journalFixture(), outside = journalFixture(), paths = logPaths(root)
  const record = input(1, 'process.error', { proc: 'data', lvl: 'ERROR' })
  const original = spoolPendingSync(outside, record)!
  ensureLogDirectory(paths.root)
  symlinkSync(logPaths(outside).pending, paths.pending, 'junction')
  expect(readPendingForProcess(root, record.bootId, 'data', record.procInst)).toEqual([])
  expect(existsSync(original)).toBe(true)
})

test.each([0, 128 * 1024 ** 2])('a rotation during a child spool counts the renamed %i-byte segment', size => {
  const root = journalFixture(), paths = logPaths(root)
  ensureLogDirectory(paths.root)
  writeFileSync(paths.active, '')
  truncateSync(paths.active, size)
  vi.mocked(readdirSync).mockImplementationOnce(() => {
    renameSync(paths.active, join(paths.root, 'whomi.2026-01-01T000000Z.001.jsonl'))
    return ['whomi.jsonl']
  })
  expect(writePendingSync(root, input(1, 'process.error', { proc: 'data', lvl: 'ERROR' }))).toBe(size === 0)
})

test('a crash write stays unpublished until sync succeeds and cleans up a failed staging file', () => {
  const root = journalFixture(), paths = logPaths(root)
  let duringSync: string[] = []
  vi.mocked(fsyncSync).mockImplementationOnce(() => {
    duringSync = readdirSync(paths.pending)
    throw Error('sync failed')
  })
  expect(writePendingSync(root, input(1, 'app.error'))).toBe(false)
  expect(duringSync).toEqual([expect.stringMatching(/^\.pending-.*\.tmp$/)])
  expect(readdirSync(paths.pending)).toEqual([])
})

test('pending replay removes confirmed damage, reports only counts and preserves fresh staging files', async () => {
  const root = journalFixture(), paths = logPaths(root)
  const original = input(1, 'process.exit', { proc: 'agent', sub: 'process' })
  expect(writePendingSync(root, original)).toBe(true)
  const name = readdirSync(paths.pending)[0]
  const malformed = [
    '', '{"private":"half line', Buffer.alloc(8 * 1024 ** 2), 'private invalid JSON\n',
    Buffer.from([0xff, 10]), '{}\n', JSON.stringify({ ...original, proc: 'renderer' }) + '\n',
  ]
  for (const [i, contents] of malformed.entries()) {
    writeFileSync(join(paths.pending, name.replace(/\d{16}(?=-)/, String(i + 2).padStart(16, '0'))), contents)
  }
  const stale = '.pending-00000000-0000-4000-8000-000000000001.tmp'
  const fresh = '.pending-00000000-0000-4000-8000-000000000002.tmp'
  for (const temp of [stale, fresh]) writeFileSync(join(paths.pending, temp), 'private incomplete bytes')
  utimesSync(join(paths.pending, stale), 1, 1)
  expect(writePendingSync(root, input(10, 'app.error'))).toBe(false)
  const journal = createLogJournal({ installDirectory: root, bootId: 'recovery', appVersion: '1', buildId: 'build' })
  await journal.close()
  expect(readdirSync(paths.pending)).toEqual([fresh])
  const { manifest, records } = exportContents(await journal.exportBoot('recovery'))
  expect(manifest.complete).toBe(false)
  expect(manifest.missing).toContain('journal.pending_corrupt')
  expect(records.filter(record => record.event === 'journal.pending_corrupt')).toMatchObject([{
    lvl: 'WARN', data: { count: 8, reasons: { empty: 1, unterminated: 1, oversized: 1, invalidJson: 1,
      invalidUtf8: 1, invalidRecord: 1, renderer: 1, staleTemporary: 1 } },
  }])
  expect(readFileSync(paths.active, 'utf8')).not.toContain('private')
  expect(exportContents(await journal.exportBoot('boot-a')).records).toContainEqual(expect.objectContaining(original))
  expect(writePendingSync(root, input(10, 'app.error'))).toBe(true)
})

test('a disconnected process observes the total journal capacity even with an empty spool', () => {
  const root = journalFixture(), paths = logPaths(root)
  ensureLogDirectory(paths.root)
  writeFileSync(paths.active, '')
  truncateSync(paths.active, 128 * 1024 ** 2)
  expect(writePendingSync(root, input(1, 'process.exit', { proc: 'data' }))).toBe(false)
  expect(readdirSync(paths.pending)).toEqual([])
})

test('safe log paths reject redirected parents, linked files and traversal export IDs', async () => {
  const root = journalFixture(), other = journalFixture(), paths = logPaths(root)
  symlinkSync(other, paths.root, 'junction')
  expect(() => ensureLogDirectory(paths.root)).toThrow()
  expect(writePendingSync(root, input(1, 'app.error'))).toBe(false)
  expect(readdirSync(other)).toEqual([])
  const cleanRoot = journalFixture(), cleanPaths = logPaths(cleanRoot)
  ensureLogDirectory(cleanPaths.root)
  const outside = join(other, 'private.json')
  writeFileSync(outside, 'private')
  linkSync(outside, cleanPaths.active)
  expect(() => checkedLogFile(cleanPaths.active)).toThrow()
  expect(() => openLogFile(cleanPaths.active, 'a')).toThrow()
  const exporter = createLogExporter(cleanRoot)
  await expect(exporter.exportOperation('../private')).rejects.toThrow()
  await expect(exporter.exportBoot('boot-a')).rejects.toThrow()
  expect(readFileSync(outside, 'utf8')).toBe('private')
})

test('a junction at the install directory reports a write failure and rejects exports without touching its target', async () => {
  const target = journalFixture(), alias = join(journalFixture(), 'alias')
  symlinkSync(target, alias, 'junction')
  const paths = logPaths(alias)
  expect(paths.installDirectory).toBe(alias)
  expect(paths.root).toBe(join(alias, 'logs'))
  expect(() => ensureLogDirectory(paths.root)).toThrow('Invalid log directory')
  expect(writePendingSync(alias, input(1, 'process.exit', { proc: 'data', sub: 'process' }))).toBe(false)
  const exporter = createLogExporter(alias)
  await expect(exporter.exportBoot('boot-a')).rejects.toThrow('Invalid log directory')
  await expect(exporter.exportOperation('op-a')).rejects.toThrow('Invalid log directory')

  const onWriteFailure = vi.fn()
  const journal = createLogJournal({ installDirectory: alias, appVersion: '1', buildId: 'build', onWriteFailure })
  try {
    expect(await journal.log({ sub: 'app', event: 'app.ready' })).toBe(false)
    expect(onWriteFailure).toHaveBeenCalledTimes(1)
    expect(onWriteFailure).toHaveBeenCalledWith('无法写入日志。请检查安装目录的写入权限和磁盘空间。')
  } finally { await journal.close() }
  expect(readdirSync(target)).toEqual([])
})

test.each(['missing', 'file'])('logging recovers when a %s install path becomes a directory', async state => {
  const directory = join(journalFixture(), 'install'), onWriteFailure = vi.fn()
  if (state === 'file') writeFileSync(directory, 'original')
  const journal = createLogJournal({ installDirectory: directory, appVersion: '1', buildId: 'build', onWriteFailure })
  try {
    const write = () => journal.log({ sub: 'app', event: 'app.ready' })
    expect(await write()).toBe(false)
    expect(onWriteFailure).toHaveBeenCalledTimes(1)
    if (state === 'file') {
      expect(readFileSync(directory, 'utf8')).toBe('original')
      unlinkSync(directory)
    }
    mkdirSync(directory)
    expect(await write()).toBe(true)
  } finally { await journal.close() }
})

test('an aliased ancestor supports journal writes, pending replay and export while redirected leaves are rejected', async () => {
  const parent = journalFixture(), alias = join(journalFixture(), 'alias')
  const directory = join(parent, 'install'), aliased = join(alias, 'install')
  mkdirSync(directory)
  symlinkSync(parent, alias, 'junction')
  expect(logPaths(aliased).installDirectory).toBe(directory)
  expect(logPaths(aliased)).toEqual(logPaths(directory))
  const spooled = input(1, 'process.exit', { sub: 'process', proc: 'data' })
  expect(writePendingSync(aliased, spooled)).toBe(true)
  const journal = createLogJournal({ installDirectory: aliased, bootId: spooled.bootId, appVersion: '1', buildId: 'build' })
  const replacement = journalFixture()
  mkdirSync(join(replacement, 'install'))
  renameSync(alias, alias + '-original')
  symlinkSync(replacement, alias, 'junction')
  expect(await journal.log({ sub: 'app', event: 'app.ready' })).toBe(true)
  await journal.close()
  const slice = exportContents(await journal.exportBoot(spooled.bootId))
  expect(slice.manifest.complete).toBe(true)
  expect(slice.records).toContainEqual(expect.objectContaining(spooled))
  expect(slice.records).toContainEqual(expect.objectContaining({ event: 'app.ready' }))
  expect(readdirSync(join(replacement, 'install'))).toEqual([])
  const redirected = join(alias, 'redirected'), outside = journalFixture()
  mkdirSync(redirected)
  symlinkSync(outside, join(redirected, 'logs'), 'junction')
  expect(() => ensureLogDirectory(logPaths(redirected).root)).toThrow()
  expect(writePendingSync(redirected, spooled)).toBe(false)
  expect(readdirSync(outside)).toEqual([])
  for (const leaf of ['.pending', 'exports']) {
    const install = join(alias, 'nested-' + leaf)
    mkdirSync(install)
    const paths = logPaths(install)
    ensureLogDirectory(paths.root)
    symlinkSync(outside, join(paths.root, leaf), 'junction')
    expect(writePendingSync(install, spooled)).toBe(false)
    if (leaf === 'exports') await expect(createLogExporter(install).exportBoot(spooled.bootId)).rejects.toThrow()
    expect(readdirSync(outside)).toEqual([])
  }
})

test('an operation export follows retries across boots and isolates overlapping operations and lifecycle windows', async () => {
  const root = journalFixture(), paths = logPaths(root)
  ensureLogDirectory(paths.root)
  const records = [
    row(1, 'journal.segment', { sub: 'journal', appVersion: '1', buildId: 'aaa' }),
    row(2, 'app.start'), row(3, 'db.ready', { sub: 'db' }),
    row(4, 'op.start', { opId: 'first' }), row(5, 'process.exit', { sub: 'process' }),
    row(6, 'op.end', { opId: 'first', data: { outcome: 'failed' } }),
    row(7, 'process.exit', { sub: 'process' }),
    row(8, 'journal.segment', { bootId: 'boot-b', sub: 'journal', appVersion: '2', buildId: 'bbb' }),
    row(9, 'app.start', { bootId: 'boot-b' }), row(10, 'db.ready', { bootId: 'boot-b', sub: 'db' }),
    row(11, 'op.start', { bootId: 'boot-b', opId: 'second', prevOpId: 'first' }),
    row(12, 'process.exit', { bootId: 'boot-b', opId: 'other', sub: 'process' }),
    row(13, 'model.request', { bootId: 'boot-b', sub: 'model' }),
    row(14, 'journal.write_recovered', { bootId: 'boot-b', sub: 'journal', data: { missedRecords: 2 } }),
    row(15, 'op.end', { bootId: 'boot-b', opId: 'second', data: { outcome: 'success' } }),
  ]
  writeFileSync(paths.active, asLines(records))
  const path = await createLogExporter(root, () => epoch + 100).exportOperation('second')
  expect(path).toBe(join(paths.exports, 'operation-second.jsonl'))
  const slice = exportContents(path)
  expect(slice.manifest).toEqual({ v: 1, event: 'export.manifest', scope: 'operation', opId: 'second', boots: ['boot-b', 'boot-a'],
    bootInfo: [
      { bootId: 'boot-b', appVersion: '2', buildId: 'bbb', firstTs: records[7].ts, lastTs: records[14].ts },
      { bootId: 'boot-a', appVersion: '1', buildId: 'aaa', firstTs: records[0].ts, lastTs: records[5].ts },
    ], firstTs: records[0].ts, lastTs: records[14].ts,
    outcome: 'success', complete: false, missing: ['journal.write_recovered'], exportedAt: new Date(epoch + 100).toISOString() })
  expect(slice.records.map(item => item.seq)).toEqual([1, 2, 3, 4, 5, 6, 8, 9, 10, 11, 14, 15])
})

test('a pruned operation start is explicit in the manifest; cyclic previous IDs terminate', async () => {
  const root = journalFixture(), paths = logPaths(root)
  ensureLogDirectory(paths.root)
  writeFileSync(paths.active, asLines([row(9, 'app.start', { bootId: 'orphan-boot', appVersion: '1', buildId: 'aaa' }),
    row(10, 'op.end', { bootId: 'orphan-boot', opId: 'orphan', data: { outcome: 'failed' } }),
    row(11, 'op.start', { opId: 'retry', prevOpId: 'retry' }), row(12, 'op.end', { opId: 'retry', data: { outcome: 'success' } })]))
  const exporter = createLogExporter(root)
  expect(exportContents(await exporter.exportOperation('orphan')).manifest).toMatchObject({ complete: false, missing: ['op.start'], outcome: 'failed' })
  const cycle = exportContents(await exporter.exportOperation('retry'))
  expect(cycle.manifest.missing).toContain('prevOpId.cycle')
  expect(cycle.records.map(record => record.seq)).toEqual([11, 12])
})

test('export pins the last complete line and segment identity before concurrent append and rotation', async () => {
  const root = journalFixture(), paths = logPaths(root)
  ensureLogDirectory(paths.root)
  const partial = JSON.stringify(row(3, 'app.shutdown'))
  writeFileSync(paths.active, asLines([row(1, 'app.start', { appVersion: '1', buildId: 'aaa' }), row(2, 'op.start', { opId: 'latest' })]) + partial)
  const exporter = createLogExporter(root)
  const snapshot = exporter.exportBoot('boot-a')
  appendFileSync(paths.active, '\n')
  const sealed = join(paths.root, 'whomi.2026-01-01T000000Z.001.jsonl')
  renameSync(paths.active, sealed)
  writeFileSync(paths.active, asLines([row(4, 'app.start', { bootId: 'boot-b' })]))
  const first = exportContents(await snapshot)
  expect(first.records.map(record => record.seq)).toEqual([1, 2])
  expect(first.manifest).toMatchObject({ scope: 'boot', bootId: 'boot-a', complete: false, missing: ['app.shutdown', 'journal.partial_tail'] })
  const second = exportContents(await exporter.exportBoot('boot-a'))
  expect(second.records.map(record => record.seq)).toEqual([1, 2, 3])
  expect(second.manifest).toMatchObject({ complete: true, missing: [], outcome: 'success' })
})

test('an unfinished operation keeps the physical version header, later process exit and next-boot shutdown evidence', async () => {
  const root = journalFixture(), paths = logPaths(root)
  ensureLogDirectory(paths.root)
  writeFileSync(paths.active, asLines([
    row(1, 'journal.segment', { bootId: 'before', sub: 'journal', appVersion: '1', buildId: 'first' }),
    row(2, 'app.start', { bootId: 'before' }), row(3, 'app.shutdown', { bootId: 'before' }),
    row(4, 'app.start', { appVersion: '2', buildId: 'second' }), row(5, 'op.start', { opId: 'stalled' }),
    row(6, 'process.exit', { sub: 'process' }),
    row(7, 'app.start', { bootId: 'after', appVersion: '3', buildId: 'third' }),
    row(8, 'journal.previous_shutdown_not_observed', { bootId: 'after', sub: 'journal', data: { previousBootId: 'boot-a' } }),
  ]))
  const exporter = createLogExporter(root, () => epoch + 100)
  const operation = exportContents(await exporter.exportOperation('stalled'))
  expect(operation.manifest).toMatchObject({ boots: ['boot-a'], missing: ['op.end'], outcome: 'interrupted' })
  expect(operation.records.map(record => record.seq)).toEqual([1, 4, 5, 6, 8])
  const boot = exportContents(await exporter.exportBoot('boot-a'))
  expect(boot.manifest).toMatchObject({ missing: ['app.shutdown'], outcome: 'interrupted' })
  expect(boot.records.map(record => record.seq)).toEqual([1, 4, 5, 6, 8])
})

test('concurrent requests for the same export publish the newest snapshot to its cache path', async () => {
  const root = journalFixture(), paths = logPaths(root)
  ensureLogDirectory(paths.root)
  writeFileSync(paths.active, asLines([row(1, 'app.start', { appVersion: '1', buildId: 'aaa' }), ...Array.from({ length: 300 }, (_, i) => row(2 + i, 'app.event'))]))
  const exporter = createLogExporter(root)
  const first = exporter.exportBoot('boot-a')
  appendFileSync(paths.active, asLines([row(302, 'app.shutdown')]))
  const second = exporter.exportBoot('boot-a')
  const [a, b] = await Promise.all([first, second])
  expect(a).toBe(b)
  expect(exportContents(b).manifest).toMatchObject({ complete: true, outcome: 'success' })
  expect(exportContents(b).records.at(-1)?.seq).toBe(302)
  expect(readdirSync(paths.exports)).toEqual(['boot-boot-a.jsonl'])
})

test('a boot manifest prefers app.start versions and spans the earliest and latest exported event times', async () => {
  const root = journalFixture(), paths = logPaths(root)
  ensureLogDirectory(paths.root)
  const delayed = new Date(epoch - 1000).toISOString()
  const records = [
    row(1, 'journal.segment', { sub: 'journal', appVersion: 'other', buildId: 'segment' }),
    row(2, 'app.start', { appVersion: '1.2.3', buildId: 'build-1' }),
    row(3, 'process.exit', { sub: 'process', proc: 'agent', ts: delayed }),
    row(4, 'app.shutdown'),
  ]
  writeFileSync(paths.active, asLines(records))
  const { manifest } = exportContents(await createLogExporter(root).exportBoot('boot-a'))
  expect(manifest).toMatchObject({ complete: true, missing: [], boots: ['boot-a'], firstTs: delayed, lastTs: records[3].ts,
    bootInfo: [{ bootId: 'boot-a', appVersion: '1.2.3', buildId: 'build-1', firstTs: delayed, lastTs: records[3].ts }] })
})

test('a shared segment header and a child process cannot supply a missing version for another boot', async () => {
  const root = journalFixture(), paths = logPaths(root)
  ensureLogDirectory(paths.root)
  const records = [
    row(1, 'journal.segment', { bootId: 'older', sub: 'journal', appVersion: '1', buildId: 'old' }),
    row(2, 'app.start', { proc: 'agent', appVersion: '2', buildId: 'wrong-source' }),
    row(3, 'op.start', { opId: 'work' }), row(4, 'op.end', { opId: 'work', data: { outcome: 'success' } }),
  ]
  writeFileSync(paths.active, asLines(records))
  const { manifest } = exportContents(await createLogExporter(root).exportOperation('work'))
  expect(manifest).toMatchObject({ complete: false, missing: ['boot.version'], boots: ['boot-a'] })
  expect(manifest.bootInfo).toEqual([
    { bootId: 'boot-a', firstTs: records[1].ts, lastTs: records[3].ts },
    { bootId: 'older', appVersion: '1', buildId: 'old', firstTs: records[0].ts, lastTs: records[0].ts },
  ])
  const empty = exportContents(await createLogExporter(root).exportBoot('pruned'))
  expect(empty.manifest).toMatchObject({ complete: false, boots: [], bootInfo: [], missing: ['app.start', 'app.shutdown', 'boot.version'] })
  expect(empty.manifest.firstTs).toBeUndefined()
  expect(empty.manifest.lastTs).toBeUndefined()
  expect(empty.records).toEqual([])
})

test('a large manifest keeps whole boot entries within 16 KiB and separates omitted metadata from missing logs', async () => {
  const root = journalFixture(), paths = logPaths(root)
  ensureLogDirectory(paths.root)
  const records: LogRecord[] = []
  const bootCount = 160, version = '界'.repeat(96)
  for (let i = 0; i < bootCount; i++) {
    const bootId = 'restart-' + i, seq = i * 2 + 1
    records.push(row(seq, 'app.start', { bootId, appVersion: version, buildId: 'build-' + i }),
      row(seq + 1, i === 0 ? 'op.start' : 'op.resume', { bootId, opId: 'work' }))
  }
  records.push(row(records.length + 1, 'op.end', { bootId: 'restart-' + (bootCount - 1), opId: 'work', data: { outcome: 'success' } }))
  writeFileSync(paths.active, asLines(records))
  const path = await createLogExporter(root).exportOperation('work')
  expect(readFileSync(path).indexOf(10) + 1).toBeLessThanOrEqual(16 * 1024)
  const { manifest, records: exported } = exportContents(path)
  const omitted = bootCount - manifest.bootInfo.length
  expect(omitted).toBeGreaterThan(0)
  expect(manifest.bootInfo.length).toBeGreaterThan(0)
  expect(manifest).toMatchObject({ complete: false, missing: [], omitted: { boots: omitted, bootInfo: omitted, missing: 0 },
    firstTs: records[0].ts, lastTs: records.at(-1)!.ts })
  expect(manifest.boots).toEqual(manifest.bootInfo.map(info => info.bootId))
  for (const info of manifest.bootInfo) {
    const bootRecords = records.filter(record => record.bootId === info.bootId)
    expect(info).toEqual({ bootId: info.bootId, appVersion: version, buildId: bootRecords[0].buildId,
      firstTs: bootRecords[0].ts, lastTs: bootRecords.at(-1)!.ts })
  }
  expect(exported).toEqual(records)

  const gaps = Array.from({ length: 220 }, (_, i) => row(records.length + i + 1, 'journal.gap.' + 'x'.repeat(76) + i,
    { bootId: 'restart-0', opId: 'work', sub: 'journal' }))
  appendFileSync(paths.active, asLines(gaps))
  const damagedPath = await createLogExporter(root).exportOperation('work')
  expect(readFileSync(damagedPath).indexOf(10) + 1).toBeLessThanOrEqual(16 * 1024)
  const damaged = exportContents(damagedPath).manifest
  expect(damaged.complete).toBe(false)
  expect(damaged.missing.length).toBeGreaterThan(0)
  expect(damaged.missing.length).toBeLessThan(gaps.length)
  expect(damaged.missing).toEqual(gaps.slice(0, damaged.missing.length).map(record => record.event))
  expect(damaged.omitted).toEqual({ missing: gaps.length - damaged.missing.length,
    boots: bootCount - damaged.boots.length, bootInfo: bootCount - damaged.bootInfo.length })
})

test('the crash marker belongs only to operations left open in the previous boot, including after successful recovery', async () => {
  const root = journalFixture(), paths = logPaths(root), next = { bootId: 'next' }
  ensureLogDirectory(paths.root)
  const marker = row(7, 'journal.previous_shutdown_not_observed', { ...next, sub: 'journal', data: { previousBootId: 'boot-a' } })
  writeFileSync(paths.active, asLines([
    row(1, 'app.start', { appVersion: '1', buildId: 'old' }), row(2, 'op.start', { opId: 'open' }),
    row(3, 'op.start', { opId: 'finished' }), row(4, 'op.end', { opId: 'finished', data: { outcome: 'failed' } }),
    row(6, 'app.start', { ...next, appVersion: '2', buildId: 'new' }), marker,
    row(8, 'op.resume', { ...next, opId: 'open' }), row(9, 'op.end', { ...next, opId: 'open', data: { outcome: 'success' } }),
    row(10, 'op.start', { ...next, opId: 'retry', prevOpId: 'finished', ts: marker.ts }),
    row(11, 'op.end', { ...next, opId: 'retry', data: { outcome: 'success' } }),
  ]))
  const exporter = createLogExporter(root)
  const resumed = exportContents(await exporter.exportOperation('open'))
  expect(resumed.manifest).toMatchObject({ complete: true, outcome: 'success', missing: [] })
  expect(resumed.records).toContainEqual(marker)
  expect(exportContents(await exporter.exportOperation('finished')).records).not.toContainEqual(marker)
  expect(exportContents(await exporter.exportOperation('retry')).records).not.toContainEqual(marker)
})

test('the export cache expires after exactly 24 hours and leaves other files alone', async () => {
  const root = journalFixture(), paths = logPaths(root)
  ensureLogDirectory(paths.root)
  mkdirSync(paths.exports)
  writeFileSync(paths.active, asLines([row(1, 'app.start')]))
  const keep = join(paths.exports, 'notes.txt')
  writeFileSync(keep, 'notes')
  const path = await createLogExporter(root, () => epoch).exportBoot('boot-a')
  expect(pruneExports(paths, epoch + 86_400_000 - 1)).toBeGreaterThan(0)
  expect(existsSync(path)).toBe(true)
  expect(pruneExports(paths, epoch + 86_400_000)).toBe(0)
  expect(readdirSync(paths.exports)).toEqual(['notes.txt'])
})

describe('unified journal engine', () => {
  const day = 86_400_000
  const mib = 1024 * 1024
  const start = Date.parse('2026-04-30T23:59:59.000Z')
  function fixture() {
    const installDirectory = journalFixture()
    const root = join(installDirectory, 'logs'), active = join(root, 'whomi.jsonl')
    let clock = start
    const open = (options: Partial<Parameters<typeof createLogJournal>[0]> = {}) =>
      createLogJournal({ installDirectory, appVersion: '1.2.3', buildId: 'build-56', bootId: 'boot-a', now: () => clock, ...options })
    const fsNames = () => readdirSync(root).filter(name => /^whomi\..+\.jsonl$/.test(name)).sort()
    const records = (file = active): LogRecord[] => {
      const text = readFileSync(file, 'utf8')
      expect(text.endsWith('\n')).toBe(true)
      return text.slice(0, -1).split('\n').map(line => JSON.parse(line) as LogRecord)
    }
    const all = () => [...fsNames().map(name => join(root, name)), active].flatMap(file => records(file))
    return { open, root, active, installDirectory, records, all, fsNames, tick: (ms: number) => { clock += ms } }
  }
  function child(srcSeq: number, overrides: Partial<LogInputRecord> = {}): LogInputRecord {
    return { ts: new Date(start).toISOString(), monoMs: 10, bootId: 'boot-a', procInst: 'child-a', srcSeq, pid: 42,
      lvl: 'ERROR', proc: 'agent', sub: 'model', event: 'model.failure', ...overrides }
  }

  it('captures startup metadata, round-trips child evidence and includes sanitized operation statistics', async () => {
    const f = fixture()
    const metadata = { targetSchemaVersion: 18, os: 'linux', arch: 'x64', electronVersion: '45', nodeVersion: '24', packaged: true }
    const journal = f.open({ appStartData: metadata })
    metadata.targetSchemaVersion = 99
    const opId = journal.beginOperation({ sub: 'insight', action: 'generate' })
    const correlation = { callNo: 3, failureId: 'fail-123', msg: 'Provider rejected request' }
    const err = sanitizeDiagnosticError({ origin: 'provider', message: '余额不足', code: 'insufficient credit',
      detailState: 'present', stopReason: 'error', responseReceived: true })
    const source = child(7, { ...correlation, opId, err })
    expect(validateLogInput(source)).toBe(true)
    expect(await journal.ingestChildRecord(source)).toBe(true)
    expect(await journal.log({ sub: 'insight', event: 'insight.failed', opId, ...correlation })).toBe(true)
    const stats = { phase: 'save', readCount: 14, recoveredErrorCount: 1, statePersisted: false, primaryFailureId: 'fail-123' }
    expect(await journal.endOperation(opId, 'failed', undefined, ['private-key'], { ...stats, outcome: 'success', reason: 'private-key' })).toBe(true)
    const rows = f.records()
    expect(rows.find(row => row.event === 'app.start')?.data).toEqual({ ...metadata, targetSchemaVersion: 18 })
    expect(rows.find(row => row.event === 'model.failure')).toMatchObject({ ...correlation, err: { origin: 'provider',
      responseReceived: true, stopReason: 'error', detail: '余额不足', detailState: 'present', rawCode: 'insufficient credit', codeState: 'raw' } })
    expect(rows.find(row => row.event === 'insight.failed')).toMatchObject(correlation)
    expect(rows.find(row => row.event === 'op.end')?.data).toMatchObject({ ...stats, outcome: 'failed' })
    expect(readFileSync(f.active, 'utf8')).not.toContain('private-key')
    await journal.close()
  })

  it('retains the explicit end outcome when optional statistics hit key and line limits', async () => {
    const f = fixture(), journal = f.open()
    const stats = Object.fromEntries(Array.from({ length: 300 }, (_, i) => ['metric' + i, 'x'.repeat(1024)]))
    const opId = journal.beginOperation({ sub: 'model', action: 'generate' })
    expect(await journal.endOperation(opId, 'failed', undefined, undefined, { ...stats, outcome: 'success' })).toBe(true)
    const slice = exportContents(await journal.exportOperation(opId))
    expect(slice.records.at(-1)?.data).toMatchObject({ outcome: 'failed', truncated: expect.stringContaining('[truncated') })
    expect(slice.manifest.outcome).toBe('failed')
    expect(Buffer.byteLength(JSON.stringify(slice.records.at(-1)) + '\n')).toBeLessThanOrEqual(16 * 1024)
    await journal.close()
  })

  it('syncs local and child fatal records, retries a failed child sync without duplicating it, and syncs shutdown', async () => {
    const f = fixture(), journal = f.open(), sync = vi.mocked(fsyncSync)
    await journal.flush()
    sync.mockClear()
    expect(await journal.log({ sub: 'app', event: 'app.ready' })).toBe(true)
    expect(sync).not.toHaveBeenCalled()
    expect(await journal.log({ sub: 'app', event: 'app.crash', lvl: 'FATAL' })).toBe(true)
    expect(sync).toHaveBeenCalledTimes(1)
    const fatal = child(9, { event: 'process.crash', lvl: 'FATAL', sub: 'process' })
    sync.mockImplementationOnce(() => { throw Error('Flush failed') })
    expect(await journal.ingestChildRecord(fatal)).toBe(false)
    expect(sync).toHaveBeenCalledTimes(2)
    expect(await journal.ingestChildRecord(fatal)).toBe(true)
    expect(sync).toHaveBeenCalledTimes(3)
    expect(f.records().filter(row => row.event === 'process.crash')).toHaveLength(1)
    journal.shutdownSync()
    expect(sync).toHaveBeenCalledTimes(4)
    expect(f.records().at(-1)?.event).toBe('app.shutdown')
    await journal.close()
  })

  it.each(['data', 'agent'] as const)('replays only critical %s logs when the parent port silently drops messages', async role => {
    const f = fixture(), journal = f.open(), pending = join(f.root, '.pending')
    await journal.flush()
    vi.stubEnv('WHOMI_LOG_ROOT', f.installDirectory)
    vi.stubEnv('WHOMI_LOG_BOOT', journal.bootId)
    vi.stubEnv('WHOMI_LOG_INSTANCE', 'silent-child')
    const posted: LogInputRecord[] = [], spoolCounts: number[] = []
    const logger = childProcessLogger(role, { postMessage(message) {
      posted.push((message as { record: LogInputRecord }).record)
      spoolCounts.push(readdirSync(pending).length)
    } })
    const spooled = () => readdirSync(pending).map(name => JSON.parse(readFileSync(join(pending, name), 'utf8')) as LogInputRecord)
      .sort((a, b) => a.srcSeq - b.srcSeq)
    try {
      // A forked test worker needs Electron's undefined process.connected during emission.
      const connected = Object.getOwnPropertyDescriptor(process, 'connected')
      try {
        if (connected) Object.defineProperty(process, 'connected', { configurable: true, value: undefined })
        for (const lvl of ['DEBUG', 'INFO', 'WARN', 'ERROR', 'FATAL'] as const) logger.log({ sub: 'process', event: 'process.status', lvl })
        logger.log({ sub: 'ipc', event: 'ipc.rejected', lvl: 'WARN' })
      } finally { if (connected) Object.defineProperty(process, 'connected', connected) }
      expect(spoolCounts).toEqual([0, 0, 0, 1, 2, 3])
      const critical = posted.slice(3)
      expect(spooled()).toEqual(critical)
      // Main can finish the append and exit before the child receives its acknowledgement.
      expect(await journal.ingestChildRecord(critical[0])).toBe(true)
      logger.log({ sub: 'process', event: 'process.request.failed', lvl: 'ERROR' })
      const latest = posted.at(-1)!
      expect(spooled()).toEqual([...critical, latest])
      await acceptChildLog({ ...journal, installDirectory: f.installDirectory }, role, 'silent-child', latest,
        ack => logger.acknowledge(ack.srcSeq))
      logger.acknowledge(latest.srcSeq)
      logger.acknowledge(999)
      expect(spooled()).toEqual(critical)
      await journal.close()
      const next = f.open({ bootId: 'boot-b' })
      try {
        await next.flush()
        const replayed = f.all().filter(row => row.procInst === 'silent-child').sort((a, b) => a.srcSeq - b.srcSeq)
        expect(replayed).toMatchObject([...critical, latest])
        expect(readdirSync(pending)).toEqual([])
      } finally { await next.close() }
    } finally { await journal.close(); vi.unstubAllEnvs() }
  })

  it('acknowledges a critical child record only after a successful journal sync', async () => {
    const f = fixture(), journal = f.open(), ack = vi.fn()
    const logging = { ...journal, installDirectory: f.installDirectory }
    const error = child(2), info = child(1, { lvl: 'INFO' })
    try {
      await journal.flush()
      await acceptChildLog(logging, 'agent', 'child-a', info, ack)
      vi.mocked(fsyncSync).mockImplementationOnce(() => { throw Error('Flush failed') })
      await acceptChildLog(logging, 'agent', 'child-a', error, ack)
      expect(ack).not.toHaveBeenCalled()
      await acceptChildLog(logging, 'agent', 'child-a', error, ack)
      expect(ack.mock.calls).toEqual([[{ method: 'logAck', srcSeq: error.srcSeq }]])
      expect(f.records().filter(row => row.proc === 'agent')).toHaveLength(2)
    } finally { await journal.close() }
  })

  it('keeps a current-boot fatal observable at child exit when startup replay got there first', async () => {
    const f = fixture()
    const record = child(1, { lvl: 'FATAL', event: 'process.uncaught_exception', failureId: 'original-failure', err: { code: 'CHILD_CRASH' } })
    expect(writePendingSync(f.installDirectory, record)).toBe(true)
    const journal = f.open({ bootId: record.bootId })
    try {
      await journal.flush()
      const rows = () => f.all().filter(row => row.failureId === record.failureId)
      expect(rows()).toHaveLength(1)
      expect(readdirSync(join(f.root, '.pending'))).toHaveLength(1)
      const recovery = recoverExitedChildLogs({ ...journal, installDirectory: f.installDirectory }, 'agent', record.procInst)
      expect(recovery.fatal).toEqual({ failureId: record.failureId, err: record.err })
      await recovery.writes
      expect(rows()).toHaveLength(1)
      expect(readdirSync(join(f.root, '.pending'))).toEqual([])
    } finally { await journal.close() }
  })

  it('queues export cleanup behind accepted writes while keeping the original snapshot', async () => {
    const f = fixture(), journal = f.open()
    await journal.flush()
    const exported = journal.exportBoot('boot-a')
    const writes = Array.from({ length: 100 }, (_, i) => journal.log({ sub: 'ui', event: 'ui.ready', data: { i } }))
    const slice = exportContents(await exported)
    const writtenAtReturn = f.records().filter(row => row.event === 'ui.ready').length
    await Promise.all(writes)
    expect(writtenAtReturn).toBe(100)
    expect(slice.records.some(row => row.event === 'ui.ready')).toBe(false)
    await journal.close()
  })

  it('finishes an in-flight export without pruning after synchronous shutdown', async () => {
    const f = fixture(), journal = f.open()
    await journal.flush()
    const exported = journal.exportBoot('boot-a')
    journal.shutdownSync()
    const stale = join(f.root, 'exports', 'boot-archived.jsonl')
    writeFileSync(stale, '')
    utimesSync(stale, 1, 1)
    const slice = exportContents(await exported)
    expect(slice.records.map(row => row.event)).not.toContain('app.shutdown')
    expect(existsSync(stale)).toBe(true)
    await journal.close()
  })

  it('orders periodic cache expiry through the writer queue', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    const f = fixture(), journal = f.open({ exportTtlMs: 1000 })
    try {
      await journal.flush()
      const stale = join(f.root, 'exports', 'boot-archived.jsonl')
      writeFileSync(stale, '')
      utimesSync(stale, 1, 1)
      vi.advanceTimersByTime(1000)
      expect(existsSync(stale)).toBe(true)
      await journal.flush()
      expect(existsSync(stale)).toBe(false)
    } finally {
      await journal.close()
      vi.useRealTimers()
    }
  })

  it('rotates on size within a UTC second, serializes parallel writes and leaves sealed bytes intact', async () => {
    const f = fixture(), journal = f.open({ maxSegmentBytes: 1200 })
    const emit = (i: number) => journal.log({ sub: 'tool', event: 'tool.checked', data: { i, reason: 'x'.repeat(550) } })
    expect(await Promise.all(Array.from({ length: 8 }, (_, i) => emit(i)))).toEqual(Array(8).fill(true))
    const archives = f.fsNames()
    expect(archives.length).toBeGreaterThanOrEqual(2)
    expect(archives[0]).toBe('whomi.2026-04-30T235959Z.001.jsonl')
    expect(archives[1]).toBe('whomi.2026-04-30T235959Z.002.jsonl')
    const first = join(f.root, archives[0]), original = readFileSync(first)
    expect(statSync(first).mode & 0o200).toBe(0o200)
    if (process.platform !== 'win32') expect(statSync(first).mode & 0o777).toBe(0o600)
    await emit(8)
    for (const path of [...f.fsNames().map(name => join(f.root, name)), f.active]) {
      expect(f.records(path)[0]).toMatchObject({ event: 'journal.segment', v: 1, bootId: 'boot-a', buildId: 'build-56', appVersion: '1.2.3' })
    }
    const rows = f.all()
    expect(rows.map(row => row.seq)).toEqual(Array.from({ length: rows.length }, (_, i) => i + 1))
    expect(rows.filter(row => row.event === 'tool.checked').map(row => row.data?.i)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8])
    expect(readFileSync(first)).toEqual(original)
    unlinkSync(first)
    expect(existsSync(first)).toBe(false)
  })

  it('rotates on the first write of the next UTC day even after reopening', async () => {
    const f = fixture()
    await f.open().close()
    const before = readFileSync(f.active)
    utimesSync(f.active, new Date(start), new Date(start))
    f.tick(1000)
    await f.open({ bootId: 'boot-b', appVersion: '2', buildId: 'new' }).flush()
    expect(f.fsNames()).toEqual(['whomi.2026-04-30T235959Z.001.jsonl'])
    expect(readFileSync(join(f.root, f.fsNames()[0]))).toEqual(before)
    expect(f.records()[0]).toMatchObject({ event: 'journal.segment', bootId: 'boot-b', appVersion: '2', buildId: 'new' })
  })

  it('keeps archive names in sequence when earlier ordinals have already expired', async () => {
    const f = fixture()
    mkdirSync(f.root)
    writeFileSync(join(f.root, 'whomi.2026-04-30T235959Z.009.jsonl'), '')
    const journal = f.open({ maxSegmentBytes: 1000 })
    await journal.log({ sub: 'db', event: 'db.ready', data: { note: 'x'.repeat(800) } })
    expect(f.fsNames()).toEqual(['whomi.2026-04-30T235959Z.009.jsonl', 'whomi.2026-04-30T235959Z.010.jsonl'])
    await journal.close()
  })

  it('keeps a delayed archive on its original UTC day when the final second has exhausted its ordinals', async () => {
    const f = fixture()
    await f.open().close()
    const original = readFileSync(f.active)
    const full = 'whomi.2026-04-30T235959Z.999.jsonl'
    writeFileSync(join(f.root, full), '')
    utimesSync(f.active, new Date(start), new Date(start))
    f.tick(28 * day)
    await f.open({ bootId: 'boot-b' }).close()
    const archived = 'whomi.2026-04-30T235958Z.001.jsonl'
    expect(f.fsNames()).toEqual([archived, full])
    expect(readFileSync(join(f.root, archived))).toEqual(original)
  })

  it('uses the production 8 MiB segment threshold, including the exact boundary', async () => {
    const f = fixture()
    await f.open().close()
    const initial = readFileSync(f.active)
    const seed = JSON.stringify({ ...child(1), v: 1, seq: 100 })
    // JSON whitespace lets this synthetic journal end at an exact byte offset with complete, bounded records.
    const remaining = 8 * mib - initial.byteLength
    const count = Math.ceil(remaining / 8192)
    const width = Math.floor(remaining / count)
    const fill = seed.padEnd(width - 1, ' ') + '\n'
    appendFileSync(f.active, fill.repeat(count - 1) + seed.padEnd(remaining - (count - 1) * width - 1, ' ') + '\n')
    expect(statSync(f.active).size).toBe(8 * mib)
    await f.open({ bootId: 'boot-b' }).flush()
    expect(f.fsNames()).toHaveLength(1)
    expect(statSync(join(f.root, f.fsNames()[0])).size).toBe(8 * mib)
    expect(f.records()[0].event).toBe('journal.segment')
  })

  it('expires only managed sealed files at 30 days and keeps a younger segment', async () => {
    const f = fixture()
    mkdirSync(f.root)
    const old = 'whomi.2026-03-31T235959Z.001.jsonl', younger = 'whomi.2026-04-01T000000Z.001.jsonl'
    for (const name of [old, younger, 'legacy.txt']) writeFileSync(join(f.root, name), '')
    await f.open().flush()
    expect(f.fsNames()).toEqual([younger])
    expect(existsSync(join(f.root, 'legacy.txt'))).toBe(true)
  })

  it.each([
    ['before the segment day', start - 2 * day, '235959'],
    ['within the segment day', start - 60_000, '235859'],
    ['after the segment day', start + 28 * day, '235959'],
  ] as const)('expires a segment reopened on day 29 with a modification time %s', async (_case, mtime, stamp) => {
    const f = fixture()
    await f.open().close()
    const original = readFileSync(f.active)
    utimesSync(f.active, new Date(mtime), new Date(mtime))
    f.tick(28 * day)
    const reopened = f.open({ bootId: 'boot-b' })
    await reopened.flush()
    const archive = 'whomi.2026-04-30T' + stamp + 'Z.001.jsonl'
    expect(f.fsNames()).toEqual([archive])
    expect(readFileSync(join(f.root, archive))).toEqual(original)
    f.tick(3 * day)
    expect(await reopened.log({ sub: 'app', event: 'app.ready' })).toBe(true)
    expect(f.fsNames()).not.toContain(archive)
    expect(f.records().at(-1)?.event).toBe('app.ready')
    await reopened.close()
  })

  it('can finish an open operation after its start, binding and earlier error expire', async () => {
    const f = fixture(), journal = f.open()
    const opId = journal.beginOperation({ sub: 'insight', action: 'generate' })
    journal.beginOperation({ sub: 'insight', action: 'generate', opId })
    await journal.bindOperationTask(opId, '42', 500)
    await journal.log({ sub: 'model', lvl: 'ERROR', event: 'model.failed', opId })
    expect(f.all().filter(row => row.event === 'op.start')).toHaveLength(1)
    f.tick(32 * day)
    await journal.log({ sub: 'app', event: 'app.ready' })
    expect(f.fsNames()).toHaveLength(0)
    expect(await journal.findOperationByTask('insight', '42', 500)).toBeNull()
    expect(await journal.recentErrors(10)).toEqual([])
    expect(await journal.endOperation(opId, 'success')).toBe(true)
    expect(await journal.endOperation(opId, 'success')).toBe(true)
    expect(await journal.endOperation(opId, 'failed')).toBe(false)
    const { manifest, records } = exportContents(await journal.exportOperation(opId))
    expect(manifest).toMatchObject({ outcome: 'success', complete: false, missing: ['op.start'] })
    expect(records.filter(row => row.event === 'op.end')).toHaveLength(1)
    await journal.close()
  })

  it('exports the queued state at request time while subsequent writes rotate the active file', async () => {
    const f = fixture(), journal = f.open({ maxSegmentBytes: 1024 })
    const opId = journal.beginOperation({ sub: 'import', action: 'parse' })
    const first = journal.exportOperation(opId)
    const later = journal.log({ sub: 'import', event: 'import.progress', opId, data: { note: 'x'.repeat(1200) } })
    const ended = journal.endOperation(opId, 'success')
    expect(exportContents(await first).manifest).toMatchObject({ outcome: 'running', missing: ['op.end'] })
    expect(await later).toBe(true)
    expect(await ended).toBe(true)
    expect(f.fsNames().length).toBeGreaterThan(0)
    expect(exportContents(await journal.exportOperation(opId)).manifest).toMatchObject({ outcome: 'success', complete: true })
    await journal.close()
  })

  it('rejects an unretainable export without pruning original journal segments', async () => {
    const f = fixture(), journal = f.open({ maxSegmentBytes: 1024 })
    for (let i = 0; i < 6; i++) await journal.log({ sub: 'db', event: 'db.checkpoint', data: { note: 'x'.repeat(500) } })
    await journal.close()
    const segments = [...f.fsNames().map(name => join(f.root, name)), f.active]
    expect(segments.length).toBeGreaterThan(1)
    const total = segments.reduce((sum, path) => sum + statSync(path).size, 0)
    const reopened = f.open({ maxTotalBytes: total + 1 })
    await expect(reopened.exportBoot('boot-a')).rejects.toThrow('容量')
    expect(segments.every(path => existsSync(path))).toBe(true)
    expect(readdirSync(join(f.root, 'exports'))).toEqual([])
  })

  it('counts pending bytes at the default 128 MiB cap and removes oldest sealed files down to 112 MiB', async () => {
    const f = fixture(), journal = f.open()
    await journal.flush()
    function sparse(path: string, size: number) {
      writeFileSync(path, '')
      truncateSync(path, size)
    }
    // Populate byte counts after startup so the retention test measures pruning independently of corruption recovery.
    const names = Array.from({ length: 16 }, (_, i) => 'whomi.2026-04-30T120000Z.' + String(i + 1).padStart(3, '0') + '.jsonl')
    names.forEach((name, i) => sparse(join(f.root, name), i === 15 ? 7.5 * mib : 8 * mib))
    expect(writePendingSync(f.installDirectory, child(1))).toBe(true)
    const emergency = join(f.root, '.pending', readdirSync(join(f.root, '.pending'))[0])
    sparse(emergency, mib)
    f.tick(1000)
    expect(await journal.log({ sub: 'app', event: 'app.ready' })).toBe(true)
    expect(f.fsNames()).not.toContain(names[2])
    expect(f.fsNames()).toContain(names[3])
    const total = [f.active, emergency, ...f.fsNames().map(name => join(f.root, name))]
      .reduce((bytes, path) => bytes + statSync(path).size, 0)
    expect(total).toBeLessThanOrEqual(112 * mib)
    expect(total + 8 * mib).toBeGreaterThan(112 * mib)
  })

  it('appends without rescanning directories between 120 and 128 MiB', async () => {
    const f = fixture(), journal = f.open()
    await journal.flush()
    const archive = join(f.root, 'whomi.2026-04-30T120000Z.001.jsonl')
    writeFileSync(archive, '')
    truncateSync(archive, 121 * mib)
    f.tick(1000)
    expect(await journal.log({ sub: 'app', event: 'app.ready' })).toBe(true)
    expect(existsSync(archive)).toBe(true)

    const scans = vi.mocked(readdirSync).mock.calls.length
    const writes = Array.from({ length: 40 }, () => journal.log({ sub: 'db', event: 'db.ready' }))
    expect(await Promise.all(writes)).toEqual(Array(40).fill(true))
    expect(vi.mocked(readdirSync).mock.calls.length).toBe(scans)
    await journal.close()
  })

  it('deduplicates out-of-order live and spooled events across rotations, preserves distinct process and boot keys', async () => {
    const f = fixture(), journal = f.open({ maxSegmentBytes: 1024 })
    for (const n of [3, 1, 4, 2, 1, 3]) expect(await journal.ingestChildRecord(child(n))).toBe(true)
    expect(await journal.ingestChildRecord(child(2, { procInst: 'child-b' }))).toBe(true)
    expect(writePendingSync(f.installDirectory, child(3))).toBe(true)
    expect(writePendingSync(f.installDirectory, child(5))).toBe(true)
    expect(writePendingSync(f.installDirectory, child(2, { bootId: 'boot-old' }))).toBe(true)
    await journal.close()
    await f.open({ bootId: 'boot-b' }).flush()
    expect(readdirSync(join(f.root, '.pending'))).toEqual([])
    const keys = f.all().filter(row => row.event === 'model.failure').map(row => [row.bootId, row.procInst, row.srcSeq].join('/')).sort()
    expect(keys).toEqual(['boot-a/child-a/1', 'boot-a/child-a/2', 'boot-a/child-a/3', 'boot-a/child-a/4',
      'boot-a/child-a/5', 'boot-a/child-b/2', 'boot-old/child-a/2'])
  })

  it.each([
    ['complete object without newline', Buffer.from(JSON.stringify({ ...child(9), seq: 91, v: 1 })), 1],
    ['incomplete JSON', Buffer.from('{"private":"never share'), null],
    ['invalid UTF-8', Buffer.from([0xc3, 0x28, 0x0a]), null],
  ] as const)('seals a damaged tail (%s) and reports its exact byte offset once', async (_case, tail, missingBytes) => {
    const f = fixture()
    await f.open().close()
    const offset = statSync(f.active).size
    appendFileSync(f.active, tail)
    const damaged = readFileSync(f.active), second = f.open({ bootId: 'boot-b' })
    await second.close()
    const archive = f.fsNames()[0]
    expect(readFileSync(join(f.root, archive))).toEqual(damaged)
    expect(f.records().filter(row => row.event === 'journal.partial_tail')).toMatchObject([
      { data: { file: archive, offset, missingBytes } },
    ])
    await f.open({ bootId: 'boot-c' }).flush()
    expect(f.records().filter(row => row.event === 'journal.partial_tail')).toHaveLength(1)
    expect(readFileSync(f.active, 'utf8')).not.toContain('never share')
  })

  it('recovers valid rows after middle corruption and records a named corruption event', async () => {
    const f = fixture()
    await f.open().close()
    const offset = statSync(f.active).size
    appendFileSync(f.active, '{private invalid data}\n' + JSON.stringify({ ...child(99), seq: 100, v: 1 }) + '\n')
    const journal = f.open({ bootId: 'boot-b' })
    expect(await journal.recentErrors(1)).toMatchObject([{ event: 'model.failure', srcSeq: 99 }])
    expect(f.records().filter(row => row.event === 'journal.corrupt_line')).toMatchObject([{ data: { file: f.fsNames()[0], offset } }])
    expect(f.records().some(row => row.event === 'journal.partial_tail')).toBe(false)
  })

  it('flags only a previous boot without an observed shutdown', async () => {
    const f = fixture()
    await f.open().flush()
    await f.open({ bootId: 'boot-b' }).close()
    await f.open({ bootId: 'boot-c' }).flush()
    expect(f.records().filter(row => row.event === 'journal.previous_shutdown_not_observed')).toMatchObject([
      { bootId: 'boot-b', data: { previousBootId: 'boot-a' } },
    ])
  })

  it('notifies once during an outage, reports the missed count on recovery, and rearms for a second outage', async () => {
    const f = fixture(), notify = vi.fn()
    writeFileSync(f.root, 'directory unavailable')
    const journal = f.open({ onWriteFailure: notify })
    const write = () => journal.log({ sub: 'app', event: 'app.ready' })
    expect(await write()).toBe(false)
    expect(await write()).toBe(false)
    expect(notify).toHaveBeenCalledTimes(1)
    unlinkSync(f.root)
    expect(await write()).toBe(true)
    const backup = join(f.root, 'saved-active')
    renameSync(f.active, backup)
    mkdirSync(f.active)
    expect(await write()).toBe(false)
    expect(notify).toHaveBeenCalledTimes(2)
    rmdirSync(f.active)
    renameSync(backup, f.active)
    expect(await write()).toBe(true)
    expect(f.records().filter(row => row.event === 'journal.write_recovered').map(row => row.data?.missedRecords)).toEqual([2, 1])
  })

  it('persists operation, task and error evidence in order before synchronous shutdown', async () => {
    const f = fixture(), journal = f.open(), id = journal.beginOperation({ sub: 'insight', action: 'generate', prevOpId: 'previous' })
    const binding = journal.bindOperationTask(id, '39', 100)
    const end = journal.endOperation(id, 'failed', Object.assign(new Error('余额不足'), { code: 'upstream.new_rule' }))
    journal.shutdownSync()
    expect(await binding).toBe(true)
    expect(await end).toBe(true)
    await journal.close()
    expect(await journal.log({ sub: 'app', event: 'app.after_shutdown' })).toBe(false)
    const rows = f.records()
    expect(rows.filter(row => row.opId === id)).toMatchObject([
      { event: 'op.start', prevOpId: 'previous', data: { action: 'generate' } },
      { event: 'op.bind', taskId: '39', data: { createdAt: 100 } },
      { event: 'op.end', data: { outcome: 'failed' }, err: { code: 'upstream.new_rule', detail: '余额不足' } },
    ])
    expect(rows.at(-1)?.event).toBe('app.shutdown')
    expect(rows.filter(row => row.event === 'app.shutdown')).toHaveLength(1)
    const reopened = f.open({ bootId: 'boot-b' })
    expect(await reopened.findOperationByTask('insight', '39', 100)).toBe(id)
    expect(await reopened.findOperationByTask('insight', '39', 101)).toBeNull()
    expect(await reopened.findOperationByTask('import', '39', 100)).toBeNull()
    expect(await reopened.log({ lvl: 'FATAL', sub: 'process', event: 'process.exit' })).toBe(true)
    expect((await reopened.recentErrors(1)).map(row => row.event)).toEqual(['process.exit'])
    expect((await reopened.recentErrors(2)).map(row => row.event)).toEqual(['process.exit', 'op.end'])
    expect(await reopened.recentErrors(0)).toEqual([])
  })

  it('filters debug at both entrances and opens the checked install log directory', async () => {
    const f = fixture(), journal = f.open(), debug = { lvl: 'DEBUG', sub: 'app', event: 'app.debug' } as const
    expect(await journal.log(debug)).toBe(false)
    expect(await journal.ingestChildRecord(child(1, { lvl: 'DEBUG' }))).toBe(false)
    journal.setDebugEnabled(true)
    expect(await journal.log(debug)).toBe(true)
    expect(await journal.ingestChildRecord(child(2, { lvl: 'DEBUG' }))).toBe(true)
    journal.setDebugEnabled(false)
    expect(await journal.log(debug)).toBe(false)
    await journal.flush()
    expect(f.records().filter(row => row.lvl === 'DEBUG')).toHaveLength(2)
    const openPath = vi.fn(async () => '')
    expect(await journal.openLogDirectory(openPath)).toBe(f.root)
    expect(openPath).toHaveBeenCalledWith(f.root)
    await expect(journal.openLogDirectory(async () => 'cannot open')).rejects.toThrow()
  })

  it('rejects malformed or oversized wire records before writing them', async () => {
    const f = fixture(), journal = f.open(), cycle: Record<string, unknown> = {}
    cycle.again = cycle
    for (const patch of [
      { event: '工具失败' }, { srcSeq: -1 }, { data: cycle }, { lvl: 'TRACE' }, { proc: 'worker' }, { sub: 'custom' },
      { ts: 'yesterday' }, { monoMs: Infinity }, { seq: 10000 }, { data: { value: '界'.repeat(30000) } },
      { err: { rawCode: 'invalid\ncode' } }, { err: { stack: Array(9).fill({ fn: 'f' }) } },
      { err: { cause: { cause: { cause: {} } } } }, { data: ['invalid'] }, { opId: '../private' },
    ]) {
      const message = { ...child(1), ...patch }
      expect(validateLogInput(message)).toBe(false)
      expect(await journal.ingestChildRecord(message)).toBe(false)
    }
    expect(await journal.ingestChildRecord(child(1, { proc: 'main' }))).toBe(false)
    expect(await journal.ingestChildRecord(child(Number.MAX_SAFE_INTEGER, { procInst: journal.procInst }))).toBe(false)
    const renderer = child(1, { proc: 'renderer', procInst: 'ui-a', sub: 'ui', event: 'ui.failure' })
    expect(validateLogInput(renderer)).toBe(true)
    expect(await journal.ingestChildRecord(renderer)).toBe(true)
    expect(f.records().filter(row => row.proc !== 'main').map(row => row.event)).toEqual(['ui.failure'])
  })
})
