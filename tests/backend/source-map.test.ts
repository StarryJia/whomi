import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { SourceMap } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import { createLogJournal } from '../../electron/main/logging/journal'
import { writePendingSync } from '../../electron/main/logging/pending'
import { createStackResolver } from '../../electron/main/logging/source-map'
import type { LogInputRecord, LogRecord } from '../../src/shared/logging-contract'
import { sanitizeDiagnosticError } from '../../src/shared/log-sanitization'

const roots: string[] = []
function temporary() {
  const dir = mkdtempSync(join(tmpdir(), 'whomi-source-map-'))
  roots.push(dir)
  return dir
}
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })
const main = 'out/main/index.cjs'
const map = { version: 3, sources: ['electron/main/foo.ts', 'src/bar.tsx'], names: [], mappings: ';IAGE,ICFC,G;;ADOC' }
function put(root: string, file = main, payload: unknown = map) {
  const path = join(root, file + '.map')
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, JSON.stringify(payload))
}

test('maps one-based V8 coordinates using signed source, line and column deltas; unmapped ranges remain unmapped', () => {
  const root = temporary()
  put(root)
  const { resolveFrame } = createStackResolver(root)
  const stackFile = 'file:///home/private-user/resources/app.asar/' + main
  const position = (line: number, column: number) => resolveFrame({ file: stackFile, fn: 'report', line, column })
  expect(position(2, 5)).toEqual({ file: 'electron/main/foo.ts', fn: 'report', line: 4, column: 3, mapState: 'mapped' })
  expect(position(2, 8)).toEqual(position(2, 5))
  expect(position(2, 9)).toMatchObject({ file: 'src/bar.tsx', line: 2, column: 4, mapState: 'mapped' })
  expect(position(4, 1)).toMatchObject({ file: 'electron/main/foo.ts', line: 9, column: 5, mapState: 'mapped' })
  for (const [line, column] of [[1, 1], [2, 4], [2, 12], [3, 100], [5, 1], [0, 0]]) {
    expect(position(line, column)).toMatchObject({ file: main, line, column, mapState: 'unavailable' })
  }
  rmSync(join(root, main + '.map'))
  expect(position(2, 5).mapState).toBe('mapped')
  expect(createStackResolver(root).resolveFrame({ file: stackFile, line: 2, column: 5 })).toEqual({
    file: main, line: 2, column: 5, mapState: 'unavailable',
  })
})

test('invalid, oversized or unstripped maps and unsafe source names cannot supply a frame', () => {
  const root = temporary()
  for (const payload of [
    { ...map, version: 2 }, { ...map, sourcesContent: ['private source'] }, { ...map, sourceRoot: '/home/private' },
    ...['?', 'AA', 'AAAA,', 'g', 'A'.repeat(16), 'g'.repeat(8) + 'A', 'ADAA', 'AAAD', 'AAAA,DAAA'].map(mappings => ({ ...map, mappings })),
    ...['/home/private/src.ts', 'file:///source.ts', 'src/../../private.ts', 'C:\\Users\\private\\src.ts'].map(source =>
      ({ ...map, sources: [source], mappings: 'AAAA' })),
  ]) {
    put(root, main, payload)
    expect(createStackResolver(root).resolveFrame({ file: main, line: 1, column: 1 })).toEqual({
      file: main, line: 1, column: 1, mapState: 'unavailable',
    })
  }
  put(root, main, { ...map, names: ['x'.repeat(8 * 1024 * 1024)] })
  expect(createStackResolver(root).resolveFrame({ file: main, line: 2, column: 5 }).mapState).toBe('unavailable')
})

test('refuses redirected maps, non-file URLs and traversal in incoming locations', () => {
  const root = temporary(), outside = temporary()
  put(outside)
  mkdirSync(join(root, 'out'))
  symlinkSync(join(outside, 'out/main'), join(root, 'out/main'), 'junction')
  expect(createStackResolver(root).resolveFrame({ file: main, line: 2, column: 5 }).mapState).toBe('unavailable')
  const resolver = createStackResolver(outside)
  for (const file of ['https://remote.invalid/' + main, '/private/../' + main, 'out/main/../../' + main, '/private/document.js']) {
    const frame = resolver.resolveFrame({ file, line: 2, column: 5, mapState: 'mapped' })
    expect(frame.mapState).toBe('unavailable')
    expect(frame.file).not.toContain('private')
  }
})

function child(proc: LogInputRecord['proc'], file: string, bootId = 'boot'): LogInputRecord {
  return { proc, bootId, procInst: proc + '-1', ts: '2026-11-30T00:00:00.000Z', lvl: 'ERROR', sub: 'process',
    event: 'process.failure', pid: 40, srcSeq: 2, monoMs: 5, err: sanitizeDiagnosticError({
      stack: 'Error\n    at run (C:\\Users\\Alice\\Whomi\\' + file.replaceAll('/', '\\') + ':2:5)',
    }) }
}

