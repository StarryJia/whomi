import { createAiClient } from '../../src/data/ai-client'
import { createDesktopClient } from '../../src/data/desktop-client'
import { createSettingsClient } from '../../src/data/settings-client'
import { describe, expect, it } from 'vitest'
import { BoundaryError, boundaryFromResponse, serializableError } from '../../src/shared/desktop-validation'
import { failureFromUnknown, presentDiagnosticFailure, presentFailure, UNKNOWN_ERROR_MESSAGE } from '../../src/shared/failure-presentation'
import { attachFailure, captureFailure, createProcessEmitter } from '../../src/shared/log-emitter'
import type { LogInputRecord } from '../../src/shared/logging-contract'
import { agentFailure, fromAgentFailure } from '../../electron/agent/failure-envelope'
import { InsightValidationError, logInsightFailure, presentJournalFailure } from '../../electron/main/insight-diagnostics'
import { parseReport } from '../../electron/main/insight-generation'

describe('presentFailure', () => {
  it.each([
    'Quota exhausted for this model.',
    '当前模型的免费额度已用完。',
    '  Modèle indisponible.\nRéessayez demain.  ',
  ])('preserves the provider explanation verbatim: %s', providerDetail => {
    expect(presentFailure({ providerDetail, httpStatus: 403, businessDetail: '请选择有效模型。' })).toBe(providerDetail)
  })

  it.each([400, 403, 429, 500, 599])('falls back to the observed failed HTTP status %i', httpStatus => {
    expect(presentFailure({ httpStatus, providerDetail: ' \n ' })).toBe(`模型服务返回 HTTP ${httpStatus}`)
  })

  it.each([0, 200, 302, 399, 600, 400.5, Infinity, NaN])('does not describe status %i as a failed response', httpStatus => {
    expect(presentFailure({ httpStatus })).toBe(UNKNOWN_ERROR_MESSAGE)
  })

  it('presents a concrete business rule', () => {
    expect(presentFailure({ businessDetail: '请选择该会话中的成员。' })).toBe('请选择该会话中的成员。')
  })

  it('uses one message for missing evidence and generic fallback actions', () => {
    expect(presentFailure({})).toBe('发生未知错误')
    expect(presentFailure({ businessDetail: '请检查输入后重试。' })).toBe('发生未知错误')
    expect(presentFailure({ providerDetail: 'OPERATION_FAILED' })).toBe('发生未知错误')
  })

  it('reports the redacted length when a runtime secret straddles the storage limit', () => {
    const secret = 'runtime-password-never-to-be-displayed'
    const providerDetail = 'a'.repeat(4090) + secret + 'expired'
    const result = presentFailure({ providerDetail, secrets: [secret] })
    const sanitized = 'a'.repeat(4090) + '[redacted]expired'
    const marker = `…[已截断，原文共 ${sanitized.length} 字符]`
    expect(result).toBe(sanitized.slice(0, 4096 - marker.length) + marker)
    expect(result).toHaveLength(4096)
    expect(presentFailure(failureFromUnknown({ message: providerDetail }, { source: 'provider', secrets: [secret] }))).toBe(result)
  })

  it('reserves room for the marker without splitting surrogate pairs', () => {
    const marker = '…[已截断，原文共 5000 字符]'
    const capacity = 4096 - marker.length
    for (const prefix of ['界'.repeat(capacity - 1), '界'.repeat(capacity - 2)]) {
      const businessDetail = (prefix + '🔒').padEnd(5000, '界')
      const expected = prefix + (prefix.length === capacity - 2 ? '🔒' : '') + marker
      expect(presentFailure({ businessDetail })).toBe(expected)
      expect(presentFailure(failureFromUnknown(new BoundaryError('INVALID_ARGUMENT', businessDetail)))).toBe(expected)
    }
    const exact = '界'.repeat(4094) + '🔒'
    expect(presentFailure({ providerDetail: exact })).toBe(exact)
  })

  it('keeps the marker intact when truncation falls inside a sanitized URL parameter', () => {
    const marker = '…[已截断，原文共 5000 字符]'
    const secret = 'synthetic-runtime-secret'
    const heading = 'Revoked [redacted]: '
    const url = 'https://example.org/?token='
    const prefix = heading.padEnd(4096 - marker.length - url.length - 4, 'x') + url
    const sanitized = (prefix + '[redacted]').padEnd(5000, ' ')
    const providerDetail = sanitized.replace('[redacted]', secret).replace('[redacted]', 'credential-value')
    const direct = presentFailure({ providerDetail, secrets: [secret] })
    const evidence = failureFromUnknown({ message: providerDetail }, { source: 'provider', secrets: [secret] })
    expect(direct).toHaveLength(4096)
    expect(direct.startsWith(heading)).toBe(true)
    expect(direct.endsWith(marker)).toBe(true)
    expect(presentFailure(evidence)).toBe(direct)
  })
})

