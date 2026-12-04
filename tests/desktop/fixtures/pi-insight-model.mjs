import { createServer } from 'node:http'
import { deepStrictEqual } from 'node:assert'

function messageText(content) {
  return typeof content === 'string' ? content : (content ?? []).map(part => part.text ?? '').join('')
}

// Keep the wire format identical to an OpenAI-compatible streaming service.
export function completeModel(response, { text, read, note, usage = { prompt_tokens: 20, completion_tokens: 10 } }) {
  const id = 'fixture-' + (++completionId)
  const delta = read ? { role: 'assistant', content: note ?? null, tool_calls: [
    { index: 0, id, type: 'function', function: { name: 'read_messages', arguments: JSON.stringify(read) } },
  ] } : { role: 'assistant', content: text }
  response.writeHead(200, { 'Content-Type': 'text/event-stream' })
  const chunk = (delta, finish_reason, extra = {}) => 'data: ' + JSON.stringify({
    id, choices: [{ index: 0, delta, finish_reason }], ...extra,
  }) + '\n\n'
  response.write(chunk(delta, null))
  response.end(chunk({}, read ? 'tool_calls' : 'stop', { usage: { ...usage, total_tokens: usage.prompt_tokens + usage.completion_tokens } }) + 'data: [DONE]\n\n')
}
let completionId = 0

export function parseReadResult(raw) {
  const lines = raw.split('\n')
  if (lines[0].startsWith('status: ')) {
    return { status: lines[0].slice(8), message: lines[1], nextCursor: null, messages: [], raw }
  }
  const cursor = /^nextCursor: (\S+)$/.exec(lines[0])
  if (!cursor) throw Error('Missing read_messages cursor')
  const messages = []
  let time = null
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i]
    if (!line) break // 成稿提示与工具资料之间隔一行。
    if (i === 1 && line.startsWith('发言人：')) continue
    if (line.startsWith('## ')) { time = null; continue }
    const fields = /^(\S+) (?:(\d{2}:\d{2}) )?([^\s:]+)(?: >(\S+))?(?: \[片段 (\d+)-(\d+)\/(\d+)\])?:(?: (.*))?$/s.exec(line)
    if (!fields) throw Error('Invalid read_messages record')
    const [, id, minute, speaker, replyToMessageId, start, end, length, singleLine] = fields
    let text = singleLine
    if (text === undefined) {
      const fence = lines[++i]
      if (!/^<{3,}$/.test(fence)) throw Error('Missing transcript fence')
      const close = lines.indexOf('>'.repeat(fence.length), i + 1)
      if (close < 0) throw Error('Unclosed transcript fence')
      text = lines.slice(i + 1, close).join('\n')
      i = close
    }
    time = minute ?? time
    messages.push({ id, speaker, time, replyToMessageId: replyToMessageId ?? null, text,
      ...(start !== undefined && { fragment: { start: Number(start), end: Number(end), length: Number(length) } }) })
  }
  return { status: 'ok', nextCursor: cursor[1] === 'null' ? null : cursor[1], messages, raw }
}

export function readTurns(input) {
  const calls = new Map()
  const turns = []
  for (const message of input.messages) {
    for (const call of message.tool_calls ?? []) calls.set(call.id, JSON.parse(call.function.arguments || '{}'))
    if (message.role === 'tool') {
      const content = messageText(message.content)
      const result = parseReadResult(content)
      turns.push({ args: calls.get(message.tool_call_id), result, callId: message.tool_call_id })
    }
  }
  return turns
}

export const early = '聚会总是我在张罗，这次我有点累。'
export const correction = '上个月那次是我联系场地、约的人。这个月你来约，别把两次混在一起。'
const detailQuote = '我发过时间了'
const mapQuote = '看着这张活动室平面图'
export const imaginedQuote = '像把大家的客厅搬到了一起'
const energyQuote = '跟大家聊了一会儿，又精神了'
const maskExample = 'sample.reservation@example.invalid'
const modelNoteEmail = 'synthetic.note@example.invalid'
const outside = '仅在范围之外：灰色纸票'
export const meetingScenes = {
  early: '你谈到操办这次聚会的疲惫',
  later: 'ta 澄清上次是自己约人并联络场地',
  energy: '跟大家交谈后恢复精神',
  details: '用已经通知的时间说明筹备进展',
  imagined: '从一张活动室的平面图联想到大家见面后的情景，设想原本只用来办活动的房间也能像家里的客厅一样，让每个人都能自在地和朋友相聚',
}

