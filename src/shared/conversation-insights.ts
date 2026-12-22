import type { AnalysisTask } from './ai-contract'
import { localId } from './local-id'
import type { SourceWindow } from './desktop-api'

export type InsightDimensions = { EI: 'E' | 'I' | null; SN: 'S' | 'N' | null; TF: 'T' | 'F' | null; JP: 'J' | 'P' | null }
export const dimensionKeys = ['EI', 'SN', 'TF', 'JP'] as const

export const MAX_INSIGHT_MESSAGES = 50_000
export const MAX_INSIGHT_SOURCE_REFS = 2_000
export const MAX_INSIGHT_CITATIONS = 200
export const MAX_INSIGHT_MESSAGES_PER_CITATION = 50
export const INSIGHT_REPORT_FORMAT = 'conversation-insights-markdown-v1'
export const INSIGHT_PROMPT_VERSION = 'conversation-insights-markdown-v1'
export const insightScopeTooLargeMessage = '单次洞察最多支持 50,000 条消息，请缩小日期范围后分段分析。'

export function requiresInsightRestart(error: unknown) {
  return !!error && typeof error === 'object' && 'code' in error &&
    (error.code === 'INVALID_INSIGHT_CHECKPOINT' || error.code === 'PROCESSING_CHANGED')
}

export type InsightScope =
  | { kind: 'all' }
  | { kind: 'dates'; startDate: string; endDate: string; timezone: string }

export type InsightScopeInput = { conversationId: string; scope?: InsightScope }
export type InsightScopePreview = {
  scope: InsightScope
  timezone: string
  totalMessages: number
  analyzableMessages: number
  sourceStartTimeMs: number | null
  sourceEndTimeMs: number | null
}

export type InsightSourceRef = { messageId: string; revision: string }
export type InsightCitation = { id: string; conversationId: string; sources: InsightSourceRef[] }
export type InsightJudgmentConfidence = 'clear' | 'mild' | 'insufficient'
export type InsightAxis = keyof InsightDimensions
export type InsightDimensionJudgment<Axis extends InsightAxis = InsightAxis> = {
  dimension: Axis
  direction: InsightDimensions[Axis]
  confidence: InsightJudgmentConfidence
  sources: InsightSourceRef[]
}
export type InsightReportSummary = {
  format: typeof INSIGHT_REPORT_FORMAT
  dimensions: { [Axis in InsightAxis]: InsightDimensionJudgment<Axis> }
}
export type InsightReport = InsightReportSummary & {
  markdown: string
  riskNotice?: string
  citations: InsightCitation[]
}
export type InsightExportResult = { status: 'saved' } | { status: 'cancelled' }

export type InsightSourceMessage = {
  id: string
  revision: string
  senderName: string
  memberId?: string | null
  isSelf: boolean
  text: string
  sentAtMs: number | null
  replyToMessageId: string | null
}

export type InsightSnapshot = {
  taskId: string
  sourceTextBytes?: number
  scope: InsightScope
  timezone: string
  sourceStartTimeMs: number | null
  sourceEndTimeMs: number | null
  sources: InsightSourceRef[]
  createdAtMs: number
}

export type InsightCitationInput = { taskId: string; citationId: string; messageId?: string }
export type InsightCitationWindow =
  | (Extract<SourceWindow, { status: 'available' }> & { highlightIds: string[] })
  | { status: 'expired' }
  | { status: 'unavailable' }

export const defaultInsightTitle = '会话洞察'

function dateString(value: unknown): value is string {
  if (typeof value !== 'string' || !/^(?!0000)[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(value)) return false
  const midnight = new Date(value + 'T00:00:00Z')
  return Number.isFinite(midnight.getTime()) && midnight.toISOString().slice(0, 10) === value
}

export function isInsightTimezone(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 100 || !/^[A-Za-z][A-Za-z0-9_+/-]*$/.test(value)) return false
  try {
    new Intl.DateTimeFormat('en-CA', { timeZone: value })
    return true
  } catch {
    return false
  }
}

export function isInsightScope(value: unknown): value is InsightScope {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const fields = Object.keys(value)
  const scope = value as Record<string, unknown>
  if (scope.kind === 'all') return fields.length === 1 && fields[0] === 'kind'
  return scope.kind === 'dates' && fields.length === 4 &&
    fields.every(field => ['kind', 'startDate', 'endDate', 'timezone'].includes(field)) &&
    dateString(scope.startDate) && dateString(scope.endDate) && scope.startDate <= scope.endDate && isInsightTimezone(scope.timezone)
}