test('the journal maps main, child, renderer, nested causes and replayed spool before its final line size cap', async () => {
  const root = temporary(), installDirectory = temporary()
  const files = [main, 'out/main/data/entry.cjs', 'out/main/agent/entry.cjs', 'out/preload/index.cjs', 'out/renderer/assets/index-hash.js',
    'out/main/chunks/worker-hash.cjs']
  for (const path of files) put(root, path)
  await createLogJournal({ installDirectory, appRoot: root, bootId: 'previous', appVersion: '1', buildId: 'build' }).close()
  expect(writePendingSync(installDirectory, child('data', files[1], 'previous'))).toBe(true)
  const journal = createLogJournal({ installDirectory, appRoot: root, bootId: 'boot', appVersion: '1', buildId: 'build' })
  try {
    for (const [proc, file] of [['agent', files[2]], ['renderer', files[4]]] as const) {
      expect(await journal.ingestChildRecord(child(proc, file))).toBe(true)
    }
    for (const file of [main, files[3], files[5]]) {
      const err = { stack: 'Error\n    at report (/home/Alice/' + file + ':2:5)', cause: { stack: 'Error\n    at call (' + file + ':4:1)' } }
      expect(await journal.log({ lvl: 'ERROR', sub: 'app', event: 'app.failure', err })).toBe(true)
    }
    const data = readFileSync(join(installDirectory, 'logs/whomi.jsonl'), 'utf8')
    const rows: LogRecord[] = data.trim().split('\n').map(line => JSON.parse(line))
    const errors = rows.flatMap(row => row.err ? [row.err] : [])
    expect(errors).toHaveLength(6)
    for (const error of errors) expect(error.stack?.[0]).toMatchObject({ file: 'electron/main/foo.ts', line: 4, column: 3, mapState: 'mapped' })
    expect(errors.filter(err => err.cause).map(err => err.cause?.stack?.[0])).toEqual(Array(3).fill(
      { file: 'electron/main/foo.ts', line: 9, column: 5, fn: 'call', mapState: 'mapped' }))
    expect(data).not.toContain('Alice')
  } finally { await journal.close() }
})

test.each(['older', 'unobserved', 'unknown'])('replaying a crash from an %s build retains its generated position', async history => {
  const root = temporary()
  put(root)
  if (history !== 'unobserved') await createLogJournal({ installDirectory: root, appRoot: root, bootId: 'previous', appVersion: '1',
    buildId: history === 'unknown' ? 'unknown' : 'old' }).close()
  expect(writePendingSync(root, child('agent', main, 'previous'))).toBe(true)
  const current = createLogJournal({ installDirectory: root, appRoot: root, bootId: 'current', appVersion: '2',
    buildId: history === 'unknown' ? 'unknown' : 'new' })
  try {
    expect((await current.recentErrors(1))[0].err?.stack?.[0]).toEqual({ file: main, line: 2, column: 5, fn: 'run', mapState: 'unavailable' })
  } finally { await current.close() }
})

test('resolves a location from the actual built main bundle and its stripped Vite map', async () => {
  const { build } = await import('vite')
  const { strippedSourceMaps } = await import('../../scripts/desktop-build')
  const project = resolve('.'), root = temporary()
  // This also exercises a real build on clean checkouts where out/ is absent.
  await build({ configFile: false, logLevel: 'silent', plugins: [strippedSourceMaps(project)], build: {
    ssr: resolve('electron/main/logging/journal.ts'), outDir: join(root, 'out/main'), sourcemap: true,
    rollupOptions: { output: { format: 'cjs', entryFileNames: 'index.cjs', sourcemapExcludeSources: true } },
  } })
  function verify(appRoot: string, bundle: string, marker: string, original: string) {
    const built = readFileSync(join(appRoot, bundle), 'utf8').split('\n')
    const line = built.findIndex(text => text.includes(marker))
    expect(line).toBeGreaterThanOrEqual(0)
    const column = built[line].indexOf(marker)
    const reference = new SourceMap(JSON.parse(readFileSync(join(appRoot, bundle + '.map'), 'utf8'))).findEntry(line, column)
    if (!('originalLine' in reference)) throw Error('Missing reference mapping')
    const frame = createStackResolver(appRoot).resolveFrame({ file: join(appRoot, bundle), line: line + 1, column: column + 1 })
    expect(frame).toEqual({ file: original, line: reference.originalLine + 1, column: reference.originalColumn + 1, mapState: 'mapped' })
    return frame
  }
  const source = 'electron/main/logging/journal.ts', marker = 'Invalid journal options'
  const frame = verify(root, main, marker, source)
  expect(readFileSync(source, 'utf8').split('\n')[frame.line! - 1]).toContain(marker)
  if (existsSync(join(project, main + '.map'))) verify(project, main, marker, source)
  const assets = join(project, 'out/renderer/assets')
  const renderer = existsSync(assets) && readdirSync(assets).find(name => /^index-[\w-]+\.js\.map$/.test(name))
  if (renderer) verify(project, 'out/renderer/assets/' + renderer.slice(0, -4), 'ui.unhandled_rejection', 'src/main.tsx')
})
