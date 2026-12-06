import { BoundaryError, isPublicFailure, UNKNOWN_ERROR_MESSAGE } from './boundary-error'
import { observedFailure } from './failure-evidence'
import { insightScopeTooLargeMessage } from './conversation-insights'
import { validateDiagnosticError, type DiagnosticError } from './logging-contract'
import { sanitizeText } from './log-sanitization'

export { UNKNOWN_ERROR_MESSAGE }

export type FailurePresentationInput = {
  providerDetail?: string
  httpStatus?: number
  businessDetail?: string
  secrets?: readonly string[]
}

export type FailureContext = FailurePresentationInput & {
  // Set the source at the response or validation boundary, where the origin is known.
  source?: 'provider' | 'business' | 'internal'
}

const genericDetails = new Set([
  '[redacted]', 'error', 'unknown error', 'operation_failed', 'operation failed',
  '请检查输入后重试。', '操作失败，请重试。', UNKNOWN_ERROR_MESSAGE,
])
// These legacy boundary codes can survive even when the underlying failure reason was lost.
const indeterminateBoundaryCodes = new Set([
  'OPERATION_FAILED', 'MODEL_REQUEST_FAILED', 'SERVICE_UNAVAILABLE',
  'DATA_PROCESS_GONE', 'RENDERER_PROCESS_GONE', 'AGENT_UNAVAILABLE', 'INSIGHT_SUMMARY_FAILED',
  'ACCOUNT_REQUEST', 'ACCOUNT_INCOMPLETE', 'CHATGPT_REQUEST', 'CHATGPT_INCOMPLETE',
  'UPSTREAM_ABORTED', 'INSIGHT_SAVE_FAILED', 'INSIGHT_READ_FAILED', 'INSIGHT_TOOL_REASONING_CONFLICT',
  'INSIGHT_REASONING_UNSUPPORTED', 'INSIGHT_REQUEST_INCOMPATIBLE', 'INSIGHT_AUTH_FAILED', 'INSIGHT_PROVIDER_OVERLOADED',
  'INSIGHT_SERVICE_UNAVAILABLE', 'INSIGHT_QUOTA_EXCEEDED', 'INSIGHT_RATE_LIMITED', 'INSIGHT_REQUEST_LIMITED',
])
const maxPresentationLength = 4096

function explanation(value: unknown, secrets?: readonly string[]): string | undefined {
  if (typeof value !== 'string') return
  const sanitized = sanitizeText(value, secrets)
  const content = sanitized.trim()
  if (!content || genericDetails.has(content.toLowerCase())) return
  return sanitized
}

function boundPresentation(sanitized: string): string {
  if (sanitized.length <= maxPresentationLength) return sanitized
  const marker = `…[已截断，原文共 ${sanitized.length} 字符]`
  let end = maxPresentationLength - marker.length
  const last = sanitized.charCodeAt(end - 1)
  if (last >= 0xd800 && last <= 0xdbff) end--
  return sanitized.slice(0, end) + marker
}

function failedStatus(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 400 && value <= 599
}

export function presentFailure(input: FailurePresentationInput): string {
  const detail = explanation(input.providerDetail, input.secrets)
  if (detail !== undefined) return boundPresentation(detail)
  if (failedStatus(input.httpStatus)) return `模型服务返回 HTTP ${input.httpStatus}`
  return boundPresentation(explanation(input.businessDetail, input.secrets) ?? UNKNOWN_ERROR_MESSAGE)
}

function field(value: unknown, key: string): unknown {
  if (value === null || typeof value !== 'object') return
  // Errors cross process boundaries as plain data. Avoid invoking arbitrary getters inside a failure handler.
  return Object.getOwnPropertyDescriptor(value, key)?.value
}

export const olderDatabaseAction = '当前版本不支持旧版资料库。请选择新的空目录重新开始，原目录数据不会被删除。'

// Journal records carry control codes instead of localized UI actions.
const businessRules: Record<string, string> = {
  DB_VERSION_UNSUPPORTED: '请升级应用后打开资料库。',
  AI_STOPPED: '回答已停止。',
  MODEL_OUTPUT_LIMIT: '已达到模型输出上限，请更换输出容量更大的模型后继续洞察。',
  MODEL_CONTEXT_LIMIT: '洞察请求超出模型容量，请缩小分析范围或选择更大上下文的模型。',
  INSIGHT_BUDGET_EXHAUSTED: '已达到洞察预算。请缩短日期范围后重新生成。',
  INSIGHT_NO_PROGRESS: '洞察未取得进展，请缩小范围或更换支持工具调用的模型。',
  ANALYSIS_INCOMPLETE: '还有原文未提交分析，请继续洞察。',
  CONTEXT_TOO_LARGE: '当前内容超出最大输入长度，请减少内容或选择更大上下文的模型。',
  INSIGHT_SCOPE_TOO_LARGE: insightScopeTooLargeMessage,
  MODEL_TIMEOUT: '模型请求超时，请稍后继续。',
  INSIGHT_CONNECTION_FAILED: '未连到模型服务，请检查网络后重试。',
  MODEL_CHANGED: '模型配置已更新，请重新选择接续模型。',
  PROMPT_CHANGED: '洞察指令已更新，请从会话重新开始洞察。',
  IDENTITY_CHANGED: '本人身份已更新，请确认本人后重新开始洞察。',
  PROCESSING_CHANGED: '消息处理设置已更新，请从会话重新开始洞察。',
  SELF_REQUIRED: '请先确认当前会话中的本人身份。',
  EMPTY_CONVERSATION: '请先导入聊天记录。',
  STORAGE_RESTART_REQUIRED: '请重启应用后继续。',
  STORAGE_BUSY: '请等待目录迁移完成。',
  STORAGE_UNAVAILABLE: '无法打开保存目录，请恢复目录访问权限后重新打开应用。',
  STORAGE_OPEN_FAILED: '无法打开保存目录，请检查目录后重试。',
  STORAGE_MIGRATION_FAILED: '迁移未完成，请检查目标目录权限和可用空间后重试。',
  STORAGE_CLEANUP_FAILED: '无法清理迁移文件，请检查目录写入权限。',
  STORAGE_RESTORE_FAILED: '无法恢复保存目录，请重新打开应用。',
  IMPORT_LOG_WRITE_FAILED: '无法保存错误日志，请检查日志目录的写入权限。',
}

