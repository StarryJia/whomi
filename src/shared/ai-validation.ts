import { isOperationId } from './operation-diagnostics'
import { isSubscriptionId } from './chatgpt-plan'
import type { AiEvent, AiMethods } from './ai-contract'
import { BoundaryError, availableSourceWindowFields, listArrangement, localId } from './desktop-validation'
import { dimensionKeys, insightTitle, isInsightScope, isInsightTimezone, MAX_INSIGHT_CITATION_SOURCES, MAX_INSIGHT_SOURCE_REFS, type InsightCitation, type InsightCitationWindow, type InsightJudgment, type InsightReport } from './conversation-insights'
import { isModelProtocol } from './model-protocol'

type Check = (value: unknown) => boolean
const text = (max: number, nonempty = false): Check => value => typeof value === 'string' && value.length <= max && (!nonempty || value.trim().length > 0)
const key = text(128, true)
const bool: Check = value => typeof value === 'boolean'
const thinking: Check = value => ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'].includes(value as string)
const count: Check = value => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
const timestamp: Check = value => typeof value === 'number' && Number.isSafeInteger(value)
const positive: Check = value => count(value) && (value as number) > 0
const metric: Check = value => typeof value === 'number' && Number.isFinite(value) && value >= 0
const optional = (check: Check): Check => value => value === undefined || check(value)
const nullable = (check: Check): Check => value => value === null || check(value)
const array = (check: Check, max = 10000): Check => value => Array.isArray(value) && value.length <= max && value.every(check)
function uniqueList<T>(check: Check, max: number, keyOf: (item: T) => string): Check {
  return value => {
    if (!Array.isArray(value) || value.length > max) return false
    const seen = new Set<string>()
    for (const item of value) {
      if (!check(item)) return false
      const id = keyOf(item)
      if (seen.has(id)) return false
      seen.add(id)
    }
    return true
  }
}
const ids = uniqueList<string>(localId, MAX_INSIGHT_SOURCE_REFS, id => id)
const highlightIds = uniqueList<string>(localId, MAX_INSIGHT_CITATION_SOURCES, id => id)
const object = (fields: Record<string, Check>): Check => value => !!value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).every(key => Object.hasOwn(fields, key)) && Object.entries(fields).every(([key, check]) => check((value as Record<string, unknown>)[key]))
const url: Check = value => { try { if (typeof value !== 'string' || value.length > 2048) return false; const parsed = new URL(value); return ['https:', 'http:'].includes(parsed.protocol) && !parsed.username && !parsed.password && !parsed.hash && !parsed.search } catch { return false } }
const modelFields = { id: key, label: text(256, true), model: key, baseUrl: url, protocol: optional(isModelProtocol), contextWindow: nullable(positive), maxTokens: nullable(positive), maxInputTokens: optional(nullable(positive)), thinkingLevels: optional(array(thinking, 7)), enabled: bool }
const savedModelFields = { ...modelFields, planProvider: optional(isSubscriptionId), planAccount: optional(text(512, true)), version: positive, hasCredential: bool }
const model = object(savedModelFields)
const listedModel = object({ ...savedModelFields, insightThinkingLevels: optional(array(thinking, 7)) })
const usageFields = { inputTokens: optional(count), totalInputTokens: optional(count), outputTokens: optional(count), cacheReadTokens: optional(count), cacheWriteTokens: optional(count), outputTokensPerSecond: optional(metric), firstTokenMs: optional(metric), durationMs: optional(metric), startedAt: optional(count), completedAt: optional(count), incomplete: optional(bool) }
const usage = object(usageFields)
const analysisUsage = object({ ...usageFields, cacheReadTokensIncomplete: optional(bool), cacheWriteTokensIncomplete: optional(bool) })
const state: Check = value => ['queued', 'running', 'completed', 'stopped', 'failed', 'interrupted'].includes(value as string)
const direction = (pair: string): Check => nullable(value => typeof value === 'string' && value.length === 1 && pair.includes(value))
const revision: Check = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value)
const sourceRef = object({ messageId: localId, revision })
const sourceId = (source: { messageId: string }) => source.messageId
const sourceRefs = uniqueList(sourceRef, MAX_INSIGHT_CITATION_SOURCES, sourceId)
const excerpts: Check = value => array(text(240, true), 400)(value) && new Set(value as string[]).size === (value as string[]).length
const judgmentSources = uniqueList(object({ messageId: localId, revision, excerpts: optional(excerpts) }), MAX_INSIGHT_SOURCE_REFS, sourceId)
export const isInsightCitationId = key
const citation = object({ id: isInsightCitationId, conversationId: localId, sources: value => sourceRefs(value) && (value as unknown[]).length > 0 })
export function isInsightCitation(value: unknown): value is InsightCitation { return citation(value) }
const inlineContent = array(object({ text: text(20000, true), citationId: optional(isInsightCitationId), quoteMessageId: optional(localId) }), 200)
const paragraphs = array(object({ heading: optional(text(200, true)), content: inlineContent }), 200)
const notes = array(text(4000, true), 200)
const judgmentFields = { confidence: optional(value => value === 'clear' || value === 'mild' || value === 'insufficient'),
  content: optional(value => Array.isArray(value) && value.length > 0 && inlineContent(value)),
  text: text(4000, true), supportingSources: judgmentSources, counterexampleSources: judgmentSources, alternativeExplanations: notes, limitations: notes }
