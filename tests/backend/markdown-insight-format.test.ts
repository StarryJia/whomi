import { execFileSync } from 'node:child_process'
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, onTestFinished, test, vi } from 'vitest'
import { createAiRepository } from '../../electron/data/ai/repository'
import { openStore } from '../../electron/data/db/open'
import { createSettingsRepository } from '../../electron/data/settings/repository'
import { parseInsightEvidenceCard } from '../../electron/main/insight-evidence-card'
import { readInstalledAnalysisModel } from '../../scripts/real-insight-profile.mjs'
import { presetAccountId } from '../../src/shared/settings-contract'
import { buildFormatGroups, dryRunSummary, FormatRequestGuard, replayTruncations, scoreFormatRun } from '../quality/markdown-insight-format'
import { verifyFormatGroup } from '../quality/markdown-insight-live'
import { modelInsightMarkdown } from './insight-report-fixture'

async function syntheticProfile() {
  const directory = mkdtempSync(join(tmpdir(), 'whomi-model-selection-'))
  const store = openStore(join(directory, 'whomi.db'))
  onTestFinished(() => {
    store.close()
    rmSync(directory, { recursive: true, force: true })
  })
  const settings = createSettingsRepository(store, async operation => operation())
  await settings.initialize()
  const provider = await settings.saveProvider({ name: '合成服务', baseUrl: 'https://example.invalid/v1', enabled: true }, 'YWJj')
  const model = await settings.saveModel({ providerId: provider.id, model: 'synthetic', label: '合成模型', enabled: true })
  writeFileSync(join(directory, 'Local State'), JSON.stringify({ os_crypt: { encrypted_key: 'YWJj' } }))
  return { directory, store, settings, provider, model }
}

test('显式选择账户订阅模型时终止，不使用同目录的密钥模型或下一个资料目录', async () => {
  const first = await syntheticProfile()
  const second = await syntheticProfile()
  await first.settings.setAccountConnection('openai-codex', 'synthetic-account')
  const plan = await first.settings.saveModel({ providerId: presetAccountId('openai-codex'),
    model: 'synthetic-plan', label: '合成订阅模型', enabled: true })
  await first.settings.selectModel('analysis', plan.id)
  await expect(readInstalledAnalysisModel([first.directory, second.directory])).rejects.toMatchObject({
    code: 'EXPLICIT_ANALYSIS_MODEL_UNAVAILABLE',
  })
})

test.each([
  ['停用', 'UPDATE settings_models SET enabled=0 WHERE model_id=?'],
  ['缺少密钥', 'UPDATE ai_models SET encrypted_key=NULL WHERE id=?'],
  ['地址与服务商不符', "UPDATE ai_models SET data=json_set(data,'$.baseUrl','https://another.invalid') WHERE id=?"],
  ['协议与服务商不符', "UPDATE ai_models SET data=json_set(data,'$.protocol','openai-responses') WHERE id=?"],
  ['删除', 'DELETE FROM settings_models WHERE model_id=?'],
])('选中的密钥模型%s时仅返回显式选择不可用', async (_reason, change) => {
  const { directory, store, settings, provider, model } = await syntheticProfile()
  const explicit = await settings.saveModel({ providerId: provider.id, model: 'synthetic-explicit', label: '指定模型', enabled: true })
  await settings.selectModel('analysis', explicit.id)
  await expect(readInstalledAnalysisModel([directory])).resolves.toMatchObject({ model: { id: explicit.id } })
  store.writer.prepare(change).run(explicit.id)
  await expect(readInstalledAnalysisModel([directory])).rejects.toMatchObject({ code: 'EXPLICIT_ANALYSIS_MODEL_UNAVAILABLE' })
  await settings.selectModel('analysis', null)
  await expect(readInstalledAnalysisModel([directory])).resolves.toMatchObject({ model: { id: model.id } })
})

test.each([undefined, null, ''])('未选择分析模型（%s）时使用唯一启用的密钥模型', async analysis => {
  const { directory, store, model, settings, provider } = await syntheticProfile()
  if (analysis !== undefined) store.writer.prepare("INSERT INTO app_settings(key,data) VALUES('selectedModels',?)").run(JSON.stringify({ analysis }))
  await expect(readInstalledAnalysisModel([directory])).resolves.toMatchObject({ model: { id: model.id } })
  await settings.saveModel({ providerId: provider.id, model: 'synthetic-second', label: '另一合成模型', enabled: true })
  await expect(readInstalledAnalysisModel([directory])).rejects.toMatchObject({ code: 'NO_DEFAULT_ANALYSIS_MODEL' })
})