describe('failureFromUnknown', () => {
  it('extracts only the upstream message and observed status from a provider envelope', () => {
    const secret = 'runtime-password'
    const error = Object.assign(new Error('Request body: private conversation'), {
      status: 401, error: { message: '令牌 ' + secret + ' 已过期。' },
    })
    const evidence = failureFromUnknown(error, { source: 'provider', secrets: [secret] })
    expect(evidence.httpStatus).toBe(401)
    expect(JSON.stringify(evidence)).not.toContain(secret)
    const message = presentFailure(evidence)
    expect(message).toMatch(/^令牌 .+ 已过期。$/)
    expect(message).not.toContain('private conversation')
  })

  it('preserves a plain provider error, including after a successful HTTP handshake', () => {
    const detail = 'Stream quota exceeded for this account.'
    expect(presentFailure(failureFromUnknown(new Error(detail), { source: 'provider', httpStatus: 200 }))).toBe(detail)
  })

  it('displays a single-line provider explanation about a request body', () => {
    const message = 'Request body: unsupported parameter reasoning_effort'
    expect(presentFailure(failureFromUnknown({ error: { message } }, { source: 'provider', httpStatus: 400 }))).toBe(message)
  })

  it('reads provider evidence from a sanitized diagnostic record', () => {
    const source = { source: 'provider' } as const
    expect(presentFailure(failureFromUnknown({ detail: '请求额度不足', httpStatus: 403 }, source))).toBe('请求额度不足')
    expect(presentFailure(failureFromUnknown({ httpStatus: 429 }, source))).toBe('模型服务返回 HTTP 429')
  })

  it('keeps a failed response status when the body has no error detail', () => {
    for (const body of [null, undefined, { code: 'X_UPSTREAM' }, 'unstructured private response']) {
      const error = { status: 502, message: 'SDK wrapper text', error: body }
      expect(presentFailure(failureFromUnknown(error, { source: 'provider' }))).toBe('模型服务返回 HTTP 502')
    }
    expect(presentFailure({ httpStatus: 503, providerDetail: 'only-a-secret', secrets: ['only-a-secret'] }))
      .toBe('模型服务返回 HTTP 503')
  })

  it('uses the concrete Whomi validation explanation locally and across a process boundary', () => {
    const error = new BoundaryError('INVALID_MEMBER', '请选择该会话中的成员。')
    for (const value of [error, serializableError(error)]) {
      expect(presentFailure(failureFromUnknown(value, { source: 'business' }))).toBe(error.action)
      expect(presentFailure(failureFromUnknown(value))).toBe(error.action)
    }
  })

  it('retains a concrete upstream reason across a generic internal wrapper', () => {
    const wrapper = new BoundaryError('OPERATION_FAILED', '请稍后重试。')
    const providerDetail = '积分已用尽，请充值。'
    expect(presentFailure(failureFromUnknown(wrapper, { providerDetail, httpStatus: 429 }))).toBe(providerDetail)
    const envelope = { ...serializableError(wrapper), error: { message: providerDetail } }
    expect(presentFailure(failureFromUnknown(envelope, { source: 'provider' }))).toBe(providerDetail)
  })

  it('requires evidence beyond a business-looking code on an arbitrary exception', () => {
    const coded = Object.assign(new TypeError('implementation detail'), { code: 'INVALID_MEMBER' })
    expect(presentFailure(failureFromUnknown(coded))).toBe('发生未知错误')
    const rule = '请选择该会话中的成员。'
    expect(presentFailure(failureFromUnknown(coded, { source: 'business', businessDetail: rule }))).toBe(rule)
    const error = Object.assign(new Error('internal route'), { code: 'INVALID_MEMBER', action: rule })
    expect(presentFailure(failureFromUnknown(error))).toBe('发生未知错误')
    expect(presentFailure(failureFromUnknown(error, { source: 'business' }))).toBe(rule)
  })

  it.each([
    new BoundaryError('OPERATION_FAILED', '请重新打开应用后重试。'),
    new BoundaryError('DATA_PROCESS_GONE', '无法读取任务，请重新打开应用后继续洞察。'),
    new BoundaryError('INVALID_ARGUMENT'),
    serializableError(new Error('internal')),
    new TypeError('Cannot read properties of undefined'),
    null,
  ])('does not promote a generic action or an unrecognized exception to a business rule', error => {
    expect(presentFailure(failureFromUnknown(error, { source: 'business' }))).toBe('发生未知错误')
  })

  it('keeps stream termination, internal exceptions and lost child reasons unknown', () => {
    expect(presentFailure(failureFromUnknown(new Error('Stream ended'), { httpStatus: 200 }))).toBe('发生未知错误')
    expect(presentFailure(failureFromUnknown(new TypeError('Bad response body')))).toBe('发生未知错误')
    expect(presentFailure(failureFromUnknown(new BoundaryError('AGENT_UNAVAILABLE', '智能助手已停止，请重新打开应用。')))).toBe('发生未知错误')
    expect(presentFailure(failureFromUnknown({ message: '502 Bad Gateway', status: 502 }))).toBe('发生未知错误')
    const failure = new BoundaryError('OPERATION_FAILED', '请重新打开应用后重试。')
    expect(presentFailure(failureFromUnknown(failure, { source: 'provider' }))).toBe('发生未知错误')
  })

  it('does not expose private parser snippets', () => {
    const error = new SyntaxError('Unexpected token in private conversation')
    expect(presentFailure(failureFromUnknown(error, { source: 'provider' }))).toBe('发生未知错误')
  })
})

