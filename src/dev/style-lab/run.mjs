// One immutable local record per Windows desktop run, including native launch output.
import { spawnSync, execFileSync } from 'node:child_process'
import { closeSync, mkdirSync, openSync, readFileSync, writeFileSync, cpSync, mkdtempSync } from 'node:fs'
import { resolve, join } from 'node:path'
import { createHash } from 'node:crypto'
import { release } from 'node:os'

const [script = 'check', ...args] = process.argv.slice(2)
const path = resolve('artifacts/style-lab/runs')
mkdirSync(path, { recursive: true })
const dir = mkdtempSync(join(path, new Date().toISOString().replace(/[:.]/g, '-') + '-' + script + '-'))
console.log(dir)
const env = { ...process.env, DEBUG: 'pw:browser*', WHOMI_LAB_OUTPUT: dir, ELECTRON_ENABLE_LOGGING: '1' }
delete env.ELECTRON_RUN_AS_NODE
const command = ['src/dev/style-lab/' + script + '.mjs', ...args]
const info = {
  command: [process.execPath, ...command], cwd: process.cwd(), profile: 'Windows normal user / require_escalated',
  os: release(), arch: process.arch, node: process.version, debug: env.DEBUG, electronLogging: env.ELECTRON_ENABLE_LOGGING,
  commit: execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim(),
  status: execFileSync('git',['status','--short'],{encoding:'utf8'}),
  sha256: createHash('sha256').update(readFileSync('artifacts/style-lab/compare/Whomi.html')).digest('hex'),
  start: new Date().toISOString(), end: null, exitCode: null,
}
cpSync('src/dev/style-lab', join(dir,'source'), { recursive:true })
cpSync('artifacts/style-lab/compare/Whomi.html', join(dir,'Whomi.html'))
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
