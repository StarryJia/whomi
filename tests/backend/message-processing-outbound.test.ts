import { afterEach, beforeAll, beforeEach, describe, expect, test } from 'vitest'
import { createServer } from 'node:http'
import { dirname } from 'node:path'
import { PiRuntime } from '../../electron/agent/runtime'
import { openStore } from '../../electron/data/db/open'
import { createAiRepository } from '../../electron/data/ai/repository'
import { prepareTurnProfile } from '../../electron/data/ai/turn-profile'
import { createSettingsRepository } from '../../electron/data/settings/repository'
import { createAiService } from '../../electron/main/ai-service'
import { temporaryStore } from './helpers'
import { completeModel, readTurns, sampleJudgments } from '../desktop/fixtures/pi-insight-model.mjs'
import type { InsightReadRequest } from '../../src/shared/insight-reader'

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
  let answer: string | ((request: ModelRequest) => string | { read: InsightReadRequest; note?: string })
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
      expect(userPayload(request, 0).references.map((ref: { sourceIds: string[] }) => ref.sourceIds)).toEqual([['1'], ['3']])
      expect(JSON.stringify(request)).not.toContain('未选中的回答')
    }
  }, 20000)

  function expectProcessedSources(messages: unknown[]) {
    expect(messages).toMatchObject([
      { id: '1', memberId: '3', sourceIds: ['1'], senderName: 'U3', text: '[授权令牌]' },
      { id: '2', memberId: '4', sourceIds: ['2'], senderName: 'U4', text: '[接口密钥]' },
      { id: '3', memberId: '5', sourceIds: ['3', '4'], senderName: 'U5', sentAtMs: 240_000, text: '小林约U5明天见。密码：[密码]，明早见\n[银行卡号] 123' },
      { id: '5', memberId: '2', sourceIds: ['5'], senderName: 'U2', text: '示例标题\nhttps://example.invalid' },
      { id: '6', memberId: '1', sourceIds: ['6'], senderName: 'U1', text: '[银行卡号] [银行卡号]' },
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
        references: [{ id: '1', text: '[手机号] [银行卡号]\n{"password":\n  "[密码]"}' }],
      })
    }
    expect(repository.turnContext(turn.id).references[0].text).toBe(reference)
  }, 20000)

  test('a resumed conversation sends processed history while retaining the original answer locally', async () => {
    answer = '示例甲 example@example.com 13800138000；password="Blue Bird 42!"'
    const first = await send('联系示例甲 example@example.com')
    expect(repository.getThread(threadId).turns[0].text).toBe(answer)
    await service.close()
    service = startService()
    await send('继续')
    expect(repository.turnContext(repository.getThread(threadId).turns[1].id).checkpoint).toBeTruthy()
    expect(requests).toHaveLength(2)
    expect(requests[1].messages.filter(message => message.role === 'assistant')).toEqual([
      { role: 'assistant', content: '示例甲 [邮箱] [手机号]；password="[密码]"' },
    ])
    expect(JSON.stringify(requests)).not.toMatch(/Blue Bird 42|example@example\.com|13800138000/)
    expect(repository.getThread(threadId).turns[0]).toMatchObject({ id: first.id, text: answer, prompt: '联系示例甲 example@example.com' })
  }, 20000)

  test('画像引文遵从本轮密码遮盖，保留同条消息里的普通原话', async () => {
    const processing = settings.get().processing
    await settings.saveProcessing({ ...processing, redact: false })
    store.writer.prepare("INSERT INTO messages(id,conversation_id,member_id,sender_kind,sender_name,kind,text,ordinal,sent_at_ms) VALUES(1,1,1,'member','本人','text',?,0,0)")
      .run('password: TeaRoom7，周五一起去。password: OtherKey6。稍后又说了 TeaRoom7。密码是 HeaderOnly3。password: "Notice Only 9"。密码是 SceneValue7。')
    const prepared = await repository.prepareAnalysis({ conversationId: '1', modelId: 'model' })
    const task = await repository.confirmAnalysis({ token: prepared.token, requestId: 'profile-quotes' })
    const [ref] = repository.analysisContext(task.id).snapshot.sources
    await repository.saveInsightCheckpoint(task.id, 'done', [ref.messageId])
    await repository.completeAnalysis(task.id, { format: 'conversation-insights-v1', limitations: [], relationship: [],
      safetyNotice: '对方要求交出 OtherKey6 和 Notice Only 9。',
      citations: [{ id: 'meeting', conversationId: '1', sources: [ref] }],
      aboutYou: [{ heading: '收到 TeaRoom7 和 HeaderOnly3', content: [{ text: 'TeaRoom7', citationId: 'meeting' }, { text: '周五一起去', citationId: 'meeting' }] }],
      judgments: [{ dimension: 'JP', direction: 'J', text: '你说「TeaRoom7」，又约「周五一起去」。',
        supportingSources: [{ ...ref, excerpts: ['TeaRoom7', '周五一起去'] }], counterexampleSources: [], alternativeExplanations: [], limitations: [] },
      { dimension: 'SN', direction: 'S', text: '你也曾提到“OtherKey6”。',
        supportingSources: [ref], counterexampleSources: [], alternativeExplanations: [], limitations: [] },
      { dimension: 'TF', direction: null, text: '你约在周五碰面，并确认使用 SceneValue7。',
        content: [{ text: '你约在周五碰面，并确认使用 SceneVal', citationId: 'meeting' }, { text: 'ue7。' }],
        supportingSources: [ref], counterexampleSources: [], alternativeExplanations: [], limitations: [] }] })

    await settings.saveProcessing({ ...processing, redact: true, rules: ['password'] })
    const profile = repository.getReport(task.id)
    const scene = profile.judgments![2]
    scene.content![0].quoteMessageId = ref.messageId
    prepareTurnProfile(store.reader, 1n, profile, settings.get().processing)
    expect(scene.content).toEqual([{ text: '你约在周五碰面，并确认使用 [已遮盖]', citationId: 'meeting' }, { text: '。' }])
    expect(scene.text).toBe('你约在周五碰面，并确认使用 [已遮盖]。')
    expect(repository.getReport(task.id).aboutYou[0].content[1]).toMatchObject({ quoteMessageId: ref.messageId })
    await send('一起做过什么？')
    const outgoing = JSON.stringify(requests[0])
    expect(outgoing).not.toContain('TeaRoom7')
    expect(outgoing).not.toContain('OtherKey6')
    expect(outgoing).not.toMatch(/HeaderOnly3|Notice Only 9/)
    expect(outgoing).not.toMatch(/SceneVal|ue7/)
    expect(outgoing).toContain('你约在周五碰面，并确认使用 [已遮盖]')
    expect(outgoing).not.toContain('excerpts')
    expect(outgoing).not.toMatch(/quoteMessageId/)
    expect(outgoing).toContain('周五一起去')
    expect(outgoing).toContain('收到 [已遮盖] 和 [已遮盖]')
    expect(outgoing).toContain('对方要求交出 [已遮盖] 和 [已遮盖]。')
    expect(repository.getReport(task.id).aboutYou[0].heading).toBe('收到 TeaRoom7 和 HeaderOnly3')
    expect(repository.getReport(task.id).safetyNotice).toContain('Notice Only 9')
    expect(repository.getReport(task.id).judgments![0].text).toContain('TeaRoom7')
    expect(repository.getReport(task.id).judgments![2].content![0].text).toContain('SceneVal')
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
      return JSON.stringify({
        aboutYou: [{ content: [{ text: '你发了一条号码记录。', citationId: 'a' }] }],
        relationship: [{ content: [{ text: '对方在聊天里约了见面。', citationId: 'b' }] }],
        citations: [{ id: 'a', messageIds: ['6'] }, { id: 'b', messageIds: ['3'] }],
        judgments: sampleJudgments(), limitations: [],
      })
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

  test('长消息分片中的事件摘录必须同时出现在原文和发给模型的片段中', async () => {
    const insert = store.writer.prepare("INSERT INTO messages(id,conversation_id,member_id,sender_kind,sender_name,kind,text,ordinal,sent_at_ms) VALUES(?,1,1,'member','本人','text',?,?,0)")
    insert.run(1, '邮箱是 sample@example.invalid。明天见。' + 'a '.repeat(50_000), 0)
    insert.run(2, '晚点联系。', 1)
    const firstFragmentPrompts: string[] = []
    answer = request => {
      const content = request.messages.findLast(message => message.role === 'user')!.content
      const prompt = typeof content === 'string' ? content : content.map(part => part.text).join('')
      if (prompt.startsWith('阶段证据卡')) {
        const transcript = prompt.split('transcript:\n')[1]
        const events = []
        if (transcript.includes('明天见。')) {
          firstFragmentPrompts.push(transcript)
          const text = firstFragmentPrompts.length === 1 ? '邮箱是 [邮箱]' : '明天见。'
          events.push({ summary: '约定见面', options: '', selfChoice: '', counterpartResponse: '', messageIds: ['1'],
            excerpts: [{ messageId: '1', text }] })
        }
        return JSON.stringify({ period: '会面', events, selfSignals: [] })
      }
      const section = [{ content: [{ text: '你提出第二天碰面', citationId: 'c' }] }]
      return JSON.stringify({ aboutYou: section, relationship: section, citations: [{ id: 'c', messageIds: ['1'] }],
        judgments: sampleJudgments() })
    }
    const prepared = await service.prepareAnalysis({ conversationId: '1', modelId: 'model' })
    const task = await service.confirmAnalysis({ token: prepared.token, requestId: 'segment-quote-processing' })
    await service.idle()
    expect(repository.getAnalysis(task.id)).toMatchObject({ state: 'completed' })
    expect(firstFragmentPrompts).toHaveLength(2)
    expect(firstFragmentPrompts[0]).toContain('[片段 0-')
    expect(firstFragmentPrompts[1]).toContain('避开脱敏标记')
    expect(repository.listInsightEvidenceCards(task.id)[0].data.events[0].excerpts).toEqual([{ messageId: '1', text: '明天见。' }])
    expect(JSON.stringify(requests)).not.toContain('sample@example.invalid')
  }, 20000)
})