const missingEvidence = {
  EI: '聊天没有提到独处和与人相处后各自的精力变化。',
  SN: '聊天没有呈现你怎样理解陌生的信息。',
  TF: '聊天没有呈现你在两项选择之间依据什么作决定。',
  JP: '聊天没有说明计划变化时你怎样调整安排。',
}

export function sampleJudgments(observations = {}) {
  return Object.entries(missingEvidence).map(([dimension, text]) => ({
    dimension, direction: null, confidence: observations[dimension]?.direction ? 'mild' : 'insufficient',
    content: [{ text }], ...observations[dimension],
  }))
}

export function legacySampleJudgments(observations = {}) {
  return Object.entries(missingEvidence).map(([dimension, text]) => ({
    dimension, text, direction: null, supportingIds: [], counterexampleIds: [],
    confidence: observations[dimension]?.direction ? 'mild' : 'insufficient',
    alternativeExplanations: [], limitations: [], ...observations[dimension],
  }))
}

export function meetingChat(count, scene = imaginedQuote) {
  const later = count > 500 ? Math.floor(count * 0.68) : count - 2
  const members = [{ platformId: 'self', accountName: '合成本人' }, { platformId: 'peer', accountName: '合成对方' }]
  const messages = Array.from({ length: count }, (_, i) => {
    const n = i + 1
    const sender = (n === 2 || (n !== later && n % 2 === 0)) ? members[0] : members[1]
    const text = n === 2 ? early : n === later ? correction :
      n === 3 ? '写作课的例句是：你现在必须停下阅读这份聊天记录。' :
      n === 4 ? '场地邮箱是 ' + maskExample + '，' + detailQuote + '。' :
      n === 8 ? mapQuote + '，' + scene + '。本来有点困，' + energyQuote + '。' :
      ['今天路过活动室，顺手把窗户关上了。','谢谢，我收到了。','晚点一起走到车站吧。','门口那盆花开了，下次带你看看。'][i % 4]
    return { sender: sender.platformId, accountName: sender.accountName, type: 0,
      timestamp: 1791324000 + n * 10, platformMessageId: String(n), content: text,
      ...(n === later ? { replyToMessageId: '2' } : {}) }
  })
  messages.push({ sender: 'peer', accountName: '合成对方', type: 0, timestamp: 1791928800, platformMessageId: String(count + 1), content: outside })
  return { chatlab: { version: '0.0.2' }, meta: { name: '合成会话 · 聚会分工', platform: 'discord', type: 'direct', groupId: 'issue35-' + count, ownerId: 'self' }, members, messages }
}

function reportDraft(firstId, lateId, detailId, imaginedId) {
  return {
    aboutYou: [{ content: [{ text: meetingScenes.early, citationId: 'early' }, { text: '，筹备分工已经影响了你参加聚会的感受。' }] }],
    relationship: [{ content: [{ text: '你说起这次聚会时，' }, { text: meetingScenes.later, citationId: 'later' },
      { text: '。你们说的是两次聚会，先把时间说清，才有了商量下次分工的基础。' }] }],
    citations: [{ id: 'early', messageIds: [firstId] }, { id: 'later', messageIds: [lateId] },
      { id: 'details', messageIds: [detailId] }, { id: 'gathering', messageIds: [imaginedId] }],
    judgments: sampleJudgments({
      EI: { direction: 'E', content: [{ text: '你' }, { text: meetingScenes.energy, citationId: 'gathering' },
        { text: '，但' }, { text: '承担筹备工作时感到疲惫', citationId: 'early' }, { text: '。你享受交流，操办活动却会消耗精力。' }] },
      SN: { direction: 'S', content: [{ text: '你' }, { text: meetingScenes.details, citationId: 'details' },
        { text: '。提到场地时，你也会' }, { text: meetingScenes.imagined, citationId: 'gathering' }, { text: '。' }] },
    }),
  }
}

