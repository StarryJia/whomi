import { expect, test } from 'vitest'
import { existsSync } from 'node:fs'
import { createServer } from 'node:http'
import { modelInsightMarkdown } from './insight-report-fixture'
import type { InsightEvidenceCard } from '../../electron/data/ai/insight-evidence-card'
import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { PiRuntime } from '../../electron/agent/runtime'
import { createAiRepository } from '../../electron/data/ai/repository'
import { openStore } from '../../electron/data/db/open'
import { createAiService } from '../../electron/main/ai-service'
import { completeModel, meetingChat, readTurns, parseReadResult, early, correction, imaginedQuote } from '../desktop/fixtures/pi-insight-model.mjs'
import { temporaryStore } from './helpers'

async function meetingModel(count: number, directory: string) {
  const confirmed = new Set<string>(), cards: InsightEvidenceCard[] = [], errors: string[] = []
  let first = '', late = '', detail = '', imagined = '', reread = false, overloads = 0
  let checkedOutside = false
  const server = createServer(async (request, response) => {
    try {
      let body = ''
      for await (const chunk of request) body += chunk
      for (const hidden of ['sample.reservation@example.invalid', '仅在范围之外：灰色纸票',
        'synthetic.note@example.invalid', directory]) expect(body).not.toContain(hidden)
      const input = JSON.parse(body)
      const user = input.messages.findLast((message: { role: string }) => message.role === 'user').content
      const prompt = typeof user === 'string' ? user : user.map((part: { text?: string }) => part.text ?? '').join('')
      const segment = /^阶段证据卡\npriorEvidenceCards \(JSONL\):\n([\s\S]*?)---\nsegmentIndex: (\d+)\ntranscript:\n([\s\S]*)$/.exec(prompt)
      const turn = readTurns(input).at(-1)
      const rows: { id: string; text: string; replyToMessageId: string | null }[] = segment
        ? parseReadResult('nextCursor: null\n' + segment[3]).messages : turn?.result.messages ?? []
      if (segment && count > 8 && !overloads) {
        overloads++
        response.writeHead(503, { 'Content-Type': 'application/json' })
        response.end(JSON.stringify({ error: { code: 'server_overloaded', message: 'The server is overloaded. Please try again later.' } }))
        return
      }
      for (const row of rows) {
        expect(row.replyToMessageId).not.toBe(String(count + 1))
        if (row.text.includes(early)) first = row.id
        if (row.text.includes(correction)) { expect(row.replyToMessageId).toBe(first); late = row.id }
        if (row.text.includes('场地邮箱是 [邮箱]')) detail = row.id
        if (row.text.includes(imaginedQuote)) imagined = row.id
        confirmed.add(row.id)
      }
      if (segment) {
        expect(input.tools ?? []).toHaveLength(0)
        expect(Number(segment[2])).toBe(cards.length)
        expect(segment[1].trim().split('\n').filter(Boolean).map(line => JSON.parse(line)))
          .toEqual(cards.map((card, index) => ({ segmentIndex: index, ...card })))
        const card = { period: rows[0].id + ' 至 ' + rows.at(-1)!.id, events: rows.filter(row => [first, late, detail, imagined].includes(row.id))
          .map(row => ({ summary: row.text, options: '', selfChoice: '', counterpartResponse: '', messageIds: [row.id] })),
          selfSignals: [], revisions: [], riskSignals: [], openThreads: [] }
        cards.push(card)
        return completeModel(response, { text: JSON.stringify(card) })
      }
      expect(input.tools.map((tool: { function: { name: string } }) => tool.function.name)).toEqual(['read_messages'])
      if (!turn && !cards.length) return completeModel(response, { read: {} })
      if (!turn) {
        const bundle = JSON.parse(prompt.split('\n').find((line: string) => line.startsWith('[{'))!)
        expect(bundle.map((record: { data: InsightEvidenceCard }) => record.data)).toEqual(cards)
      }
      if (turn?.result.nextCursor) return completeModel(response, { read: { cursor: turn.result.nextCursor } })
      if (!checkedOutside) {
        checkedOutside = true
        return completeModel(response, { read: { messageId: String(count + 1) }, note: '核对范围。synthetic.note@example.invalid' })
      }
      if (!reread) {
        expect(turn.result.status).toBe('out_of_scope')
        reread = true
        return completeModel(response, { read: { messageId: first, before: 1, after: 2 } })
      }
      expect(rows.some(row => row.id === first)).toBe(true)
      expect(confirmed.size).toBe(count)
      expect([first, late, detail, imagined].every(Boolean)).toBe(true)
      return completeModel(response, { text: modelInsightMarkdown({
        personal: '[操办聚会让你感到疲惫](cite:' + first + ')。',
        relationship: '[ta 澄清两次活动的分工](cite:' + late + ')。',
        dimensions: { EI: 'E / mild', SN: 'S / mild' },
        observations: { EI: '[与大家相聚后恢复精神](cite:' + imagined + ')。',
          SN: '[你先核对已通知的时间](cite:' + detail + ')。' },
      }) })
    } catch (error) {
      errors.push(String(error))
      response.writeHead(400, { 'Content-Type': 'application/json' })
      response.end(JSON.stringify({ error: { message: 'Synthetic fixture rejected request' } }))
    }
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  return { baseUrl: 'http://127.0.0.1:' + (server.address() as { port: number }).port + '/v1', confirmed, cards, errors,
    get reread() { return reread }, get overloads() { return overloads },
    async close() { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())) } }
}