export function insightTitle(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const title = value.trim()
  return title && title.length <= 160 && [...title].length <= 80 ? title : null
}

function hasOnlyFields(value: unknown, fields: readonly string[]): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).every(key => fields.includes(key))
}

function validSources(value: unknown, max: number): value is InsightSourceRef[] {
  if (!Array.isArray(value) || value.length > max) return false
  const seen = new Set<string>()
  for (const source of value) {
    if (!hasOnlyFields(source, ['messageId', 'revision']) || typeof source.messageId !== 'string' ||
      !localId(source.messageId) || typeof source.revision !== 'string' || !/^[0-9a-f]{64}$/.test(source.revision) ||
      seen.has(source.messageId)) return false
    seen.add(source.messageId)
  }
  return true
}

export function isInsightCitationId(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 128 && /^c[1-9][0-9]*$/.test(value)
}

export function isInsightCitation(value: unknown): value is InsightCitation {
  return hasOnlyFields(value, ['id', 'conversationId', 'sources']) && isInsightCitationId(value.id) &&
    localId(value.conversationId) && validSources(value.sources, MAX_INSIGHT_MESSAGES_PER_CITATION) && value.sources.length > 0
}

function validDimensions(value: unknown): value is InsightReportSummary['dimensions'] {
  if (!hasOnlyFields(value, dimensionKeys)) return false
  const uniqueSources = new Set<string>()
  return dimensionKeys.every(axis => {
    const item = value[axis]
    if (!hasOnlyFields(item, ['dimension', 'direction', 'confidence', 'sources']) || item.dimension !== axis ||
      !validSources(item.sources, MAX_INSIGHT_SOURCE_REFS)) return false
    for (const source of item.sources) uniqueSources.add(source.messageId)
    if (uniqueSources.size > MAX_INSIGHT_SOURCE_REFS) return false
    return item.direction === null ? item.confidence === 'insufficient' :
      (item.direction === axis[0] || item.direction === axis[1]) &&
      (item.confidence === 'clear' || item.confidence === 'mild') && item.sources.length > 0
  })
}

export function isInsightReportSummary(value: unknown): value is InsightReportSummary {
  return hasOnlyFields(value, ['format', 'dimensions']) && value.format === INSIGHT_REPORT_FORMAT &&
    validDimensions(value.dimensions)
}

export function isInsightReport(value: unknown): value is InsightReport {
  if (!hasOnlyFields(value, ['format', 'dimensions', 'markdown', 'riskNotice', 'citations']) ||
    !isInsightReportSummary({ format: value.format, dimensions: value.dimensions }) ||
    typeof value.markdown !== 'string' || !value.markdown.trim() ||
    (value.riskNotice !== undefined && (typeof value.riskNotice !== 'string' || !value.riskNotice.trim() || value.riskNotice.length > 1000)) ||
    !Array.isArray(value.citations) || value.citations.length > MAX_INSIGHT_CITATIONS) return false
  const ids = new Set<string>(), sources = new Set<string>()
  for (const citation of value.citations) {
    if (!isInsightCitation(citation) || ids.has(citation.id)) return false
    ids.add(citation.id)
    for (const source of citation.sources) sources.add(source.messageId)
  }
  return sources.size <= MAX_INSIGHT_SOURCE_REFS
}

export function formatInsightDate(value: number, timezone?: string) {
  return new Intl.DateTimeFormat('sv-SE', { year: 'numeric', month: '2-digit', day: '2-digit', timeZone: timezone }).format(value).replaceAll('-', '.')
}

export function formatInsightRange(start?: number | null, end?: number | null, timezone?: string) {
  return start == null || end == null ? '时间未记录' : formatInsightDate(start, timezone) + '—' + formatInsightDate(end, timezone)
}

export function insightReportRange(task: AnalysisTask) {
  const timezone = task.timezone ?? (task.scope?.kind === 'dates' ? task.scope.timezone : undefined)
  return formatInsightRange(task.sourceStartTimeMs, task.sourceEndTimeMs, timezone)
}

export function insightRange(task: AnalysisTask) {
  if (task.scope?.kind === 'dates') return task.scope.startDate.replaceAll('-', '.') + '—' + task.scope.endDate.replaceAll('-', '.')
  return insightReportRange(task)
}

export function insightCompletedAt(value?: number | null) {
  const time = value == null ? '' : new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false }).format(value)
  return value == null ? '时间未记录' : formatInsightDate(value) + ' ' + time
}

export function insightTaskTitle(task: AnalysisTask) {
  return task.title ?? defaultInsightTitle
}

export function insightTaskNumber(task: AnalysisTask) {
  return '#' + task.id
}
