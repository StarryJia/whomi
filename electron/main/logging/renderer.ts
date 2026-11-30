import { validateLogInput } from '../../../src/shared/logging-contract'
import { isRendererErrorEvent, rendererErrorChannel } from '../../../src/shared/renderer-logging'
import type { createLogJournal } from './journal'

export function createRendererLogReceiver(journal: Pick<ReturnType<typeof createLogJournal>, 'bootId' | 'ingestChildRecord' | 'log'>,
  instance: string, now = Date.now) {
  let resetAt = 0, count = 0
  return (trusted: boolean, input: unknown) => {
    const time = now()
    if (time >= resetAt) { resetAt = time + 60_000; count = 0 }
    if (++count > 20) {
      if (count === 21) void journal.log({ sub: 'ipc', event: 'ipc.rejected', lvl: 'WARN',
        data: { channel: rendererErrorChannel, method: 'report', direction: 'renderer.main', reason: 'rateLimit' } })
      return
    }
    if (trusted && validateLogInput(input) && input.proc === 'renderer' && input.bootId === journal.bootId
      && input.procInst.startsWith(instance + '_') && input.sub === 'ui' && input.lvl === 'ERROR' && isRendererErrorEvent(input.event)
      && input.err && input.failureId && Object.keys(input).every(key => ['proc', 'bootId', 'procInst', 'pid', 'monoMs', 'srcSeq',
        'sub', 'lvl', 'event', 'ts', 'err', 'failureId'].includes(key)) && Buffer.byteLength(JSON.stringify(input)) <= 16 * 1024) {
      void journal.ingestChildRecord(input)
    } else void journal.log({ sub: 'ipc', event: 'ipc.rejected', lvl: 'WARN',
      data: { channel: rendererErrorChannel, method: 'report', direction: 'renderer.main', reason: trusted ? 'invalidRecord' : 'untrustedCaller' } })
  }
}
