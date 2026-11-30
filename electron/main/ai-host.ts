import { attachFailure, captureFailure, type FailureEvidence } from '../../src/shared/log-emitter'
import { validateLogInput } from '../../src/shared/logging-contract'
import { randomUUID } from 'node:crypto'
import { agentFailure, fromAgentFailure } from '../agent/failure-envelope'
import { acceptChildLog, childLogEnvironment, recoverExitedChildLogs, type ChildHostLogging } from './logging/child-emitter'
import type { AgentResponse, InsightRuntimeCallbacks } from '../agent/protocol'
import { utilityProcess } from 'electron'
import { join } from 'node:path'
import { BoundaryError } from '../../src/shared/desktop-validation'
import type { RuntimeInput, RuntimeResult, RuntimeRunner } from './ai-service'

type PendingRequest = { reqNo: number; opId?: string; taskId?: string }
export type AgentHost = RuntimeRunner & { procInst: string; readonly plannedShutdown: boolean; readonly stackState: 'available' | 'unavailable'; inFlight(): PendingRequest[]; close(): Promise<void> }
export function startAgentHost(directory: string, logging?: ChildHostLogging): AgentHost {
  const unavailable = () => new BoundaryError('AGENT_UNAVAILABLE')
  const procInst = randomUUID()
  const child = utilityProcess.fork(join(__dirname, 'agent/entry.cjs'), [directory], { serviceName: 'Whomi Agent', env: { ...process.env, ...childLogEnvironment(logging, procInst) } })
  let sequence = 0, closed = false, plannedShutdown = false
  let fatal: FailureEvidence | undefined
  const pending = new Map<number, { request: PendingRequest; credentials: Set<string>; inFlight: Set<Promise<unknown>>; resolve(value: RuntimeResult): void; reject(error: Error): void; onText(text: string): void; insight?: InsightRuntimeCallbacks; release(): void }>()
  let lastRequests: PendingRequest[] = []
  const inFlight = () => pending.size ? [...pending.values()].map(entry => entry.request) : lastRequests
  const exited = new Promise<void>(resolve => child.once('exit', async exitCode => {
    lastRequests = inFlight()
    closed = true
    const recovery = !plannedShutdown && logging ? recoverExitedChildLogs(logging, 'agent', procInst) : undefined
    fatal ??= recovery?.fatal
    const evidence = fatal ?? captureFailure({ code: 'AGENT_UNAVAILABLE' }, { origin: 'runtime' })
    logging?.log({ sub: 'process', event: 'process.exit', lvl: plannedShutdown ? 'INFO' : 'ERROR', ...(!plannedShutdown && evidence),
      data: { role: 'agent', procInst, exitCode, plannedShutdown, stackState: fatal?.err.stack?.length ? 'available' : 'unavailable',
        reqNos: lastRequests.map(request => request.reqNo), opIds: lastRequests.flatMap(request => request.opId ? [request.opId] : []) } })
    for (const value of pending.values()) { value.release(); value.reject(attachFailure(unavailable(), evidence)) }
    pending.clear()
    if (recovery) await recovery.writes
    resolve()
  }))
  child.on('message', async (message: AgentResponse) => {
    if (!message || typeof message !== 'object') {
      logging?.log({ sub: 'ipc', event: 'ipc.rejected', lvl: 'WARN', data: { method: 'unknown', direction: 'agent.main', reason: 'invalidEnvelope' } })
      return
    }
    if ('event' in message && message.event === 'log') {
      const row = message.record
      if (logging && validateLogInput(row) && row.proc === 'agent' && row.procInst === procInst && row.bootId === logging.bootId &&
        row.lvl === 'FATAL' && row.err && row.failureId) fatal = { err: row.err, failureId: row.failureId }
      await acceptChildLog(logging, 'agent', procInst, row, ack => { if (!closed) child.postMessage(ack) })
      return
    }
    const current = pending.get(message?.id)
    if (!current) {
      if (!closed && 'event' in message && message.event === 'insight') child.postMessage({
        id: message.id, method: 'insightReply', callId: message.callId, error: { code: 'AI_STOPPED', action: '洞察已停止。' },
      })
      return
    }
    if ('event' in message) {
      if (message.event === 'text') { current.onText(message.text); return }
      const { id, callId, call } = message
      if (!call || (call.type !== 'read' && call.type !== 'record')) {
        logging?.log({ ...current.request, sub: 'ipc', event: 'ipc.rejected', lvl: 'WARN', data: { method: 'unknown', direction: 'agent.main', reason: 'invalidCallback' } })
        if (!closed) child.postMessage({ id, callId, method: 'insightReply', error: { code: 'INVALID_METHOD', action: '请重新打开应用。' } })
        return
      }
      try {
        if (!current.insight) throw new BoundaryError('INVALID_ARGUMENT')
        const work = call.type === 'read' ? current.insight.read(call.request, call.availableTokens, call.originatingRequestId) : current.insight.record(call.event)
        current.inFlight.add(work)
        const result = await work.finally(() => current.inFlight.delete(work))
        if (result && 'access' in result && result.access?.token) current.credentials.add(result.access.token)
        if (!closed) child.postMessage({ id, callId, method: 'insightReply', result })
      } catch (error) {
        const failure = agentFailure(error, call.type === 'read' ? 'INSIGHT_READ_FAILED' : 'INSIGHT_SAVE_FAILED',
          call.type === 'read' ? 'tool' : 'system', [...current.credentials])
        logging?.log({ ...current.request, sub: 'ipc', event: 'ipc.callback.failed', lvl: 'ERROR',
          failureId: failure.failureId, err: failure.err, data: { method: call.type, direction: 'agent.main' } })
        if (!closed) child.postMessage({ id, callId, method: 'insightReply', error: failure })
      }
      return
    }
    pending.delete(message.id); current.release()
    if ('error' in message) current.reject(fromAgentFailure(message.error))
    else if ('result' in message) current.resolve(message.result)
    else current.reject(new BoundaryError('INVALID_RESPONSE'))
  })
  return {
    procInst, inFlight,
    get plannedShutdown() { return plannedShutdown },
    get stackState() { return fatal?.err.stack?.length ? 'available' : 'unavailable' },
    run(input: RuntimeInput, options) {
      if (closed) return Promise.reject(fatal ? attachFailure(unavailable(), fatal) : unavailable())
      if (options.signal.aborted) return Promise.reject(new DOMException('已停止', 'AbortError'))
      return new Promise<RuntimeResult>((resolve, reject) => {
        const id = ++sequence
        let cancelTimer: ReturnType<typeof setTimeout> | undefined
        const inFlight = new Set<Promise<unknown>>()
        const cancel = () => {
          child.postMessage({ id, method: 'cancel', reason: options.signal.reason?.name === 'TimeoutError' ? 'timeout' : 'user' })
          cancelTimer = setTimeout(async () => {
            pending.delete(id)
            options.signal.removeEventListener('abort', cancel)
            // 已开始的断点写入必须先于同一任务的继续或删除结束。
            await Promise.allSettled(inFlight)
            reject(new DOMException('已停止', 'AbortError'))
          }, 10000)
          cancelTimer.unref()
        }
        pending.set(id, { credentials: new Set(input.apiKey ? [input.apiKey] : []), request: { reqNo: input.reqNo ?? id, opId: input.opId, taskId: input.taskId }, inFlight, resolve, reject, insight: options.insight, onText: text => { if (!options.signal.aborted) options.onText(text) }, release: () => { if (cancelTimer) clearTimeout(cancelTimer); options.signal.removeEventListener('abort', cancel) } })
        options.signal.addEventListener('abort', cancel, { once: true })
        try { child.postMessage({ id, method: 'run', payload: { ...input, reqNo: input.reqNo ?? id } }) } catch (error) {
          pending.delete(id); options.signal.removeEventListener('abort', cancel)
          const failure = agentFailure(error, 'AGENT_UNAVAILABLE', 'system')
          logging?.log({ sub: 'ipc', event: 'ipc.send.failed', lvl: 'ERROR', failureId: failure.failureId, err: failure.err,
            opId: input.opId, data: { direction: 'main.agent', method: 'run' } })
          reject(fromAgentFailure(failure))
        }
      })
    },
    async close() { if (!closed) { closed = true; plannedShutdown = true; child.kill() }; await exited },
  }
}
