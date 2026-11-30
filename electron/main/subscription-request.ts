import OpenAI from 'openai'
import { attachFailure, type LogSink } from '../../src/shared/log-emitter'
import type { AgentRunInput, AgentRunResult } from '../agent/protocol'
import { ProviderObservation, RunDiagnostics } from '../agent/request-diagnostics'

export function observeSubscription(input: AgentRunInput, token: string, signal: AbortSignal, fetcher: typeof fetch, log?: LogSink) {
  const diagnostics = new RunDiagnostics(input, log)
  diagnostics.addSecret(token)
  const reqNo = diagnostics.begin('inference')
  const observation = new ProviderObservation()
  const started = Date.now()
  return {
    fetch: (...args: Parameters<typeof fetch>) => observation.fetch(fetcher, ...args),
    stream: (event: unknown) => observation.stream(event),
    finish(result: AgentRunResult) {
      const evidence = diagnostics.end('inference', reqNo, observation, { stopReason: result.stopReason ?? 'stop' }, undefined, signal, result.usage)
      return { ...result, ...evidence }
    },
    failed(mapped: Error & { code?: string }, original?: unknown) {
      const code = mapped.code ?? 'MODEL_REQUEST_FAILED'
      const errorMessage = original instanceof OpenAI.APIError && !(original instanceof OpenAI.APIConnectionError) ? original.message : undefined
      const evidence = diagnostics.end('inference', reqNo, observation, { stopReason: signal.aborted ? 'aborted' : 'error', errorMessage },
        original, signal, { durationMs: Date.now() - started }, code)
      return evidence ? attachFailure(mapped, evidence) : mapped
    },
  }
}
