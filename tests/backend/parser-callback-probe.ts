import { readFile } from 'node:fs/promises'
import fs from 'node:fs'
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { Duplex } from 'node:stream'
import { parseSynthetic } from './parser-helpers'

// Deliver real parsed records outside the transform stack to exercise deferred stream events.
let deferredData = false
if (process.argv[4] === 'deferred') {
  // stream-chain 4 returns a Node Duplex with its pipeline attached as streams.
  const emit = Duplex.prototype.emit
  Duplex.prototype.emit = function (event: string | symbol, ...args: unknown[]) {
    if (Object.hasOwn(this, 'streams') && (event === 'data' || event === 'end')) {
      if (event === 'data') deferredData = true
      setImmediate(() => emit.call(this, event, ...args))
      return true
    }
    return emit.call(this, event, ...args)
  }
}

async function main() {
  const [id, mutation] = process.argv.slice(2)
  const raw = JSON.parse(await readFile(resolve('tests/fixtures/import', id, 'positive.json'), 'utf8'))
  if (mutation === 'empty') raw.messages = [{}]
  if (mutation === 'roles') delete raw.messages[1].author.roles
  if (mutation === 'attachment') raw.messages[0].attachments = [null]
  if (mutation === 'sender') {
    raw.messages[0].isSend = 1
    raw.messages[0].senderUsername = 123
  }
  if (mutation === 'member') raw.members = [null]
  const controller = new AbortController()
  const interrupt = mutation === 'read-error' || mutation === 'cancel'
  let source: fs.ReadStream | undefined
  if (interrupt) {
    raw.messages[0][id === 'chatlab' ? 'content' : 'text'] = '合成数据'.repeat(24000)
    const openStream = fs.createReadStream
    fs.createReadStream = (path, options) => {
      fs.createReadStream = openStream
      const stream = openStream(path, options)
      stream.once('data', () => {
        source = stream
        if (mutation === 'cancel') controller.abort()
        else stream.destroy(Object.assign(new Error('PRIVATE_SENTINEL'), { code: 'EIO' }))
      })
      return stream
    }
  }
  const text = JSON.stringify(raw)
  const events = await parseSynthetic(id, text, { signal: controller.signal })
  if (interrupt) {
    assert.ok(source && source.bytesRead > 0 && source.bytesRead < Buffer.byteLength(text), 'expected a partial read')
    assert.ok(source.destroyed)
    assert.deepEqual(events.map(e => e.type === 'issue' ? e.value.code : e.type), [mutation === 'cancel' ? 'cancelled' : 'upstream-error'])
    assert.ok(!JSON.stringify(events).includes('PRIVATE_SENTINEL'))
  }
  if (process.argv[4] === 'deferred' && !deferredData) throw new Error('missing-deferred-record')
  if (!events.some(e => e.type === 'issue' && e.value.severity === 'blocking')) throw new Error('missing-blocking-diagnostic')
  if (events.some(e => e.type === 'end')) throw new Error('unexpected-success')
  const valid = JSON.parse(await readFile(resolve('tests/fixtures/import', id, 'positive.json'), 'utf8'))
  const next = await parseSynthetic(id, JSON.stringify(valid))
  if (!next.some(e => e.type === 'end') || next.some(e => e.type === 'issue' && e.value.severity === 'blocking')) throw new Error('subsequent-parse-failed')
  process.stdout.write('blocked-and-survived')
}

void main().catch(error => { console.error(error); process.exitCode = 1 })
