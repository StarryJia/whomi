import { ipcRejected } from '../../electron/main/logging/ipc-diagnostics'
import { attachFailure, captureFailure, type LogEvent } from '../../src/shared/log-emitter'
import { aiChannels, type AiEvent } from '../../src/shared/ai-contract'
import { expect, test } from 'vitest'
import { createAiRouter } from '../../electron/main/ai-router'
import type { AiMethods, AnalysisTask } from '../../src/shared/ai-contract'

test.each(['确认返回', '入队前读取列表', '入队后读取列表', '先开始运行', '窗口被释放'] as const)(
  '新任务的排队事件只向所属窗口投递一次（%s）', async ordering => {
    const model = { id: 'm', label: '示例', model: 'm', baseUrl: 'http://localhost:9900/v1', contextWindow: 8000, maxTokens: 1000, version: 1, enabled: true, hasCredential: false }
    const task: AnalysisTask = { id: '3', conversationId: '1', modelId: 'm', state: 'queued', analyzedMessages: 0, totalMessages: 1, skippedMessages: 0, usage: {}, valid: true, eventSequence: 0 }
    const event = { kind: 'analysis' as const, snapshot: task }
    const running = { kind: 'analysis' as const, snapshot: { ...task, state: 'running' as const, eventSequence: 1 } }
    let confirmed = false
    const router = createAiRouter({
      prepareAnalysis: async () => ({ token: 'prepared', conversationId: '1', title: '示例', selfName: '我', totalMessages: 1, analyzableMessages: 1, snapshotMaxId: '1', expiresAt: 2000, model }),
      listAnalyses: async () => [task],
      confirmAnalysis: async ({ token }) => {
        if (!confirmed) {
          confirmed = true
          if (ordering === '窗口被释放') router.release(1)
          if (ordering === '入队前读取列表') await router.invoke(1, 'listAnalyses', [])
          router.publish(event, token)
          if (ordering === '先开始运行') router.publish(running)
          if (ordering === '入队后读取列表') await router.invoke(1, 'listAnalyses', [])
        }
        return task
      },
    } as AiMethods)
    const ownerEvents: unknown[] = [], otherEvents: unknown[] = []
    router.subscribe(1, value => ownerEvents.push(value))
    router.subscribe(2, value => otherEvents.push(value))
    await router.invoke(1, 'prepareAnalysis', [{ conversationId: '1', modelId: 'm' }])
    const confirmation = [{ token: 'prepared', requestId: 'confirm-once' }]
    if (ordering === '窗口被释放') {
      await expect(router.invoke(1, 'confirmAnalysis', confirmation)).rejects.toHaveProperty('code', 'INVALID_OWNER')
      await expect(router.invoke(2, 'listAnalyses', [])).resolves.toEqual([task])
      expect(ownerEvents).toEqual([])
      expect(otherEvents).toEqual([])
      return
    }
    await router.invoke(1, 'confirmAnalysis', confirmation)
    await router.invoke(1, 'confirmAnalysis', confirmation)
    expect(ownerEvents).toEqual(ordering === '先开始运行' ? [event, running] : [event])
    expect(otherEvents).toEqual([])
  },
)

test('confirmation credentials and thread mutations stay in their originating window', async () => {
  const model = { id: 'm', label: '示例', model: 'm', baseUrl: 'http://localhost:9900/v1', contextWindow: 8000, maxTokens: 1000, version: 1, enabled: true, hasCredential: false }
  const task = { id: '1', conversationId: '1', modelId: 'm', state: 'queued', analyzedMessages: 0, totalMessages: 1, skippedMessages: 0, usage: {}, valid: true, eventSequence: 1 }
  let mutations = 0
  const router = createAiRouter({ prepareAnalysis: async () => ({ token: 'token-a', conversationId: '1', title: '示例', selfName: '我', totalMessages: 1, analyzableMessages: 1, snapshotMaxId: '1', expiresAt: 2000, model }), confirmAnalysis: async () => { mutations++; return task }, openThread: async () => ({ id: '1', conversationId: '1', title: '新对话', createdAtMs: 1, updatedAtMs: 1, turns: [] }), sendTurn: async () => { mutations++; return undefined } } as any)
  await router.invoke(1, 'prepareAnalysis', [{ conversationId: '1', modelId: 'm' }])
  await expect(router.invoke(2, 'confirmAnalysis', [{ token: 'token-a', requestId: 'same' }])).rejects.toThrow()
  await router.invoke(1, 'confirmAnalysis', [{ token: 'token-a', requestId: 'same' }])
  expect(mutations).toBe(1)
  await router.invoke(1, 'openThread', ['1'])
  await expect(router.invoke(2, 'sendTurn', [{ threadId: '1', requestId: 'x', prompt: '问题', referenceIds: [], modelId: 'm' }])).rejects.toThrow()
  const received: unknown[] = []
  router.subscribe(2, event => received.push(event))
  router.publish({ kind: 'analysis', snapshot: task } as any)
  expect(received).toEqual([])
})

