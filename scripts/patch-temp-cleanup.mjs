import { createHash } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

// temp@0.9.4 still calls rimraf with a callback. Only the Windows build tools use it.
const modules = fileURLToPath(new URL('../node_modules/', import.meta.url))
const installer = join(modules, 'electron-winstaller', 'lib', 'temp-utils.js')
if (existsSync(installer)) {
  const path = createRequire(installer).resolve('temp')
  if (!path.startsWith(modules)) throw new Error('安装工具的 temp 依赖位于项目外。')
  const source = readFileSync(path, 'utf8')
  const hash = text => createHash('sha256').update(text).digest('hex')
  const before = 'ab00e9972ccbd639a4558519f40ad6839cb2c616b3da6cb9c12dea2828c6c9c9'
  const after = 'f3557f420b9b0ef28d701211d9baa04f6dd29d17623ee71cd4d0fb7b61bafa88'
  if (hash(source) !== after) {
    const patched = source
      .replace("let rimraf     = require('rimraf');", "const { rimrafSync, rimraf: remove } = require('rimraf');")
      .replace('const rimrafSync = rimraf.sync;', "const rimraf = require('node:util').callbackify(remove);")
      .replaceAll('maxBusyTries', 'maxRetries')
    if (hash(source) !== before || hash(patched) !== after) throw new Error('请核对 temp@0.9.4 的清理补丁和校验值。')
    writeFileSync(path, patched)
  }
}
