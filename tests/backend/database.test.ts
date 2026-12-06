import Database from 'better-sqlite3'
import { expect, test } from 'vitest'
import { openStore } from '../../electron/data/db/open'
import { schemaVersion } from '../../electron/data/db/schema'
import { temporaryStore } from './helpers'
import type { LogEvent } from '../../src/shared/log-emitter'
test('creates the v19 baseline and reopens it with independent committed reads', () => {
  const temp = temporaryStore(); const store = openStore(temp.path)
  try {
    expect(store.writer.pragma('user_version', {simple:true})).toBe(BigInt(schemaVersion))
    store.writer.exec("BEGIN; INSERT INTO conversations(title,kind,created_at_ms) VALUES ('A','direct',0)")
    expect(store.reader.prepare('SELECT count(*) AS n FROM conversations').get()).toEqual({n:0n})
    store.writer.exec('COMMIT')
    expect(store.reader.prepare('SELECT count(*) AS n FROM conversations').get()).toEqual({n:1n})
    expect(store.writer.pragma('foreign_key_check')).toEqual([])
    expect(store.writer.pragma('integrity_check', {simple:true})).toBe('ok')
    expect(() => store.reader.exec("DELETE FROM conversations")).toThrow()
    store.close(); const reopened = openStore(temp.path)
    expect(reopened.writer.pragma('user_version',{simple:true})).toBe(BigInt(schemaVersion)); reopened.close()
  } finally { store.close(); temp.cleanup() }
})
test.each([
  { version: 18, detail: 'Database schema version 18 is older than baseline version 19', action: /请选择新的空目录重新开始，原目录数据不会被删除/ },
  { version: 20, detail: 'Database schema version 20 is newer than supported version 19', action: /升级应用/ },
])('rejects v$version without changing its journal mode, records or schema', ({ version, detail, action }) => {
  const temp = temporaryStore()
  try {
    const db = new Database(temp.path)
    db.pragma('user_version = ' + version)
    db.exec("CREATE TABLE marker(value TEXT); INSERT INTO marker VALUES ('kept')")
    expect(db.pragma('journal_mode', { simple: true })).toBe('delete')
    db.close()
    const events: LogEvent[] = []
    expect(() => openStore(temp.path, undefined, event => events.push(event))).toThrow(action)
    expect(events.find(event => event.event === 'db.migration.failed')).toMatchObject({
      err: { detail, decisionCode: 'DB_VERSION_UNSUPPORTED' }, data: { fromVersion: version, toVersion: 19 },
    })
    const check = new Database(temp.path, { readonly: true })
    try {
      expect(check.pragma('journal_mode', { simple: true })).toBe('delete')
      expect(check.pragma('user_version', { simple: true })).toBe(version)
      expect(check.prepare('SELECT value FROM marker').get()).toEqual({ value: 'kept' })
      expect(check.prepare('SELECT name FROM sqlite_master').all()).toEqual([{ name: 'marker' }])
    } finally { check.close() }
  } finally { temp.cleanup() }
})

test('records a failed foreign key check and rolls back the baseline', () => {
  const temp = temporaryStore()
  try {
    const db = new Database(temp.path)
    db.exec('PRAGMA foreign_keys=OFF; CREATE TABLE parent(id INTEGER PRIMARY KEY); CREATE TABLE child(id INTEGER REFERENCES parent); INSERT INTO child VALUES (1)')
    db.close()
    const events: LogEvent[] = []
    const detail = 'Database migration failed foreign key check'
    expect(() => openStore(temp.path, undefined, event => events.push(event))).toThrow(detail)
    expect(events.find(event => event.event === 'db.migration.failed')).toMatchObject({
      lvl: 'ERROR', err: { detail, decisionCode: 'MIGRATION_FAILED' }, data: { fromVersion: 0, toVersion: schemaVersion },
    })
    const check = new Database(temp.path, { readonly: true })
    try {
      expect(check.pragma('user_version', { simple: true })).toBe(0)
      expect(check.prepare("SELECT name FROM sqlite_master WHERE name='conversations'").get()).toBeUndefined()
    } finally { check.close() }
  } finally { temp.cleanup() }
})

