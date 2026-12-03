import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { promoteInstaller } from '../../scripts/release-candidate.mjs'

test('缺少更新差分文件时清理本次候选，补全后可重新交付', async t => {
  const root = await mkdtemp(join(tmpdir(), 'whomi-candidate-test-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const build = join(root, 'build')
  const releases = join(root, 'release')
  const installer = 'Whomi Setup 1.0.0.exe'
  await mkdir(build)
  await mkdir(join(releases, 'previous'), { recursive: true })
  await writeFile(join(build, installer), 'fixture installer')
  await assert.rejects(promoteInstaller(build, releases, '1.0.0'), { code: 'ENOENT' })
  assert.deepEqual(await readdir(releases), ['previous'])

  await writeFile(join(build, installer + '.blockmap'), 'fixture blockmap')
  const published = await promoteInstaller(build, releases, '1.0.0')
  const directory = dirname(published)
  assert.equal(await readFile(published, 'utf8'), 'fixture installer')
  assert.deepEqual((await readdir(directory)).sort(), ['SHA256SUMS.txt', installer, installer + '.blockmap'])
  const expectedHash = createHash('sha256').update('fixture installer').digest('hex')
  assert.equal(await readFile(join(directory, 'SHA256SUMS.txt'), 'utf8'), expectedHash + '  ' + installer + '\n')
})
