import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { fork, type Serializable } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import Database from 'better-sqlite3'
import { utilityProcess } from 'electron'
import { startDataHost } from '../../electron/main/data-host'
import { createLogJournal } from '../../electron/main/logging/journal'
import { createJournalImportDiagnostics } from '../../electron/main/logging/import-diagnostics'
import { createStorageLocationService, resolveStorageSelection } from '../../electron/main/storage-location'
import { openStore } from '../../electron/data/db/open'
import { schemaVersion } from '../../electron/data/db/schema'
import { createDataService } from '../../electron/data/service'
import { acknowledgeImportDiagnostic, getImportDiagnosticFailure, unresolvedImportDiagnostics } from '../../electron/data/import/recovery'
import type { LogRecord } from '../../src/shared/logging-contract'
import type { LogEvent } from '../../src/shared/log-emitter'
import { temporaryStore } from './helpers'

vi.mock('electron', () => ({ utilityProcess: { fork: vi.fn() } }))
let bundleDir: string
beforeAll(async () => {
  bundleDir = await mkdtemp(join(tmpdir(), 'whomi-data-logging-'))
  const { rolldown } = await import('rolldown')
  const bundle = await rolldown({ input: 'electron/data/entry.ts', platform: 'node', external: ['better-sqlite3'],
    plugins: [{ name: 'raw-files', async load(id) {
      if (id.endsWith('?raw')) return 'export default ' + JSON.stringify(await readFile(id.slice(0, -4), 'utf8'))
    } }] })
  try {
    await bundle.write({ file: join(bundleDir, 'entry.cjs'), format: 'cjs',
      banner: "process.parentPort = {postMessage: value => process.send(value), on: (event, callback) => process.on(event, data => callback({data})), once: (_, callback) => process.once('disconnect', callback)};" })
  } finally { await bundle.close() }
})
afterAll(async () => { if (bundleDir) await rm(bundleDir, { recursive: true, force: true }) })

