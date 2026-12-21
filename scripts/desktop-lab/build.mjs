import { copyFileSync, cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { rolldown } from 'rolldown'

// Keep executable resources separate from the existing desktop preview and release builds.
const root = resolve('artifacts/WhomiLab')
const { version } = JSON.parse(readFileSync('package.json', 'utf8'))
mkdirSync(join(root, 'build'), { recursive: true })
copyFileSync('build/icon.png', join(root, 'build/icon.png'))
cpSync('out', join(root, 'out'), { recursive: true })
const bundle = await rolldown({
  input: 'scripts/desktop-lab/bootstrap.mjs', platform: 'node',
  external: ['electron', 'better-sqlite3'],
})
await bundle.write({ file: join(root, 'out/main/lab.cjs'), format: 'cjs' })
await bundle.close()
writeFileSync(join(root, 'package.json'), JSON.stringify({
  name: 'whomi-desktop-lab', productName: `Whomi ${version} · 独立体验`, version, main: 'out/main/lab.cjs',
}))
console.log(root)
