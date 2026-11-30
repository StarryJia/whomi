import { mkdtemp, mkdir, readFile, rename, rm, rmdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, onTestFinished, test, vi } from 'vitest'
import { journalFixture, readExport } from './journal-fixture'

async function setup(options: Parameters<typeof journalFixture>[1] = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'whomi-journal-operations-'))
  const sessions: ReturnType<typeof journalFixture>[] = []
  function open() { const session = journalFixture(directory, options); sessions.push(session); return session }
  const first = open()
  onTestFinished(async () => {
    for (const { journal } of sessions) await journal.close()
    await rm(directory, { recursive: true, force: true })
  })
  return { ...first, directory, open }
}

test('same-minute operations export separate scopes and exclude private arguments', async () => {
  const f = await setup()
  const a = f.operations.begin('import', 'import'), b = f.operations.begin('model', 'test')
  f.operations.bind(a, '1', 42)
  f.operations.event(a, 'read', { count: 8, prompt: 'PRIVATE PROMPT', token: 'PRIVATE TOKEN' })
  f.operations.event(b, 'write', { count: 53 })
  f.operations.end(a, 'success', { count: 17 })
  f.operations.end(b, 'failed')
  const first = await f.operation(a)
  expect(first.manifest).toMatchObject({ scope: 'operation', opId: a, complete: true, outcome: 'success', missing: [] })
  expect(first.records.filter(row => row.opId === a).map(row => row.event)).toEqual(['op.start', 'op.bind', 'op.read', 'op.end'])
  expect(first.records.find(row => row.event === 'op.read')?.data).toEqual({ count: 8 })
  expect(first.records.at(-1)?.data).toMatchObject({ count: 17, outcome: 'success' })
  expect(first.text).not.toContain(b)
  expect(first.text).not.toContain('PRIVATE')
  expect(await f.operations.findByTask('import', '1', 42)).toBe(a)
  expect(await f.operations.findByTask('import', '1', 41)).toBeNull()
})

test('a retry gets a new operation, follows its source across restart and retains both results', async () => {
  const f = await setup()
  const a = f.operations.begin('insight', 'generate')
  f.operations.bind(a, '12', 42)
  f.operations.event(a, 'reading', { readCount: 3 })
  f.operations.end(a, 'interrupted')
  await f.journal.close()
  const next = f.open()
  expect(await next.operations.findByTask('insight', '12', 42)).toBe(a)
  const b = next.operations.beginAttempt('insight', 'generate', a)
  next.operations.bind(b, '12', 42)
  next.operations.end(b, 'success', { readCount: 4 })
  const slice = await next.operation(b)
  expect(slice.manifest).toMatchObject({ outcome: 'success', complete: true, boots: expect.arrayContaining([f.journal.bootId, next.journal.bootId]) })
  expect(slice.records.filter(row => row.event === 'op.end').map(row => [row.opId, row.data?.outcome])).toEqual([[a, 'interrupted'], [b, 'success']])
  expect(await next.operations.findByTask('insight', '12', 42)).toBe(b)
})

test('migration handoff shows a missing end until storage has reopened on the next launch', async () => {
  const f = await setup()
  const op = f.operations.begin('storage', 'migrate')
  f.operations.event(op, 'waitingForRestart')
  const path = await f.journal.exportOperation(op)
  expect((await readExport(path)).manifest).toMatchObject({ complete: false, missing: ['op.end'] })
  await f.journal.close()
  const next = f.open()
  next.operations.resume(op)
  next.operations.event(op, 'reopen')
  next.operations.end(op, 'success')
  const result = await next.operation(op)
  expect(result.manifest).toMatchObject({ complete: true, outcome: 'success', missing: [] })
  expect(result.records.filter(row => row.opId === op).map(row => row.event)).toEqual(['op.start', 'op.waitingForRestart', 'op.resume', 'op.reopen', 'op.end'])
})

