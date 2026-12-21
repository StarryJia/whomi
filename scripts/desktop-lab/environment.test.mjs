import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { desktopOptions, verifyDatabase } from './environment.mjs'

test('启动参数不继承开发服务器、运行时探针和私有凭据', () => {
  const root = resolve('artifacts/WhomiLab')
  const { env, args } = desktopOptions(root)
  assert.equal(env.CODEX_HOME, join(root, 'codex'))
  for (const key of ['ELECTRON_RENDERER_URL', 'ELECTRON_RUN_AS_NODE', 'WHOMI_RUNTIME_TEST', 'OPENAI_API_KEY', 'NODE_OPTIONS']) {
    assert.equal(env[key], undefined)
  }
  assert.deepEqual(args, [root, '--user-data-dir=' + join(root, 'Whomi Development')])
})

test('只接受带本次实验标识的资料库，迁移指针误指其他库时不生成附加文件', () => {
  mkdirSync('artifacts', { recursive: true })
  const root = mkdtempSync(resolve('artifacts/lab-marker-'))
  const other = join(root, 'other')
  mkdirSync(other)
  const header = Buffer.alloc(100)
  header.writeUInt32BE(531, 68)
  writeFileSync(join(root, 'whomi.db'), header)
  verifyDatabase(root, 531)
  writeFileSync(join(root, 'storage-location.json'), JSON.stringify({ path: other }))
  writeFileSync(join(other, 'whomi.db'), Buffer.alloc(100))
  assert.throws(() => verifyDatabase(root, 531), /不属于本次实验/)
  assert.deepEqual(readdirSync(other), ['whomi.db'])
  assert.deepEqual(readFileSync(join(other, 'whomi.db')), Buffer.alloc(100))
  writeFileSync(join(other, 'whomi.db'), header)
  verifyDatabase(root, 531)
})
