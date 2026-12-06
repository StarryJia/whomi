import type { LogSink } from '../../src/shared/log-emitter'
import { ipcRejected } from './logging/ipc-diagnostics'
import { aiChannels, type AiEvent, type AiMethods, type AiThread, type AiTurn, type AnalysisPreparation, type AnalysisTask } from '../../src/shared/ai-contract'
import { BoundaryError } from '../../src/shared/desktop-validation'
import { validateAiCall, validateAiEvent, validateAiResult } from '../../src/shared/ai-validation'

export function createAiRouter(service: AiMethods, log?: LogSink) {
  const owners = new Map<string, number>()
  const listeners = new Map<number, Set<(event: AiEvent) => void>>()
  function claim(kind: string, id: string, owner: number) {
    const key = `${kind}:${id}`, existing = owners.get(key)
    if (existing !== undefined && existing !== owner) throw new BoundaryError('INVALID_OWNER', '请在原窗口中操作。')
    owners.set(key, owner)
  }
  function requireOwner(kind: string, id: string, owner: number) {
    if (owners.get(`${kind}:${id}`) !== owner) throw new BoundaryError('INVALID_OWNER', '请重新打开对应会话。')
  }
  return {
    async invoke(owner: number, method: unknown, args: unknown) {
      let name = 'unknown', reason = 'invalidArgs', direction = 'renderer.main'
      try {
        validateAiCall(method, args)
        name = method
        reason = 'invalidOwner'
        const input = args as unknown[]
        if (method === 'confirmAnalysis') requireOwner('token', (input[0] as { token: string }).token, owner)
        if (method === 'discardAnalysisPreparation') requireOwner('token', input[0] as string, owner)
        if (method === 'arrangeThread') claim('thread', (input[1] as { id: string }).id, owner)
        if (method === 'deleteThread') claim('thread', input[1] as string, owner)
        if (method === 'sendTurn') requireOwner('thread', (input[0] as { threadId: string }).threadId, owner)
        if (method === 'retryTurn' || method === 'stopTurn') requireOwner('turn', input[0] as string, owner)
        if (method === 'continueAnalysis' || method === 'stopAnalysis') requireOwner('analysis', input[0] as string, owner)
        if (method === 'deleteAnalysis' || method === 'exportReport') requireOwner('analysis', input[0] as string, owner)
        if (method === 'arrangeAnalysis') requireOwner('analysis', (input[0] as { id: string }).id, owner)
        if (method === 'renameAnalysis' || method === 'readInsightCitation') requireOwner('analysis', (input[0] as { taskId: string }).taskId, owner)
        if (method === 'getAnalysis' || method === 'getReport') claim('analysis', input[0] as string, owner)
        if (method === 'getThread') claim('thread', input[0] as string, owner)
        const invoke = service[method] as (...args: unknown[]) => Promise<unknown>
        reason = 'serviceFailed'
        const value = await invoke(...input)
        direction = 'main.renderer'
        reason = 'invalidResult'
        validateAiResult(method, value)
        reason = 'invalidOwner'
        if (method === 'confirmAnalysis') requireOwner('token', (input[0] as { token: string }).token, owner)
        if (method === 'prepareAnalysis') claim('token', (value as AnalysisPreparation).token, owner)
        if (method === 'confirmAnalysis' || method === 'getAnalysis' || method === 'continueAnalysis' || method === 'stopAnalysis') claim('analysis', (value as AnalysisTask).id, owner)
        if (method === 'listAnalyses') for (const task of value as AnalysisTask[]) claim('analysis', task.id, owner)
        if (method === 'openThread' || method === 'getThread' || method === 'createThread') { const thread = value as AiThread; claim('thread', thread.id, owner); for (const turn of thread.turns) claim('turn', turn.id, owner) }
        if (method === 'sendTurn' || method === 'retryTurn' || method === 'stopTurn') claim('turn', (value as AiTurn).id, owner)
        return value
      } catch (error) {
        if (reason === 'invalidArgs' && error instanceof BoundaryError && error.code === 'INVALID_ARGUMENT') name = String(method)
        ipcRejected(log, aiChannels.call, name, direction, reason, error)
        throw error
      }
    },
    publish(event: AiEvent, confirmationToken?: string) {
      try { validateAiEvent(event) } catch (error) {
        ipcRejected(log, aiChannels.event, 'publish', 'main.renderer', 'invalidEvent', error)
        return
      }
      const taskKey = `${event.kind === 'turn' ? 'turn' : 'analysis'}:${event.kind === 'analysis-deleted' ? event.taskId : event.snapshot.id}`
      let owner = owners.get(taskKey)
      // 新任务的入队事件可能先于确认返回，此时准备凭据仍标识发起窗口。
      if (owner === undefined && confirmationToken && event.kind === 'analysis' && event.snapshot.state === 'queued') {
        owner = owners.get(`token:${confirmationToken}`)
        if (owner !== undefined) owners.set(taskKey, owner)
      }
      if (owner !== undefined) for (const listener of listeners.get(owner) ?? []) { try { listener(event) } catch (error) {
        ipcRejected(log, aiChannels.event, 'publish', 'main.renderer', 'deliveryFailed', error)
      } }
    },
    subscribe(owner: number, listener: (event: AiEvent) => void) { const group = listeners.get(owner) ?? new Set(); group.add(listener); listeners.set(owner, group); return () => { group.delete(listener) } },
    release(owner: number) { listeners.delete(owner); for (const [key, value] of owners) if (value === owner) owners.delete(key) },
  }
}
