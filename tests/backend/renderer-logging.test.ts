import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { createLogJournal } from '../../electron/main/logging/journal'
import { createRendererLogReceiver } from '../../electron/main/logging/renderer'
import { captureFailure, createProcessEmitter } from '../../src/shared/log-emitter'
import type { DesktopApi } from '../../src/shared/desktop-api'
import type { ExportManifest, LogRecord } from '../../src/shared/logging-contract'
import { rendererErrorChannel } from '../../src/shared/renderer-logging'

function readExport(path: string) {
  const [manifest, ...rows] = readFileSync(path, 'utf8').trimEnd().split('\n').map(line => JSON.parse(line))
  return { manifest: manifest as ExportManifest, rows: rows as LogRecord[] }
}

it('skips the initial blank document before the desktop page loads', async () => {
  const exposeInMainWorld = vi.fn()
  vi.doMock('electron', () => ({ contextBridge: { exposeInMainWorld }, ipcRenderer: {}, webUtils: {} }))
  const argv = process.argv
  try {
    process.argv = [...argv, '--whomi-log-boot=boot', '--whomi-log-instance=window']
    vi.stubGlobal('location', { href: 'about:blank' })
    vi.stubGlobal('crypto', {})
    await import('../../electron/preload/index')
    expect(exposeInMainWorld).not.toHaveBeenCalled()
  } finally {
    process.argv = argv
    vi.unstubAllGlobals()
    vi.doUnmock('electron')
    vi.resetModules()
  }
})

it('forwards only valid operation IDs from the exposed preload reporter', async () => {
  const exposeInMainWorld = vi.fn<(_name: string, api: DesktopApi) => void>()
  const send = vi.fn()
  vi.doMock('electron', () => ({ contextBridge: { exposeInMainWorld }, ipcRenderer: { send }, webUtils: {} }))
  const argv = process.argv
  try {
    process.argv = [...argv, '--whomi-log-boot=boot', '--whomi-log-instance=window']
    await import('../../electron/preload/index')
    const report = exposeInMainWorld.mock.calls[0][1].reportRendererError!
    const evidence = captureFailure({ code: 'MODEL_REQUEST_FAILED', httpStatus: 429 }, { origin: 'provider' })
    const opId = 'bc8a77a8-b1ef-45c2-b93a-fb9ea1173282'
    report('ui.unhandled_rejection', evidence, opId)
    report('ui.unhandled_rejection', evidence, 'invalid operation id')
    expect(send.mock.calls).toMatchObject([
      [rendererErrorChannel, { event: 'ui.unhandled_rejection', opId, ...evidence }],
      [rendererErrorChannel, { event: 'ui.unhandled_rejection', ...evidence }],
    ])
    expect(send.mock.calls[1][1]).not.toHaveProperty('opId')
  } finally {
    process.argv = argv
    vi.doUnmock('electron')
  }
})

it('bounds renderer reports, admits trusted UI errors and preserves source sequences across navigation', async () => {
  const root = mkdtempSync(join(tmpdir(), 'whomi-renderer-log-'))
  const journal = createLogJournal({ installDirectory: root, appVersion: 'test', buildId: 'dev' })
  let time = 1000
  const receive = createRendererLogReceiver(journal, 'window', () => time)
  const identity = { proc: 'renderer' as const, pid: 42, bootId: journal.bootId }
  const first = createProcessEmitter({ ...identity, procInst: 'window_first' }, record => receive(true, record))
  const evidence = captureFailure(new SyntaxError('Invalid JSON: PRIVATE CONTENT'))
  try {
    const opId = 'bc8a77a8-b1ef-45c2-b93a-fb9ea1173282'
    first({ sub: 'ui', event: 'ui.error', lvl: 'ERROR', ...evidence, opId })
    const restart = createProcessEmitter({ ...identity, procInst: 'window_second' }, record => receive(true, record))
    restart({ sub: 'ui', event: 'ui.error', lvl: 'ERROR', ...evidence })
    restart({ sub: 'ui', event: 'ui.error', lvl: 'ERROR', ...evidence, data: { value: 'PRIVATE CONTENT' } })
    restart({ sub: 'ui', event: 'ui.error', lvl: 'ERROR', ...evidence, opId: 'invalid operation id' })
    receive(false, {})
    for (let n = 0; n < 24; n++) restart({ sub: 'ui', event: 'ui.unhandled_rejection', lvl: 'ERROR', ...evidence })
    time += 60_000
    restart({ sub: 'ui', event: 'ui.unhandled_rejection', lvl: 'ERROR', ...evidence })
    await journal.flush()
    const contents = readFileSync(join(root, 'logs', 'whomi.jsonl'), 'utf8')
    const rows: LogRecord[] = contents.trimEnd().split('\n').map(line => JSON.parse(line))
    expect(rows.filter(row => row.proc === 'renderer')).toHaveLength(21)
    expect(rows.filter(row => row.event === 'ui.error').map(row => [row.srcSeq, row.opId])).toEqual([[1, opId], [1, undefined]])
    expect(rows.filter(row => row.event === 'ipc.rejected').map(row => row.data?.reason)).toEqual(['invalidRecord', 'untrustedCaller', 'rateLimit'])
    expect(rows.filter(row => row.event === 'journal.renderer_dropped').map(row => row.data?.droppedCount)).toEqual([1, 5])
    expect(contents).not.toContain('PRIVATE CONTENT')
  } finally { await journal.close(); rmSync(root, { recursive: true, force: true }) }
})