test('closing drains queued progress and records the final result before shutdown', async () => {
  const f = await setup()
  const id = f.operations.begin('import', 'import')
  for (const processed of [1, 10, 20]) f.operations.event(id, 'parse', { processed })
  f.operations.end(id, 'interrupted', { processed: 20 })
  f.journal.shutdownSync()
  const next = f.open()
  const previous = await readExport(await next.journal.exportBoot(f.journal.bootId))
  expect(previous.manifest).toMatchObject({ bootId: f.journal.bootId, complete: true, outcome: 'success' })
  expect(previous.records.filter(row => row.event === 'op.parse').map(row => row.data?.processed)).toEqual([1, 10, 20])
  expect(previous.records.at(-2)).toMatchObject({ event: 'op.end', data: { outcome: 'interrupted', processed: 20 } })
  expect(previous.records.at(-1)?.event).toBe('app.shutdown')
})

test('terminal results are idempotent, and resuming creates a later terminal event without rewriting prior bytes', async () => {
  const f = await setup()
  const id = f.operations.begin('import', 'import')
  f.operations.end(id, 'unknown')
  await f.journal.flush()
  const active = join(f.directory, 'logs', 'whomi.jsonl')
  const before = await readFile(active)
  expect(await f.journal.endOperation(id, 'unknown')).toBe(true)
  expect(await f.journal.endOperation(id, 'success')).toBe(false)
  f.operations.resume(id)
  f.operations.end(id, 'success')
  const result = await f.operation(id)
  expect(result.manifest.outcome).toBe('success')
  expect(result.records.filter(row => row.event === 'op.end').map(row => row.data?.outcome)).toEqual(['unknown', 'success'])
  expect((await readFile(active)).subarray(0, before.byteLength)).toEqual(before)
})

test('write failure during an operation is visible after recovery, without inventing a successful terminal event', async () => {
  const failed = vi.fn()
  const f = await setup({ onWriteFailure: failed })
  const id = f.operations.begin('model', 'test')
  const other = f.operations.begin('import', 'import')
  const unrelated = f.operations.begin('storage', 'migrate')
  await f.journal.flush()
  const path = join(f.directory, 'logs', 'whomi.jsonl'), held = join(f.directory, 'held')
  await rename(path, held)
  await mkdir(path)
  expect(await f.journal.endOperation(id, 'success')).toBe(false)
  expect(await f.journal.recordOperationEvent(other, { event: 'op.scan' })).toBe(false)
  expect(failed).toHaveBeenCalledOnce()
  await rmdir(path)
  await rename(held, path)
  expect(await f.journal.endOperation(unrelated, 'success')).toBe(true)
  expect(await f.journal.endOperation(id, 'failed')).toBe(true)
  expect(await f.journal.endOperation(other, 'success')).toBe(true)
  const { records, manifest } = await f.operation(id)
  expect(records).toContainEqual(expect.objectContaining({ event: 'journal.write_recovered', opId: id, data: expect.objectContaining({ missedRecords: 1 }) }))
  expect(manifest).toMatchObject({ outcome: 'failed', complete: false, missing: expect.arrayContaining(['journal.write_recovered']) })
  expect((await f.operation(other)).manifest).toMatchObject({ outcome: 'success', complete: false })
  expect((await f.operation(unrelated)).manifest).toMatchObject({ complete: true, missing: [] })
})

test('exports retained for handoff do not keep expired journal segments or delete unrelated files', async () => {
  let now = Date.UTC(2026, 0, 1)
  const day = 86_400_000, f = await setup({ now: () => now })
  const id = f.operations.begin('storage', 'migrate')
  f.operations.end(id, 'success')
  await f.journal.flush()
  const logDir = join(f.directory, 'logs')
  await writeFile(join(logDir, 'notes.txt'), 'user file')
  now += day
  await f.journal.log({ sub: 'app', event: 'app.ready' })
  now += 28 * day + day / 2
  const exported = await f.journal.exportOperation(id)
  expect((await readExport(exported)).manifest.complete).toBe(true)
  now += day * 2
  await f.journal.log({ sub: 'app', event: 'app.ready' })
  expect((await f.operations.list()).some(op => op.id === id)).toBe(false)
  await expect(readFile(exported)).rejects.toMatchObject({ code: 'ENOENT' })
  expect(await readFile(join(logDir, 'notes.txt'), 'utf8')).toBe('user file')
})
