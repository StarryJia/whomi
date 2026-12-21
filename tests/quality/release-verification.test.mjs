import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { inspectFile, trustedApplicationFiles } from '../../scripts/verify-release.mjs'

const require = createRequire(import.meta.url)
const { Packager } = require('electron-builder')
const { collectNodeModulesWithLogging } = require('app-builder-lib/out/util/appFileCopier')

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'whomi-release-test-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const put = (name, data) => {
    const file = join(root, name)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, data)
  }
  put('package.json', JSON.stringify({ name: 'example', scripts: { dev: 'example' } }))
  put('out/renderer/index.html', 'clean page')
  put('node_modules/example/node_modules/lib/package.json', '{"name":"lib","scripts":{"test":"example"}}')
  put('node_modules/example/node_modules/lib/native.node', 'clean binary')
  put('node_modules/example/node_modules/lib/index.js', 'module.exports = 1')
  put('node_modules/example/node_modules/lib/tests/example.js', 'upstream test')
  const source = join(root, 'node_modules/example/node_modules/lib')
  const fileSet = {
    src: source,
    destination: join(root, 'node_modules/lib'),
    files: ['package.json', 'native.node', 'index.js'].map(file => join(source, file)),
  }
  return trustedApplicationFiles(root, [fileSet], {})
}

test('额外的文本和图片即使不含已知隐私特征也会被拒绝', async t => {
  const files = fixture(t)
  for (const name of ['out/renderer/chat-export.txt', 'node_modules/lib/screenshot.png', 'node_modules/unlisted/notes.txt']) {
    assert.match(await files.compare(name, Buffer.from('fixture')), /含未声明/)
  }
  assert.match(await files.compare('out/renderer/index.html', Buffer.from('altered')), /不符/)
  assert.match(await files.compare('node_modules/lib/native.node', Buffer.from('altered')), /不符/)
  assert.match(await files.compare('node_modules/lib/tests/example.js', Buffer.from('upstream test')), /含未声明/)
})

test('依赖重排和标准元数据转换保留可信来源，缺失应用文件可追踪', async t => {
  const files = fixture(t)
  assert.equal(await files.compare('package.json', Buffer.from(JSON.stringify({ name: 'example' }, null, 2))), undefined)
  assert.equal(await files.compare('node_modules/lib/package.json', Buffer.from(JSON.stringify({ name: 'lib' }, null, 2))), undefined)
  assert.equal(await files.compare('node_modules/lib/native.node', Buffer.from('clean binary')), undefined)
  assert.equal(await files.compare('out/renderer/index.html', Buffer.from('clean page')), undefined)
  assert.deepEqual(files.missing(), ['缺少应用文件 · node_modules/lib/index.js'])
  assert.equal(await files.compare('node_modules/lib/index.js', Buffer.from('module.exports = 1')), undefined)
  assert.deepEqual(files.missing(), [])
})

test('拒绝数据库回滚日志', () => {
  assert.ok(inspectFile('node_modules/lib/sample.sqlite-journal', Buffer.from('fixture'), /no-match/).length)
})

test('允许 Pi SDK，拒绝自带依赖副本的 CLI 和 RPC 预构建文件', () => {
  const dist = 'node_modules/@earendil-works/pi-coding-agent/dist'
  const content = Buffer.from('export {}')
  assert.deepEqual(inspectFile(`${dist}/index.js`, content, /no-match/), [])
  assert.ok(inspectFile(`${dist}/bundle/chunks/example.js`, content, /no-match/).length)
})

test('打包工具能解开带顶层目录的 tar.gz 资源', async t => {
  const root = mkdtempSync(join(tmpdir(), 'whomi-tar-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const archive = join(root, 'resource.tar.gz')
  const output = join(root, 'output')
  const builder = createRequire(require.resolve('app-builder-lib/package.json'))
  const { extractArchive } = require('app-builder-lib/out/util/electronGet')
  writeFileSync(join(root, 'sample.txt'), '合成资源')
  await builder('tar').create({ cwd: root, file: archive, gzip: true, prefix: 'resource' }, ['sample.txt'])
  await extractArchive(archive, output)
  assert.equal(readFileSync(join(output, 'sample.txt'), 'utf8'), '合成资源')
})

test('Windows 安装工具在子进程退出时清理临时目录', () => {
  const script = `
    const { createTempDir } = require('electron-winstaller/lib/temp-utils')
    createTempDir('whomi-test-').then(dir => {
      require('node:fs').writeFileSync(require('node:path').join(dir, 'sample.txt'), 'sample')
      process.stdout.write(dir)
    })
  `
  const directory = execFileSync(process.execPath, ['-e', script], { encoding: 'utf8' })
  assert.ok(directory)
  assert.equal(existsSync(directory), false)
})

test('Windows 安装工具在进程退出前可通过 Promise 和回调清理临时文件和目录', t => {
  const root = mkdtempSync(join(tmpdir(), 'whomi-cleanup-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const script = `
    import assert from 'node:assert/strict'
    import { closeSync, readdirSync, writeFileSync } from 'node:fs'
    import { createRequire } from 'node:module'
    import { join } from 'node:path'
    import { promisify } from 'node:util'
    const require = createRequire(import.meta.url)
    const installer = require.resolve('electron-winstaller/lib/temp-utils')
    const { createTempDir } = require(installer)
    const temp = createRequire(installer)('temp')
    const dir = process.argv[1]
    for (const cleanup of [temp.cleanup, promisify(temp.cleanup)]) {
      const folder = await createTempDir({ dir, prefix: 'folder-' })
      writeFileSync(join(folder, 'sample.txt'), 'sample')
      closeSync((await temp.open({ dir, prefix: 'file-' })).fd)
      assert.deepEqual(await cleanup(), { files: 1, dirs: 1 })
      assert.deepEqual(readdirSync(dir), [])
    }
  `
  execFileSync(process.execPath, ['--input-type=module', '-e', script, root])
})

test('打包配置拒绝整个必需依赖缺失，允许未安装可选依赖', async t => {
  const root = mkdtempSync(join(tmpdir(), 'whomi-dependency-test-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  copyFileSync(new URL('../../electron-builder.yml', import.meta.url), join(root, 'electron-builder.yml'))
  const metadata = {
    name: 'fixture', version: '1.0.0', description: 'fixture', author: 'fixture',
    dependencies: { present: '1.0.0', required: '1.0.0' }, optionalDependencies: { optional: '1.0.0' },
  }
  writeFileSync(join(root, 'package.json'), JSON.stringify(metadata))
  function install(name) {
    const directory = join(root, 'node_modules', name)
    mkdirSync(directory, { recursive: true })
    writeFileSync(join(directory, 'package.json'), JSON.stringify({ name, version: '1.0.0' }))
  }
  async function collect() {
    const info = new Packager({ projectDir: root })
    try {
      await info.validateConfig()
      return await collectNodeModulesWithLogging({ info })
    } finally { await info.tempDirManager.cleanup() }
  }
  install('present')
  await assert.rejects(collect, /production dependencies could not be resolved[\s\S]*required/)
  install('required')
  const modules = await collect()
  assert.deepEqual(modules.map(module => module.name).sort(), ['present', 'required'])
})

test('检出跨扫描块的 UTF-8 中文构建路径', () => {
  const home = 'C:/Users/测试账户'
  const pathInText = Buffer.from(home + '/project/output', 'utf8')
  const bytes = Buffer.concat([Buffer.alloc(1024 * 1024 - 10, 32), pathInText])
  assert.deepEqual(inspectFile('out/example.js', bytes, /C:\/Users\/测试账户/), ['含构建机器路径 · out/example.js'])
})
