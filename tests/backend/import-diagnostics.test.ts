import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test, vi } from 'vitest'
import { createJournalImportDiagnostics } from '../../electron/main/logging/import-diagnostics'
import { createDataService } from '../../electron/data/service'
import { openStore } from '../../electron/data/db/open'
import { journalFixture, readExport } from './journal-fixture'

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup() })
const receipts = { find: async () => undefined, acknowledge: async () => {} }

async function setup() {
  const root = await mkdtemp(join(tmpdir(), 'whomi-import-diagnostics-'))
  const { journal } = journalFixture(root)
  cleanups.push(async () => { await journal.close(); await rm(root, { recursive: true, force: true }) })
  const opened = vi.fn((_path: string) => {})
  const log = createJournalImportDiagnostics(journal, opened, async () => { throw Error('Missing job') }, receipts)
  return { root, opened, journal, log }
}

test('exports a source failure, preserves an open code and rejects private payloads before writing', async () => {
  const { root, opened, log, journal } = await setup()
  await expect(log.open(null)).rejects.toMatchObject({ code: 'IMPORT_LOG_MISSING' })
  await expect(log.report({ phase: 'source', code: 'SCAN_PRIVATE', message: 'private message' })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' })
  await log.report({ phase: 'source', code: 'Provider.Scanner_42' })
  await log.open(null)
  const path = opened.mock.lastCall![0]
  const { records, manifest, text } = await readExport(path)
  expect(path).toBe(join(root, 'logs', 'exports', 'operation-' + manifest.opId + '.jsonl'))
  expect(manifest).toMatchObject({ complete: true, outcome: 'failed' })
  expect(records).toContainEqual(expect.objectContaining({ event: 'import.failure', err: expect.objectContaining({ code: 'Provider.Scanner_42' }) }))
  expect(text).not.toContain('private message')
  const writeFailure = new Error('Export failed')
  vi.spyOn(journal, 'exportOperation').mockRejectedValueOnce(writeFailure)
  await expect(log.open(null)).rejects.toBe(writeFailure)
  opened.mockImplementationOnce(() => { throw Error('File manager unavailable') })
  await expect(log.open(null)).rejects.toMatchObject({ code: 'IMPORT_LOG_OPEN_FAILED', action: '无法定位日志，请检查日志目录权限后重试。' })
  await log.open(null)
  expect(opened.mock.calls).toEqual([[path], [path], [path]])
})

test('an incomplete Google Takeout archive keeps the blocking scanner code in its diagnostic', async () => {
  const { root, opened, journal } = await setup()
  const group = join(root, 'Takeout', 'Google Chat', 'Groups', 'DM example')
  await mkdir(group, { recursive: true })
  await writeFile(join(group, 'group_info.json'), '{}')
  const store = openStore(join(root, 'whomi.db'))
  const service = createDataService({ store, appDataDirectory: root })
  try {
    const id = await service.prepareImport([{ rootPath: join(root, 'Takeout') }])
    const log = createJournalImportDiagnostics(journal, opened, service.getImport, receipts)
    await log.report({ jobId: id, phase: 'scan', code: 'DISCOVERY_FAILED' })
    await log.open(id)
    expect((await readExport(opened.mock.lastCall![0])).records.find(row => row.event === 'import.failure')?.err?.code).toBe('TAKEOUT_INCOMPLETE')
  } finally { await service.idle(); store.close() }
})

test('resolves reused job IDs by creation time across two libraries', async () => {
  const { root, opened, journal } = await setup()
  const failure = { jobId: '1', phase: 'parse' as const, code: 'INVALID_RECORD' }
  const start = Date.now() - 10_000
  async function writeFromDatabase(library: string, jobCreatedAt: number, seen: number) {
    const store = openStore(join(root, library))
    store.writer.prepare("INSERT OR IGNORE INTO import_jobs(id,status,phase,created_at_ms,metadata) VALUES(1,'failed','failed',?,?)")
      .run(jobCreatedAt, JSON.stringify({ failurePhase: 'parse', counts: { seen, validRecords: seen - 1, invalidRecords: 1 },
        issues: [{ severity: 'blocking', candidateId: '', action: '请核对文件。', code: 'invalid-record' }] }))
    const service = createDataService({ store, appDataDirectory: root })
    try {
      const log = createJournalImportDiagnostics(journal, opened, service.getImport, receipts)
      await log.report(failure)
      await log.open('1')
      const path = opened.mock.lastCall![0]
      expect((await readExport(path)).records.find(row => row.event === 'import.failure')?.data?.seen).toBe(seen)
      return path
    } finally { await service.idle(); store.close() }
  }
  const original = await writeFromDatabase('first.db', start, 5)
  const other = await writeFromDatabase('restored.db', start + 50, 12)
  expect(other).not.toBe(original)
  expect(await writeFromDatabase('first.db', start, 5)).toBe(original)
  expect(await readdir(join(root, 'logs', 'exports'))).toHaveLength(2)
})
