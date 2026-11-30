import { spawnSync } from 'node:child_process'
import { mkdtemp, rm, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, expect, test, vi } from 'vitest'
import { journalFixture, readJournalRecords } from './journal-fixture'

const roots: string[] = []
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }) })
async function directory() {
  const root = await mkdtemp(join(tmpdir(), 'whomi-application-journal-'))
  roots.push(root)
  return root
}

test('opens the installation logs and retains sanitized provider evidence on restart', async () => {
  const root = await directory(), appVersion = '0.1.12-pr.54.4+build.7', secret = 'private-api-42'
  const first = journalFixture(root, { appVersion })
  const opened = vi.fn(async (_path: string) => '')
  try {
    expect(await first.journal.openLogDirectory(opened)).toBe(join(root, 'logs'))
    expect(opened).toHaveBeenCalledWith(join(root, 'logs'))
    await first.journal.log({ sub: 'model', event: 'model.request.end', lvl: 'ERROR',
      err: { origin: 'provider', code: 'Upstream.New42', detail: '当前套餐额度已用完 ' + secret },
      data: { prompt: 'private chat content' } }, [secret])
  } finally { await first.journal.close() }
  const second = journalFixture(root)
  try {
    const recent = await second.journal.recentErrors(20)
    expect(recent).toContainEqual(expect.objectContaining({ err: expect.objectContaining({ code: 'Upstream.New42', detail: '当前套餐额度已用完 [redacted]' }) }))
    const all = await readJournalRecords(await second.journal.exportBoot(first.journal.bootId))
    expect(all).toContainEqual(expect.objectContaining({ event: 'journal.segment', appVersion }))
    expect(JSON.stringify(all)).not.toMatch(/private-api-42|private chat content/)
  } finally { await second.journal.close() }
})

test('reports one outage and logs recovery on the first successful write', async () => {
  const root = await directory(), logs = join(root, 'logs'), onWriteFailure = vi.fn()
  await writeFile(logs, 'blocked')
  const { journal, boot } = journalFixture(root, { onWriteFailure })
  try {
    for (let i = 0; i < 2; i++) expect(await journal.log({ sub: 'app', event: 'app.test' })).toBe(false)
    expect(onWriteFailure).toHaveBeenCalledTimes(1)
    await unlink(logs)
    expect(await journal.log({ sub: 'app', event: 'app.test' })).toBe(true)
    const { records } = await boot()
    expect(records.filter(row => row.event === 'journal.write_recovered')).toHaveLength(1)
  } finally { await journal.close() }
})

test('an uncaught rejection durably records the original stack and preserves the fatal process exit', async () => {
  const root = await directory(), entry = join(root, 'fixture.mjs'), bundlePath = join(root, 'fixture.cjs')
  const modulePath = (name: string) => JSON.stringify(resolve('electron/main/logging', name + '.ts').replaceAll('\\', '/'))
  await writeFile(entry, [
    'import { createLogJournal } from ' + modulePath('journal'),
    'import { installMainFatalMonitor } from ' + modulePath('fatal-monitor'),
    'const journal = createLogJournal({ installDirectory: process.argv[2], appVersion: "test", buildId: "test" })',
    'installMainFatalMonitor(journal)',
    'Promise.reject(Object.assign(Error("Crash for sample@example.invalid"), { code: "CRASH_TEST" }))',
  ].join('\n'))
  const { rolldown } = await import('rolldown')
  const bundle = await rolldown({ input: entry, platform: 'node' })
  try { await bundle.write({ file: bundlePath, format: 'cjs' }) } finally { await bundle.close() }
  const child = spawnSync(process.execPath, ['--unhandled-rejections=throw', bundlePath, root], { encoding: 'utf8', timeout: 10_000 })
  expect(child.error).toBeUndefined()
  expect(child.status).toBe(1)
  const rows = await readJournalRecords(join(root, 'logs', 'whomi.jsonl'))
  expect(rows.at(-1)).toMatchObject({ lvl: 'FATAL', event: 'process.uncaught_exception', data: { origin: 'unhandledRejection' },
    err: { code: 'CRASH_TEST', detail: 'Crash for [redacted]', stack: expect.any(Array) } })
  expect(rows.at(-1)?.err?.stack?.length).toBeGreaterThan(0)
})
