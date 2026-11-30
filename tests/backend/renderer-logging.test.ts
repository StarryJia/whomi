import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { createLogJournal } from '../../electron/main/logging/journal'
import { createRendererLogReceiver } from '../../electron/main/logging/renderer'
import { captureFailure, createProcessEmitter } from '../../src/shared/log-emitter'
import type { LogRecord } from '../../src/shared/logging-contract'

it('bounds renderer reports, admits trusted UI errors and preserves source sequences across navigation', async () => {
  const root = mkdtempSync(join(tmpdir(), 'whomi-renderer-log-'))
  const journal = createLogJournal({ installDirectory: root, appVersion: 'test', buildId: 'dev' })
  let time = 1000
  const receive = createRendererLogReceiver(journal, 'window', () => time)
  const identity = { proc: 'renderer' as const, pid: 42, bootId: journal.bootId }
  const first = createProcessEmitter({ ...identity, procInst: 'window_first' }, record => receive(true, record))
  const evidence = captureFailure(new SyntaxError('Invalid JSON: PRIVATE CONTENT'))
  try {
    first({ sub: 'ui', event: 'ui.error', lvl: 'ERROR', ...evidence })
    const restart = createProcessEmitter({ ...identity, procInst: 'window_second' }, record => receive(true, record))
    restart({ sub: 'ui', event: 'ui.error', lvl: 'ERROR', ...evidence })
    restart({ sub: 'ui', event: 'ui.error', lvl: 'ERROR', ...evidence, data: { value: 'PRIVATE CONTENT' } })
    receive(false, {})
    for (let n = 0; n < 24; n++) restart({ sub: 'ui', event: 'ui.unhandled_rejection', lvl: 'ERROR', ...evidence })
    time += 60_000
    restart({ sub: 'ui', event: 'ui.unhandled_rejection', lvl: 'ERROR', ...evidence })
    await journal.flush()
    const contents = readFileSync(join(root, 'logs', 'whomi.jsonl'), 'utf8')
    const rows: LogRecord[] = contents.trimEnd().split('\n').map(line => JSON.parse(line))
    expect(rows.filter(row => row.proc === 'renderer')).toHaveLength(19)
    expect(rows.filter(row => row.event === 'ui.error').map(row => row.srcSeq)).toEqual([1, 1])
    expect(rows.filter(row => row.event === 'ipc.rejected').map(row => row.data?.reason)).toEqual(['invalidRecord', 'untrustedCaller', 'rateLimit'])
    expect(contents).not.toContain('PRIVATE CONTENT')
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
