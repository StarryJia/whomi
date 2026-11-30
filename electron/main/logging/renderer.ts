import { validateLogInput } from '../../../src/shared/logging-contract'
import { isRendererErrorEvent, rendererErrorChannel } from '../../../src/shared/renderer-logging'
import type { createLogJournal } from './journal'

const fields = new Set(['proc', 'bootId', 'procInst', 'pid', 'monoMs', 'srcSeq', 'sub', 'lvl', 'event', 'ts', 'err', 'failureId', 'opId'])
type Drops = { droppedCount: number; firstDroppedAt: string; lastDroppedAt: string }

export function createRendererLogReceiver(journal: Pick<ReturnType<typeof createLogJournal>, 'bootId' | 'ingestChildRecord' | 'log' | 'onFlush'>,
  instance: string, now = Date.now) {
  let resetAt = 0, validCount = 0
  const rejections = new Set<string>()
  let pending: Drops | undefined, timer: NodeJS.Timeout | undefined, unsubscribe: (() => void) | undefined

  function reject(reason: string) {
    if (rejections.has(reason)) return
    rejections.add(reason)
    void journal.log({ sub: 'ipc', event: 'ipc.rejected', lvl: 'WARN',
      data: { channel: rendererErrorChannel, method: 'report', direction: 'renderer.main', reason } })
  }
  function flushDropped() {
    if (!pending) return
    void journal.log({ sub: 'journal', event: 'journal.renderer_dropped', lvl: 'WARN', data: pending })
    pending = undefined
    clearTimeout(timer)
    timer = undefined
    unsubscribe?.()
    unsubscribe = undefined
  }

  return (trusted: boolean, input: unknown) => {
    const time = now()
    if (time >= resetAt || time < resetAt - 60_000) {
      flushDropped()
      resetAt = time + 60_000
      validCount = 0
      rejections.clear()
    }
    if (!trusted) return reject('untrustedCaller')
    if (!validateLogInput(input, 16 * 1024) || input.proc !== 'renderer' || input.bootId !== journal.bootId
      || !input.procInst.startsWith(instance + '_') || input.sub !== 'ui' || input.lvl !== 'ERROR' || !isRendererErrorEvent(input.event)
      || !input.err || !input.failureId || !Object.keys(input).every(key => fields.has(key))) return reject('invalidRecord')
    if (++validCount <= 20) {
      void journal.ingestChildRecord(input)
      return
    }
    const at = new Date(time).toISOString()
    if (pending) {
      pending.droppedCount++
      if (at < pending.firstDroppedAt) pending.firstDroppedAt = at
      if (at > pending.lastDroppedAt) pending.lastDroppedAt = at
      return
    }
    pending = { droppedCount: 1, firstDroppedAt: at, lastDroppedAt: at }
    // Publish the first gap immediately. Later summaries cover disjoint drops.
    if (validCount === 21) {
      reject('rateLimit')
      flushDropped()
    } else {
      unsubscribe = journal.onFlush(flushDropped)
      timer = setTimeout(flushDropped, resetAt - time).unref()
    }
  }
}