describe('presentDiagnosticFailure', () => {
  it('redacts the log directory in local and provider actions across the desktop boundary', () => {
    const directory = 'D:\\Whomi\\logs'
    const code = 'IMPORT_LOG_WRITE_FAILED', action = 'Check permissions on "' + directory + '".'
    const error = new BoundaryError(code, action)
    const expected = 'Check permissions on "[redacted]".'
    expect(presentDiagnosticFailure(error)).toBe(expected)
    expect(serializableError(error).action).toBe(expected)
    expect(boundaryFromResponse(serializableError(error)).action).toBe(expected)
    expect(serializableError({ code, action, source: 'provider' }).action).toBe(expected)
    expect(presentDiagnosticFailure(error, { secrets: ['Whomi'] })).not.toContain('Whomi')
    const records: string[] = []
    const emit = createProcessEmitter({ bootId: 'boot', proc: 'main', procInst: 'main', pid: 1 }, row => records.push(JSON.stringify(row)))
    emit({ sub: 'import', event: 'import.failure', err: error, data: { directory } })
    expect(records).toHaveLength(1)
    expect(JSON.parse(records[0])).toMatchObject({ err: { detail: expected }, data: { directory: '[redacted]' } })
  })

  it.each(['You have no credits remaining.', 'Request rejected: unsupported parameter reasoning_effort', '当前套餐额度已用完', '不支持该思考参数'])(
    'keeps provider text through the agent, main and public preload boundary: %s', detail => {
      const error = attachFailure(new BoundaryError('OPERATION_FAILED', '请稍后重试。'),
        captureFailure({ message: detail + ' synthetic-key', code: 'provider.future', status: 403 }, { origin: 'provider', secrets: ['synthetic-key'] }))
      const transferred = fromAgentFailure(structuredClone(agentFailure(error, 'MODEL_REQUEST_FAILED', 'runtime')))
      const publicFailure = serializableError(transferred)
      expect(publicFailure).toEqual({ code: 'OPERATION_FAILED', source: 'provider', httpStatus: 403, action: detail + ' [redacted]' })
      for (const item of [error, transferred, publicFailure, boundaryFromResponse(structuredClone(publicFailure)), error.err]) {
        expect(presentDiagnosticFailure(item)).toBe(publicFailure.action)
      }
      expect(JSON.stringify(publicFailure)).not.toMatch(/synthetic-key|provider.future|stack|failureId/)
    })

  it('keeps the provider UI limit independent from the journal byte limit', () => {
    for (const original of ['界'.repeat(2000), '界🔒'.repeat(2500)]) {
      const expected = presentFailure({ providerDetail: original })
      const upstream = new Error(original)
      const evidence = captureFailure(upstream, { origin: 'provider' })
      expect(evidence.err.detail).toContain('[truncated:')
      expect(Buffer.byteLength(evidence.err.detail!)).toBeLessThanOrEqual(4096)
      expect(presentDiagnosticFailure(upstream)).toBe(expected)
      const agent = attachFailure(new BoundaryError('MODEL_REQUEST_FAILED'), evidence)
      const main = fromAgentFailure(structuredClone(agentFailure(agent, 'MODEL_REQUEST_FAILED', 'runtime')))
      expect(boundaryFromResponse(serializableError(main)).action).toBe(expected)
      expect(expected.length).toBeLessThanOrEqual(4096)
    }
  })

  it('uses the observed failed status and ignores an unexplained 200 and generic actions', () => {
    expect(presentDiagnosticFailure({ err: { origin: 'provider', httpStatus: 503, detailState: 'absent' } })).toBe('模型服务返回 HTTP 503')
    expect(presentDiagnosticFailure({ origin: 'provider', httpStatus: 200, detailState: 'absent', decisionCode: 'MODEL_REQUEST_FAILED' })).toBe(UNKNOWN_ERROR_MESSAGE)
    for (const code of ['MODEL_REQUEST_FAILED', 'SERVICE_UNAVAILABLE', 'INSIGHT_SUMMARY_FAILED', 'DATA_PROCESS_GONE', 'RENDERER_PROCESS_GONE', 'AGENT_UNAVAILABLE']) {
      expect(presentDiagnosticFailure(new BoundaryError(code, '请重新打开应用后重试。'))).toBe(UNKNOWN_ERROR_MESSAGE)
    }
    expect(serializableError(new TypeError('private internal error'))).toEqual({ code: 'OPERATION_FAILED', action: UNKNOWN_ERROR_MESSAGE })
    expect(new BoundaryError('UNKNOWN').action).toBe(UNKNOWN_ERROR_MESSAGE)
    expect(presentDiagnosticFailure({ origin: 'runtime', detail: 'Stream ended without finish_reason', httpStatus: 200 })).toBe(UNKNOWN_ERROR_MESSAGE)
  })

  it('uses a specific local action, then a known rule when only journal evidence survives', () => {
    const specific = '请为回答至少预留 32 个输出词元。'
    expect(presentDiagnosticFailure(new BoundaryError('CONTEXT_TOO_LARGE', specific))).toBe(specific)
    for (const code of ['MODEL_OUTPUT_LIMIT', 'MODEL_CONTEXT_LIMIT', 'INSIGHT_BUDGET_EXHAUSTED', 'INSIGHT_NO_PROGRESS', 'ANALYSIS_INCOMPLETE',
      'CONTEXT_TOO_LARGE', 'INSIGHT_SCOPE_TOO_LARGE', 'MODEL_TIMEOUT', 'INSIGHT_CONNECTION_FAILED', 'MODEL_CHANGED', 'PROMPT_CHANGED',
      'IDENTITY_CHANGED', 'PROCESSING_CHANGED', 'SELF_REQUIRED', 'EMPTY_CONVERSATION', 'STORAGE_RESTART_REQUIRED', 'IMPORT_LOG_WRITE_FAILED']) {
      expect(presentDiagnosticFailure({ origin: 'runtime', decisionCode: code })).not.toBe(UNKNOWN_ERROR_MESSAGE)
    }
    expect(presentDiagnosticFailure({ origin: 'runtime', detail: 'internal parser error' })).toBe(UNKNOWN_ERROR_MESSAGE)
  })
})

