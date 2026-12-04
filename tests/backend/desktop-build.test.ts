import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, expect, test, vi } from 'vitest'
import { desktopBuildId, stripDesktopMaps } from '../../scripts/desktop-build'

vi.mock('node:child_process', () => ({ execFileSync: vi.fn() }))
const commit = '29e7204db53e3c0916859031acfa92d092ceb331'
const temporary: string[] = []
afterEach(() => {
  vi.resetAllMocks()
  vi.unstubAllEnvs()
  for (const path of temporary.splice(0)) rmSync(path, { recursive: true, force: true })
})

test.each([
  ['', '', '', commit],
  [' M electron/main/index.ts', '', '', commit + '-dirty'],
  ['', 'release-42', '39', commit + '-release-42'],
  ['?? new.ts', '', '39', commit + '-dirty-39'],
  ['', 'D:\\Users\\someone\\repo', '39', commit + '-39'],
  ['', 'codex/topic', '', commit],
  ['', 'x'.repeat(57), '', commit],
])('identifies the commit, worktree and bounded CI label without consulting the branch', (status, id, number, expected) => {
  vi.stubEnv('WHOMI_BUILD_ID', id)
  vi.stubEnv('WHOMI_BUILD_NUMBER', number)
  const git = vi.mocked(execFileSync).mockReturnValueOnce(commit + '\n').mockReturnValueOnce(status)
  expect(desktopBuildId('repo')).toBe(expected)
  expect(git.mock.calls.map(([command, args]) => [command, args])).toEqual([
    ['git', ['rev-parse', 'HEAD']], ['git', ['status', '--porcelain']],
  ])
})

test('an unavailable Git executable or an invalid commit produces unknown', () => {
  const git = vi.mocked(execFileSync).mockImplementationOnce(() => { throw Error('missing executable') })
  expect(desktopBuildId('repo')).toBe('unknown')
  git.mockReturnValueOnce('branch/topic\n')
  expect(desktopBuildId('repo')).toBe('unknown')
  git.mockReturnValueOnce(commit).mockImplementationOnce(() => { throw Error('status unavailable') })
  expect(desktopBuildId('repo')).toBe('unknown')
})

const input = { version: 3, file: '/home/build-user/assets/index.js', names: ['localName', '/home/build-user/source.js', 'function secret() {}'], mappings: 'AAAAA',
  sourcesContent: ['private source'], x_extra: 'private field' }
function directory() {
  const root = mkdtempSync(join(tmpdir(), 'whomi-build-'))
  temporary.push(root)
  const out = join(root, 'out/main')
  mkdirSync(out, { recursive: true })
  return { root, out, file: join(out, 'index.cjs.map') }
}

test('strips inline source and absolute metadata, preserves source indices and remains byte-for-byte idempotent', () => {
  const { root, out, file } = directory()
  writeFileSync(file, JSON.stringify({ ...input, sources: ['../../src/App.tsx?mode=test', 'src/App.tsx', join(root, 'electron/main/index.ts'),
    pathToFileURL(join(root, 'electron/data/entry.ts')).href, '/home/build-user/repo/unrelated.ts', 'C:\\Users\\build-user\\unrelated.ts',
    'D:\\shared\\node_modules\\@scope\\pkg\\lib.js', '/agent/cache/node_modules/react/lib.js', '\x00virtual:component',
    'https://private-host/assets/secret.js', '\\\\private-share\\repo\\secret.ts'] }))
  stripDesktopMaps(root, out)
  const once = readFileSync(file, 'utf8')
  expect(JSON.parse(once)).toEqual({ version: 3, file: 'index.cjs', names: ['localName', '', ''], mappings: 'AAAAA', sources: [
    'src/App.tsx', 'src/App.tsx', 'electron/main/index.ts', 'electron/data/entry.ts', 'virtual/module', 'virtual/module',
    'node_modules/@scope/pkg/lib.js', 'node_modules/react/lib.js', 'virtual/module', 'virtual/module', 'virtual/module',
  ] })
  stripDesktopMaps(root, out)
  expect(readFileSync(file, 'utf8')).toBe(once)
})

test('asset reference allocation order does not change the released source map', () => {
  const outputs = [['image$A_1', 'imageB'], ['imageB', 'image$A_1']].map(ids => {
    const { root, out, file } = directory()
    const names = ['loadImage', ...ids.map(id => 'import.meta.ROLLDOWN_FILE_URL_' + id), 'import.meta.url']
    writeFileSync(file, JSON.stringify({ version: 3, sources: ['src/image.ts'], names, mappings: 'AAAAA,CAACC,CAACC,CAACC' }))
    stripDesktopMaps(root, out)
    return readFileSync(file, 'utf8')
  })
  expect(outputs[1]).toBe(outputs[0])
  expect(JSON.parse(outputs[0])).toMatchObject({
    names: ['loadImage', '', '', 'import.meta.url'], mappings: 'AAAAA,CAACC,CAACC,CAACC',
  })
})

test.each([
  ['C:/Projects/Whomi', 'c:\\PROJECTS\\Whomi\\src', 'components/App.tsx', 'src/components/App.tsx'],
  ['/var/work/repo', '/var/work/repo/electron', './main/index.ts', 'electron/main/index.ts'],
  ['/var/work/repo', '/var/work/repository', 'private.ts', 'virtual/module'],
  ['/var/work/repo', 'file:///private/build-user', 'private.ts', 'virtual/module'],
])('resolves sourceRoot using its build platform even on a different host', (project, sourceRoot, source, expected) => {
  const { out, file } = directory()
  writeFileSync(file, JSON.stringify({ ...input, sourceRoot, sources: [source] }))
  stripDesktopMaps(project, out)
  const map = JSON.parse(readFileSync(file, 'utf8'))
  expect(map.sources).toEqual([expected])
  expect(map).not.toHaveProperty('sourceRoot')
  expect(map).not.toHaveProperty('sourcesContent')
})
