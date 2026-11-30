import { BoundaryError, isPublicFailure } from './boundary-error'
import { failureFromUnknown, presentFailure } from './failure-presentation'
export { BoundaryError } from './boundary-error'
import { importFailurePhases, importSnapshotStates, importResultStates } from './import-contract'
import type { ImportSnapshot } from './import-contract'
import type { DesktopError, DesktopMethod } from './desktop-api'
import { attachmentKinds, messageKinds } from './conversation-model'
import { isOperationId } from './operation-diagnostics'

type Check = (value: unknown) => boolean
const text: Check = value => typeof value === 'string' && value.length <= 8 * 1024 ** 2
const key: Check = value => typeof value === 'string' && value.length > 0 && value.length <= 128
const bool: Check = value => typeof value === 'boolean'
const integer: Check = value => typeof value === 'number' && Number.isSafeInteger(value)
const count: Check = value => integer(value) && (value as number) >= 0
const oneOf = (...choices: readonly unknown[]): Check => value => choices.includes(value)
const nullable = (check: Check): Check => value => value === null || check(value)
const optional = (check: Check): Check => value => value === undefined || check(value)
const array = (check: Check, max = Infinity): Check => value => Array.isArray(value) && value.length <= max && value.every(check)
const object = (fields: Record<string, Check>): Check => value => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  return Object.keys(record).every(name => Object.hasOwn(fields, name)) && Object.entries(fields).every(([name, check]) => check(record[name]))
}
export const localId: Check = value => typeof value === 'string' && value.length <= 19 && /^[1-9][0-9]*$/.test(value) && BigInt(value) <= 9223372036854775807n
const zeroId: Check = value => value === '0' || localId(value)
const cursor: Check = value => typeof value === 'string' && value.length > 0 && value.length <= 2048 && /^[A-Za-z0-9_-]+$/.test(value)
const limit = (max: number): Check => value => count(value) && (value as number) >= 1 && (value as number) <= max
const kind = oneOf(...messageKinds)
const chatKind = oneOf('direct', 'group', 'unknown')
const senderKind = oneOf('member', 'system', 'unknown')
const precision = oneOf('millisecond', 'second', 'minute', 'unknown')
const attachment = object({ kind: oneOf(...attachmentKinds), name: nullable(text), state: oneOf('unresolved', 'missing') })
const parsedReplyFields = { originalId: nullable(text), idNamespace: nullable(text), text: nullable(text), senderName: nullable(text), sentAtMs: nullable(integer) }
const messageFields = { ordinal: count, senderKind, senderName: text, sentAtMs: nullable(integer), timeRaw: nullable(text), timePrecision: precision, timezone: nullable(text), kind, text, sourceType: nullable(text), attachments: array(attachment) }
const message = object({ ...messageFields, id: localId, conversationId: localId, memberId: nullable(localId), isSelf: bool, timeBucket: oneOf(0, 1), sortTime: integer, reply: nullable(object({ ...parsedReplyFields, targetMessageId: nullable(localId), state: oneOf('unresolved', 'resolved') })) })
const position = object({ id: localId, timeBucket: oneOf(0, 1), sortTime: integer })
const messagePage = object({ items: array(message, 200), beforeCursor: nullable(cursor), afterCursor: nullable(cursor), snapshotMaxId: zeroId })
export const availableSourceWindowFields = { status: oneOf('available'), conversationId: localId, startMessageId: localId, endMessageId: localId, start: position, end: position, page: messagePage, rangeEndCursor: cursor }
const sourceWindow: Check = value => object({ status: oneOf('unavailable') })(value) || object(availableSourceWindowFields)(value)
const counts = object({ seen: count, validRecords: count, invalidRecords: count })
const issue = object({ code: key, severity: oneOf('warning', 'blocking'), candidateId: text, ordinal: optional(count), occurrences: optional(count), ordinals: optional(array(count, 3)), action: text })
const member = object({ sourceKey: text, displayName: text, stableAccountKey: nullable(text), selfHint: nullable(bool) })
const discovery = object({ entries: array(object({ entryId: key, displayName: text, formatId: text }), 10000), unrecognized: array(object({ displayName: text }), 10000), issues: array(issue), fileCount: optional(count), totalBytes: optional(count) })
const candidate = object({ candidateId: key, entryId: key, title: text, formatId: text, parserVersion: text, sourceKey: text, kind: chatKind, identity: object({ platform: text, ownerKey: nullable(text), conversationKey: nullable(text), namespace: text }), members: array(member), fingerprint: nullable(text), counts, status: oneOf(...importResultStates), issues: array(issue) })
const candidateResult = object({
  candidateId: key,
  conversationId: nullable(localId),
  matchedConversationTitle: optional(text),
  status: oneOf(...importResultStates),
  inserted: count,
  duplicates: count,
  committedAt: nullable(integer),
  issues: array(issue),
  summaryFailed: bool,
})
const snapshot = object({ jobId: localId, jobCreatedAt: optional(count), operationId: optional(isOperationId), rolledBack: optional(bool), status: oneOf(...importSnapshotStates), discovery: nullable(discovery), candidates: array(candidate), results: array(candidateResult), issues: array(issue), counts, inserted: count, duplicates: count, failurePhase: optional(oneOf(...importFailurePhases)), progress:optional(object({processed:count,total:nullable(count)})) })
export const sourceHandle = object({ token: key, displayName: text, kind: oneOf('file', 'directory') })
const alias = object({ platform: text, aliasKey: text, accountKey: text })
const target: Check = value => object({ kind: oneOf('new') })(value) || object({ kind: oneOf('existing'), conversationId: localId })(value)
const start: Check = value => object({ kind: oneOf('stage'), jobId: localId, entryIds: array(key, 10000) })(value) || object({ kind: oneOf('commit'), plan: object({ jobId: localId, candidateIds: optional(array(key, 10000)), decisions: array(object({ candidateId: key, target, confirmedAliases: array(alias, 10000), selfMemberKey: optional(nullable(text)) }), 10000) }) })(value)
const listInput = object({ cursor: optional(cursor), limit: optional(limit(200)) })
export const listArrangement: Check = value => object({ id: localId, pinned: bool })(value) || object({ id: localId, targetId: localId, placement: oneOf('before', 'after') })(value)
const readInput = object({ conversationId: localId, cursor: optional(cursor), direction: oneOf('before', 'after'), limit: optional(limit(200)) })
const locateInput = object({ conversationId: localId, messageId: localId, endMessageId: optional(localId) })
const previewOptions = object({ afterOrdinal: optional(value => integer(value) && (value as number) >= -1), limit: optional(limit(50)) })
const argumentsByMethod: Record<DesktopMethod, Check[]> = {
  chooseSources: [oneOf('files', 'directory')], prepareImport: [array(sourceHandle, 10000)], startImport: [start], getImport: [localId], cancelImport: [localId],
  getInterruptedImport: [],
  previewImport: [localId, key, previewOptions], listConversations: [listInput], readMessages: [readInput], locateSource: [locateInput], listMembers: [localId], confirmSelf: [localId, nullable(localId)], deleteConversation: [localId], arrangeConversation: [listArrangement], retrySummary: [localId],
}
const nothing: Check = value => value === undefined
const resultsByMethod: Record<DesktopMethod, Check> = {
  chooseSources: array(sourceHandle, 10000), prepareImport: localId, startImport: localId, getImport: snapshot, cancelImport: nothing,
  getInterruptedImport: nullable(localId),
  previewImport: object({ messages: array(object({ ...messageFields, senderKey: nullable(text), reply: nullable(object(parsedReplyFields)) }), 50), nextOrdinal: nullable(count) }),
  listConversations: object({ items: array(object({ id: localId, title: text, pinned: optional(bool), kind: chatKind, messageCount: count, memberCount: count, firstSentAtMs: nullable(integer), lastSentAtMs: nullable(integer), summaryStatus: oneOf('pending', 'ready', 'failed') }), 200), nextCursor: nullable(cursor) }),
  readMessages: messagePage, locateSource: sourceWindow, listMembers: array(object({ id: localId, displayName: text, selfHint: nullable(bool), confirmedSelf: bool })), confirmSelf: nothing, deleteConversation: nothing, arrangeConversation: nothing, retrySummary: nothing,
}
export function serializableError(error: unknown): DesktopError {
  const boundary = error instanceof BoundaryError || isPublicFailure(error) ? error : undefined
  const evidence = failureFromUnknown(error)
  return { code: boundary?.code ?? 'OPERATION_FAILED', action: presentFailure(evidence),
    ...(boundary?.operationId && { operationId: boundary.operationId }), ...(boundary?.failureAtMs != null && { failureAtMs: boundary.failureAtMs }),
    ...(evidence.providerDetail && { source: 'provider' }), ...(evidence.httpStatus && { httpStatus: evidence.httpStatus }) }
}

