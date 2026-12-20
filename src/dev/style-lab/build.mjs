// 008 临时实验。只在这次独立构建替换组件入口，桌面与开发预览的依赖图不变。
import { build } from 'vite'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'

const lab = 'src/dev/style-lab'
const directory = 'artifacts/style-lab/compare'
const result = await build({
  plugins: [{
    name: 'whomi-style-lab', enforce: 'pre',
    transform(code, id) {
      if (!id.includes('/src/components/') && !id.endsWith('/src/App.tsx')) return
      if (id.endsWith('/src/components/ui/button.tsx')) return "export { Button as default } from '/src/dev/style-lab/controls'"
      if (id.endsWith('/settings/common.tsx')) return code.replace("import AntSwitch from 'antd/es/switch'", "import { Toggle as AntSwitch } from '/src/dev/style-lab/controls'")
      if (/settings\/(model-services|model-editor|provider-form)\.tsx$/.test(id)) {
        return code.replace(/import Input.*from 'antd\/es\/input'/, "import { Field as Input } from '/src/dev/style-lab/controls'")
      }
    },
  }],
  define: { 'process.env.NODE_ENV': '"production"' },
  build: {
    lib: { entry: resolve(lab, 'main.tsx'), formats: ['iife'], name: 'WhomiLab' },
    write: false, minify: 'oxc', cssCodeSplit: false, rolldownOptions: { output: { codeSplitting: false } },
  },
})
const { output } = Array.isArray(result) ? result[0] : result
const js = output.find(item => item.type === 'chunk').code
const css = output.find(item => item.fileName.endsWith('.css')).source
const template = await readFile(lab + '/frame.html', 'utf8')
const html = '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><style>' + css + '</style><body><div id="root"></div><script>' + js.replace(/<\/script/gi, '<\\/script') + '</script></body></html>'
await mkdir(directory, { recursive: true })
await writeFile(directory + '/Whomi.html', template.replace('/*application*/', () => JSON.stringify(html).replaceAll('<', '\\u003c')))
console.log('Whomi · ' + directory + '/Whomi.html')
