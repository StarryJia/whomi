import { writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { expect, test } from 'vitest'
import { openStore } from '../../electron/data/db/open'
import { createDataService } from '../../electron/data/service'
import { validateResult } from '../../src/shared/desktop-validation'
import { temporaryStore } from './helpers'
import type { ImportSnapshot } from '../../src/shared/import-contract'

test('failed scan reports only aggregate sizes without retaining source names', async () => {
  const temp = temporaryStore(), appDataDirectory = dirname(temp.path)
  const store = openStore(temp.path)
  try {
    const snapshots: ImportSnapshot[] = []
    const service = createDataService({ store, appDataDirectory, changed: snapshot => snapshots.push(snapshot) })
    const sources = ['private-a.txt', 'private-b.txt'].map(name => ({ rootPath: join(appDataDirectory, name) }))
    for (const { rootPath } of sources) await writeFile(rootPath, 'example')
    const jobId = await service.prepareImport(sources)
    const failed = snapshots.at(-1)!
    expect(failed).toMatchObject({ status: 'failed', failurePhase: 'scan',
      discovery: { fileCount: 2, totalBytes: 14, entries: [], unrecognized: [] } })
    validateResult('getImport', failed)
    expect(JSON.stringify(failed)).not.toContain('private-')
    expect((await service.getImport(jobId)).discovery).toBeNull()
    expect(store.reader.prepare('SELECT metadata FROM import_jobs').pluck().get()).not.toContain('private-')
  } finally { store.close(); temp.cleanup() }
})

async function chatLab(directory: string, key: string) {
  const rootPath = join(directory, `file-${key}.json`)
  const sender = `account-${key}`, accountName = `member-${key}`
  await writeFile(rootPath, JSON.stringify({
    chatlab: { version: '0.0.2' },
    meta: { name: `title-${key}`, platform: 'discord', type: 'group', groupId: `room-${key}`, ownerId: sender },
    members: [{ platformId: sender, accountName }],
    messages: [{ sender, accountName, timestamp: 1700000000, type: 0, content: `body-${key}` }],
  }))
  return { rootPath }
}

test.each(['cancel', 'exclude', 'delete one', 'delete last', 'failure'])('import privacy after %s and restart', async action => {
  const temp = temporaryStore(), appDataDirectory = dirname(temp.path)
  let store = openStore(temp.path)
  const service = createDataService({ store, appDataDirectory,
    runner: action === 'failure' ? { freeBytes: async () => 0n } : undefined })
  try {
    const keep = action === 'exclude' || action === 'delete one'
    const sources = [await chatLab(appDataDirectory, 'discard')]
    if (keep) sources.push(await chatLab(appDataDirectory, 'keep'))
    const jobId = await service.prepareImport(sources)
    const scan = await service.getImport(jobId)
    await service.startImport({ kind: 'stage', jobId, entryIds: scan.discovery!.entries.map(entry => entry.entryId) })
    await service.idle()
    const staged = await service.getImport(jobId)
    const discard = staged.candidates.find(candidate => candidate.title === 'title-discard')!
    expect(discard.members[0].displayName).toBe('member-discard')
    const metadata = () => store.reader.prepare('SELECT metadata FROM import_jobs WHERE id=?').pluck().get(BigInt(jobId)) as string
    expect.soft(metadata()).not.toContain('discard')
    if (action === 'cancel') await service.cancelImport(jobId)
    else {
      const candidateIds = staged.candidates.filter(c => action !== 'exclude' || c !== discard).map(c => c.candidateId)
      await service.startImport({ kind: 'commit', plan: { jobId, decisions: [], candidateIds } })
      await service.idle()
      const saved = await service.getImport(jobId)
      expect(saved.status).toBe(action === 'failure' ? 'failed' : 'completed')
      if (action.startsWith('delete')) {
        const target = saved.results.find(row => row.candidateId === discard.candidateId)!.conversationId!
        if (action === 'delete one') {
          store.writer.exec("CREATE TRIGGER cleanup_fault BEFORE DELETE ON accounts BEGIN SELECT RAISE(ABORT, 'cleanup error'); END")
          await expect(service.deleteConversation(target)).rejects.toThrow('cleanup error')
          expect(await service.getImport(jobId)).toEqual(saved)
          expect(store.reader.prepare('SELECT count(*) FROM memberships').pluck().get()).toBe(2n)
          store.writer.exec('DROP TRIGGER cleanup_fault')
        }
        await service.deleteConversation(target)
      }
    }
    async function verify(api: typeof service) {
      expect.soft(metadata()).not.toContain('discard')
      expect.soft(store.reader.prepare('SELECT stable_account_key FROM accounts').pluck().all()).toEqual(keep ? ['account-keep'] : [])
      expect(store.reader.prepare('SELECT text FROM messages').pluck().all()).toEqual(keep ? ['body-keep'] : [])
      if (action === 'delete last') {
        await expect(api.getImport(jobId)).rejects.toMatchObject({ code: 'IMPORT_RESULT_REMOVED' })
        return
      }
      const result = await api.getImport(jobId)
      validateResult('getImport', result)
      expect.soft(JSON.stringify(result)).not.toContain('discard')
      expect.soft(result).toMatchObject({ discovery: null, candidates: [] })
      if (keep) expect.soft(result).toMatchObject({ status: 'completed', inserted: 1,
        results: [{ conversationTitle: 'title-keep', status: 'saved' }] })
      if (action === 'failure') expect(result).toMatchObject({ failurePhase: 'save', issues: [{ code: 'DISK_SPACE' }] })
    }
    await verify(service)
    store.close()
    store = openStore(temp.path)
    await verify(createDataService({ store, appDataDirectory }))
  } finally { store.close(); temp.cleanup() }
})

test('startup removes legacy previews and unreferenced accounts but preserves diagnostic counters and shared identities', async () => {
  const temp = temporaryStore()
  let store = openStore(temp.path)
  try {
    store.writer.exec(`
      INSERT INTO conversations(id,title,kind,created_at_ms) VALUES(1,'Remove','group',0),(2,'Keep','group',0);
      INSERT INTO source_conversations(id,conversation_id,platform,owner_key,namespace)
        VALUES(1,1,'p',NULL,'test'),(2,2,'p','owner','test');
      INSERT INTO accounts(id,platform,stable_account_key) VALUES (1,'p','orphan'),(2,'p','shared'),(3,'p','owner'),(4,'p','manual');
      INSERT INTO account_aliases(platform,alias_key,account_id,source) VALUES('p','alternate',4,'user');
      INSERT INTO memberships(id,conversation_id,source_conversation_id,source_key,display_name,account_id)
        VALUES (1,1,1,'one','One',2),(2,2,2,'two','Two',2);
      INSERT INTO self_confirmations(conversation_id,member_id,status,source) VALUES(2,2,'confirmed','user');
    `)
    const counts = { seen: 1, validRecords: 1, invalidRecords: 0 }
    const insert = store.writer.prepare('INSERT INTO import_jobs(status,phase,created_at_ms,metadata) VALUES(?,?,0,?)')
    for (const phase of ['completed', 'partially_completed', 'failed', 'cancelled', 'awaiting_commit']) {
      const status = phase === 'partially_completed' ? 'completed' : phase === 'awaiting_commit' ? 'running' : phase
      insert.run(status, phase, JSON.stringify({ counts, discovery: { entries: [{ displayName: 'old.json' }] },
        candidates: [{ title: 'old' }], rolledBack: true }))
    }
    for (let i = 0; i < 2; i++) {
      store.close()
      store = openStore(temp.path)
      expect(store.reader.prepare('SELECT id FROM accounts ORDER BY id').pluck().all()).toEqual([2n, 3n, 4n])
      const api = createDataService({ store, appDataDirectory: dirname(temp.path) })
      await api.ready
      if (i === 0) await api.deleteConversation('1')
      for (const row of store.reader.prepare('SELECT metadata FROM import_jobs').pluck().all() as string[]) {
        expect.soft(row).not.toContain('old')
        expect(JSON.parse(row)).toMatchObject({ counts, rolledBack: true })
      }
      expect(await api.getImport('5')).toMatchObject({ status: 'failed', issues: [{ code: 'INTERRUPTED' }] })
      expect.soft(store.reader.prepare('SELECT id FROM accounts ORDER BY id').pluck().all()).toEqual([2n, 3n, 4n])
      expect(store.reader.prepare('SELECT member_id FROM self_confirmations').pluck().all()).toEqual([2n])
      expect(store.reader.prepare('SELECT alias_key FROM account_aliases').pluck().all()).toEqual(['alternate'])
      expect(store.reader.pragma('foreign_key_check')).toEqual([])
    }
  } finally { store.close(); temp.cleanup() }
})
