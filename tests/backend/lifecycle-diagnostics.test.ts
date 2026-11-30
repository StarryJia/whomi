import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import { BoundaryError } from '../../src/shared/desktop-validation'
import { createConversationRecorder, recordSetting } from '../../electron/main/lifecycle-diagnostics'
import { journalFixture } from './journal-fixture'

const cleanup: (() => Promise<void>)[] = []
afterEach(async () => { for (const close of cleanup.splice(0)) await close() })

async function recorder() {
  const root = await mkdtemp(join(tmpdir(), 'whomi-lifecycle-'))
  const fixture = journalFixture(root)
  cleanup.push(async () => { await fixture.journal.close(); await rm(root, { recursive: true, force: true }) })
  return fixture
}

test('a failed settings save preserves its error and records only its category and public code', async () => {
  const { operations, boot } = await recorder()
  const error = new BoundaryError('INVALID_ARGUMENT', '私人提示词示例')
  await expect(recordSetting(operations, 'savePrompt', async () => { throw error })).rejects.toBe(error)
  await recordSetting(operations, 'openErrorLogDirectory', async () => true)
  const { records, text } = await boot()
  expect(records.filter(row => row.event === 'op.start')).toHaveLength(1)
  expect(records).toContainEqual(expect.objectContaining({ event: 'op.settingsSave', data: { category: 'prompt' } }))
  expect(records).toContainEqual(expect.objectContaining({ event: 'op.end', data: expect.objectContaining({ outcome: 'failed', code: 'INVALID_ARGUMENT' }) }))
  expect(text).not.toContain('私人提示词示例')
})

test('reading can succeed while displaying the target fails, and a repeated completion is ignored', async () => {
  const { operations, boot } = await recorder()
  const tracker = createConversationRecorder(operations), id = randomUUID()
  tracker.receive({ kind: 'start', id, action: 'locate' })
  tracker.receive({ kind: 'step', id, stage: 'read', count: 4, text: '私人正文' })
  tracker.receive({ kind: 'step', id, stage: 'display', found: false })
  tracker.receive({ kind: 'end', id, outcome: 'failed' })
  tracker.receive({ kind: 'end', id, outcome: 'success' })
  const { records, text } = await boot()
  expect(records).toContainEqual(expect.objectContaining({ event: 'op.read', data: expect.objectContaining({ count: 4 }) }))
  expect(records).toContainEqual(expect.objectContaining({ event: 'op.display', data: expect.objectContaining({ found: false }) }))
  expect(records.filter(row => row.event === 'op.end')).toMatchObject([{ data: { outcome: 'failed' } }])
  expect(text).not.toContain('私人正文')
})
