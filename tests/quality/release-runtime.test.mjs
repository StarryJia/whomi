import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { Arch, Packager, Platform } from 'electron-builder'
import { NtExecutable } from 'resedit'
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

test('不同流水线构建号和验收年份生成相同的 Windows 主程序资源', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'whomi-release-metadata-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const info = new Packager({
    projectDir: fileURLToPath(new URL('../../', import.meta.url)),
    config: { directories: { output: directory } },
  })
  t.after(() => info.tempDirManager.cleanup())
  await info.validateConfig()

  const originalBuildNumber = process.env.BUILD_NUMBER
  t.after(() => {
    if (originalBuildNumber === undefined) delete process.env.BUILD_NUMBER
    else process.env.BUILD_NUMBER = originalBuildNumber
  })
  t.mock.timers.enable({ apis: ['Date'] })
  const source = Buffer.from(NtExecutable.createEmpty(false).generate())
  const executable = join(directory, 'Whomi.exe')
  async function resourceDigest(buildNumber, year) {
    process.env.BUILD_NUMBER = buildNumber
    t.mock.timers.setTime(Date.UTC(year, 5, 1))
    const windows = await info.createHelper(Platform.WINDOWS)
    await writeFile(executable, source)
    await windows.signAndEditResources(executable, Arch.x64, directory, 'Whomi')
    return createHash('sha256').update(await readFile(executable)).digest('hex')
  }
  assert.equal(await resourceDigest('42', 2026), await resourceDigest('84', 2027))
})
