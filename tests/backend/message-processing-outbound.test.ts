import { afterEach, beforeAll, beforeEach, describe, expect, test } from 'vitest'
import { createServer } from 'node:http'
import { readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { PiRuntime } from '../../electron/agent/runtime'
import { openStore } from '../../electron/data/db/open'
import { createAiRepository } from '../../electron/data/ai/repository'
import type { StoredInsightSourceRef } from '../../electron/data/ai/insight-sources'
import { prepareTurnProfile } from '../../electron/data/ai/turn-profile'
import { createSettingsRepository } from '../../electron/data/settings/repository'
import { createAiService } from '../../electron/main/ai-service'
import { temporaryStore } from './helpers'
import { completeModel, readTurns } from '../desktop/fixtures/pi-insight-model.mjs'
import { fixtureInsightReport, modelInsightMarkdown } from './insight-report-fixture'
import { fitDialogueInstructions } from '../../electron/main/dialogue-instructions'
import { createMethodologySnapshot } from '../../electron/data/ai/methodology'
import type { InsightReadRequest } from '../../src/shared/insight-reader'
import { defaultProcessing } from '../../src/shared/settings-contract'

type ModelRequest = { messages: { role: string; content: string | { type: string; text?: string }[] }[] }

function userPayload(request: ModelRequest, index = -1) {
  const content = request.messages.filter(message => message.role === 'user').at(index)!.content
  return JSON.parse(typeof content === 'string' ? content : content.map(part => part.text ?? '').join(''))
}

describe('processed messages in actual model requests', () => {
  beforeAll(async () => { await import('@earendil-works/pi-coding-agent') }, 30000)
  let temp: ReturnType<typeof temporaryStore>
  let store: ReturnType<typeof openStore>
  let repository: ReturnType<typeof createAiRepository>
  let settings: ReturnType<typeof createSettingsRepository>
  let service: ReturnType<typeof createAiService>
  let server: ReturnType<typeof createServer>
  let requests: ModelRequest[]
  let answer: string | ((request: ModelRequest) => string | { read: InsightReadRequest; note?: string } | null | 401)
  let threadId: string
  const members = [{ id: '1', displayName: '本人' }, { id: '2', displayName: '示例甲' },
    { id: '3', displayName: 'Bearer' }, { id: '4', displayName: 'sk' }, { id: '5', displayName: '小林' }, { id: '6', displayName: 'U5' }]

  function startService() {
    return createAiService({
      storage: (method, args) => Reflect.apply(Reflect.get(repository, method), repository, args),
      processing: async () => ({ settings: settings.get().processing, members }),
      claimProcessing: settings.claimProcessing,
      runtime: new PiRuntime(dirname(temp.path)),
      secrets: { encrypt: value => value, decrypt: value => value },
    })
  }

  beforeEach(async () => {
    temp = temporaryStore()
    store = openStore(temp.path)
    const write = async <T,>(operation: () => T | Promise<T>) => operation()
    repository = createAiRepository(store, write)
    settings = createSettingsRepository(store, write)
    store.writer.exec(`INSERT INTO conversations(id,title,kind,created_at_ms) VALUES(1,'合成验收会话','direct',0);
      INSERT INTO source_conversations(id,conversation_id,platform,namespace) VALUES(1,1,'example','processing');
      INSERT INTO memberships(id,conversation_id,source_conversation_id,source_key,display_name) VALUES(1,1,1,'self','本人');
      INSERT INTO self_confirmations(conversation_id,member_id,status,source) VALUES(1,1,'confirmed','user')`)
    const insertMember = store.writer.prepare('INSERT INTO memberships(id,conversation_id,source_conversation_id,source_key,display_name) VALUES(?,1,1,?,?)')
    for (const member of members.slice(1)) insertMember.run(member.id, member.id, member.displayName)
    requests = []
    answer = '合成回答'
    server = createServer((request, response) => {
      let body = ''
      request.on('data', chunk => { body += chunk })
      request.on('end', () => {
        const payload = JSON.parse(body)
        requests.push(payload)
        const content = typeof answer === 'function' ? answer(payload) : answer
        if (content === null) return
        if (content === 401) {
          response.writeHead(401, { 'Content-Type': 'application/json' })
          return response.end(JSON.stringify({ error: { message: 'Synthetic failure' } }))
        }
        if (typeof content === 'object') return completeModel(response, content)
        response.writeHead(200, { 'Content-Type': 'text/event-stream' })
        response.end(`data: ${JSON.stringify({ id: 'example', choices: [{ index: 0, delta: { content }, finish_reason: 'stop' }], usage: { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15 } })}\n\ndata: [DONE]\n\n`)
      })
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const port = (server.address() as { port: number }).port
    await repository.saveModel({ id: 'model', label: '合成模型', model: 'example-model', baseUrl: `http://127.0.0.1:${port}/v1`, contextWindow: 32000, maxTokens: 1000, enabled: true })
    await settings.initialize()
    service = startService()
    threadId = (await service.createThread('1')).id
  })

  afterEach(async () => {
    await service?.close()
    server?.closeAllConnections()
    if (server?.listening) await new Promise<void>(resolve => server.close(() => resolve()))
    store?.close()
    temp?.cleanup()
  })

  async function send(prompt: string, referenceIds: string[] = []) {
    const turn = await service.sendTurn({ threadId, requestId: `request-${requests.length}`, prompt, referenceIds, modelId: 'model' })
    await service.idle()
    expect(repository.getThread(threadId).turns.at(-1)).toMatchObject({ id: turn.id, state: 'completed' })
    return turn
  }

  function seedSources() {
    const messages = [
      { memberId: '3', kind: 'text', text: 'Bearer testtoken1234567890' },
      { memberId: '4', kind: 'text', text: 'sk-abcdefghijklmnopqrstuv' },
      { memberId: '5', kind: 'text', text: '小林约U5明天见。密码：Cedar!42，明早见' },
      { memberId: '5', kind: 'text', text: '4111111111111111 123' },
      { memberId: '2', kind: 'link', text: '<?xml version="1.0"?><msg><appmsg><title>示例标题</title><url>https://example.invalid</url></appmsg></msg>' },
      { memberId: '1', kind: 'text', text: '378282246310005 4111 1111 1111 1111' },
    ]
    const insert = store.writer.prepare("INSERT INTO messages(id,conversation_id,member_id,sender_kind,sender_name,kind,text,ordinal,sent_at_ms) VALUES(?,1,?,'member',?,?,?,?,?)")
    messages.forEach((message, index) => insert.run(index + 1, message.memberId, members.find(member => member.id === message.memberId)!.displayName, message.kind, message.text, index, index * 120_000))
    return messages
  }

  test('引用跳过另一位成员的发言时，首轮和续聊仍保留两段', async () => {
    const insert = store.writer.prepare("INSERT INTO messages(id,conversation_id,member_id,sender_kind,sender_name,kind,text,ordinal,sent_at_ms) VALUES(?,1,?,'member',?,'text',?,?,?)")
    insert.run(1, 5, '小林', '周六见', 0, 0)
    insert.run(2, 2, '示例甲', '未选中的回答', 1, 30_000)
    insert.run(3, 5, '小林', '下午两点', 2, 60_000)
    await send('我当时说了什么？', ['1', '3'])
    await send('继续')
    for (const request of requests) {
      expect(userPayload(request, 0).references).toEqual([
        { senderName: 'U5', text: '周六见', kind: 'text', isSelf: false, sentAtMs: 0 },
        { senderName: 'U5', text: '下午两点', kind: 'text', isSelf: false, sentAtMs: 60_000 },
      ])
      expect(JSON.stringify(request)).not.toContain('未选中的回答')
    }
  }, 20000)

  function expectProcessedSources(messages: unknown[]) {
    for (const message of messages) {
      for (const field of ['id', 'sourceIds', 'memberId']) expect(message).not.toHaveProperty(field)
    }
    expect(messages).toEqual([
      { senderName: 'U3', text: '[授权令牌]', kind: 'text', isSelf: false, sentAtMs: 0 },
      { senderName: 'U4', text: '[接口密钥]', kind: 'text', isSelf: false, sentAtMs: 120_000 },
      { senderName: 'U5', text: '小林约U5明天见。密码：[密码]，明早见\n[银行卡号] 123', kind: 'text', isSelf: false, sentAtMs: 240_000 },
      { senderName: 'U2', text: '示例标题\nhttps://example.invalid', kind: 'link', isSelf: false, sentAtMs: 480_000 },
      { senderName: 'U1', text: '[银行卡号] [银行卡号]', kind: 'text', isSelf: true, sentAtMs: 600_000 },
    ])
  }

  test('首轮和续聊都遮盖相邻号码及同条消息中明确标出的密码', async () => {
    const reference = '13800138001 4111 1111 1111 1111\n{"password":\n  "Blue Bird 42!"}'
    store.writer.prepare("INSERT INTO messages(id,conversation_id,member_id,sender_kind,sender_name,kind,text,ordinal,sent_at_ms) VALUES(1,1,5,'member','小林','text',?,0,0)").run(reference)
    const turn = await send('密码：　Cedar!42，明早见', ['1'])
    await send('继续')

    for (const request of requests) {
      expect(userPayload(request, 0)).toMatchObject({
        question: '密码：　[密码]，明早见',
        references: [{ senderName: 'U5', text: '[手机号] [银行卡号]\n{"password":\n  "[密码]"}', kind: 'text', isSelf: false, sentAtMs: 0 }],
      })
    }
    expect(repository.turnContext(turn.id).references[0].text).toBe(reference)
  }, 20000)

  test('连接检测、提问和删除不会留下 Pi 副本，其他对话仍可续聊', async () => {
    const sessions = () => readdirSync(join(dirname(temp.path), 'ai-runtime'), { recursive: true })
      .filter(name => String(name).endsWith('.jsonl'))
    await service.testModel('model')
    expect.soft(sessions()).toEqual([])
    const firstThread = threadId
    await send('本周六在哪里集合？')
    threadId = (await service.createThread('1')).id
    await send('另一个合成问题')
    await service.deleteThread('1', firstThread)
    expect(sessions()).toEqual([])
    expect(repository.getThread(threadId).turns).toHaveLength(1)
    await send('继续第二个问题')
    expect(JSON.stringify(requests.at(-1))).toContain('另一个合成问题')
    expect(JSON.stringify(requests.at(-1))).not.toContain('本周六')
    expect(sessions()).toEqual([])
  }, 20000)

  test('a resumed conversation sends processed history while retaining the original answer locally', async () => {
    answer = '示例甲 example@example.com 13800138000；password="Blue Bird 42!"'
    const first = await send('联系示例甲 example@example.com')
    expect(repository.getThread(threadId).turns[0].text).toBe(answer)
    await service.close()
    service = startService()
    await send('继续')
    expect(repository.turnContext(repository.getThread(threadId).turns[1].id).checkpoint).toBeNull()
    expect(requests).toHaveLength(2)
    expect(requests[1].messages.filter(message => message.role === 'assistant')).toEqual([
      { role: 'assistant', content: '示例甲 [邮箱] [手机号]；password="[密码]"' },
    ])
    expect(JSON.stringify(requests)).not.toMatch(/Blue Bird 42|example@example\.com|13800138000/)
    expect(repository.getThread(threadId).turns[0]).toMatchObject({ id: first.id, text: answer, prompt: '联系示例甲 example@example.com' })
  }, 20000)

  test('完整、精简与最小对话画像均按来源语境及片段边界遮盖，阅读页保留原稿', async () => {
    store.writer.prepare("INSERT INTO messages(id,conversation_id,member_id,sender_kind,sender_name,kind,text,ordinal,sent_at_ms) VALUES(1,1,1,'member','本人','text',?,0,0)")
      .run('周五见。密码是 SceneValue7。password: "Notice Only 9"。Bearer syntheticToken12345678。')
    const prepared = await repository.prepareAnalysis({ conversationId: '1', modelId: 'model' })
    const task = await repository.confirmAnalysis({ token: prepared.token, requestId: 'profile' })
    const refs = repository.analysisContext(task.id).snapshot.sources
    await repository.saveInsightCheckpoint(task.id, 'done', ['1'])
    const report = fixtureInsightReport({
      dimensions: { JP: 'J / mild' }, observations: { JP: '你提前[约时间](cite:1)，用 **Scene**[Value7](cite:1)。' },
      personal: '#### 改期\n\n你使用 **Scene**[Value7](cite:1) 确认，电话是 **13800**[138000](cite:1)。\n\n另一次使用 **synthetic**[Token12345678](cite:1)。',
      relationship: '对方提到 guest@[northmail.invalid](cite:1)。', riskNotice: '记录中提到了 Notice Only 9。',
    }, refs)
    report.markdown = report.markdown.replace('JP · 统筹习惯', '统筹习惯：先用 **Scene**Value7 确认约定')
    await repository.completeAnalysis(task.id, report)
    const saved = repository.getReport(task.id)
    const { sources } = store.reader.prepare('SELECT sources FROM ai_insight_snapshots WHERE task_id=?').get(task.id) as { sources: string }
    const taskSnapshot = { expectedTotal: task.totalMessages, sources: JSON.parse(sources) as StoredInsightSourceRef[] }
    const profile = prepareTurnProfile(store.reader, 1n, saved, taskSnapshot, settings.get().processing)
    expect(profile?.riskNotice).toBe('记录中提到了 [已遮盖]。')
    expect(profile?.dimensions.at(-1)).toMatchObject({
      label: '统筹习惯 · J · 温和倾向', heading: '统筹习惯：先用 [已遮盖] 确认约定',
    })
    expect(profile?.personal[0]).toBe('改期\n你使用 [已遮盖] 确认，电话是 [手机号]。')
    expect(profile?.personal[1]).toBe('另一次使用 [已遮盖]。')
    expect(profile?.relationship).toEqual(['对方提到 [邮箱]。'])
    const snapshot = createMethodologySnapshot('dialogue')
    let budget = Infinity
    for (let tier = 0; tier < 3; tier++) {
      const result = fitDialogueInstructions(snapshot, '', profile, undefined, budget)
      expect(result.text).toContain('你使用 [已遮盖]')
      if (tier < 2) expect(result.text).toContain('统筹习惯 · J · 温和倾向')
      if (tier === 0) expect(result.text).toContain('统筹习惯：先用 [已遮盖] 确认约定')
      expect(result.text.split('<prior_insight_observations>')[1]).not.toMatch(/synthetic|Token12345678|Scene|Value7|13800138000|northmail|Notice Only|whomi-cite:|revision/)
      budget = result.tokens - 1
    }
    await send('一起做过什么？')
    expect(JSON.stringify(requests[0])).not.toMatch(/SceneValue|Value7|13800138000|northmail|Notice Only|whomi-cite:|[a-f0-9]{64}/)
    expect(JSON.stringify(requests[0])).toContain('你使用 [已遮盖]')
    expect(repository.getReport(task.id)).toEqual(saved)
    store.writer.prepare('UPDATE messages SET text=? WHERE id=1').run('已修改。')
    expect(prepareTurnProfile(store.reader, 1n, saved, taskSnapshot, settings.get().processing)).toBeNull()
    await repository.deleteAnalysis(task.id)
    store.writer.prepare('DELETE FROM messages WHERE id=1').run()
    expect(prepareTurnProfile(store.reader, 1n, saved, taskSnapshot, settings.get().processing)).toBeNull()
  }, 20000)

  test('current questions and current and historical references use all corrected transforms on the wire', async () => {
    const originals = seedSources()
    const first = await send('密码：Bearer testtoken1234567890；sk-abcdefghijklmnopqrstuv；小林约U5明天见；密码是Cedar!42；4111111111111111 123', ['1', '2', '3', '4', '5', '6'])
    expect(userPayload(requests[0]).question).toBe('密码：[授权令牌]；[接口密钥]；小林约U5明天见；密码是[密码]；[银行卡号] 123')
    expectProcessedSources(userPayload(requests[0]).references)
    await send('继续检查引用')
    expectProcessedSources(userPayload(requests[1], 0).references)
    expect(repository.turnContext(first.id).references.map(({ id, text, sentAtMs }) => ({ id, text, sentAtMs })))
      .toEqual(originals.map(({ text }, index) => ({ id: String(index + 1), text, sentAtMs: index * 120_000 })))
    expect(JSON.stringify(requests)).not.toMatch(/Cedar!42|testtoken1234567890|abcdefghijklmnopqrstuv|4111111111111111|378282246310005|<appmsg>/)
  }, 20000)

  test('洞察读取发送脱敏内容，保存的原文保持完整', async () => {
    const originals = seedSources()
    answer = request => {
      const turns = readTurns(request)
      if (!turns.length) return { read: {} }
      if (turns.length === 1) return { read: { messageId: '3' }, note: '小林留下联系方式 example@example.com，password="Blue Bird 42!"' }
      return modelInsightMarkdown({ personal: '[你发了一条号码记录](cite:6)。', relationship: '[对方在聊天里约了见面](cite:3)。' })
    }
    const prepared = await service.prepareAnalysis({ conversationId: '1', modelId: 'model' })
    const task = await service.confirmAnalysis({ token: prepared.token, requestId: 'insight-processing' })
    await service.idle()
    expect(repository.getAnalysis(task.id)).toMatchObject({ state: 'completed', analyzedMessages: 6 })
    expect(requests).toHaveLength(3)
    const [firstPage, revisit] = readTurns(requests[2])
    const sent = firstPage.result.messages
    expect(sent.map((message: { text: string }) => message.text)).toEqual([
      '[授权令牌]', '[接口密钥]', '小林约U5明天见。密码：[密码]，明早见', '[银行卡号] 123', '示例标题\nhttps://example.invalid', '[银行卡号] [银行卡号]',
    ])
    expect(revisit.result.messages).toEqual([{ ...sent[2], speaker: 'ta' }])
    expect(requests[2].messages.filter(message => message.role === 'assistant')).toContainEqual(
      expect.objectContaining({ content: '小林留下联系方式 [邮箱]，password="[密码]"' }),
    )
    expect(JSON.stringify(requests)).not.toMatch(/Blue Bird 42|Cedar!42|testtoken1234567890|abcdefghijklmnopqrstuv|4111111111111111|378282246310005|<appmsg>|example@example\.com|13800138000/)
    expect(store.reader.prepare('SELECT text FROM messages ORDER BY id').all()).toEqual(originals.map(({ text }) => ({ text })))
  }, 20000)

  test.each([
    ['stopped', { anonymize: false }],
    ['failed', { redact: false }],
    ['failed', { rules: defaultProcessing.rules.filter(rule => rule !== 'password') }],
  ] as const)('收紧隐私规则后不向原模型或新模型重放历史洞察，%s %j', async (state, weaker) => {
    seedSources()
    await settings.saveProcessing({ ...defaultProcessing, ...weaker })
    const reached = Promise.withResolvers<void>()
    answer = request => {
      if (!readTurns(request).length) return { read: {} }
      reached.resolve()
      return state === 'failed' ? 401 : null
    }
    const start = async (modelId: string) => {
      const { token } = await service.prepareAnalysis({ conversationId: '1', modelId })
      return service.confirmAnalysis({ token, requestId: 'privacy-' + modelId })
    }
    const task = await start('model')
    await Promise.race([reached.promise, service.idle()])
    if (state === 'stopped') await service.stopAnalysis(task.id)
    await service.idle()
    expect(requests).toHaveLength(2)
    expect(JSON.stringify(requests)).toContain(state === 'stopped' ? '示例甲' : 'Cedar!42')
    const before = repository.analysisContext(task.id)
    expect(before.task).toMatchObject({ state, modelId: 'model', analyzedMessages: 6 })
    await service.close()
    service = startService()
    await settings.saveProcessing(defaultProcessing)
    const provider = await settings.saveProvider({ name: '合成新服务', baseUrl: before.model.baseUrl, enabled: true })
    const model = await settings.saveModel({ providerId: provider.id, label: '合成新模型', model: 'other', contextWindow: 32000, maxTokens: 1000, enabled: true })
    answer = modelInsightMarkdown({ personal: '[你发了一条号码记录](cite:6)。', relationship: '[对方在聊天里约了见面](cite:3)。' })
    requests = []
    for (const replacement of [undefined, { modelId: model.id, version: model.version }]) {
      const result = await service.continueAnalysis(task.id, replacement).catch(error => error)
      await service.idle()
      expect(requests).toHaveLength(0)
      expect(result).toMatchObject({ code: 'PROCESSING_CHANGED', action: expect.stringContaining('消息处理') })
      expect(repository.analysisContext(task.id)).toMatchObject({ task: before.task, checkpoint: before.checkpoint })
    }
    const fresh = await start(model.id)
    await service.idle()
    expect(repository.getAnalysis(fresh.id).state).toBe('completed')
    expect(requests).toHaveLength(1)
    expect(JSON.stringify(requests)).toContain('[密码]')
    expect(JSON.stringify(requests)).not.toMatch(/示例甲|Cedar!42/)
  }, 20000)

  test('分页请求之间开启匿名化，后续模型请求在发送前停止', async () => {
    seedSources()
    await settings.saveProcessing({ ...defaultProcessing, anonymize: false })
    answer = request => {
      if (readTurns(request).length) return modelInsightMarkdown({ personal: '[你发了一条号码记录](cite:6)。', relationship: '[对方约见面](cite:3)。' })
      void settings.saveProcessing(defaultProcessing)
      return { read: {} }
    }
    const { token } = await service.prepareAnalysis({ conversationId: '1', modelId: 'model' })
    const task = await service.confirmAnalysis({ token, requestId: 'privacy-change' })
    await service.idle()
    expect(requests).toHaveLength(1)
    expect(repository.getAnalysis(task.id)).toMatchObject({ state: 'failed', error: expect.stringContaining('消息处理') })
  }, 20000)

  test('等待写入请求断点期间收紧隐私，放行模型请求前再次核对', async () => {
    seedSources()
    await settings.saveProcessing({ ...defaultProcessing, anonymize: false })
    const save = repository.saveInsightCheckpoint
    let changed = false
    repository.saveInsightCheckpoint = async (...args) => {
      if (args[4]?.usage.incomplete && !changed) {
        await settings.saveProcessing(defaultProcessing)
        changed = true
      }
      return save(...args)
    }
    const { token } = await service.prepareAnalysis({ conversationId: '1', modelId: 'model' })
    const task = await service.confirmAnalysis({ token, requestId: 'privacy-during-save' })
    await service.idle()
    expect(changed).toBe(true)
    expect(requests).toHaveLength(0)
    expect(repository.getAnalysis(task.id)).toMatchObject({ state: 'failed', error: expect.stringContaining('消息处理') })
  }, 20000)

  test('按游标读完一条长消息，模型只收到脱敏后的完整原文', async () => {
    const insert = store.writer.prepare("INSERT INTO messages(id,conversation_id,member_id,sender_kind,sender_name,kind,text,ordinal,sent_at_ms) VALUES(?,1,1,'member','本人','text',?,?,0)")
    const original = '邮箱是 sample@example.invalid。' + 'a '.repeat(50_000) + '明天见。'
    insert.run(1, original, 0)
    const fragments: string[] = []
    answer = request => {
      const page = readTurns(request).at(-1)?.result
      if (!page) return { read: {} }
      fragments.push(page.messages[0].text)
      if (page.nextCursor) return { read: { cursor: page.nextCursor } }
      return modelInsightMarkdown({ personal: '[你提出第二天碰面](cite:1)。', relationship: '[商量碰面](cite:1)。' })
    }
    const prepared = await service.prepareAnalysis({ conversationId: '1', modelId: 'model' })
    const task = await service.confirmAnalysis({ token: prepared.token, requestId: 'long-message-processing' })
    await service.idle()
    expect(repository.getAnalysis(task.id)).toMatchObject({ state: 'completed', analyzedMessages: 1 })
    expect(fragments.length).toBeGreaterThan(1)
    expect(fragments.join('')).toBe(original.replace('sample@example.invalid', '[邮箱]'))
    expect(JSON.stringify(requests)).not.toContain('sample@example.invalid')
  }, 20000)
})
