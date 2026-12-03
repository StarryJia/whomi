import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { getRawHeader } from '@electron/asar'
import { desktopBuildId } from './desktop-build.ts'

const require = createRequire(import.meta.url)
const { Packager } = require('electron-builder')
const { collectNodeModulesWithLogging } = require('app-builder-lib/out/util/appFileCopier')
const { createTransformer } = require('app-builder-lib/out/fileTransformer')
const testFile = /(?:^|\/)(?:__tests__|__fixtures__|fixtures|playwright-tests|tests-examples)(?:\/|$)|\.(?:test|spec)\.|\/gaxios\/build\/(?:esm|cjs)\/test\/|\/katex\/contrib\/[^/]+\/test\//i
const privateFile = /(?:^|\/)(?:logs?|artifacts|user data|test-results|\.git|\.env(?:\..*)?|credentials\.json|auth\.json|conversations\.json)(?:\/|$)|\.(?:sqlite3?|db)(?:-wal|-shm|-journal)?$|\.(?:jsonl|log|dmp|har|pem|pfx|tlog|lastbuildstate|vcxproj(?:\.filters)?|pdb)$/i
const buildRecord = /\/better-sqlite3\/(?:build|deps|src)\/|\/test_extension\.[^/]+$/
const keyPattern = /(?<![\w])(?:sk-(?:proj-|svcacct-|admin-|ant-)?[A-Za-z0-9_-]{20,}|(?:gh[pousr]_|github_pat_|npm_|hf_)[A-Za-z0-9_]{28,}|(?:AKIA|ASIA)[A-Z0-9]{16}\b|AIza[A-Za-z0-9_-]{35}|xox[baprs]-[A-Za-z0-9-]{20,}|[rs]k_live_[A-Za-z0-9]{18,}|eyJ[A-Za-z0-9_-]{12,}\.eyJ[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{12,}|-----BEGIN (?:[A-Z0-9]+ )?PRIVATE KEY-----[\s\\n]+[A-Za-z0-9+/=]{24,})/
const assignedKey = /\b(?:api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|password)["']?\s*[:=]\s*["'](?=[\w+/=.-]{0,255}\d)[\w+/=.-]{20,256}["']/i
const runtimeFiles = new Set([
  'Whomi.exe', 'chrome_100_percent.pak', 'chrome_200_percent.pak', 'd3dcompiler_47.dll', 'dxcompiler.dll',
  'electron_wer.dll', 'ffmpeg.dll', 'icudtl.dat', 'LICENSE.electron.txt', 'LICENSES.chromium.html', 'resources.pak',
  'snapshot_blob.bin', 'v8_context_snapshot.bin', 'vk_swiftshader.dll', 'vk_swiftshader_icd.json', 'vulkan-1.dll',
  'resources/app.asar', 'resources/elevate.exe',
])
const localeFiles = new Set('af am ar bg bn ca cs da de el en-GB en-US es-419 es et fa fi fil fr gu he hi hr hu id it ja kn ko lt lv ml mr ms nb nl pl pt-BR pt-PT ro ru sk sl sr sv sw ta te th tr uk ur vi zh-CN zh-TW'.split(' ').map(locale => 'locales/' + locale + '.pak'))

export function allowedPayloadFile(name, resources, unpacked) {
  return runtimeFiles.has(name) || localeFiles.has(name) || resources.has(name) || unpacked.has(name)
}
const shippedDebugPaths = new Map([
  // These upstream binaries contain their suppliers' build paths.
  ['resources/elevate.exe', '9b1fbf0c11c520ae714af8aa9af12cfd48503eedecd7398d8992ee94d1b4dc37'],
  ['resources/app.asar.unpacked/node_modules/better-sqlite3/prebuilds/win32-x64.node', 'e21e5efd71fba66578e95b62554d9028064a80dafd7221bf8a8ef155de8d240a'],
])

export function releaseIdentity(root) {
  const buildId = desktopBuildId(root)
  const commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim()
  if (execFileSync('git', ['status', '--porcelain'], { cwd: root, encoding: 'utf8' }).trim() ||
      !(buildId === commit || buildId.startsWith(commit + '-'))) throw Error('请从已提交且干净的工作树制作安装包。')
  return { buildId, version: JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version }
}

export function localPathPattern(paths) {
  const patterns = paths.filter(Boolean).map(path => path.split(/[\\/]+/).map(part =>
    part.replace(/[.*+?^$(){}|[\]\\]/g, '\\$&')).join('[\\\\/]+'))
  return new RegExp([...patterns, '[a-z]:[\\\\/]+[^\\0\\r\\n"<>]{1,160}[\\\\/]+\\.worktrees[\\\\/]+'].join('|'), 'i')
}

export function inspectFile(name, bytes, machinePath) {
  const issues = new Set()
  if (privateFile.test(name) || testFile.test(name) || buildRecord.test(name)) issues.add('含本地资料、测试文件或编译记录')
  if (bytes.subarray(0, 16).equals(Buffer.from('SQLite format 3\0'))) issues.add('含数据库')
  // CodeView records also occur in stripped release binaries.
  for (let at = bytes.indexOf('RSDS'); at >= 0; at = bytes.indexOf('RSDS', at + 4)) {
    const pdb = bytes.toString('latin1', at + 24, at + 1048).split('\0', 1)[0]
    if (/^(?:[A-Z]:[\\/]|[\\/]{1,2})[^\x00-\x1f]+\.pdb$/i.test(pdb) &&
        createHash('sha256').update(bytes).digest('hex') !== shippedDebugPaths.get(name)) {
      issues.add('原生模块含绝对调试符号路径')
      break
    }
  }
  const checkText = value => {
    if (keyPattern.test(value) || assignedKey.test(value)) issues.add('含疑似凭据')
    if (machinePath.test(value)) issues.add('含构建机器路径')
  }
  const chunkSize = 1024 * 1024
  for (let start = 0; start < bytes.length; start += chunkSize) {
    const chunk = bytes.subarray(start, start + chunkSize + 1024)
    checkText(chunk.toString('latin1'))
    if (chunk.includes(0)) {
      checkText(chunk.toString('utf16le'))
      checkText(chunk.subarray(1).toString('utf16le'))
    }
  }
  return [...issues].map(issue => issue + ' · ' + name)
}

function walkDirectory(root, visit, prefix = '') {
  for (const item of readdirSync(join(root, prefix), { withFileTypes: true })) {
    const name = prefix + item.name
    if (item.isDirectory()) walkDirectory(root, visit, name + '/')
    else if (item.isFile()) visit(name)
    else throw Error('安装包包含链接或特殊文件。')
  }
}

export function trustedApplicationFiles(root, dependencies, config) {
  const expected = new Set(['package.json'])
  const modules = new Map()
  const transform = createTransformer(root, config, config.extraMetadata)
  walkDirectory(join(root, 'out'), file => expected.add('out/' + file))
  function indexModules(deps, prefix) {
    for (const dep of deps) {
      const name = prefix + 'node_modules/' + dep.name
      modules.set(name, dep.dir)
      expected.add(name + '/package.json')
      if (dep.dependencies) indexModules(dep.dependencies, name + '/')
    }
  }
  indexModules(dependencies, '')
  return {
    async compare(name, bytes) {
      let source
      if (name === 'package.json' || name.startsWith('out/')) {
        if (!expected.has(name)) return '含未声明的应用文件 · ' + name
        source = join(root, name)
      } else {
        // electron-builder may hoist npm dependencies to different archive locations.
        const parts = name.match(/^(.*\bnode_modules\/(?:@[^/]+\/)?[^/]+)\/(.+)$/)
        const directory = parts && modules.get(parts[1])
        if (!directory) return '含未声明的依赖文件 · ' + name
        source = join(directory, parts[2])
        if (!statSync(source, { throwIfNoEntry: false })?.isFile()) return '含未声明的依赖文件 · ' + name
      }
      const transformed = await transform(source)
      const reference = transformed == null ? readFileSync(source) : Buffer.from(transformed)
      expected.delete(name)
      if (!bytes.equals(reference)) return '文件与干净构建来源不符 · ' + name
    },
    missing: () => [...expected].map(name => '缺少应用文件 · ' + name),
  }
}

async function trustedBuild(root, packager) {
  const info = packager?.info ?? new Packager({ projectDir: root })
  try {
    if (!packager) await info.validateConfig()
    const dependencies = await collectNodeModulesWithLogging({ info })
    if (!dependencies.length) throw Error('请先在目标提交的干净构建目录运行 npm ci 和 npm run desktop:build。')
    return trustedApplicationFiles(root, dependencies, info.config)
  } finally {
    if (!packager) await info.tempDirManager.cleanup()
  }
}

export async function verifyInstaller(installer, root, identity, packager) {
  const sevenZip = process.platform === 'win32'
    ? join(dirname(require.resolve('electron-winstaller/package.json')), 'vendor', '7z-x64.exe') : '7z'
  const run = args => execFileSync(sevenZip, args, { encoding: 'utf8', maxBuffer: 24 * 1024 * 1024 })
  const directory = mkdtempSync(join(tmpdir(), 'whomi-release-audit-'))
  const issues = []
  const commonDir = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: root, encoding: 'utf8' }).trim()
  const machinePath = localPathPattern([root, dirname(commonDir), homedir()])
  const builderConfig = require('js-yaml').load(readFileSync(join(root, 'electron-builder.yml'), 'utf8'))
  const resources = new Map(builderConfig.extraResources.map(resource => ['resources/' + resource.to, resource.from]))
  try {
    const trusted = await trustedBuild(root, packager)
    const members = run(['l', '-ba', '-slt', installer]).split(/\r?\n/).filter(line => line.startsWith('Path = ')).map(line => line.slice(7).replaceAll('\\', '/'))
    if (!members.includes('$PLUGINSDIR/app-64.7z') || members.some(member =>
      !/^(?:\$PLUGINSDIR\/(?:app-64\.7z|System\.dll|UAC\.dll|StdUtils\.dll|nsDialogs\.dll|modern-wizard\.bmp|nsExec\.dll|nsis7z\.dll|WinShell\.dll)|\$R0\/Uninstall Whomi\.exe)$/i.test(member))) throw Error('安装程序包含未识别的载荷。')
    issues.push(...inspectFile('installer.exe', readFileSync(installer), machinePath))
    const shell = join(directory, 'installer')
    run(['x', '-y', '-o' + shell, '-x!$PLUGINSDIR/app-64.7z', installer])
    walkDirectory(shell, name => issues.push(...inspectFile(name, readFileSync(join(shell, name)), machinePath)))
    run(['e', '-y', '-o' + directory, installer, '$PLUGINSDIR/app-64.7z'])
    const archive = join(directory, 'app-64.7z')
    const output = join(directory, 'app')
    const listed = run(['l', '-ba', '-slt', archive]).split(/\r?\n/).filter(line => line.startsWith('Path = ')).map(line => line.slice(7).replaceAll('\\', '/'))
    for (const name of listed) {
      if (/^[\\/]|[:]|(?:^|\/)\.\.(?:\/|$)/.test(name)) throw Error('安装包包含越界路径。')
      if (privateFile.test(name)) issues.push('含本地资料或编译记录 · ' + name)
    }
    run(['x', '-y', '-o' + output, archive])
    const asarName = 'resources/app.asar'
    const asarPath = join(output, asarName)
    const { header, headerSize } = getRawHeader(asarPath)
    const payload = readFileSync(asarPath).subarray(8 + headerSize)
    const contents = new Map()
    const unpacked = new Set()
    const readEntries = async (entries, prefix) => {
      for (const [key, entry] of Object.entries(entries)) {
        if (!key || key === '.' || key === '..' || /[\\/:]/.test(key)) throw Error('应用归档包含越界路径。')
        const name = prefix + key
        if (entry.files) { await readEntries(entry.files, name + '/'); continue }
        if (entry.link) throw Error('应用归档包含链接。')
        let bytes
        if (!Number.isSafeInteger(entry.size) || entry.size < 0) throw Error('应用归档内容不完整。')
        if (entry.unpacked) {
          const physicalName = asarName + '.unpacked/' + name
          if (!listed.includes(physicalName)) throw Error('安装包缺少归档引用的文件 · ' + name)
          unpacked.add(physicalName)
          bytes = readFileSync(join(output, physicalName))
          if (bytes.length !== entry.size) throw Error('应用归档内容不完整 · ' + name)
        } else {
          const offset = Number(entry.offset)
          if (!Number.isSafeInteger(offset) || offset < 0 || offset + entry.size > payload.length) throw Error('应用归档内容不完整。')
          bytes = payload.subarray(offset, offset + entry.size)
          issues.push(...inspectFile(name, bytes, machinePath))
        }
        const mismatch = await trusted.compare(name, bytes)
        if (mismatch) issues.push(mismatch)
        if (name === 'package.json' || name === 'out/main/index.cjs') contents.set(name, bytes.toString('utf8'))
      }
    }
    if (Object.keys(header.files).some(key => !['package.json', 'out', 'node_modules'].includes(key))) issues.push('应用归档含未识别的顶层目录。')
    await readEntries(header.files, '')
    issues.push(...trusted.missing())
    walkDirectory(output, name => {
      if (!allowedPayloadFile(name, resources, unpacked)) issues.push('含未声明的安装文件 · ' + name)
      if (name === asarName) return
      const bytes = readFileSync(join(output, name))
      issues.push(...inspectFile(name, bytes, machinePath))
      if (resources.has(name) && !bytes.equals(readFileSync(join(root, resources.get(name))))) issues.push('附加资源与声明的源文件不符 · ' + name)
    })
    for (const name of [...runtimeFiles, ...resources.keys()]) if (!listed.includes(name)) issues.push('缺少安装文件 · ' + name)
    if (JSON.parse(contents.get('package.json') ?? '{}').version !== identity.version) issues.push('安装包版本与源码版本不符。')
    const embedded = contents.get('out/main/index.cjs')?.match(/\bbuildId:\s*"([a-f0-9]{40,64}(?:-[\w.+-]+)?)"/)?.[1]
    if (embedded !== identity.buildId) issues.push('安装包构建标识与当前提交不符。')
    if (!listed.includes('resources/app.asar.unpacked/node_modules/better-sqlite3/prebuilds/win32-x64.node')) issues.push('缺少 Windows x64 资料库模块。')
    if (issues.length) throw Error([...new Set(issues)].join('\n'))
  } finally { rmSync(directory, { recursive: true, force: true }) }
}

export async function artifactBuildCompleted({ file, packager }) {
  if (file.toLowerCase().endsWith('.exe')) await verifyInstaller(file, packager.projectDir, releaseIdentity(packager.projectDir), packager)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (!process.argv[2] || !process.argv[3]) throw Error('用法：node scripts/verify-release.mjs <安装包> <已执行 npm ci 和桌面构建的干净目录>')
  const root = resolve(process.argv[3])
  await verifyInstaller(resolve(process.argv[2]), root, releaseIdentity(root))
}
