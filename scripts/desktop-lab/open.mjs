import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, openSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { release } from 'node:os'
import electron from 'electron'
import { desktopOptions } from './environment.mjs'

const root = resolve('artifacts/WhomiLab')
const { env, args } = desktopOptions(root)
const runs = join(root, 'runs')
mkdirSync(runs, { recursive: true })
const directory = mkdtempSync(join(runs, new Date().toISOString().replace(/[:.]/g, '-') + '-'))
const git = (...args) => execFileSync('git', args, { encoding: 'utf8', windowsHide: true }).trim()
const meta = {
  start: new Date().toISOString(), end: null, exitCode: null, command: [electron, ...args],
  commit: git('rev-parse', 'HEAD'), status: git('status', '--short'), cwd: process.cwd(),
  os: release(), arch: process.arch, node: process.version, mode: 'interactive', debug: env.DEBUG,
  logging: env.ELECTRON_ENABLE_LOGGING, executable: createHash('sha256').update(readFileSync(join(root, 'out/main/lab.cjs'))).digest('hex'),
}
const save = () => writeFileSync(join(directory, 'run.json'), JSON.stringify(meta, null, 2))
save()
const child = spawn(electron, args, { env, stdio: ['ignore', openSync(join(directory, 'stdout.log'), 'w'), openSync(join(directory, 'stderr.log'), 'w')] })
meta.pid = child.pid
save()
console.log(directory, child.pid)
child.on('error', error => { meta.error = error.message; save() })
child.on('close', (exitCode, signal) => {
  Object.assign(meta, { end: new Date().toISOString(), exitCode, signal })
  save()
  process.exitCode = exitCode ?? 1
})