test.each([8, 4600])('从服务入口发送 %i 条合成原文，按时段提取并用真实 Pi 阅读工具回查', async count => {
  const temp = temporaryStore(), directory = dirname(temp.path)
  const store = openStore(temp.path)
  const ai = createAiRepository(store, async operation => operation())
  const provider = await meetingModel(count, directory)
  const errors: unknown[] = []
  const service = createAiService({ storage: (method, args) => Reflect.apply(Reflect.get(ai, method), ai, args),
    secrets: { encrypt: String, decrypt: String }, runtime: new PiRuntime(directory), dataDirectory: directory,
    writeInsightTrace: count === 8, log: entry => { if (entry.event === 'insight.failed' || entry.event === 'persist.failed') errors.push(entry.err) } })
  try {
    const db = store.writer
    db.exec(`INSERT INTO conversations(id,title,kind,created_at_ms) VALUES(1,'聚会','direct',0);
      INSERT INTO source_conversations(id,conversation_id,platform,namespace) VALUES(1,1,'example','聚会');
      INSERT INTO memberships(id,conversation_id,source_conversation_id,source_key,display_name) VALUES
        (1,1,1,'self','合成本人'),(2,1,1,'peer','合成对方');
      INSERT INTO self_confirmations(conversation_id,member_id,status,source) VALUES(1,1,'confirmed','user')`)
    const insert = db.prepare(`INSERT INTO messages(id,conversation_id,member_id,sender_kind,sender_name,kind,text,sent_at_ms,ordinal)
      VALUES(?,1,?,'member',?,'text',?,?,?)`)
    db.transaction(() => {
      for (const [i, row] of meetingChat(count).messages.entries()) {
        insert.run(i + 1, row.sender === 'self' ? 1 : 2, row.accountName, row.content, row.timestamp * 1000, i)
        if (row.replyToMessageId) {
          db.prepare("INSERT INTO message_keys VALUES(1,'聚会',?,?)").run(row.replyToMessageId, Number(row.replyToMessageId))
          db.prepare(`INSERT INTO message_replies(message_id,conversation_id,target_message_id,original_id,id_namespace,state)
            VALUES(?,1,?,?,'聚会','resolved')`).run(i + 1, Number(row.replyToMessageId), row.replyToMessageId)
        }
      }
      db.prepare("INSERT INTO message_keys VALUES(1,'聚会',?,?)").run(String(count + 1), count + 1)
      db.prepare(`INSERT INTO message_replies(message_id,conversation_id,target_message_id,original_id,id_namespace,state)
        VALUES(1,1,?,?,'聚会','resolved')`).run(count + 1, String(count + 1))
    })()
    await ai.saveModel({ id: 'm', label: '测试模型', model: 'fixture', baseUrl: provider.baseUrl, enabled: true, contextWindow: null, maxTokens: null })
    const { token } = await service.prepareAnalysis({ modelId: 'm', conversationId: '1',
      scope: { kind: 'dates', timezone: 'Asia/Shanghai', startDate: '2026-10-07', endDate: '2026-10-07' } })
    const { id } = await service.confirmAnalysis({ token, requestId: 'meeting' })
    await service.idle()
    expect(provider.errors).toEqual([])
    expect(errors).toEqual([])
    expect(ai.getAnalysis(id)).toMatchObject({ state: 'completed', analyzedMessages: count })
    expect(provider.confirmed.size).toBe(count)
    expect(provider.reread).toBe(true)
    const cards = ai.listInsightEvidenceCards(id)
    const path = join(directory, 'ai-runtime', 'insight-traces', 'task-' + id + '.json')
    if (count === 8) {
      expect(cards).toHaveLength(0)
      expect(JSON.parse(await readFile(path, 'utf8'))).toMatchObject({
        pipeline: 'pi-insight-v1', totalMessages: 8, timeCoverage: { correctionTriggered: false, final: { totalCitations: 4 } },
      })
    } else {
      expect(cards.length).toBeGreaterThan(1)
      expect(cards.map(card => card.data)).toEqual(provider.cards)
      expect(provider.overloads).toBe(1)
      expect(existsSync(path)).toBe(false)
    }
  } finally {
    await service.close()
    await provider.close()
    store.close()
    temp.cleanup()
  }
}, 60000)
