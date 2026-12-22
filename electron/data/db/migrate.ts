import type { Store } from './open'
import { schema, schemaVersion } from './schema'
import { aiSchema } from '../ai/schema'
import { backfillInsightReportSummaries } from '../ai/insight-report'
import { clearLegacyImportData } from '../import/privacy'
import { olderDatabaseAction } from '../../../src/shared/failure-presentation'
import { BoundaryError } from '../../../src/shared/boundary-error'
import { attachFailure, captureFailure, type LogSink } from '../../../src/shared/log-emitter'

export class UnsupportedDatabaseVersion extends BoundaryError {
  constructor(readonly versions: { fromVersion: number; toVersion: number }) {
    super('DB_VERSION_UNSUPPORTED', versions.fromVersion < versions.toVersion
      ? olderDatabaseAction : '请升级应用后打开资料库。')
    const evidence = captureFailure(this)
    const detail = versions.fromVersion < versions.toVersion
      ? `Database schema version ${versions.fromVersion} is older than baseline version ${versions.toVersion}`
      : `Database schema version ${versions.fromVersion} is newer than supported version ${versions.toVersion}`
    attachFailure(this, { ...evidence, err: { ...evidence.err, detail,
      databaseVersionDirection: versions.fromVersion < versions.toVersion ? 'older' : 'newer' } })
  }
}

export function migrateStore(store: Pick<Store, 'writer'>, log?: LogSink): void {
  const db = store.writer
  const version = db.pragma('user_version', { simple: true }) as bigint
  if (version === BigInt(schemaVersion)) {
    db.transaction(() => clearLegacyImportData(db)).immediate()
    backfillInsightReportSummaries(db)
    return
  }
  const data = { fromVersion: Number(version), toVersion: schemaVersion }
  log?.({ sub: 'db', event: 'db.migration.start', data })
  try {
    if (version !== 0n) throw new UnsupportedDatabaseVersion(data)
    db.transaction(() => {
      db.exec(schema)
      db.exec(aiSchema)
      const violations = (db.pragma('foreign_key_check') as unknown[]).length
      log?.({ sub: 'db', event: 'db.foreign_key_check', lvl: violations ? 'ERROR' : 'INFO', data: { violations } })
      if (violations) throw new Error('Database migration failed foreign key check')
      db.pragma(`user_version = ${schemaVersion}`)
    }).immediate()
  } catch (error) {
    const evidence = captureFailure(error, { origin: 'system', decisionCode: error instanceof BoundaryError ? error.code : 'MIGRATION_FAILED' })
    log?.({ sub: 'db', event: 'db.migration.failed', lvl: 'ERROR', ...evidence, data })
    throw error
  }
  log?.({ sub: 'db', event: 'db.migration.end', data })
}