describe('About diagnostics from journal records', () => {
  const facts = { site: 'evidenceCard', rule: 'selfSourceRequired', fieldPath: 'supportingIds', expected: true, observed: false }
  const row = { sub: 'insight', err: { origin: 'whomi', code: 'INVALID_EVIDENCE' }, data: { ...facts, segmentNo: 2 } } as const

  it.each([
    { site: 'report', rule: 'inlineJudgmentRequired', citation: { id: 'c', messageIds: ['1'] }, issue: '有一项人格分析未按场景分段。' },
    { site: 'modelOutput', rule: 'flatCitationRequired', citation: { id: 'c', fragments: [{ messageIds: ['1'] }] }, issue: '有一处引用的消息清单格式有误。' },
  ])('生成失败和日志对 $rule 展示相同的修正结果', ({ site, rule, citation, issue }) => {
    const section = [{ content: [{ text: '商量见面时间', citationId: 'c' }] }]
    const text = JSON.stringify({ aboutYou: section, relationship: section, citations: [citation], judgments: [{ dimension: 'JP', direction: null, text: '待核实' }] })
    const ref = { messageId: '1', revision: 'a'.repeat(64) }, ids = new Set(['1'])
    try {
      parseReport({ text, usage: {}, checkpoint: 'done' }, '1', new Map([['1', ref]]), ids, ids, null)
      expect.fail('格式错误的成稿通过了校验')
    } catch (failure) {
      if (!(failure instanceof InsightValidationError)) throw failure
      expect(failure.validation).toMatchObject({ site, rule })
      for (const corrected of [false, true]) {
        const message = '洞察结果' + issue + (corrected ? '修正一次后仍未通过。' : '')
        expect(failure.atAttempt(corrected).businessDetail).toBe(message)
        expect(presentJournalFailure({ sub: 'insight', err: { origin: 'whomi', code: failure.code }, data: failure.facts })).toBe(message)
      }
    }
  })

  it('preserves the repair instruction while the operation and journal describe the corrected segment', () => {
    const ruleAction = '请核对证据卡。'
    const failure = new InsightValidationError('INVALID_EVIDENCE', ruleAction, facts)
    expect(failure).toMatchObject({ action: ruleAction, message: ruleAction })
    expect(presentJournalFailure(row)).toBe('第 2 段的证据卡有一项判断缺少本人的发言依据。')
    expect(presentJournalFailure(row)).toBe(failure.atAttempt(false, 2).businessDetail)
    expect(presentJournalFailure({ ...row, data: { ...row.data, corrected: true } })).toBe(failure.atAttempt(true, 2).businessDetail)
    expect(presentJournalFailure({ ...row, data: facts })).toBe('证据卡有一项判断缺少本人的发言依据。')
    const expected = '第 2 段的证据卡已修正一次，仍有一项判断缺少本人的发言依据。'
    expect(failure).toMatchObject({ action: ruleAction, message: ruleAction, businessDetail: expected, facts: { ...facts, corrected: true, segmentNo: 2 } })
    const entries: LogInputRecord[] = []
    const log = createProcessEmitter({ bootId: 'boot', proc: 'main', procInst: 'main', pid: 1 }, record => entries.push(record))
    logInsightFailure(log, 'insight.segment.failed', failure)
    expect(entries[0].data).toEqual(failure.facts)
    expect(presentJournalFailure(entries[0])).toBe(expected)
  })

  it('keeps the incomplete save explanation only for the observed completed-state check', () => {
    const expected = '保存报告后，任务仍未完成。'
    const failure = new InsightValidationError('INSIGHT_SAVE_FAILED', expected,
      { site: 'completeAnalysis', rule: 'completedStateRequired', fieldPath: 'state', expected: 'completed', observed: 'running' })
    expect(failure).toMatchObject({ action: expected, message: expected, businessDetail: expected })
    const entries: LogInputRecord[] = []
    const log = createProcessEmitter({ bootId: 'boot', proc: 'main', procInst: 'main', pid: 1 }, record => entries.push(record))
    logInsightFailure(log, 'insight.failed', failure)
    logInsightFailure(log, 'insight.failed', new BoundaryError('INSIGHT_SAVE_FAILED', expected))
    expect(entries.map(presentJournalFailure)).toEqual([expected, UNKNOWN_ERROR_MESSAGE])
    expect(presentDiagnosticFailure(new BoundaryError('INSIGHT_SAVE_FAILED', expected))).toBe(UNKNOWN_ERROR_MESSAGE)
  })

  it('keeps provider explanations and failed status ahead of a locally observed validation rule', () => {
    expect(presentJournalFailure({ ...row, err: { ...row.err, cause: { origin: 'provider', httpStatus: 403, detail: '当前套餐不支持该模型' } } }))
      .toBe('当前套餐不支持该模型')
    expect(presentJournalFailure({ ...row, err: { ...row.err, httpStatus: 503 } })).toBe('模型服务返回 HTTP 503')
  })

  it('requires a known site, an own rule identifier and a Whomi insight error', () => {
    for (const rule of ['futureRule', '__proto__', 'constructor']) {
      expect(presentJournalFailure({ ...row, data: { ...facts, rule } })).toBe(UNKNOWN_ERROR_MESSAGE)
    }
    expect(presentJournalFailure({ ...row, data: { ...facts, site: 'unknownSite' } })).toBe(UNKNOWN_ERROR_MESSAGE)
    expect(presentJournalFailure({ ...row, sub: 'tool' })).toBe(UNKNOWN_ERROR_MESSAGE)
    expect(presentJournalFailure({ ...row, err: { origin: 'runtime' } })).toBe(UNKNOWN_ERROR_MESSAGE)
    expect(presentJournalFailure({ ...row, err: undefined })).toBe(UNKNOWN_ERROR_MESSAGE)
  })
})

it('keeps a validated provider action with a generic code across all three public clients', async () => {
  const detail = '当前套餐额度已用完'
  const upstream = attachFailure(new BoundaryError('OPERATION_FAILED'), captureFailure({ message: detail }, { origin: 'provider' }))
  const invoke = async () => ({ ok: false, error: structuredClone(serializableError(upstream)) })
  const ai = createAiClient({ invoke, onEvent: () => () => {} })
  const desktop = createDesktopClient({ invoke, onImport: () => () => {} })
  const settings = createSettingsClient(invoke)
  for (const failed of [() => ai.listModels(), () => desktop.getImport('7'), () => settings.get()]) {
    const record = await failed().then(() => { throw Error('Expected a failed call') }, error => serializableError(error))
    expect(record).toMatchObject({ code: 'OPERATION_FAILED', source: 'provider', action: detail })
    expect(presentDiagnosticFailure(record)).toBe(detail)
  }
})
