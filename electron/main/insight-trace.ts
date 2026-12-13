import { open, rename, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { BoundaryError, localId } from '../../src/shared/desktop-validation'
import { ensureLogDirectory } from './logging/paths'
import { captureFailure, type LogSink } from '../../src/shared/log-emitter'

export type InsightTrace = {
  taskId: string
  pipeline: 'pi-insight-v1'
  timezone: string
  totalMessages: number
}

export const insightTraceDirectory = (directory: string) => join(directory, 'ai-runtime', 'insight-traces')
export const pendingTracePrefix = '.deleting-insight-trace-'
export const temporaryTracePrefix = '.writing-insight-trace-'
export function insightTracePaths(directory: string, id: string) {
  if (!localId(id)) throw new BoundaryError('INVALID_ID')
  const root = insightTraceDirectory(directory)
  return { original: join(root, `task-${id}.json`), pending: join(root, `${pendingTracePrefix}${id}.json`),
    temporary: join(root, `${temporaryTracePrefix}${id}.json`) }
}

export function createInsightTraceWriter(directory: string, log?: LogSink) {
  return async (trace: InsightTrace): Promise<void> => {
    let operation = 'write'
    try {
      const { original, temporary } = insightTracePaths(directory, trace.taskId)
      ensureLogDirectory(join(directory, 'ai-runtime'))
      ensureLogDirectory(dirname(original))
      const file = await open(temporary, 'wx', 0o600)
      try {
        try {
          const contents = { schemaVersion: 2, taskId: trace.taskId, pipeline: trace.pipeline, timezone: trace.timezone,
            totalMessages: trace.totalMessages, updatedAtMs: Date.now() }
          await file.writeFile(JSON.stringify(contents, null, 2) + '\n')
        } finally { await file.close() }
        operation = 'rename'
        await rename(temporary, original)
      } catch (error) {
        await rm(temporary, { force: true }).catch(() => {})
        throw error
      }
    } catch (error) {
      const evidence = captureFailure(error, { origin: 'system', decisionCode: 'INSIGHT_TRACE_WRITE_FAILED', secrets: [directory] })
      try { await log?.({ sub: 'storage', event: 'persist.failed', lvl: 'WARN', ...evidence,
        data: { operation, target: 'privateTrace' } }) } catch {}
    }
  }
}

export type InsightTraceWriter = ReturnType<typeof createInsightTraceWriter>
