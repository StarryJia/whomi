// One immutable local record per Windows desktop run, including native launch output.
import { spawnSync, execFileSync } from 'node:child_process'
import { closeSync, mkdirSync, openSync, readFileSync, writeFileSync, cpSync, mkdtempSync } from 'node:fs'
import { resolve, join } from 'node:path'
import { createHash } from 'node:crypto'
import { release } from 'node:os'

const [host = 'electron', ...args] = process.argv.slice(2)
if (!['electron','edge'].includes(host)) throw Error('选择 electron 或 edge')
const orange = ['orange', 'bc'].includes(args[0])
const desktop = args[0] === 'desktop'
const base = 'artifacts/whomi-ui/' + (orange || desktop ? args[0] : 'v2')
const artifact = orange ? base : base + '/demo'
const path = resolve(base, 'runs')
mkdirSync(path, { recursive: true })
const dir = mkdtempSync(join(path, new Date().toISOString().replace(/[:.]/g, '-') + '-' + host + '-'))
console.log(dir)
const env = { ...process.env, DEBUG: 'pw:browser*', WHOMI_LAB_OUTPUT: dir, ELECTRON_ENABLE_LOGGING: '1' }
delete env.ELECTRON_RUN_AS_NODE
const command = desktop ? ['src/dev/whomi-ui/check-desktop.mjs', host, ...args.slice(1)] : ['src/dev/whomi-ui/check.mjs', host, ...args]
const info = {
  command: [process.execPath, ...command], cwd: process.cwd(), profile: 'Windows normal user / require_escalated',
  runner: [process.execPath, ...process.argv.slice(1)],
  os: release(), arch: process.arch, node: process.version, debug: env.DEBUG, electronLogging: env.ELECTRON_ENABLE_LOGGING,
  commit: execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim(),
  status: execFileSync('git',['status','--short','-uall'],{encoding:'utf8'}),
  sha256: createHash('sha256').update(readFileSync(join(artifact, 'Whomi.html'))).digest('hex'),
  versions: Object.fromEntries(['electron', '@playwright/test'].map(name => [name, JSON.parse(readFileSync('node_modules/' + name + '/package.json', 'utf8')).version])),
  start: new Date().toISOString(), end: null, exitCode: null,
}
for (const key of ['src/dev/whomi-ui', 'packages/whomi-ui', 'src/whomi-desktop.css', 'src/dev/style-lab',
  'src/desktop-ui.css', 'src/whomi-entry.css', 'src/whomi-insights.css', 'src/whomi-settings.css']) {
  cpSync(key, join(dir,'source',key), { recursive:true })
}
writeFileSync(join(dir,'changes.patch'), execFileSync('git',['diff','HEAD','--','src','packages'],{maxBuffer: 16 * 1024 * 1024}))
cpSync(join(artifact, 'Whomi.html'), join(dir,'Whomi.html'))
if (host === 'edge' && !orange && !desktop) {
  cpSync(join(artifact, 'Website.html'), join(dir,'Website.html'))
  cpSync('artifacts/whomi-ui/v2/web-kit', join(dir,'web-kit'), { recursive:true })
}
const save = () => writeFileSync(join(dir,'run.json'), JSON.stringify(info,null,2))
save()
const stdout = openSync(join(dir,'stdout.log'),'w')
const stderr = openSync(join(dir,'stderr.log'),'w')
const result = spawnSync(process.execPath, command, { env, stdio:['ignore',stdout,stderr], windowsHide:true })
closeSync(stdout)
closeSync(stderr)
Object.assign(info, { exitCode: result.status, end: new Date().toISOString(), error: result.error?.message, signal: result.signal })
save()
console.log(readFileSync(join(dir,'stdout.log'),'utf8').slice(-3500))
if (result.status !== 0) console.error(readFileSync(join(dir,'stderr.log'),'utf8').slice(-2200))
process.exitCode = result.status ?? 1
