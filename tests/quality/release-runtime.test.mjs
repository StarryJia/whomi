import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { elevateSha256, runtimeFileDigests } from '../../scripts/release-runtime.mjs'

test('运行库、主程序和语言包使用可信分发文件的校验值', async t => {
  const dist = await mkdtemp(join(tmpdir(), 'whomi-release-runtime-'))
  t.after(() => rm(dist, { recursive: true, force: true }))
  await mkdir(join(dist, 'resources'))
  await mkdir(join(dist, 'locales'))
  const digest = text => createHash('sha256').update(text).digest('hex')
  const source = {
    'Whomi.exe': 'branded reference', 'ffmpeg.dll': 'pinned library',
    'locales/zh-CN.pak': 'pinned locale', LICENSE: 'Electron license',
    'resources/default_app.asar': 'sample app', version: 'sample version',
  }
  for (const [name, content] of Object.entries(source)) await writeFile(join(dist, name), content)

  const expected = await runtimeFileDigests(dist)
  assert.deepEqual(expected, new Map([
    ['Whomi.exe', digest('branded reference')], ['ffmpeg.dll', digest('pinned library')],
    ['locales/zh-CN.pak', digest('pinned locale')], ['LICENSE.electron.txt', digest('Electron license')],
    ['resources/elevate.exe', elevateSha256],
  ]))
  assert.notEqual(expected.get('ffmpeg.dll'), digest('library from another release'))
})