test('keeps identifiers exact and never reuses deleted message ids', () => {
  const temp = temporaryStore(); const s = openStore(temp.path)
  try {
    s.writer.exec("INSERT INTO conversations(id,title,kind,created_at_ms) VALUES (9007199254740993,'A','direct',0)")
    expect(s.writer.prepare('SELECT id FROM conversations').get()).toEqual({id:9007199254740993n})
    const insert = s.writer.prepare("INSERT INTO messages(conversation_id,sender_kind,sender_name,kind,text,ordinal) VALUES (?,'unknown','','text',' 好',0)")
    const id = insert.run(9007199254740993n).lastInsertRowid
    s.writer.prepare('DELETE FROM messages WHERE id=?').run(id)
    expect(insert.run(9007199254740993n).lastInsertRowid > id).toBe(true)
  } finally { s.close(); temp.cleanup() }
})

test('creates current message kinds, reading indexes and membership visibility on first open', () => {
  const temp = temporaryStore(), store = openStore(temp.path)
  try {
    store.writer.exec("INSERT INTO conversations(title,kind,created_at_ms) VALUES ('合成示例','direct',0)")
    for (const kind of ['contact', 'call', 'poke']) {
      store.writer.prepare("INSERT INTO messages(conversation_id,sender_kind,sender_name,kind,text,ordinal) VALUES (1,'unknown','',?,'',0)").run(kind)
    }
    expect(store.reader.prepare('SELECT kind FROM messages ORDER BY id').all()).toEqual([{ kind: 'contact' }, { kind: 'call' }, { kind: 'poke' }])
    expect(store.reader.prepare('SELECT * FROM visible_memberships').all()).toEqual([])
    expect(store.reader.prepare('SELECT * FROM legacy_insight_source_classification').all()).toEqual([])
    expect(store.writer.pragma('index_list(messages)')).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'messages_read_order' }), expect.objectContaining({ name: 'messages_member' }),
    ]))
  } finally { store.close(); temp.cleanup() }
})