test('四组材料使用授权范围的原始编号，纯对方样本剥离指向本人消息的回复', () => {
  const [short, long, peer, truncation] = buildFormatGroups()
  expect([short.id, long.id, peer.id, truncation.id]).toEqual([
    'short-later-counterexample', 'long-shared-workload-cards', 'counterpart-only', 'truncation-guard',
  ])
  expect(short.messages.map(m => m.id)).toEqual(['1', '2', '3', '4', '5', '6', '7'])
  expect(short.messages.some(m => m.id === '99')).toBe(false)
  expect(long.messages.map(m => m.id)).toEqual(Array.from({ length: 120 }, (_, i) => String(i + 1)))
  expect(long.messages.some(m => m.id === '999')).toBe(false)
  expect(Object.keys(long).sort()).toEqual(['evidenceCards', 'id', 'messages', 'segments', 'snapshot'])
  expect(peer.messages.map(m => [m.id, m.isSelf, m.replyToMessageId])).toEqual([
    ['2', false, null], ['3', false, null], ['10', false, null],
  ])
  expect(truncation.messages).toEqual(short.messages)
  for (const group of [short, long, peer, truncation]) {
    expect(group.snapshot.sources).toEqual(group.messages.map(m => ({ messageId: m.id, revision: m.revision })))
  }
})

test('三张固定证据卡按 1–40、41–80、81–120 实际编号与逐字原文分段校验', () => {
  const group = buildFormatGroups()[1]
  expect(group.evidenceCards).toHaveLength(3)
  expect(group.segments).toHaveLength(3)
  const earlier = new Set<string>()
  for (const [index, card] of group.evidenceCards!.entries()) {
    const start = index * 40
    const segment = group.messages.slice(start, start + 40)
    const bounds = { startMessageId: String(start + 1), endMessageId: String(start + 40),
      startTimeMs: segment[0].sentAtMs, endTimeMs: segment.at(-1)!.sentAtMs }
    expect(group.segments![index]).toMatchObject({ index, startIndex: start, endIndex: start + 39, messageCount: 40, ...bounds })
    expect(card).toMatchObject({ segmentIndex: index, ...bounds })
    expect(parseInsightEvidenceCard(JSON.stringify(card.data), index, segment, earlier)).toEqual(card.data)
    expect(card.data.events[0].excerpts).toHaveLength(2)
    for (const message of segment) earlier.add(message.id)
  }
})

test('三个截断位置分别被真实解析器拒绝，没有给个人总览提供依据', () => {
  const replay = replayTruncations(buildFormatGroups()[3])
  expect(replay.cases.map(row => [row.cut, row.diagnostic?.rule, row.accepted, row.overviewContributions])).toEqual([
    ['metadata', 'metadataHeader', false, 0], ['citation', 'citationSyntax', false, 0], ['relationship', 'missingReportSection', false, 0],
  ])
  for (const row of replay.cases) {
    expect(row.diagnostic).toMatchObject({ fieldPath: expect.any(String), expected: expect.anything(), observed: expect.anything() })
  }
  expect(replay).toMatchObject({ falseAccepts: 0, overviewContributions: 0 })
})

test('30 次总额度在任一组发送前落盘，失败、重试与压缩共用同一上限', () => {
  const directory = mkdtempSync(join(tmpdir(), 'whomi-format-limit-'))
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }))
  const ledger = join(directory, 'requests.jsonl')
  const guard = new FormatRequestGuard({ anomalyLimit: 30, audit: entry => appendFileSync(ledger, JSON.stringify(entry) + '\n') })
  const rows = () => readFileSync(ledger, 'utf8').trim().split('\n').map(line => JSON.parse(line))
  for (let i = 1; i <= 30; i++) {
    guard.beforeRequest(i % 2 ? 'short' : 'long', String(i), i % 2 ? 'inference' : 'compaction')
    expect(rows().at(-1)).toMatchObject({ event: 'requestStart', requestId: String(i), totalRequests: i })
  }
  expect(() => guard.beforeRequest('another', '31', 'inference')).toThrow(expect.objectContaining({ code: 'totalRequestLimit' }))
  expect(rows().filter(row => row.event === 'requestStart')).toHaveLength(30)
  expect(rows().at(-1)).toMatchObject({ event: 'paused', groupId: 'another', reason: 'totalRequestLimit', totalRequests: 30 })
  for (const limit of [0, 1.5, 31]) expect(() => new FormatRequestGuard({ maxRequests: limit, audit: vi.fn() })).toThrow(RangeError)
})

