import { readFile } from 'node:fs/promises'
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
  const events = await parseSynthetic(id, JSON.stringify(raw))
  if (process.argv[4] === 'deferred' && !deferredData) throw new Error('missing-deferred-record')
  if (!events.some(e => e.type === 'issue' && e.value.severity === 'blocking')) throw new Error('missing-blocking-diagnostic')
  if (events.some(e => e.type === 'end')) throw new Error('unexpected-success')
  const valid = JSON.parse(await readFile(resolve('tests/fixtures/import', id, 'positive.json'), 'utf8'))
  const next = await parseSynthetic(id, JSON.stringify(valid))
  if (!next.some(e => e.type === 'end') || next.some(e => e.type === 'issue' && e.value.severity === 'blocking')) throw new Error('subsequent-parse-failed')
  process.stdout.write('blocked-and-survived')
}

void main().catch(() => { process.stderr.write('probe-failed'); process.exitCode = 1 })
