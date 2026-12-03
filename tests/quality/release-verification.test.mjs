import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { inspectFile, trustedApplicationFiles } from '../../scripts/verify-release.mjs'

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
  const lib = { name: 'lib', dir: join(root, 'node_modules/example/node_modules/lib') }
  return trustedApplicationFiles(root, [lib], {})
}

test('额外的文本和图片即使不含已知隐私特征也会被拒绝', async t => {
  const files = fixture(t)
  for (const name of ['out/renderer/chat-export.txt', 'node_modules/lib/screenshot.png', 'node_modules/unlisted/notes.txt']) {
    assert.match(await files.compare(name, Buffer.from('fixture')), /含未声明/)
  }
  assert.match(await files.compare('out/renderer/index.html', Buffer.from('altered')), /不符/)
  assert.match(await files.compare('node_modules/lib/native.node', Buffer.from('altered')), /不符/)
})

test('依赖重排和标准元数据转换保留可信来源，缺失应用文件可追踪', async t => {
  const files = fixture(t)
  assert.equal(await files.compare('package.json', Buffer.from(JSON.stringify({ name: 'example' }, null, 2))), undefined)
  assert.equal(await files.compare('node_modules/lib/package.json', Buffer.from(JSON.stringify({ name: 'lib' }, null, 2))), undefined)
  assert.equal(await files.compare('node_modules/lib/native.node', Buffer.from('clean binary')), undefined)
  assert.deepEqual(files.missing(), ['缺少应用文件 · out/renderer/index.html'])
  assert.equal(await files.compare('out/renderer/index.html', Buffer.from('clean page')), undefined)
  assert.deepEqual(files.missing(), [])
})

test('拒绝数据库回滚日志', () => {
  assert.ok(inspectFile('node_modules/lib/sample.sqlite-journal', Buffer.from('fixture'), /no-match/).length)
})
