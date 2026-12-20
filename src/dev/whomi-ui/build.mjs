import { build } from 'vite'
import react from '@vitejs/plugin-react'
import { mkdir, readFile, writeFile, copyFile } from 'node:fs/promises'
import { resolve } from 'node:path'

const base = 'src/dev/whomi-ui'
const desktop = process.argv[2] === 'desktop'
const bc = process.argv[2] === 'bc'
const orange = bc || process.argv[2] === 'orange'
const output = 'artifacts/whomi-ui/' + (desktop ? 'desktop/demo' : orange ? process.argv[2] : 'v2/demo')
await mkdir(output, { recursive: true })
const read = file => readFile(base + '/' + file, 'utf8')
const image = async name => 'data:image/png;base64,' + (await readFile('assets/branding/' + name + '.png')).toString('base64')

async function render(entry) {
  const result = await build({
    // The gallery has neither the desktop app nor the desktop Tailwind scan.
    ...(entry === 'showcase' && { configFile: false, plugins: [react()] }),
    define: { 'process.env.NODE_ENV': '"production"' },
    build: {
      lib: { entry: resolve(base, entry + '.tsx'), formats: ['iife'], name: 'Whomi' },
      write: false, minify: 'oxc', cssCodeSplit: false, rolldownOptions: { output: { codeSplitting: false } },
    },
  })
  const { output: files } = Array.isArray(result) ? result[0] : result
  const js = files.find(item => item.type === 'chunk').code
  const css = files.find(item => item.fileName.endsWith('.css')).source
  const reset = entry === 'showcase' ? '*{box-sizing:border-box}body{margin:0}' : ''
  return '<!doctype html><html lang="zh-CN" class="whomi-ui"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>' +
    reset + css + '</style><body><div id="root"></div><script>' + js.replace(/<\/script/gi, '<\\/script') + '</script></body></html>'
}

if (desktop) {
  const html = await render('desktop')
  const policy = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data: blob:; font-src data:; style-src 'unsafe-inline'; script-src 'unsafe-inline'; form-action 'none'; base-uri 'none'">`
  await writeFile(output + '/Whomi.html', html.replace('<style>', policy + '<title>Whomi · 离线体验 · 仅使用示例资料</title><style>'))
  console.log(output + '/Whomi.html')
  process.exit(0)
}

const gallery = await render('showcase')
const product = await render('product')
const theme = await readFile('packages/whomi-ui/theme.css', 'utf8')
const web = (await read('web.html'))
  .replace('<link rel="stylesheet" href="theme.css">', () => '<style>' + theme + '</style>')
  .replace('whomi-symbol.png', await image('whomi-symbol'))
  .replace('whomi-wordmark.png', await image('whomi-wordmark'))
let frame = await read('frame.html')
const pages = { gallery, product, web }
if (orange) {
  const controls = (await read('orange-bar.html')).replace('/*refine*/false', String(bc))
  const css = await read('orange.css')
  const layer = '<style>' + css + '</style><script>' + await read('orange-frame.js') + '</script>'
  for (const key of Object.keys(pages)) pages[key] = pages[key].replace(/<\/body><\/html>\s*$/, () => layer + '</body></html>')
  frame = frame.replace('<!--lab-->', () => controls)
}
const docs = JSON.stringify(pages).replaceAll('<', '\\u003c')
await writeFile(output + '/Whomi.html', frame.replace('/*documents*/', () => docs))
console.log('Whomi UI · ' + output + '/Whomi.html')
if (!orange) {
  await writeFile(output + '/Website.html', web)
  await copyFile('packages/whomi-ui/theme.css', output + '/theme.css')
  const kit = 'artifacts/whomi-ui/v2/web-kit'
  await mkdir(kit, { recursive: true })
  await copyFile(base + '/web.html', kit + '/index.html')
  for (const file of ['theme.css', 'README.md']) await copyFile('packages/whomi-ui/' + file, kit + '/' + file)
  for (const file of ['whomi-symbol.png', 'whomi-wordmark.png']) await copyFile('assets/branding/' + file, kit + '/' + file)
}
