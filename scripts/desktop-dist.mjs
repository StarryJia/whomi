import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { promoteInstaller } from './release-candidate.mjs'

const root = resolve('.')
const git = args => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim()
if (git(['status', '--porcelain'])) throw Error('请从已提交且干净的工作树制作安装包。')
const commit = git(['rev-parse', '--verify', 'HEAD'])
const npmCli = process.env.npm_execpath
if (!npmCli) throw Error('请运行 npm run desktop:dist。')

const releaseDir = join(root, 'release')
await mkdir(releaseDir, { recursive: true })
const scratchRoot = resolve(tmpdir())
const stage = await mkdtemp(join(scratchRoot, 'whomi-release-build-'))
const builderOutput = join(stage, 'release')
const buildEnv = { ...process.env }
// Vite inlines prefixed environment variables into the public renderer.
for (const key of Object.keys(buildEnv)) {
  if (/^(?:VITE_|(?:MAIN|PRELOAD|RENDERER)_VITE_|WHOMI_BUILD_)/i.test(key)) delete buildEnv[key]
}
const run = (command, args) => execFileSync(command, args, { cwd: stage, env: buildEnv, stdio: 'inherit' })
try {
  // A fresh checkout excludes ignored local inputs, including public assets and .env files.
  run('git', ['init', '--quiet'])
  run('git', ['-c', 'protocol.file.allow=always', 'fetch', '--quiet', '--depth=1', root, commit])
  run('git', ['-c', 'core.longpaths=true', 'checkout', '--quiet', '--detach', 'FETCH_HEAD'])
  const ignoreScripts = execFileSync(process.execPath, [npmCli, 'config', 'get', 'ignore-scripts'], {
    cwd: stage, env: buildEnv, encoding: 'utf8',
  }).trim()
  if (ignoreScripts === 'true') throw Error('请启用 npm 安装脚本后重新制作安装包。')
  // npm ci can succeed on Windows even when optional WASM peers are missing from the lockfile.
  execFileSync(process.execPath, [npmCli, 'ls', '--package-lock-only', '--all', '--include=dev', '--include=optional', '--offline'],
    { cwd: stage, env: buildEnv, stdio: ['ignore', 'ignore', 'inherit'] })
  run(process.execPath, [npmCli, 'ci', '--include=dev', '--prefer-offline', '--no-audit', '--no-fund'])
  run(process.execPath, [npmCli, 'run', 'desktop:build'])
  run(process.execPath, [join(stage, 'node_modules/electron-builder/cli.js'), '--win', 'nsis', '--x64',
    '--publish', 'never', '--config.directories.output=' + builderOutput])
  const { version } = JSON.parse(await readFile(join(stage, 'package.json'), 'utf8'))
  console.log(await promoteInstaller(builderOutput, releaseDir, version))
} finally {
  if (dirname(stage) === scratchRoot && basename(stage).startsWith('whomi-release-build-')) {
    await rm(stage, { recursive: true, force: true, maxRetries: 3 })
  }
}