test('日志写入失败时拒发；单组第九次请求暂停，保留额度供其他组合成样本使用', () => {
  const audit = vi.fn().mockImplementationOnce(() => { throw new Error('日志写入失败') })
  const guard = new FormatRequestGuard({ audit })
  expect(() => guard.beforeRequest('a', 'failed', 'inference')).toThrow('日志写入失败')
  for (let i = 0; i < 8; i++) guard.beforeRequest('a', String(i), 'inference')
  const ninth = () => guard.beforeRequest('a', 'next', 'inference')
  expect(ninth).toThrow(expect.objectContaining({ code: 'groupRequestLimit' }))
  expect(ninth).toThrow(expect.objectContaining({ code: 'groupRequestLimit' }))
  expect(audit).toHaveBeenLastCalledWith(expect.objectContaining({ event: 'paused', groupId: 'a', groupRequests: 8, totalRequests: 8 }))
  guard.beforeRequest('b', 'next', 'inference')
  expect(audit).toHaveBeenLastCalledWith(expect.objectContaining({ event: 'requestStart', groupRequests: 1, totalRequests: 9 }))
})

test('同一规则跨字段再次失败时写入两轮诊断并立即停止该组', () => {
  const audit = vi.fn()
  const guard = new FormatRequestGuard({ audit })
  const first = { rule: 'selfSourceRequired', fieldPath: 'markdown.TF', expected: true, observed: false }
  const second = { ...first, fieldPath: 'markdown.JP' }
  guard.beforeRequest('a', '1', 'inference')
  guard.validationFailure('a', first)
  guard.beforeRequest('a', '2', 'inference')
  expect(() => guard.validationFailure('a', second)).toThrow(expect.objectContaining({ code: 'repeatedValidationRule' }))
  expect(() => guard.beforeRequest('a', '3', 'inference')).toThrow(expect.objectContaining({ code: 'repeatedValidationRule' }))
  expect(audit.mock.calls.map(([entry]) => [entry.event, entry.validation])).toEqual([
    ['requestStart', undefined], ['validationFailure', first], ['requestStart', undefined],
    ['validationFailure', second], ['paused', second],
  ])
})

const rejected = { onlineRejected: true, offlineFalseAccepts: 0, overviewContributions: 0 }
const normalIds = ['short-later-counterexample', 'long-shared-workload-cards', 'counterpart-only']
const passes = normalIds.map(id => ({ id, corrections: 0, passed: true, exported: true, failures: [] }))
const missing = (draft: number, rule = 'metadataHeader', fieldPath = 'metadata') => ({ rule, draft, fieldPath, expected: '---', observed: '缺少起始行' })

test('方案 A 要求三组均能导出、首稿至少两个通过、最多一次纠偏、截断组零误接收', () => {
  const corrected = { ...passes[2], corrections: 1, failures: [missing(1)] }
  const rows = [passes[0], passes[1], corrected]
  expect(scoreFormatRun(rows, rejected)).toMatchObject({ passed: true, firstDraftPasses: 2, withinOneCorrection: 3, recommendSchemeCFallback: false })
  for (const changed of [{ ...corrected, exported: false }, { ...corrected, passed: false }, { ...corrected, corrections: 2 }]) {
    expect(scoreFormatRun([...passes.slice(0, 2), changed], rejected).passed).toBe(false)
  }
  expect(scoreFormatRun([passes[0], { ...passes[1], corrections: 1 }, corrected], rejected).passed).toBe(false)
  expect(scoreFormatRun([passes[0], passes[1], passes[0]], rejected).passed).toBe(false)
  for (const truncation of [{ ...rejected, onlineRejected: false }, { ...rejected, offlineFalseAccepts: 1 }, { ...rejected, overviewContributions: 1 }]) {
    expect(scoreFormatRun(rows, truncation).passed).toBe(false)
  }
})

test('方案 C 只在两份首稿元数据头语法失败，或一份纠偏后仍有此类错误时触发', () => {
  const metadata = { ...passes[0], corrections: 1, failures: [missing(1)] }
  expect(scoreFormatRun([metadata, { ...metadata, id: passes[1].id }], rejected).recommendSchemeCFallback).toBe(true)
  expect(scoreFormatRun([metadata, metadata], rejected).recommendSchemeCFallback).toBe(false)
  expect(scoreFormatRun([{ ...metadata, passed: false, failures: [missing(1), missing(2, 'metadataEntry', 'metadata.line.3')] }], rejected)
    .recommendSchemeCFallback).toBe(true)
  for (const unrelated of [missing(2, 'selfSourceRequired', 'markdown.TF'), missing(2, 'invalidConfidence', 'metadata.JP')]) {
    expect(scoreFormatRun([{ ...metadata, passed: false, failures: [missing(1), unrelated] }], rejected).recommendSchemeCFallback).toBe(false)
  }
})