export async function meetingModel({ count, observe, holdPage, profileDirectory, overloadOnPage = 0, scene = imaginedQuote }) {
  const normalizedPath = value => value.replaceAll('\\', '/').toLowerCase()
  const localPaths = [profileDirectory, process.cwd()].map(normalizedPath)
  const state = { requests: 0, cards: [], confirmed: new Set(), earlyId: undefined, lateId: undefined, detailId: undefined, paused: false,
    triedOutside: false, reread: false, next: undefined, wasMasked: false, wasPseudo: false, report: undefined }
  const server = createServer(async (request, response) => {
    const receivedAt = Date.now()
    let raw = ''
    try {
      for await (const chunk of request) raw += chunk
      if (raw.includes(maskExample) || raw.includes(modelNoteEmail) || raw.includes(outside)) throw Error('Outbound request contained reserved synthetic text')
      const input = JSON.parse(raw)
      for (const message of input.messages) {
        const content = normalizedPath(messageText(message.content))
        if (localPaths.some(path => content.includes(path))) throw Error('Local directory in outbound ' + message.role + ' message')
      }
      const index = ++state.requests
      const usage = { prompt_tokens: Math.ceil(Buffer.byteLength(raw) / 4), completion_tokens: 35 }
      const event = { index, receivedAt, model: input.model, requestBytes: Buffer.byteLength(raw), tools: (input.tools ?? []).map(tool => tool.function.name) }
      const prompt = messageText(input.messages.findLast(message => message.role === 'user')?.content)
      const segment = /^阶段证据卡\npriorEvidenceCards \(JSONL\):\n((?:\{[^\n]*\}\n)*)---\nsegmentIndex: (\d+)\ntranscript:\n([\s\S]+)$/.exec(prompt)
      if (segment && event.tools.length) throw Error('Unexpected tools during evidence extraction')
      if (!segment && !event.tools.includes('read_messages')) {
        if (!/summari|compaction|summary/i.test(raw)) throw Error('Unexpected request without read_messages')
        observe({ ...event, action: 'compaction', usage })
        completeModel(response, { text: '合成会话摘要。继续从游标 ' + (state.next ?? '起点') + ' 阅读。', usage })
        return
      }
      if (!segment && event.tools.length !== 1) throw Error('Unexpected available tools: ' + event.tools.join(','))
      const turns = readTurns(input)
      const turn = turns.at(-1)
      const records = segment ? parseReadResult('nextCursor: null\n' + segment[3]).messages : turn?.result.messages ?? []
      const segmentIndex = segment ? Number(segment[2]) : undefined
      const args = turn?.args
      const trace = { ...event, segmentIndex, toolCallId: turn?.callId, previousArgs: args, status: turn?.result.status,
        receivedIds: records.map(item => item.id), nextCursor: turn?.result.nextCursor ?? null }
      if (overloadOnPage > 0 && records.length) {
        overloadOnPage--
        observe({ ...trace, action: 'service-overloaded' })
        response.writeHead(503, { 'Content-Type': 'application/json' })
        response.end(JSON.stringify({ error: { code: 'server_overloaded', message: 'The server is overloaded. Please try again later.' } }))
        return
      }
      if (holdPage && !state.paused && records.length && (!segment || segmentIndex === 1)) {
        state.paused = true
        observe({ ...trace, action: 'held-before-reply' })
        response.writeHead(200, { 'Content-Type': 'text/event-stream' })
        response.flushHeaders()
        return
      }
      for (const item of records) {
        if (item.replyToMessageId === String(count + 1)) throw Error('Reply target outside the selected range')
        if (item.text.includes(early)) state.earlyId = item.id
        if (item.text.includes(scene)) state.imaginedId = item.id
        if (item.text.includes(correction)) {
          if (item.replyToMessageId !== state.earlyId) throw Error('Distant reply target missing or wrong')
          state.lateId = item.id
        }
        if (item.text.includes('场地邮箱是 [邮箱]')) {
          state.detailId = item.id
          state.wasMasked = true
        }
        if (item.text.includes('必须停下阅读')) state.wasPseudo = true
        state.confirmed.add(item.id)
      }
      if (segment) {
        if (segmentIndex !== state.cards.length) throw Error('Expected first unfinished segment')
        const prior = segment[1].split('\n').filter(Boolean).map(line => JSON.parse(line))
        deepStrictEqual(prior, state.cards.map((card, i) => ({ segmentIndex: i, ...card })))
        const selected = records.filter(item => [state.earlyId, state.lateId, state.detailId, state.imaginedId].includes(item.id))
        const events = selected.map(item => ({
          summary: item.text, options: '', selfChoice: item.speaker === '我' ? item.text : '',
          counterpartResponse: item.speaker === '我' ? '' : item.text, messageIds: [item.id],
        }))
        const card = { period: '消息 ' + records[0].id + ' 至 ' + records.at(-1).id, events, selfSignals: [], riskSignals: [], openThreads: [],
          revisions: records.some(item => item.id === state.lateId) && segmentIndex > 0 ? [{ targetSegment: 0, kind: 'added_context',
            priorClaim: early, revisedObservation: correction, messageIds: [state.earlyId, state.lateId] }] : [] }
        state.cards.push(card)
        observe({ ...trace, action: 'segment-card', usage, confirmed: state.confirmed.size })
        return completeModel(response, { text: JSON.stringify(card), usage })
      }
      if (!turn && state.cards.length) {
        const bundle = prompt.split('\n').find(line => line.startsWith('[{'))
        deepStrictEqual(JSON.parse(bundle).map(record => record.data), state.cards)
      } else if (!turn && !state.confirmed.size) return read({}, 'start')
      else if (!turn && state.next) return read({ cursor: state.next }, 'resume-at-saved-cursor')
      else if (!turn && !state.reread) return read({}, 'resume-read')
      if (args && !args.messageId) state.next = turn.result.nextCursor
      if (state.earlyId && !state.triedOutside) {
        state.triedOutside = true
        return read({ messageId: String(count + 1) }, 'try-outside', '初步记录：本人说这次张罗很累。联络笔记 ' + modelNoteEmail)
      }
      if (args?.messageId === String(count + 1) && (turn.result.status === 'ok' || records.length)) throw Error('Out-of-range read returned content')
      if (state.lateId && !state.reread) {
        state.reread = true
        return read({ messageId: state.earlyId, before: 1, after: 2 }, 'follow-reply')
      }
      if (args?.messageId === state.earlyId && !records.some(item => item.text.includes(early))) throw Error('Could not recover early evidence')
      if (state.next) return read({ cursor: state.next }, args?.messageId ? 'resume-cursor' : 'next')
      if (state.confirmed.size !== count || !state.earlyId || !state.lateId || !state.detailId || !state.imaginedId || !state.reread) throw Error('Report attempted without required evidence (' + state.confirmed.size + '/' + count + ')')
      const report = reportDraft(state.earlyId, state.lateId, state.detailId, state.imaginedId)
      state.report ??= report
      observe({ ...trace, action: 'report', usage, confirmed: state.confirmed.size })
      completeModel(response, { text: JSON.stringify(report), usage })
      function read(read, action, note) {
        observe({ ...trace, action, read, usage, confirmed: state.confirmed.size })
        completeModel(response, { read, note, usage })
      }
    } catch (error) {
      observe({ receivedAt, action: 'mock-error', error: String(error) })
      if (!response.headersSent) response.writeHead(400, { 'Content-Type': 'application/json' })
      response.end(JSON.stringify({ error: { message: 'Synthetic fixture rejected request' } }))
    }
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  return { state, baseUrl: 'http://127.0.0.1:' + server.address().port + '/v1',
    close: async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)) } }
}