const judgments = array(value => {
  if (!dimensionKeys.some(dimension => object({ dimension: name => name === dimension, direction: direction(dimension), ...judgmentFields })(value))) return false
  const judgment = value as InsightJudgment
  if (judgment.confidence !== undefined && (judgment.confidence === 'insufficient') !== (judgment.direction === null)) return false
  return judgment.direction === null || judgment.supportingSources.length > 0
}, 200)
const insightReportFields = object({ format: value => value === 'conversation-insights-v1', safetyNotice: optional(text(1000, true)), safetyLead: optional(bool), aboutYou: paragraphs, relationship: paragraphs, citations: array(citation, 2000), limitations: optional(notes), judgments: optional(judgments) })
const insightReport: Check = value => {
  if (!insightReportFields(value)) return false
  const { safetyLead, safetyNotice, aboutYou } = value as InsightReport
  return !safetyLead || (safetyNotice === undefined && !!aboutYou[0]?.content.length)
}
const modelIdentity = object({ id: key, version: positive, label: text(256, true), model: key })
const analysis = object({ id: localId, conversationId: localId, conversationTitle: optional(text(100000)), counterpartName: optional(text(100000)), title: optional(value => typeof value === 'string' && insightTitle(value) === value), scope: optional(isInsightScope), timezone: optional(isInsightTimezone), insightContentRevision: optional(revision), insightSelfFingerprint: optional(revision), elapsedMs: optional(count), elapsedSampledAtMs: optional(count), modelId: key, modelIdentity: optional(modelIdentity), createdAtMs: optional(nullable(count)), completedAtMs: optional(nullable(count)), sourceStartTimeMs: optional(nullable(timestamp)), sourceEndTimeMs: optional(nullable(timestamp)), pinned: optional(bool), thinkingLevel: optional(thinking), state, analyzedMessages: count, totalMessages: count, skippedMessages: count, usage: analysisUsage, error: optional(text(4096)), failureOperationId: optional(isOperationId), failureAtMs: optional(count), report: optional(insightReport), valid: bool, eventSequence: count })
const turn = object({ id: localId, threadId: localId, requestId: key, prompt: text(100000, true), referenceIds: ids, modelId: key, modelIdentity: optional(modelIdentity), thinkingLevel: optional(thinking), skillId: optional(key), text: text(2 * 1024 ** 2), state, attempt: positive, usage, error: optional(text(4096)), eventSequence: count })
const threadFields = { pinned: optional(bool), id: localId, conversationId: localId, title: text(200, true), createdAtMs: count, updatedAtMs: count }
const thread = object({ ...threadFields, turns: array(turn, 10000) })
const preparation = object({ token: key, conversationId: localId, title: text(2000), selfName: text(2000), scope: optional(isInsightScope), timezone: optional(isInsightTimezone), totalMessages: count, analyzableMessages: count, snapshotMaxId: localId, expiresAt: count, thinkingLevel: optional(thinking), model })
const availableCitation = object({ ...availableSourceWindowFields, highlightIds: value => highlightIds(value) && (value as unknown[]).length > 0 })
const citationWindow: Check = value => {
  if (object({ status: status => status === 'expired' || status === 'unavailable' })(value)) return true
  if (!availableCitation(value)) return false
  const window = value as Extract<InsightCitationWindow, { status: 'available' }>
  return window.startMessageId === window.start.id && window.endMessageId === window.end.id &&
    window.highlightIds[0] === window.startMessageId && window.highlightIds.at(-1) === window.endMessageId &&
    window.page.items.every(message => message.conversationId === window.conversationId)
}
const input: Record<keyof AiMethods, Check[]> = {
  listModels: [], saveModel: [object({ ...modelFields, apiKey: optional(text(16384)) })], testModel: [key], listSkills: [],
  previewInsightScope: [object({ conversationId: localId, scope: optional(isInsightScope) })],
  prepareAnalysis: [object({ conversationId: localId, modelId: key, thinkingLevel: optional(thinking), scope: optional(isInsightScope) })], confirmAnalysis: [object({ token: key, requestId: key })],
  discardAnalysisPreparation: [key],
  getAnalysis: [localId], listAnalyses: [optional(localId)], arrangeAnalysis: [listArrangement], renameAnalysis: [object({ taskId: localId, title: value => insightTitle(value) !== null })], deleteAnalysis: [localId], stopAnalysis: [localId], continueAnalysis: [localId, optional(object({ modelId: key, version: positive, thinkingLevel: optional(thinking) }))], getReport: [localId],
  readInsightCitation: [object({ taskId: localId, citationId: isInsightCitationId, messageId: optional(localId) })],
  openThread: [localId], listThreads: [localId], createThread: [localId], getThread: [localId], arrangeThread: [localId, listArrangement], deleteThread: [localId, localId], sendTurn: [object({ threadId: localId, requestId: key, prompt: text(100000, true), referenceIds: ids, modelId: key, thinkingLevel: optional(thinking), skillId: optional(key) })], retryTurn: [localId], stopTurn: [localId],
}
const output: Record<keyof AiMethods, Check> = {
  listModels: array(listedModel, 1000), saveModel: model, testModel: value => value === undefined, listSkills: array(object({ id: key, label: text(256, true), version: key }), 1000),
  previewInsightScope: object({ scope: isInsightScope, timezone: isInsightTimezone, totalMessages: count, analyzableMessages: count, sourceStartTimeMs: nullable(timestamp), sourceEndTimeMs: nullable(timestamp) }),
  prepareAnalysis: preparation, confirmAnalysis: analysis, getAnalysis: analysis, listAnalyses: array(analysis), arrangeAnalysis: value => value === undefined, renameAnalysis: analysis, deleteAnalysis: value => value === undefined, stopAnalysis: analysis, continueAnalysis: analysis, getReport: insightReport, readInsightCitation: citationWindow,
  discardAnalysisPreparation: value => value === undefined,
  openThread: thread, listThreads: array(object(threadFields)), createThread: thread, getThread: thread, arrangeThread: value => value === undefined, deleteThread: value => value === undefined, sendTurn: turn, retryTurn: turn, stopTurn: turn,
}
export function validateAiCall(method: unknown, args: unknown): asserts method is keyof AiMethods {
  if (typeof method !== 'string' || !Object.hasOwn(input, method)) throw new BoundaryError('INVALID_METHOD')
  if (method === 'listAnalyses' && Array.isArray(args) && args.length === 0) return
  if (method === 'continueAnalysis' && Array.isArray(args) && args.length === 1 && localId(args[0])) return
  const checks = input[method as keyof AiMethods]
  if (!Array.isArray(args) || args.length !== checks.length || !checks.every((check, index) => check(args[index]))) throw new BoundaryError('INVALID_ARGUMENT')
  if (method === 'saveModel') {
    const value = args[0]
    if ((value.contextWindow !== null && (value.contextWindow < 256 || value.contextWindow > 2000000)) ||
      (value.maxTokens !== null && (value.maxTokens < 32 || value.maxTokens > 2000000 || (value.contextWindow !== null && value.maxTokens >= value.contextWindow))) ||
      (value.maxInputTokens != null && (value.maxInputTokens > 2000000 || (value.contextWindow !== null && value.maxInputTokens > value.contextWindow)))) throw new BoundaryError('INVALID_ARGUMENT')
  }
}
export function validateAiResult(method: keyof AiMethods, value: unknown): void {
  if (!output[method](value)) throw new BoundaryError('INVALID_RESPONSE', '请重新打开应用后重试。')
}
export function validateAiEvent(value: unknown): asserts value is AiEvent {
  if (!object({ kind: value => value === 'analysis', snapshot: analysis })(value) && !object({ kind: value => value === 'analysis-deleted', taskId: localId, conversationId: localId })(value) && !object({ kind: value => value === 'turn', snapshot: turn })(value)) throw new BoundaryError('INVALID_RESPONSE')
}
