import { presentDiagnosticFailure } from '../../src/shared/failure-presentation'
import { BoundaryError } from '../../src/shared/desktop-validation'
import { attachFailure, captureFailure, validateFailureEvidence } from '../../src/shared/log-emitter'
import { sanitizeErrorCode } from '../../src/shared/log-sanitization'
import type { DiagnosticError } from '../../src/shared/logging-contract'
import type { AiUsage } from '../../src/shared/ai-contract'
import type { AgentFailure } from './protocol'

export function agentFailure(error: unknown, fallbackCode: string, origin: DiagnosticError['origin'],
  secrets: readonly string[] = []): AgentFailure {
  const source = error as { action?: unknown; code?: unknown; usage?: AiUsage; retryable?: boolean; name?: string } | null
  const aborted = source?.name === 'AbortError'
  const code = aborted ? 'AI_STOPPED' : sanitizeErrorCode(source?.code, secrets) ?? fallbackCode
  const evidence = captureFailure(error, { origin, secrets })
  evidence.err.decisionCode ??= aborted || typeof source?.action === 'string' ? code : fallbackCode
  return { ...evidence, code, action: presentDiagnosticFailure(error, { secrets, ...(aborted && { businessDetail: '回答已停止。' }) }),
    usage: source?.usage, retryable: source?.retryable }
}

export function fromAgentFailure(failure: AgentFailure) {
  const error = Object.assign(new BoundaryError(failure.code, failure.action), { usage: failure.usage, retryable: failure.retryable })
  return validateFailureEvidence(failure) ? attachFailure(error, failure) : error
}