export function boundaryFromResponse(value: unknown): BoundaryError {
  validateError(value)
  return new BoundaryError(value.code, presentFailure(failureFromUnknown(value)), value.operationId, value.failureAtMs, value.source, value.httpStatus)
}
export function validateArguments(method: unknown, args: unknown): asserts method is DesktopMethod {
  if (typeof method !== 'string' || !Object.hasOwn(argumentsByMethod, method)) throw new BoundaryError('INVALID_METHOD', '请选择可用操作。')
  const checks = argumentsByMethod[method as DesktopMethod]
  if (!Array.isArray(args) || args.length !== checks.length || !checks.every((check, index) => check(args[index]))) throw new BoundaryError('INVALID_ARGUMENT')
}
export function validateResult(method: DesktopMethod, value: unknown): void {
  if (!resultsByMethod[method](value)) throw new BoundaryError('INVALID_RESPONSE', '请重新打开应用后重试。')
}
export function validateSnapshot(value: unknown): asserts value is ImportSnapshot {
  if (!snapshot(value)) throw new BoundaryError('INVALID_RESPONSE', '请重新打开应用后重试。')
}
export function validateError(value: unknown): asserts value is DesktopError {
  if (!isPublicFailure(value)) throw new BoundaryError('INVALID_RESPONSE', '请重新打开应用后重试。')
}