test('sorts known times before unknown times and keeps unknown source order', () => {
  const temp=temporaryStore(); const s=openStore(temp.path)
  try {
    s.writer.exec("INSERT INTO conversations(id,title,kind,created_at_ms) VALUES (1,'A','direct',0); INSERT INTO messages(conversation_id,sender_kind,sender_name,kind,text,ordinal,sent_at_ms) VALUES (1,'system','','system','unknown first',0,NULL),(1,'system','','system','zero',1,0),(1,'unknown','','text','negative',2,-1),(1,'unknown','','text','unknown second',3,NULL)")
    expect(s.reader.prepare('SELECT text FROM messages ORDER BY conversation_id,time_bucket,sort_time,id').all()).toEqual([{text:'negative'},{text:'zero'},{text:'unknown first'},{text:'unknown second'}])
    expect(s.reader.prepare("SELECT name FROM sqlite_master WHERE name='runtime_probe'").get()).toBeUndefined()
  } finally { s.close(); temp.cleanup() }
})
test('enforces scoped identities, member ownership, keys and reply targets', () => {
  const temp = temporaryStore(); const s = openStore(temp.path); const db=s.writer
  try {
    db.exec("INSERT INTO conversations(id,title,kind,created_at_ms) VALUES (1,'A','group',0),(2,'B','group',0); INSERT INTO source_conversations(id,conversation_id,platform,owner_key,conversation_key,namespace) VALUES (1,1,'p','o','a','n'),(2,2,'p','o','b','n'); INSERT INTO memberships(id,conversation_id,source_conversation_id,source_key,display_name) VALUES (1,1,1,'alice','Alice'),(2,2,2,'alice','Alice'); INSERT INTO messages(id,conversation_id,member_id,sender_kind,sender_name,kind,text,ordinal) VALUES (1,1,1,'member','Alice','text','old',0),(2,2,2,'member','Alice','text','other',0); INSERT INTO message_keys(conversation_id,id_namespace,original_id,message_id) VALUES (1,'n','same',1),(2,'n','same',2)")
    expect(() => db.exec("INSERT INTO message_keys VALUES (1,'n','same',1)")).toThrow()
    expect(() => db.exec("INSERT INTO message_keys VALUES (1,'n','wrong',2)")).toThrow()
    expect(() => db.exec("UPDATE messages SET member_id=2 WHERE id=1")).toThrow()
    expect(() => db.exec("INSERT INTO message_replies(message_id,conversation_id,target_message_id) VALUES (1,1,2)")).toThrow()
    db.exec("INSERT INTO message_keys VALUES (1,'n','actual',1)")
    expect(() => db.exec("INSERT INTO message_replies(message_id,conversation_id,target_message_id,original_id,id_namespace,state) VALUES (1,1,1,'invented','n','resolved')")).toThrow()
    db.exec("INSERT INTO message_replies(message_id,conversation_id,target_message_id,original_id,id_namespace,state) VALUES (1,1,1,'actual','n','resolved')")
    expect(() => db.exec("INSERT INTO memberships(conversation_id,source_conversation_id,source_key,display_name) VALUES (1,2,'bad','Bad')")).toThrow()
    db.exec("INSERT INTO self_confirmations(conversation_id,member_id,status,source) VALUES (1,1,'confirmed','user')")
    expect(db.prepare('SELECT text,sender_name FROM messages WHERE id=1').get()).toEqual({text:'old',sender_name:'Alice'})
    expect(db.pragma('foreign_key_check')).toEqual([])
  } finally { s.close(); temp.cleanup() }
})
test('rolls back a failed migration and preserves the original database', () => {
  const temp=temporaryStore(); const db=new Database(temp.path)
  db.exec("CREATE TABLE messages(marker TEXT); INSERT INTO messages VALUES ('kept')"); db.close()
  try {
    expect(() => openStore(temp.path)).toThrow()
    const check=new Database(temp.path)
    expect(check.pragma('user_version',{simple:true})).toBe(0)
    expect(check.prepare('SELECT marker FROM messages').get()).toEqual({marker:'kept'})
    expect(check.prepare("SELECT name FROM sqlite_master WHERE name='conversations'").get()).toBeUndefined()
    check.close()
  } finally { temp.cleanup() }
})
test('keeps unknown source identities separate and allows only one confirmed self', () => {
  const temp=temporaryStore(); const s=openStore(temp.path); const db=s.writer
  try {
    db.exec("INSERT INTO conversations(id,title,kind,created_at_ms) VALUES (1,'A','group',0); INSERT INTO source_conversations(id,conversation_id,platform,owner_key,conversation_key,namespace) VALUES (1,1,'p',NULL,NULL,'n'),(2,1,'p',NULL,NULL,'n'); INSERT INTO memberships(id,conversation_id,source_conversation_id,source_key,display_name) VALUES (1,1,1,'a','Same'),(2,1,1,'b','Same'); INSERT INTO self_confirmations(conversation_id,member_id,status,source) VALUES (1,1,'confirmed','user'),(1,2,'candidate','parser')")
    expect(() => db.exec("INSERT INTO self_confirmations(conversation_id,member_id,status,source) VALUES (1,2,'confirmed','user')")).toThrow()
    expect(() => db.exec("INSERT INTO memberships(conversation_id,source_conversation_id,source_key,display_name) VALUES (1,1,'a','Duplicate')")).toThrow()
    expect(() => db.exec("INSERT INTO accounts(platform,stable_account_key) VALUES ('p','a'),('p','a')")).toThrow()
    expect(db.prepare('SELECT count(*) AS n FROM source_conversations').get()).toEqual({n:2n})
    db.exec("UPDATE self_confirmations SET status='revoked' WHERE status='confirmed'")
    expect(() => db.exec("INSERT INTO self_confirmations(conversation_id,member_id,status,source) VALUES (1,2,'confirmed','parser')")).toThrow()
  } finally { s.close(); temp.cleanup() }
})
