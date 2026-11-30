import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

export async function jsonlRecords(path) {
  const contents = new TextDecoder('utf-8', { fatal: true }).decode(await readFile(path))
  assert.ok(contents.endsWith('\n'), 'Expected a complete JSONL record')
  return contents.slice(0, -1).split('\n').map(line => {
    assert.ok(Buffer.byteLength(line + '\n') <= 16 * 1024, 'Oversized journal record')
    const row = JSON.parse(line)
    assert.equal(row.v, 1)
    assert.equal(typeof row.event, 'string')
    return row
  })
}

export const activeJournal = logs => jsonlRecords(join(logs, 'whomi.jsonl'))

export async function operationSlice(path, id, outcome) {
  const [manifest, ...rows] = await jsonlRecords(path)
  assert.equal(manifest.event, 'export.manifest')
  assert.equal(manifest.scope, 'operation')
  assert.equal(manifest.opId, id)
  assert.equal(manifest.outcome, outcome)
  assert.equal(manifest.complete, true)
  assert.deepEqual(manifest.missing, [])
  assert.ok(rows.some(row => row.event === 'op.start' && row.opId === id))
  assert.ok(rows.some(row => row.event === 'op.end' && row.opId === id && row.data?.outcome === outcome))
  return rows
}