test('洞察改名和原文引用只从持有对应报告的窗口调用', async () => {
  const task = { id: '1', conversationId: '1', modelId: 'm', state: 'completed', analyzedMessages: 1, totalMessages: 1, skippedMessages: 0, usage: {}, valid: true, eventSequence: 1 }
  const router = createAiRouter({
    getAnalysis: async () => task,
    renameAnalysis: async (input: { title: string }) => ({ ...task, title: input.title }),
    readInsightCitation: async () => ({ status: 'unavailable' }),
    exportReport: async () => ({ status: 'cancelled' }),
  } as any)
  await router.invoke(1, 'getAnalysis', ['1'])
  for (const [method, input] of [
    ['renameAnalysis', { taskId: '1', title: '那次合作' }],
    ['readInsightCitation', { taskId: '1', citationId: 'c1' }],
  ] as const) {
    await expect(router.invoke(2, method, [input])).rejects.toHaveProperty('code', 'INVALID_OWNER')
  }
  await expect(router.invoke(2, 'exportReport', ['1'])).rejects.toHaveProperty('code', 'INVALID_OWNER')
  await expect(router.invoke(1, 'exportReport', ['1'])).resolves.toEqual({ status: 'cancelled' })
  await expect(router.invoke(1, 'renameAnalysis', [{ taskId: '1', title: '那次合作' }])).resolves.toMatchObject({ title: '那次合作' })
  await expect(router.invoke(1, 'readInsightCitation', [{ taskId: '1', citationId: 'c1' }])).resolves.toEqual({ status: 'unavailable' })
})

test('准备快照只能由原窗口释放，释放后不影响其他窗口的准备', async () => {
  const model = { id: 'm', label: '示例', model: 'm', baseUrl: 'http://localhost:9900/v1', contextWindow: 8000, maxTokens: 1000, version: 1, enabled: true, hasCredential: false }
  const pending = new Set<string>()
  let next = 0
  const router = createAiRouter({
    prepareAnalysis: async () => {
      const token = `token-${++next}`
      pending.add(token)
      return { token, conversationId: '1', title: '示例', selfName: '我', totalMessages: 1, analyzableMessages: 1, snapshotMaxId: '1', expiresAt: 2000, model }
    },
    discardAnalysisPreparation: async (token: string) => { pending.delete(token) },
  } as any)
  await router.invoke(1, 'prepareAnalysis', [{ conversationId: '1', modelId: 'm' }])
  await router.invoke(2, 'prepareAnalysis', [{ conversationId: '1', modelId: 'm' }])
  await expect(router.invoke(2, 'discardAnalysisPreparation', ['token-1'])).rejects.toHaveProperty('code', 'INVALID_OWNER')
  await expect(router.invoke(1, 'discardAnalysisPreparation', ['token-1'])).resolves.toBeUndefined()
  expect([...pending]).toEqual(['token-2'])
})

test('records validation, ownership and service rejections at their source without logging payloads', async () => {
  const logs: LogEvent[] = []
  const log = (event: LogEvent) => { logs.push(event) }
  const cause = new Error('storage busy')
  const root = captureFailure(cause, { origin: 'system' })
  const router = createAiRouter({
    getReport: async () => { throw attachFailure(cause, root) },
    listAnalyses: async () => ({ payload: 'private result' }),
  } as unknown as AiMethods, log)
  router.publish({ kind: 'private event' } as unknown as AiEvent)
  await expect(router.invoke(1, 'private method', [])).rejects.toHaveProperty('code', 'INVALID_METHOD')
  await expect(router.invoke(1, 'sendTurn', ['private payload'])).rejects.toHaveProperty('code', 'INVALID_ARGUMENT')
  await expect(router.invoke(2, 'stopTurn', ['10'])).rejects.toHaveProperty('code', 'INVALID_OWNER')
  const rejected = await router.invoke(1, 'listAnalyses', []).catch(error => error)
  ipcRejected(log, aiChannels.call, 'invoke', 'renderer.main', 'INVALID_RESPONSE', rejected)
  await expect(router.invoke(1, 'getReport', ['1'])).rejects.toBe(cause)
  expect(logs.map(event => [event.data?.method, event.data?.reason])).toEqual([
    ['publish', 'invalidEvent'], ['unknown', 'invalidArgs'], ['sendTurn', 'invalidArgs'], ['stopTurn', 'invalidOwner'],
    ['listAnalyses', 'invalidResult'], ['getReport', 'serviceFailed'],
  ])
  expect(logs[0]).toMatchObject({ event: 'ipc.rejected', data: { channel: aiChannels.event, direction: 'main.renderer' } })
  expect(logs[4]).toMatchObject({ event: 'ipc.rejected', data: { channel: aiChannels.call, direction: 'main.renderer' } })
  expect(logs[5]).toMatchObject({ event: 'ipc.call.failed', lvl: 'ERROR', failureId: root.failureId, err: { detail: 'storage busy' } })
  expect(JSON.stringify(logs)).not.toContain('private')
})