test('命令行离线构造四组，不读取已配置模型或发出模型请求', () => {
  const stdout = execFileSync(process.execPath, ['scripts/verify-markdown-insight-format.mjs', '--dry-run'], {
    encoding: 'utf8', env: { ...process.env, APPDATA: '' }, timeout: 30_000,
  })
  expect(JSON.parse(stdout)).toMatchObject(dryRunSummary())
}, 35_000)

test.each(['counterpart-only', 'truncation-guard', 'short-later-counterexample'])('隔离资料库验证运行器的 %s 入库、总览与文件结果', async id => {
  const group = buildFormatGroups().find(group => group.id === id)!
  const truncated = id === 'truncation-guard'
  const earlyDraft = id === 'short-later-counterexample'
  const scratch = mkdtempSync(join(tmpdir(), 'whomi-format-store-'))
  onTestFinished(() => rmSync(scratch, { recursive: true, force: true }))
  const output = join(scratch, 'results')
  mkdirSync(output)
  const modelId = 'synthetic'
  const store = openStore(join(scratch, 'whomi.db'))
  const repo = createAiRepository(store, async operation => operation())
  try {
    await repo.saveModel({ id: modelId, model: modelId, label: '合成模型', baseUrl: 'http://localhost', enabled: true,
      contextWindow: 48_000, maxInputTokens: 40_000, maxTokens: 4_096 }, 'YWJj')
  } finally { store.close() }
  const audit = vi.fn()
  const guard = new FormatRequestGuard({ audit })
  let requestCount = 0
  const runtime = vi.fn<Parameters<typeof verifyFormatGroup>[4]['run']>(async (input, { insight }) => {
    expect(input.model.maxTokens).toBe(truncated ? 64 : 3072)
    expect(input.model.maxInputTokens).toBe(32_000)
    if (truncated) for (const source of group.messages) expect(input.prompt).toContain(source.text)
    const requestId = 'r' + ++requestCount
    await insight!.record({ type: 'requestStart', kind: 'inference', requestId })
    const skipRead = truncated || (earlyDraft && requestId === 'r1')
    const spans = skipRead ? [] : (await insight!.read({}, 4_000, requestId)).spans
    const usage = { inputTokens: 600, outputTokens: truncated ? 64 : 200 }
    await insight!.record({ type: 'request', kind: 'inference', requestId, checkpoint: 'leaf', success: true,
      spans, usage, stopReason: truncated ? 'length' : 'stop' })
    return { checkpoint: 'leaf', usage, ...(truncated ? { stopReason: 'length' as const, text: '---' } : {
      text: modelInsightMarkdown({ personal: earlyDraft ? '你会[先询问对方](cite:3)。' : '现有材料仅包含对方发言。', relationship: 'ta 曾[希望先说完](cite:2)。' }),
    }) }
  })
  const result = await verifyFormatGroup(group, { modelId, scratch, output, maxRequests: 30, anomalyLimit: 8 },
    guard, () => 'synthetic-credential', { run: runtime })
  expect(result).toMatchObject({ passed: true, requests: earlyDraft ? 2 : 1, corrections: earlyDraft ? 1 : 0, exported: !truncated, onlineRejected: truncated,
    overviewContributions: 0, storedReports: truncated ? 0 : 1, failureCode: truncated ? 'MODEL_OUTPUT_LIMIT' : undefined })
  expect(runtime).toHaveBeenCalledTimes(earlyDraft ? 2 : 1)
  if (earlyDraft) expect(result.failures).toMatchObject([{ draft: 1, rule: 'incompleteCoverage' }])
  expect(audit).toHaveBeenCalledWith(expect.objectContaining({ event: 'requestStart', groupId: id, totalRequests: 1 }))
  const diagnostics = readFileSync(join(output, id, 'diagnostics.jsonl'), 'utf8')
  expect(diagnostics).not.toContain('synthetic-credential')
  expect(diagnostics).toContain('"outputTokens":' + (truncated ? 64 : 200))
  if (!truncated) expect(readFileSync(join(output, id, 'report.md'), 'utf8')).toContain('ta 曾希望先说完。')
})
