import { openStore } from './db/open'
import { UnsupportedDatabaseVersion } from './db/migrate'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { validateRuntimeTestDirectory } from '../runtime-test-directory'
import { createDataService } from './service'
import { createCommitter } from './import/merge'
import { createDataDispatcher, dataRequestFailure } from './dispatch'
import { createAiRepository } from './ai/repository'
import { createSettingsRepository } from './settings/repository'
import { BoundaryError, validateSnapshot } from '../../src/shared/desktop-validation'
import { childProcessLogger, type ChildLogAck } from '../main/logging/child-emitter'
import { isLogId } from '../../src/shared/logging-contract'
import { captureFailure } from '../../src/shared/log-emitter'

type Request = { id: number; method: string; payload: unknown; opId?: string }
const parent = (process as unknown as { parentPort: { on(event: string, callback: (event: { data: Request | ChildLogAck }) => void): void; postMessage(value: unknown): void } }).parentPort
const logger = childProcessLogger('data', parent)
process.on('uncaughtExceptionMonitor', (error, origin) =>
  logger.fatal(error, origin, error instanceof UnsupportedDatabaseVersion ? error.versions : undefined))
const probeEnabled = process.argv.includes('--runtime-probe')
const directory = probeEnabled ? validateRuntimeTestDirectory(process.argv[2]) : process.argv[2]
mkdirSync(directory, { recursive: true })
const store = openStore(join(directory, 'whomi.db'), (fromVersion, toVersion) => {
  parent.postMessage({ event: 'databaseUpgrade', value: { fromVersion, toVersion } })
}, logger.log)
const { writer: database, reader } = store
const service = createDataService({store,appDataDirectory:directory,log:logger.log,changed(snapshot) {
  validateSnapshot(snapshot)
  parent.postMessage({ event: 'import', value: snapshot })
}})
const aiRepository = createAiRepository(store, service.write)
const settingsRepository = createSettingsRepository(store, service.write)
const ready = service.ready.then(async () => { await aiRepository.recover(); await settingsRepository.initialize() })
void ready.catch(error => logger.log({ sub: 'db', event: 'db.recovery.failed', lvl: 'ERROR', ...captureFailure(error, { origin: 'system' }) }))
const dispatch = createDataDispatcher(store, service, aiRepository, settingsRepository)
const version = database.prepare('SELECT sqlite_version() AS version').get() as { version: string }
// 辅助探针来自测试临时目录，正式安装资源不包含探针。
const probe = probeEnabled
  ? createRequire(join(directory, 'runtime.cjs'))(join(directory, 'probe.cjs'))(database, reader, {store,service,createDataService,createCommitter,directory}) as (method: string) => unknown
  : undefined
parent.on('message', async ({ data }) => {
  if (data?.method === 'logAck' && 'srcSeq' in data) { logger.acknowledge(data.srcSeq); return }
  if (!data || typeof data !== 'object' || !('id' in data) || !Number.isSafeInteger(data.id) || data.id < 1) {
    logger.log({ sub: 'ipc', event: 'ipc.rejected', lvl: 'WARN', data: { channel: 'data', direction: 'main.data', reason: 'invalidEnvelope' } })
    return
  }
  try {
    if (typeof data.method !== 'string' || (data.opId !== undefined && !isLogId(data.opId))) throw new BoundaryError('INVALID_ARGUMENT')
    await ready
    let result: unknown
    if (data.method === 'health') result = { runtime: process.versions.node, sqliteVersion: version.version, writable: !database.readonly }
    else if (probe && data.method.startsWith('probe.')) result = await probe(data.method)
    else result = await dispatch(data.method, data.payload)
    parent.postMessage({ id: data.id, result })
  } catch(error) {
    const failure = dataRequestFailure(error, data.method, data.payload, data.id, isLogId(data.opId) ? data.opId : undefined, logger.log)
    parent.postMessage({ id: data.id, error: failure })
  }
})
process.on('exit', () => store.close())