it('exports trusted renderer drops immediately and counts later drops once across snapshots and shutdown', async () => {
  const root = mkdtempSync(join(tmpdir(), 'whomi-renderer-drops-'))
  let time = Date.now()
  const journal = createLogJournal({ installDirectory: root, appVersion: 'test', buildId: 'dev', now: () => time })
  const receive = createRendererLogReceiver(journal, 'window', () => time)
  const emit = createProcessEmitter({ proc: 'renderer', pid: 42, bootId: journal.bootId, procInst: 'window_first' },
    record => receive(true, record))
  const event = { sub: 'ui', event: 'ui.error', lvl: 'ERROR', failureId: 'failure', err: { code: 'UI_ERROR' } } as const
  try {
    for (let n = 0; n < 21; n++) emit(event)
    const initial = readExport(await journal.exportBoot(journal.bootId))
    expect(initial.manifest.complete).toBe(false)
    expect(initial.manifest.missing).toContain('journal.renderer_dropped')
    const first = new Date(time).toISOString()
    expect(initial.rows.filter(row => row.event === 'journal.renderer_dropped').map(row => row.data))
      .toEqual([{ droppedCount: 1, firstDroppedAt: first, lastDroppedAt: first }])

    time += 100
    const op = journal.beginOperation({ sub: 'import', action: 'run' })
    const from = new Date(++time).toISOString()
    emit(event)
    const to = new Date(++time).toISOString()
    emit(event)
    time++
    await journal.endOperation(op, 'success')
    time++
    const slice = readExport(await journal.exportOperation(op))
    expect(slice.manifest.missing).toEqual(['journal.renderer_dropped'])
    expect(slice.rows.filter(row => row.event === 'journal.renderer_dropped').map(row => row.data))
      .toEqual([{ droppedCount: 2, firstDroppedAt: from, lastDroppedAt: to }])

    time++
    emit(event)
    journal.shutdownSync()
    const final = readExport(await journal.exportBoot(journal.bootId))
    expect(final.manifest).toMatchObject({ complete: false, missing: ['journal.renderer_dropped'] })
    expect(final.rows.filter(row => row.event === 'journal.renderer_dropped').map(row => row.data?.droppedCount)).toEqual([1, 2, 1])
  } finally { await journal.close(); rmSync(root, { recursive: true, force: true }) }
})

it('bounds invalid and untrusted rejection logs while preserving the clean boot and its valid report allowance', async () => {
  const root = mkdtempSync(join(tmpdir(), 'whomi-renderer-rejections-'))
  const journal = createLogJournal({ installDirectory: root, appVersion: 'test', buildId: 'dev' })
  const receive = createRendererLogReceiver(journal, 'window')
  const identity = { proc: 'renderer' as const, pid: 42, bootId: journal.bootId, procInst: 'window_first' }
  const event = { sub: 'ui', event: 'ui.error', lvl: 'ERROR', failureId: 'failure', err: { code: 'UI_ERROR' } } as const
  try {
    const untrusted = createProcessEmitter(identity, record => receive(false, record))
    for (let n = 0; n < 25; n++) { receive(true, {}); untrusted(event) }
    const trusted = createProcessEmitter(identity, record => receive(true, record))
    for (let n = 0; n < 20; n++) trusted(event)
    journal.shutdownSync()
    const { manifest, rows } = readExport(await journal.exportBoot(journal.bootId))
    expect(manifest).toMatchObject({ complete: true, missing: [] })
    expect(rows.filter(row => row.proc === 'renderer')).toHaveLength(20)
    expect(rows.filter(row => row.event === 'ipc.rejected').map(row => row.data?.reason)).toEqual(['invalidRecord', 'untrustedCaller'])
  } finally { await journal.close(); rmSync(root, { recursive: true, force: true }) }
})

it('writes the original fatal evidence before the caller can exit', () => {
  const root = mkdtempSync(join(tmpdir(), 'whomi-fatal-log-'))
  const journal = createLogJournal({ installDirectory: root, appVersion: 'test', buildId: 'dev' })
  try {
    journal.fatalSync({ sub: 'process', event: 'process.uncaught_exception',
      ...captureFailure(new Error('Fatal test exception')), data: { origin: 'unhandledRejection' } })
    const rows: LogRecord[] = readFileSync(join(root, 'logs', 'whomi.jsonl'), 'utf8').trimEnd().split('\n').map(line => JSON.parse(line))
    expect(rows.at(-1)).toMatchObject({ lvl: 'FATAL', err: { detail: 'Fatal test exception', stack: expect.any(Array) },
      data: { origin: 'unhandledRejection' } })
  } finally { journal.shutdownSync(); rmSync(root, { recursive: true, force: true }) }
})