function knownRule(code: unknown) {
  if (typeof code === 'string' && Object.hasOwn(businessRules, code)) return businessRules[code]
}

function diagnosticOf(error: unknown): DiagnosticError | undefined {
  const nested = field(error, 'err')
  if (validateDiagnosticError(nested)) return nested
  if (validateDiagnosticError(error)) return error
}

export function failureFromUnknown(error: unknown, context: FailureContext = {}): FailurePresentationInput {
  const evidence: FailurePresentationInput = {}
  const boundary = error instanceof BoundaryError || isPublicFailure(error)
  const observed = observedFailure(error)
  const diagnostic = observed?.err ?? diagnosticOf(error)
  const status = context.httpStatus ?? (context.source === 'provider' ? field(error, 'httpStatus') ?? field(error, 'status') : undefined)
  if (failedStatus(status)) evidence.httpStatus = status
  const providerDetail = explanation(context.providerDetail, context.secrets)
  const businessDetail = explanation(context.businessDetail, context.secrets)
  if (providerDetail !== undefined) evidence.providerDetail = providerDetail
  if (businessDetail !== undefined) evidence.businessDetail = businessDetail
  if (boundary && error.source === 'provider') evidence.providerDetail ??= explanation(error.action, context.secrets)
  if (boundary && failedStatus(error.httpStatus)) evidence.httpStatus ??= error.httpStatus
  evidence.providerDetail ??= explanation(observed?.providerDetail, context.secrets)
  let cause = diagnostic
  for (let depth = 0; cause && depth <= 2; cause = cause.cause, depth++) {
    if (cause.origin === 'provider' && cause.name !== 'SyntaxError' && cause.detailState !== 'absent') {
      evidence.providerDetail ??= explanation(cause.detail, context.secrets)
    }
    if (failedStatus(cause.httpStatus)) evidence.httpStatus ??= cause.httpStatus
  }
  if (context.source === 'provider' && !evidence.providerDetail && (!diagnostic?.origin || diagnostic.origin === 'provider')) {
    // An SDK wrapper may include a serialized request in its outer message.
    const hasEnvelope = error !== null && typeof error === 'object' && Object.hasOwn(error, 'error')
    const body = hasEnvelope ? field(error, 'error') : error
    const message = field(body, 'detail') ?? field(body, 'message')
    // A propagated Whomi boundary error uses its action as Error.message.
    const boundaryAction = !hasEnvelope && typeof field(body, 'code') === 'string' && message === field(body, 'action')
    if (!boundaryAction && !(body instanceof SyntaxError) && field(body, 'name') !== 'SyntaxError') {
      const detail = explanation(message, context.secrets)
      if (detail !== undefined) evidence.providerDetail = detail
    }
  } else if (!evidence.businessDetail && (context.source === 'business' || (!context.source && boundary))) {
    const code = field(error, 'code')
    if (typeof code === 'string' && code && !indeterminateBoundaryCodes.has(code) && (diagnostic?.origin !== 'provider' || knownRule(code))) {
      const detail = explanation(field(error, 'action'), context.secrets)
      if (detail !== undefined) evidence.businessDetail = detail
    }
  }
  if (diagnostic?.decisionCode === 'DB_VERSION_UNSUPPORTED' && (diagnostic.databaseVersionDirection === 'older'
    || (diagnostic.databaseVersionDirection === undefined && /^Database schema version \d+ is older than baseline version \d+$/.test(diagnostic.detail ?? '')))) {
    evidence.businessDetail ??= olderDatabaseAction
  }
  evidence.businessDetail ??= knownRule(diagnostic?.decisionCode)
    ?? (diagnostic?.origin === 'whomi' ? knownRule(diagnostic.code) : undefined)
    ?? (boundary ? knownRule(error.code) : undefined)
  return evidence
}

export function presentDiagnosticFailure(error: unknown, context: FailureContext = {}): string {
  return presentFailure(failureFromUnknown(error, context))
}

// Older tasks stored a stage and recovery instruction in the same column as the reason.
const oldStage = /^(?:准备洞察|阅读聊天|回查原文|压缩阅读摘要|生成报告|保存报告|洞察)失败。/
const oldUnknownReasons = new Set([
  '模型请求失败，原因未知。请查看本次操作记录，核对服务状态后重试。',
  '阅读摘要未保存，原因未知。请查看本次操作记录后重试。',
  '模型服务限制了请求，具体原因未确认。请检查服务商的额度和请求频率限制后重试，或更换服务商。',
  '请打开本次操作日志查看详情。', '回答失败，请重试。', '回答中断，请重试。', '操作失败，请重试。', '请检查输入后重试。',
])

export function presentStoredFailure(value: string): string {
  if (oldUnknownReasons.has(value.replace(oldStage, ''))) return UNKNOWN_ERROR_MESSAGE
  return presentFailure({ businessDetail: value })
}
