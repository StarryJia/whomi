import { PiRuntime } from './runtime'
import type { AgentRequest, AgentResponse, InsightHostCall, InsightRequestContext } from './protocol'
import type { InsightReadResult } from '../../src/shared/insight-reader'
import { agentFailure, fromAgentFailure } from './failure-envelope'
import { childProcessLogger } from '../main/logging/child-emitter'
import { captureFailure } from '../../src/shared/log-emitter'

const parent = (process as unknown as { parentPort: { on(event: string, listener: (event: { data: AgentRequest }) => void): void; postMessage(message: AgentResponse): void } }).parentPort
const logger = childProcessLogger('agent', parent)
const secrets = new Map<number, Set<string>>()
process.on('uncaughtExceptionMonitor', (error, origin) => {
  const credentials = [...secrets.values()].flatMap(tokens => [...tokens])
  logger.log({ sub: 'process', event: 'process.uncaught_exception', lvl: 'FATAL',
    ...captureFailure(error, { origin: 'runtime', secrets: credentials }), data: { origin } }, credentials)
})
const runtime = new PiRuntime(process.argv[2])
const active = new Map<number, AbortController>()
type HostResult = InsightReadResult | InsightRequestContext
const pendingCalls = new Map<number, { id: number; resolve(result?: HostResult): void; reject(error: Error): void }>()
let nextCall = 0
function callHost(id: number, call: InsightHostCall) {
  const callId = ++nextCall
  return new Promise<HostResult | undefined>((resolve, reject) => {
    pendingCalls.set(callId, { id, resolve, reject })
    try { parent.postMessage({ event: 'insight', id, callId, call }) } catch (error) { pendingCalls.delete(callId); reject(error) }
  })
}
const cancelAll = () => { for (const controller of active.values()) controller.abort() }
parent.on('message', ({ data }) => {
  if (!data || typeof data !== 'object') return
  if (data.method === 'logAck') { logger.acknowledge(data.srcSeq); return }
  if (data.method === 'insightReply') {
    const pending = pendingCalls.get(data.callId)
    if (pending?.id !== data.id) return
    pendingCalls.delete(data.callId)
    if (data.error) pending.reject(fromAgentFailure(data.error))
    else pending.resolve(data.result)
    return
  }
  if (data.method === 'cancel') { active.get(data.id)?.abort(data.reason === 'timeout' ? new DOMException('Model request timed out', 'TimeoutError') : undefined); return }
  if (data.method === 'close') { cancelAll(); return }
  if (data.method !== 'run') return
  if (active.has(data.id)) return
  const controller = new AbortController()
  active.set(data.id, controller)
  const tokens = new Set<string>(data.payload.apiKey ? [data.payload.apiKey] : [])
  secrets.set(data.id, tokens)
  void runtime.run(data.payload, { signal: controller.signal, log: logger.log, onText: text => {
    if (!controller.signal.aborted) parent.postMessage({ event: 'text', id: data.id, text })
  }, insight: data.payload.insightSession ? {
    read: async (request, availableTokens, originatingRequestId) => {
      const result = await callHost(data.id, { type: 'read', request, availableTokens, originatingRequestId })
      if (!result || !('page' in result)) throw new Error('Missing insight read result')
      return result
    },
    record: async event => {
      const result = await callHost(data.id, { type: 'record', event })
      if (result && !('page' in result)) {
        if (result.access?.token) tokens.add(result.access.token)
        return result
      }
    },
  } : undefined }).then(result => {
    if (controller.signal.aborted) parent.postMessage({ id: data.id, error: { code: 'AI_STOPPED', action: '回答已停止。' } })
    else parent.postMessage({ id: data.id, result })
  }).catch((error: unknown) => {
    const failure = agentFailure(error, 'MODEL_REQUEST_FAILED', 'runtime', [...tokens])
    logger.log({ sub: 'process', event: 'process.request.failed', lvl: failure.code === 'AI_STOPPED' ? 'INFO' : 'ERROR',
      opId: data.payload.opId, taskId: data.payload.taskId, reqNo: data.payload.reqNo,
      failureId: failure.failureId, err: failure.err }, [...tokens])
    parent.postMessage({ id: data.id, error: failure })
  }).finally(() => { active.delete(data.id); secrets.delete(data.id) })
})
process.on('exit', cancelAll)
