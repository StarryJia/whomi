import { once } from 'node:events'
import { createServer } from 'node:http'
import { json } from 'node:stream/consumers'
import { setTimeout as wait } from 'node:timers/promises'
import { sampleInsight, stories } from '../../src/dev/style-lab/stories.ts'
import { attachedTranscript, completeModel, markdownInsightDraft, readTurns } from '../../tests/desktop/fixtures/pi-insight-model.mjs'

const model = 'whomi-lab'

function dialogue(prompt) {
  if (prompt === 'OK') return 'OK'
  const { references = [] } = prompt.startsWith('{"question"') ? JSON.parse(prompt) : {}
  const story = references.length && stories.find(story => references.every(item =>
    story.lines.some((line, i) => line === item.text && item.isSelf === (i % 2 === 1))))
  const reply = story
    ? story.observation + '\n\n' + story.focus
    : references.length
      ? '已收到这次引用的消息。可以回到原文，看看对方在这之前说了什么，又是怎样回应的。'
      : '试着在左侧选中一两条原文，带着它们继续提问。这里可以体验引用和对话记录，回复由本机提供，不会进行真实推理。'
  return '本机模拟回复\n\n' + reply
}

function insight(input, prompt) {
  const turns = readTurns(input)
  const page = turns.at(-1)?.result ?? attachedTranscript(input)
  if (!page) {
    const cursor = /"resumeCursor":"([^"]+)"/.exec(prompt)?.[1]
    return { read: cursor ? { cursor } : {} }
  }
  if (page.status === 'insufficient_capacity') return { read: turns.at(-1).args }
  if (page.nextCursor) return { read: { cursor: page.nextCursor } }
  const messages = turns.length ? turns.flatMap(turn => turn.result.messages) : page.messages
  const story = stories.find(({ lines }) => lines.length === messages.length && lines.every((line, i) =>
    line === messages[i].text && (messages[i].speaker === '我') === (i % 2 === 1)))
  if (story) return { text: markdownInsightDraft(sampleInsight(story, messages.map(item => item.id))) }

  // 自行导入、截取日期范围或更换本人后，仍可回看原文，但不套用样例的人格判断。
  const self = messages.find(item => item.speaker === '我')
  const first = messages[0]
  return { text: markdownInsightDraft({
    observations: {
      EI: '本机模拟服务不评估社交倾向。', SN: '感知方式未评估。',
      TF: '处事风格未评估。', JP: '统筹习惯未评估。',
    },
    personal: self && `点击[你的一条发言](cite:${self.id})，可以核对它前后的消息。`,
    relationship: first && `本机模拟报告仅演示[查看对话原文](cite:${first.id})，未分析双方的互动方式。`,
  }) }
}

export async function startModel(port = 0) {
  const server = createServer(async (request, response) => {
    function send(status, data) {
      response.writeHead(status, { 'Content-Type': 'application/json' })
      response.end(JSON.stringify(data))
    }
    if (request.method === 'GET' && request.url === '/v1/models') {
      return send(200, { data: [{ id: model, label: 'Whomi 本机模拟', context_length: 128000, max_output_tokens: 8192 }] })
    }
    if (request.method !== 'POST' || request.url !== '/v1/chat/completions') {
      return send(404, { error: { message: '请使用 OpenAI Chat Completions 协议。' } })
    }
    try {
      const input = await json(request)
      if (input.model !== model) return send(404, { error: { message: '请在本机模拟服务中选择 ' + model + '。' } })
      const content = input.messages.findLast(message => message.role === 'user').content
      const prompt = typeof content === 'string' ? content : content.map(part => part.text).join('')
      const analysis = input.tools?.some(tool => tool.function.name === 'read_messages')
      const result = analysis ? insight(input, prompt) : { text: dialogue(prompt) }
      // 留出停止回答和暂停洞察的操作时间。
      if (!result.read && prompt !== 'OK') await wait(analysis ? 2500 : 1500)
      if (!response.destroyed) completeModel(response, result)
    } catch {
      send(400, { error: { message: '本机模拟服务无法读取这次请求。' } })
    }
  })
  server.listen({ host: '127.0.0.1', port })
  await once(server, 'listening')
  return {
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
    model,
    async close() {
      await new Promise(resolve => { server.close(resolve); server.closeAllConnections() })
    },
  }
}
