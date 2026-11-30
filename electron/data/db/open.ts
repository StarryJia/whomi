import Database from 'better-sqlite3'
import { migrateStore } from './migrate'
import { schemaVersion } from './schema'
import type { LogSink } from '../../../src/shared/log-emitter'
export type Store = { writer: Database.Database; reader: Database.Database; close(): void }
export function openStore(path: string, onUpgrade?: (fromVersion: number, toVersion: number) => void, log?: LogSink): Store {
  const writer = new Database(path)
  let reader: Database.Database | undefined
  try {
    writer.defaultSafeIntegers(true)
    const currentVersion = Number(writer.pragma('user_version', { simple: true }))
    const { version } = writer.prepare('SELECT sqlite_version() AS version').get() as {version:string}
    const [major,minor,patch] = version.split('.').map(Number)
    if (major*1000000+minor*1000+patch < 3051003) throw new Error('请升级数据库运行环境。')
    // Opening a database from a newer schema must leave its journal mode intact.
    if (currentVersion <= schemaVersion) {
      writer.pragma('journal_mode = WAL'); writer.pragma('foreign_keys = ON'); writer.pragma('synchronous = FULL'); writer.pragma('busy_timeout = 5000')
    }
    if (currentVersion < schemaVersion) onUpgrade?.(currentVersion, schemaVersion)
    migrateStore({writer}, log)
    reader = new Database(path, {readonly:true, fileMustExist:true})
    reader.defaultSafeIntegers(true); reader.pragma('foreign_keys = ON'); reader.pragma('busy_timeout = 5000')
    log?.({ sub: 'db', event: 'db.ready', data: { schemaVersion: Number(reader.pragma('user_version', { simple: true })), sqliteVersion: version } })
    return { writer, reader, close() { if (reader?.open) reader.close(); if (writer.open) writer.close() } }
  } catch (error) { if (reader?.open) reader.close(); if (writer.open) writer.close(); throw error }
}
