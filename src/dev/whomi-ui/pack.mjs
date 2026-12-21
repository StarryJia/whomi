import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { build } from 'vite'

const source = 'packages/whomi-ui'
const output = 'artifacts/whomi-ui/v2'
const stage = join(output, 'package')
const dist = join(stage, 'dist')
const consumer = join(output, 'consumer')
const manifest = JSON.parse(readFileSync(join(source, 'package.json'), 'utf8'))
const tsc = (...args) => execFileSync(process.execPath, [
  'node_modules/typescript/bin/tsc', '--ignoreConfig', '--target', 'ES2022', '--module', 'ESNext',
  '--moduleResolution', 'Bundler', '--jsx', 'react-jsx', '--strict', '--skipLibCheck', ...args,
], { stdio: 'inherit' })

function npm(cwd, ...args) {
  const cli = process.env.npm_execpath || (process.platform === 'win32' && join(dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js'))
  return execFileSync(cli ? process.execPath : 'npm', [
    ...(cli ? [cli] : []), ...args, '--offline', '--cache', resolve(output, 'npm-cache'), '--ignore-scripts', '--no-audit', '--no-fund',
  ], { cwd, encoding: 'utf8' })
}

mkdirSync(dist, { recursive: true })
tsc('--declaration', '--rootDir', source, '--outDir', dist, join(source, 'index.tsx'))
copyFileSync(join(source, 'theme.css'), join(dist, 'theme.css'))
if (existsSync(join(source, 'README.md'))) copyFileSync(join(source, 'README.md'), join(stage, 'README.md'))
const files = ['dist/index.js', 'dist/index.d.ts', 'dist/theme.css']
writeFileSync(join(stage, 'package.json'), JSON.stringify({
  ...manifest, private: true, files, types: './dist/index.d.ts',
  exports: {
    '.': { types: './dist/index.d.ts', import: './dist/index.js' },
    './theme.css': './dist/theme.css',
  },
}, null, 2) + '\n')

const expected = [...files, 'package.json']
if (existsSync(join(source, 'README.md'))) expected.push('README.md')
for (const file of expected) {
  const contents = readFileSync(join(stage, file), 'utf8')
  assert.doesNotMatch(contents, /\b[A-Za-z]:[\\/]|file:\/\/|(?:^|["'\s])\/(?:Users|home|mnt|tmp|private|root)\//m, file)
}
const [packed] = JSON.parse(npm(stage, 'pack', '--json', '--pack-destination', '..'))
assert.deepEqual(packed.files.map(file => file.path).sort(), expected.sort())
const archive = join(output, packed.filename)

// Install the actual archive. The host project already has the three peer dependencies.
mkdirSync(consumer, { recursive: true })
writeFileSync(join(consumer, 'package.json'), '{"private":true,"type":"module"}\n')
npm(consumer, 'install', '--prefix', resolve(consumer), '--legacy-peer-deps', '--no-save', '--no-package-lock', resolve(archive))
for (const file of expected) {
  assert.deepEqual(readFileSync(join(consumer, 'node_modules', manifest.name, file)), readFileSync(join(stage, file)))
}
writeFileSync(join(consumer, 'index.html'), '<!doctype html><html lang="zh-CN" class="whomi-ui"><meta charset="utf-8"><div id="root"></div><script type="module" src="./main.tsx"></script></html>\n')
writeFileSync(join(consumer, 'main.tsx'), `import { createRoot } from 'react-dom/client'
import { Button, Input, Toolbar, WhomiProvider } from '@whomi/ui'
import '@whomi/ui/theme.css'
createRoot(document.getElementById('root')!).render(
  <WhomiProvider><Toolbar>
    <Input.Search placeholder="搜索会话" /><Button type="primary">阅读</Button>
  </Toolbar></WhomiProvider>
)
// @ts-expect-error The public types must reject an invalid button type.
const invalid = <Button type="unknown" />
`)
tsc('--noEmit', '--types', 'vite/client', join(consumer, 'main.tsx'))
// This consumer is client-only. Collapse duplicate Ant Design "use client" notices.
let directives = 0
const result = await build({
  root: consumer, configFile: false, build: {
    write: false,
    rolldownOptions: {
      onwarn(warning, warn) {
        if (warning.code === 'MODULE_LEVEL_DIRECTIVE' && warning.message.includes('use client')) directives++
        else warn(warning)
      },
    },
  },
})
if (directives) console.log(`Vite · ${directives} "use client" directives in the client bundle`)
const { output: assets } = Array.isArray(result) ? result[0] : result
assert(assets.some(file => file.type === 'chunk' && file.isEntry))
assert(assets.some(file => file.fileName.endsWith('.css') && String(file.source).includes('.whomi-ui')))
console.log('Whomi UI · npm / TypeScript / Vite OK · ' + archive)
