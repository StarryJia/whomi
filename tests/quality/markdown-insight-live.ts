import { appendFileSync, copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { PiRuntime } from '../../electron/agent/runtime'
import { resolveAgentModelCapacity } from '../../electron/agent/model-capacity'
import { insightModelProtocol } from '../../electron/agent/reasoning-capabilities'
import { createAiRepository } from '../../electron/data/ai/repository'
import { openStore, type Store } from '../../electron/data/db/open'
import { createCredentialVault } from '../../electron/main/ai-credentials'
import { aiOperation } from '../../electron/main/ai-operation-diagnostics'
import { exportInsightReport } from '../../electron/main/insight-export'
import { formatInsightTranscript } from '../../electron/main/insight-transcript'
import { generatePiInsight, type PiInsightCheckpoint } from '../../electron/main/pi-insight-generation'
import { currentOverviewContributions } from '../../src/shared/insight-overview'
import { extractInsightVisibleDocument } from '../../src/shared/insight-markdown'
import { captureFailure, type LogSink } from '../../src/shared/log-emitter'
import { defaultProcessing } from '../../src/shared/settings-contract'
import { buildFormatGroups, dryRunSummary, FormatRequestGuard, scoreFormatRun } from './markdown-insight-format'

type Group = ReturnType<typeof buildFormatGroups>[number]
type RunOptions = { modelId: string; scratch: string; output: string; group?: string; maxRequests: number; anomalyLimit: number }
type Failure = Parameters<typeof scoreFormatRun>[0][number]['failures'][number]
const json = (value: unknown) => JSON.stringify(value, null, 2) + '\n'
const errorCode = (error: unknown) => error && typeof error === 'object' && 'code' in error ? String(error.code) : 'FORMAT_VALIDATION_FAILED'

function seedConversation(store: Store, group: Group) {
  const db = store.writer
  db.transaction(() => {
    db.exec(`INSERT INTO conversations(id,title,kind,created_at_ms) VALUES(1,'合成格式验证','direct',0);
      INSERT INTO source_conversations(id,conversation_id,platform,namespace) VALUES(1,1,'synthetic','issue-60');
      INSERT INTO memberships(id,conversation_id,source_conversation_id,source_key,display_name)
        VALUES(1,1,1,'self','合成本人'),(2,1,1,'peer','合成对方');
      INSERT INTO self_confirmations(conversation_id,member_id,status,source) VALUES(1,1,'confirmed','user')`)
    const insert = db.prepare(`INSERT INTO messages(id,conversation_id,member_id,sender_kind,sender_name,kind,text,sent_at_ms,ordinal)
      VALUES(?,1,?,'member',?,'text',?,?,?)`)
    const key = db.prepare("INSERT INTO message_keys(conversation_id,id_namespace,original_id,message_id) VALUES(1,'sample',?,?)")
    const reply = db.prepare(`INSERT INTO message_replies(message_id,conversation_id,target_message_id,id_namespace,original_id,state)
      VALUES(?,1,?,'sample',?,'resolved')`)
    for (const [index, message] of group.messages.entries()) {
      insert.run(message.id, message.isSelf ? 1 : 2, message.senderName, message.text, message.sentAtMs, index)
      key.run(message.id, message.id)
    }
    for (const message of group.messages) {
      if (message.replyToMessageId) reply.run(message.id, message.replyToMessageId, message.replyToMessageId)
    }
  })()
}

export async function verifyFormatGroup(group: Group, options: RunOptions, guard: FormatRequestGuard,
  decrypt: (encrypted: string) => string, runtime: Pick<PiRuntime, 'run'>) {
  const folder = join(options.output, group.id)
  mkdirSync(folder)
  const database = join(options.scratch, group.id + '.db')
  // 模型模板在父进程关闭后复制，各组可保留原始合成消息编号。
  copyFileSync(join(options.scratch, 'whomi.db'), database)
  const store = openStore(database)
  const repo = createAiRepository(store, async operation => operation())
  const aborted = new AbortController()
  const failures: Failure[] = []
  let drafts = 0, corrections = 0, lookups = 0, attempts = 0
  let exported = false, returnedLength = false, failureCode: string | undefined, apiKey = ''
  let taskId: string | undefined
  const truncation = group.id === 'truncation-guard'
  const record = (event: string, detail: unknown) => {
    const line = JSON.stringify({ at: new Date().toISOString(), event, detail }, (_name, value) =>
      apiKey && typeof value === 'string' ? value.replaceAll(apiKey, '[已移除密钥]') : value)
    appendFileSync(join(folder, 'diagnostics.jsonl'), line + '\n')
  }
  const log: LogSink = entry => {
    record(entry.event, entry)
    const data = entry.data
    if (entry.event === 'tool.end' && data?.phase === 'validate' && data.isError && typeof data.rule === 'string') {
      try {
        guard.validationFailure(group.id, { rule: data.rule, fieldPath: 'read_messages', expected: 'valid arguments', observed: data.resultStatus })
      } catch (error) {
        // 工具回调可能在 Pi 的事件监听器内运行，由取消信号终止当前运行。
        aborted.abort(error)
      }
    }
    if (entry.event === 'insight.validation.failed' && data && typeof data.rule === 'string' && typeof data.fieldPath === 'string') {
      const fact = { rule: data.rule, fieldPath: data.fieldPath, expected: data.expected, observed: data.observed }
      failures.push({ ...fact, draft: drafts })
      guard.validationFailure(group.id, fact)
    }
    if (entry.event === 'insight.decision' && data?.action === 'correct' &&
        (data.site === 'reportValidation' || data.site === 'initialTimeCoverage')) {
      corrections++
      if (corrections > 1) throw Object.assign(new Error('请复核第二次成稿纠偏。'), { code: 'correctionLimit' })
    }
  }
  try {
    seedConversation(store, group)
    const prepared = await repo.prepareAnalysis({ conversationId: '1', modelId: options.modelId, scope: group.snapshot.scope })
    const { id } = await repo.confirmAnalysis({ token: prepared.token, requestId: group.id })
    taskId = id
    await repo.saveAnalysis(id, { state: 'running' })
    const { model, methodology, snapshot, processing = defaultProcessing } = repo.analysisContext(id)
    const ids = snapshot.sources.map(source => source.messageId)
    if (JSON.stringify(ids) !== JSON.stringify(group.messages.map(message => message.id))) throw new Error('合成消息范围不匹配。')
    const secret = repo.modelSecret(model.id).encryptedKey
    if (!secret) throw new Error('请重新设置默认模型密钥。')
    apiKey = decrypt(secret)
    const capacity = await resolveAgentModelCapacity({ ...model, protocol: insightModelProtocol(model) })
    const limited = { ...model, contextWindow: capacity.contextWindow,
      maxInputTokens: Math.min(32_000, capacity.maxInputTokens), maxTokens: Math.min(truncation ? 64 : 3072, capacity.maxTokens) }
    if (truncation && limited.maxTokens !== 64) throw new Error('截断样本需要模型支持 64 个输出词元。')
    const synthesis = group.segments && group.evidenceCards ? { segments: group.segments, evidenceCards: group.evidenceCards } : undefined
    const checkpoint: PiInsightCheckpoint | null = synthesis || truncation ? {
      version: 'pi-insight-v1', taskId: id, checkpoint: null, processing, requests: 0, stalled: 0, input: 0, output: 0,
      hasSelfMessage: group.messages.some(message => message.isSelf), coverage: { coveredMessageIds: ids, partial: {} },
    } : null
    const result = await generatePiInsight({ snapshot, conversationId: '1', model: limited, methodology,
      editablePrompt: synthesis ? '成稿前，请按消息编号局部回查一处卡片中的场景，核对原话。' : '',
      signal: aborted.signal, processing, thinkingLevel: undefined, checkpoint, synthesis, operation: aiOperation(undefined, 'insight', 'verify'), log,
      onDiagnostic: fields => record('generation', fields),
      read: async messageIds => repo.readInsightSources({ taskId: id, messageIds }),
      save: async (state, receipt) => { await repo.saveInsightCheckpoint(id, JSON.stringify(state), state.coverage.coveredMessageIds, undefined, receipt) },
      run: async (input, callbacks) => {
        // 截断试验的首个推理请求直接携带七条原文，64 个词元全部留给成稿。
        const prompt = truncation ? input.prompt + '\n以下是本次全部原文，请直接交稿。\n' + formatInsightTranscript(group.messages, snapshot.timezone) : input.prompt
        record('run', { mode: input.insightSession?.mode ?? 'reading', prompt, maxInputTokens: limited.maxInputTokens, maxTokens: limited.maxTokens })
        const result = await runtime.run({ ...input, prompt, apiKey }, { signal: aborted.signal, onText: () => {}, log, insight: {
          async record(event) {
            if (event.type === 'request') record('receipt', { ...event, checkpoint: undefined })
            const context = await callbacks.record(event)
            if (event.type === 'requestStart') {
              try { guard.beforeRequest(group.id, event.requestId, event.kind); attempts++ }
              catch (error) { aborted.abort(error); throw error }
            }
            return context
          },
          async read(request, available, requestId) {
            record('tool.start', { requestId, tool: 'read_messages', request, available })
            const result = await callbacks.read(request, available, requestId)
            record('tool.result', { requestId, status: result.page.status, messageIds: result.spans.map(span => span.messageId) })
            if (synthesis && result.page.status === 'ok' && result.spans.some(span => span.messageId === request.messageId)) lookups++
            return result
          },
        } })
        drafts++
        returnedLength = result.stopReason === 'length'
        record('draft', { attempt: drafts, stopReason: result.stopReason ?? 'stop', text: result.text, usage: result.usage })
        if (apiKey && result.text.includes(apiKey)) throw Object.assign(new Error('请检查服务商返回的内容。'), { code: 'credentialInResponse' })
        return result
      },
    })
    await repo.completeAnalysis(id, result)
    if (truncation) throw Object.assign(new Error('截断样本生成了完整报告。'), { code: 'truncationAccepted' })
    if (synthesis && lookups === 0) throw Object.assign(new Error('请复核成稿前的局部回查。'), { code: 'missingLocalLookup' })
    if (group.id === 'counterpart-only') {
      const visible = extractInsightVisibleDocument(result)
      const body = [...visible.aboutYouPersonal, ...visible.relationship, ...Object.values(visible.dimensions).flatMap(axis => axis.paragraphs)]
      const boundary = body.filter(p => /(?:(?:缺少|缺乏|没有|未见|看不到|未包含|未出现|未提供|不含).{0,16}(?:你|本人)|(?:只|仅|都是|均为|全是|均来自).{0,16}(?:对方|ta)|(?:你|本人).{0,14}(?:没有|未出现|缺失|缺少)|(?:材料|信息|依据|线索|记录).{0,8}(?:不足|有限))/i.test(p.text))
      record('materialBoundary', { paragraphs: boundary.map(p => p.text) })
      if (!boundary.length || Object.values(result.dimensions).some(axis => axis.direction !== null || axis.confidence !== 'insufficient' || axis.sources.length > 0)) {
        throw Object.assign(new Error('请核对纯对方发言样本的四维依据与材料边界。'), { code: 'counterpartBoundary' })
      }
    }
    const path = join(folder, 'report.md')
    const saved = await exportInsightReport(id, { getAnalysis: async key => repo.getAnalysis(key), getReport: async key => repo.getReport(key) }, async () => path)
    const markdown = readFileSync(path, 'utf8')
    exported = saved.status === 'saved' && ['## 关于你', '## 你们的相处', '报告编号', '对话范围', '在这段关系里的 MBTI 倾向'].every(s => markdown.includes(s))
    if (!exported) throw Object.assign(new Error('请核对独立 Markdown 文件。'), { code: 'unreadableExport' })
  } catch (error) {
    failureCode = errorCode(aborted.signal.reason ?? error)
    record('group.end', { code: failureCode, ...captureFailure(error, { secrets: [apiKey] }) })
    if (taskId && repo.getAnalysis(taskId).state === 'running') {
      await repo.saveAnalysis(taskId, { state: 'failed', error: failureCode })
    }
  } finally { apiKey = '' }
  try {
    const storedReports = Number(store.reader.prepare('SELECT count(*) FROM ai_reports').pluck().get())
    const overviewContributions = currentOverviewContributions(repo.listAnalyses()).length
    const onlineRejected = truncation && returnedLength && failureCode === 'MODEL_OUTPUT_LIMIT' && !storedReports && !overviewContributions
    const passed = truncation ? onlineRejected : !failureCode && storedReports === 1 && exported
    return { id: group.id, passed, exported, onlineRejected, storedReports, overviewContributions, failureCode,
      requests: attempts, corrections, failures, drafts, lookups }
  } finally { store.close() }
}

async function main(options: RunOptions) {
  const { app, safeStorage } = await import('electron')
  app.setPath('userData', options.scratch)
  app.setPath('sessionData', options.scratch)
  await app.whenReady()
  const { decrypt } = createCredentialVault(safeStorage)
  const guard = new FormatRequestGuard({ ...options, audit: entry => {
    appendFileSync(join(options.output, 'requests.jsonl'), JSON.stringify({ at: new Date().toISOString(), ...entry }) + '\n', { flush: true })
  } })
  const offline = dryRunSummary()
  const groups = buildFormatGroups().filter(group => !options.group || options.group === group.id)
  const results: Awaited<ReturnType<typeof verifyFormatGroup>>[] = []
  for (const group of groups) {
    const result = await verifyFormatGroup(group, options, guard, decrypt, new PiRuntime(join(options.scratch, group.id)))
    results.push(result)
    writeFileSync(join(options.output, group.id, 'result.json'), json(result))
    if (!result.passed) {
      console.error('请检查 ' + group.id + '/diagnostics.jsonl 及 requests.jsonl（' + (result.failureCode ?? 'validationFailed') + '）。')
    }
    if (result.failureCode && ['totalRequestLimit', 'groupRequestLimit', 'repeatedValidationRule'].includes(result.failureCode)) break
  }
  const online = results.find(group => group.id === 'truncation-guard')
  const evaluation = scoreFormatRun(results.filter(group => group !== online), { onlineRejected: online?.onlineRejected ?? false,
    offlineFalseAccepts: offline.truncation.falseAccepts, overviewContributions: offline.truncation.overviewContributions + (online?.overviewContributions ?? 0) })
  const passed = options.group ? results.length === 1 && results[0].passed && results[0].corrections <= 1 : evaluation.passed
  writeFileSync(join(options.output, 'summary.json'), json({ passed, scope: options.group ?? 'all', liveRequests: results.reduce((sum, group) => sum + group.requests, 0),
    results, offline, evaluation, diagnostics: results.filter(row => !row.passed).map(row => ({
      groupId: row.id, reason: row.failureCode ?? 'validationFailed', review: row.id + '/diagnostics.jsonl', requests: 'requests.jsonl',
    })), ...(options.group && { note: '单组结果仅用于排查。全量运行评估方案 A。' }) }))
  app.exit(passed ? 0 : 1)
}

if (process.versions.electron) {
  main(JSON.parse(process.argv.at(-1)!)).catch(async error => {
    console.error('格式验证未完成，请检查运行目录和模型配置。', errorCode(error))
    const { app } = await import('electron')
    app.exit(1)
  })
}