function nodeUtilityProcess() {
  vi.mocked(utilityProcess.fork).mockImplementationOnce((_path, args, options) => {
    const child = fork(join(bundleDir, 'entry.cjs'), args, { stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      env: { ...options?.env, NODE_PATH: resolve('node_modules') } })
    return Object.assign(child, { postMessage: (message: Serializable) => child.send(message) }) as unknown as ReturnType<typeof utilityProcess.fork>
  })
}
async function journalRows(root: string) {
  return (await readFile(join(root, 'logs', 'whomi.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line) as LogRecord)
}

it('transports actual SQLite and boundary failures from the data process and isolates private JSON', async () => {
  const temp = temporaryStore(), root = dirname(temp.path), opId = randomUUID()
  const journal = createLogJournal({ installDirectory: root, appVersion: 'test', buildId: 'test' })
  nodeUtilityProcess()
  const host = startDataHost(root, undefined, { ...journal, installDirectory: root })
  try {
    const health = await host.request<{ sqliteVersion: string }>('health', null)
    const writer = new Database(join(root, 'whomi.db'))
    try {
      writer.exec("CREATE TRIGGER test_full BEFORE INSERT ON app_settings BEGIN SELECT RAISE(ABORT,'test write failure'); END")
      const writeFailure = await host.request('settingsStorage', ['setDebug', [true]], opId).catch(cause => cause)
      expect(writeFailure).toMatchObject({ code: 'SQLITE_CONSTRAINT_TRIGGER', err: { code: 'SQLITE_CONSTRAINT_TRIGGER',
        detail: 'test write failure', origin: 'system', decisionCode: 'OPERATION_FAILED', stack: expect.any(Array) } })
      writer.exec('DROP TRIGGER test_full')
      writer.pragma('ignore_check_constraints = ON')
      writer.prepare('INSERT OR REPLACE INTO app_settings(key,data) VALUES(?,?)').run('debug', '{"private_chat_body": broken}')
      await expect(host.request('settingsStorage', ['get', []])).rejects.toMatchObject({ err: { name: 'SyntaxError', detail: 'Invalid JSON' } })
      await expect(host.request('unknown-private-method', ['private-payload'])).rejects.toMatchObject({ err: { origin: 'whomi', code: 'INVALID_METHOD' } })
      await journal.flush()
      const rows = await journalRows(root)
      expect(rows).toContainEqual(expect.objectContaining({ event: 'db.ready', proc: 'data', procInst: host.procInst, data: { sqliteVersion: health.sqliteVersion, schemaVersion } }))
      expect(rows.filter(r => r.sub === 'db').slice(0, 4).map(r => r.event)).toEqual(['db.migration.start', 'db.foreign_key_check', 'db.migration.end', 'db.ready'])
      const failure = rows.find(row => row.event === 'db.request.failed' && row.failureId === writeFailure.failureId)
      expect(failure).toMatchObject({ opId, err: writeFailure.err, data: { operation: 'setDebug' } })
      expect(failure?.err?.stack?.[0]?.mapState).toBe('unavailable')
      expect(rows).toContainEqual(expect.objectContaining({ event: 'ipc.rejected', proc: 'data', data: expect.objectContaining({ method: 'unknown', direction: 'main.data' }) }))
      expect(JSON.stringify(rows)).not.toMatch(/private_chat_body|unknown-private-method|private-payload/)
    } finally { writer.close() }
  } finally { await host.close(); await journal.close(); temp.cleanup() }
})

it('captures a rejected database migration before the data process exits', async () => {
  const temp = temporaryStore(), root = dirname(temp.path)
  const writer = new Database(join(root, 'whomi.db'))
  writer.pragma('user_version = ' + (schemaVersion + 1))
  writer.close()
  const journal = createLogJournal({ installDirectory: root, appVersion: 'test', buildId: 'test' })
  nodeUtilityProcess()
  const host = startDataHost(root, undefined, { ...journal, installDirectory: root })
  try {
    await expect(host.request('health', null)).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' })
    await journal.flush()
    // A fatal IPC message can lose the race to process exit. Startup replays its synchronous copy.
    await journal.close()
    const next = createLogJournal({ installDirectory: root, appVersion: 'test', buildId: 'test' })
    try {
      await next.flush()
      const rows = await journalRows(root)
      const migration = rows.find(r => r.event === 'db.migration.failed')
      expect(migration).toMatchObject({ proc: 'data', err: { decisionCode: 'MIGRATION_FAILED' } })
      expect(rows).toContainEqual(expect.objectContaining({ event: 'process.uncaught_exception', lvl: 'FATAL', failureId: migration!.failureId,
        err: expect.objectContaining({ stack: expect.any(Array) }) }))
    } finally { await next.close() }
  } finally { await host.close(); await journal.close(); temp.cleanup() }
})

it('acknowledges an import SQLite receipt only after its source error reaches the durable journal', async () => {
  const temp = temporaryStore(), root = dirname(temp.path), store = openStore(temp.path)
  const restart = () => createLogJournal({ installDirectory: root, appVersion: 'test', buildId: 'test' })
  let journal = restart()
  try {
    const service = createDataService({ store, appDataDirectory: root, log: journal.log })
    const jobId = await service.prepareImport([{ rootPath: join(root, 'private-missing-export') }])
    store.writer.prepare("UPDATE import_jobs SET metadata=json_set(metadata,'$.counts',json(?)) WHERE id=?")
      .run(JSON.stringify({ seen: 'private-corrupt-count', validRecords: 0, invalidRecords: 0 }), BigInt(jobId))
    const [failure] = unresolvedImportDiagnostics(store)
    expect(failure.diagnostic.jobId).toBe(jobId)
    const receipts = { find: async (id: string) => getImportDiagnosticFailure(store, id),
      acknowledge: vi.fn(async (receipt: Parameters<typeof acknowledgeImportDiagnostic>[1]) => {
        expect((await journalRows(root)).find(row => row.event === 'import.failure')).toMatchObject({ err: { code: 'ENOENT' } })
        acknowledgeImportDiagnostic(store, receipt)
      }) }
    const open = vi.fn(async (_path: string) => '')
    const blocked = createJournalImportDiagnostics({ ...journal, logDurable: async () => false }, open, service.getImport, receipts)
    await expect(blocked.report(failure.diagnostic)).rejects.toMatchObject({ code: 'IMPORT_LOG_WRITE_FAILED' })
    expect(receipts.acknowledge).not.toHaveBeenCalled()
    expect(unresolvedImportDiagnostics(store)).toEqual([failure])
    store.writer.exec("CREATE TRIGGER block_ack BEFORE UPDATE ON import_jobs BEGIN SELECT RAISE(ABORT, 'test receipt failure'); END")
    await expect(createJournalImportDiagnostics(journal, open, service.getImport, receipts).report(failure.diagnostic)).rejects.toMatchObject({ code: 'SQLITE_CONSTRAINT_TRIGGER' })
    expect(unresolvedImportDiagnostics(store)).toEqual([failure])
    await journal.close()
    journal = restart()
    store.writer.exec('DROP TRIGGER block_ack')
    const diagnostics = createJournalImportDiagnostics(journal, open, service.getImport, receipts)
    await Promise.all([diagnostics.report(failure.diagnostic), diagnostics.report(failure.diagnostic)])
    expect(unresolvedImportDiagnostics(store)).toEqual([])
    expect(receipts.acknowledge).toHaveBeenCalledTimes(2)
    await diagnostics.open(jobId)
    const unrelated = journal.beginOperation({ sub: 'insight', action: 'generate' })
    await expect(diagnostics.open(jobId, unrelated)).rejects.toMatchObject({ code: 'IMPORT_LOG_MISSING' })
    expect(open).toHaveBeenCalledTimes(1)
    const slice = await readFile(open.mock.calls[0][0], 'utf8')
    expect(JSON.parse(slice.split('\n')[0])).toMatchObject({ complete: true, outcome: 'failed' })
    expect(slice).toContain('"event":"import.failure"')
    const rows = await journalRows(root)
    expect(rows.filter(r => r.event === 'import.failure')).toHaveLength(1)
    expect(rows.find(r => r.event === 'import.failure')?.failureId).toBe(rows.find(r => r.event === 'import.failed')?.failureId)
    expect(JSON.stringify(rows)).not.toMatch(/private-missing-export|private-corrupt-count/)
  } finally { await journal.close(); store.close(); temp.cleanup() }
})

it('retains the original storage and recovery failures, with private directories and pointer JSON scrubbed', async () => {
  const temp = temporaryStore(), root = dirname(temp.path)
  const source = join(root, 'private-source'), target = join(root, 'private-target')
  try {
    await Promise.all([mkdir(source), mkdir(target)])
    const events: LogEvent[] = [], log = (event: LogEvent) => events.push(event)
    const native = Object.assign(new Error('Copy failed: ' + target), { code: 'ENOSPC', errno: -28, path: target })
    const service = createStorageLocationService({ userDataPath: source, log, stopServices: async () => { throw native },
      resumeServices: async () => { throw Object.assign(new Error('Resume failed'), { code: 'EIO' }) } })
    const { token } = await service.issueChoice(1, target)
    const opId = randomUUID()
    await expect(service.relocateStorage(1, token, { id: opId, stage() {} })).rejects.toMatchObject({ code: 'STORAGE_RESTORE_FAILED' })
    const primary = events.find(e => e.event === 'storage.migration.failed')
    expect(primary).toMatchObject({ opId, err: { code: 'ENOSPC', decisionCode: 'STORAGE_MIGRATION_FAILED' }, data: { errno: -28, phase: 'stopServices' } })
    expect(events).toContainEqual(expect.objectContaining({ event: 'storage.recovery.failed', causedBy: primary!.failureId,
      err: expect.objectContaining({ code: 'EIO', decisionCode: 'STORAGE_RESTORE_FAILED' }) }))
    await writeFile(join(source, 'storage-location.json'), '{"private-pointer": broken}')
    await expect(resolveStorageSelection(source, undefined, log)).rejects.toMatchObject({ code: 'STORAGE_UNAVAILABLE', err: { detail: 'Invalid JSON' } })
    expect(JSON.stringify(events)).not.toMatch(/private-source|private-target|private-pointer/)
  } finally { temp.cleanup() }
})
