import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, readFile, realpath, rm, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { build, createServer } from 'vite'

const root = dirname(dirname(fileURLToPath(import.meta.url)))

function positiveInteger(value, maximum, option) {
  const number = Number(value)
  if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(number) || number > maximum) {
    throw new Error(option + ' 须为 1 至 ' + maximum + ' 之间的整数。')
  }
  return number
}

async function main() {
  const { values } = parseArgs({ options: {
    'dry-run': { type: 'boolean' }, live: { type: 'boolean' }, profile: { type: 'string' },
    group: { type: 'string' }, 'max-requests': { type: 'string' }, 'anomaly-limit': { type: 'string' },
  } })
  if (Boolean(values['dry-run']) === Boolean(values.live) || (values['dry-run'] && Object.keys(values).length !== 1)) {
    throw new Error('请选择 --dry-run 或 --live。模型、样本和请求上限选项用于 --live。')
  }
  const modules = await createServer({ root, configFile: false, logLevel: 'silent', appType: 'custom',
    server: { middlewareMode: true, watch: null, hmr: false, ws: false }, optimizeDeps: { noDiscovery: true } })
  let offline
  try {
    const { dryRunSummary } = await modules.ssrLoadModule('/tests/quality/markdown-insight-format.ts')
    offline = dryRunSummary()
  } finally { await modules.close() }
  if (values['dry-run']) {
    console.log(JSON.stringify(offline, null, 2))
    if (!offline.passed) process.exitCode = 1
    return
  }
  if (!offline.passed) throw new Error('请先运行 --dry-run 并检查离线截断诊断。')
  const groups = offline.groups.map(group => group.id)
  if (values.group !== undefined && !groups.includes(values.group)) throw new Error('请选择样本 ' + groups.join('、') + '。')
  const options = { group: values.group, maxRequests: positiveInteger(values['max-requests'] ?? '30', 30, '--max-requests'),
    anomalyLimit: positiveInteger(values['anomaly-limit'] ?? '8', Number.MAX_SAFE_INTEGER, '--anomaly-limit') }
  if (process.platform !== 'win32' || !process.env.APPDATA) throw new Error('请在配置了 Whomi 默认分析模型的 Windows 用户环境运行 --live。')
  const profiles = values.profile ? [resolve(values.profile)]
    : ['whomi', 'Whomi Development'].map(name => join(process.env.APPDATA, name))
  const base = join(root, 'artifacts', 'issue-60-format-validation')
  await mkdir(base, { recursive: true })
  const output = await mkdtemp(join(base, new Date().toISOString().replace(/[:.]/g, '-') + '-'))
  const scratch = await realpath(await mkdtemp(join(tmpdir(), 'whomi-runtime-format-')))
  const workerName = 'verify-format-worker.mjs'
  const worker = join(output, workerName)
  const metadata = { startedAt: new Date().toISOString(), groups: values.group ? [values.group] : groups,
    maxRequests: options.maxRequests, anomalyLimit: options.anomalyLimit, status: 'preparing' }
  const writeMetadata = () => writeFile(join(output, 'run.json'), JSON.stringify(metadata, null, 2))
  console.log(relative(root, output))
  try {
    await writeMetadata()
    await writeFile(join(output, 'requests.jsonl'), '', { flag: 'wx' })
    const { prepareRealInsightProfile } = await import('./real-insight-profile.mjs')
    const { modelId } = await prepareRealInsightProfile(scratch, profiles)
    await build({ root, configFile: false, logLevel: 'error', build: {
      ssr: join(root, 'tests', 'quality', 'markdown-insight-live.ts'), outDir: output, emptyOutDir: false, minify: false,
      rolldownOptions: { external: ['electron', 'better-sqlite3'], output: { format: 'es', entryFileNames: workerName } },
    } })
    metadata.status = 'running'
    await writeMetadata()
    const { default: electron } = await import('electron')
    const env = { ...process.env }
    delete env.ELECTRON_RUN_AS_NODE
    delete env.DEBUG
    const code = await new Promise((resolveCode, reject) => {
      const child = spawn(electron, ['--user-data-dir=' + scratch, worker, JSON.stringify({ ...options, modelId, scratch, output })],
        { cwd: root, env, stdio: 'inherit', windowsHide: true })
      child.once('error', reject)
      child.once('exit', code => resolveCode(code ?? 1))
    })
    metadata.status = code === 0 ? 'passed' : 'failed'
    process.exitCode = code
    console.log(await readFile(join(output, 'summary.json'), 'utf8'))
  } catch (error) {
    metadata.failureStage = metadata.status
    metadata.status = 'failed'
    metadata.failureCode = typeof error.code === 'string' && /^[A-Z_0-9]{1,64}$/.test(error.code) ? error.code : 'RUN_FAILED'
    if (['NO_DEFAULT_ANALYSIS_MODEL', 'EXPLICIT_ANALYSIS_MODEL_UNAVAILABLE', 'PROFILE_READ_FAILED', 'PROFILE_ENCRYPTION_UNAVAILABLE'].includes(metadata.failureCode)) {
      throw new Error(error.message + ' 可用 --profile 指定 Whomi 资料目录。')
    }
    throw new Error('请检查运行目录中的 run.json 和已生成的各组诊断。错误码 ' + metadata.failureCode + '。')
  } finally {
    metadata.finishedAt = new Date().toISOString()
    await writeMetadata()
    await unlink(worker).catch(error => { if (error.code !== 'ENOENT') throw error })
    if (dirname(scratch) === await realpath(tmpdir()) && basename(scratch).startsWith('whomi-runtime-format-')) {
      await rm(scratch, { recursive: true, force: true, maxRetries: 3 })
    }
  }
}

main().catch(error => { console.error(error.message); process.exitCode = 1 })
