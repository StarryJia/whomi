import type { InsightReadMessage, InsightReadPage } from '../../src/shared/insight-reader'

export function estimateTranscriptTokens(text: string | number): number {
  return Math.ceil((typeof text === 'number' ? text : Buffer.byteLength(text, 'utf8')) / 2.5)
}

export function formatInsightReadPage(page: InsightReadPage): string {
  return page.status === 'ok'
    ? `nextCursor: ${page.nextCursor}\n${page.transcript}`
    : `status: ${page.status}\n${page.message}`
}

const simpleName = /^[\p{L}\p{M}\p{N}_-]+$/u

function legendName(name: string) {
  return simpleName.test(name) ? name : JSON.stringify(name).replace(/[\u2028\u2029]/g, ch => '\\u' + ch.charCodeAt(0).toString(16))
}

type TranscriptHeader = Omit<InsightReadMessage, 'text'>
export type MeasuredInsightMessage = TranscriptHeader & { bodyBytes: number }

function speakers(messages: readonly TranscriptHeader[]) {
  const self = new Set<string>()
  const peers = new Set<string>()
  for (const message of messages) (message.isSelf ? self : peers).add(message.senderName)
  const entries = self.size ? [`我=本人(${[...self].map(legendName).join('、')})`] : []
  const labels = new Map<string, string>()
  let number = 0
  for (const name of peers) {
    let label = name
    if (peers.size === 1) label = 'ta'
    else if (name === '我' || !simpleName.test(name)) {
      do { label = '人' + ++number } while (peers.has(label))
    }
    labels.set(name, label)
    entries.push(peers.size > 1 && label === name ? label : label + '=' + legendName(name))
  }
  return { entries, labels }
}

function dateFormatters(timezone: string) {
  const dateOptions = { year: 'numeric', month: '2-digit', day: '2-digit' } as const
  let date: Intl.DateTimeFormat
  try {
    date = new Intl.DateTimeFormat('en-CA', { ...dateOptions, timeZone: timezone })
  } catch (error) {
    if (!(error instanceof RangeError)) throw error
    date = new Intl.DateTimeFormat('en-CA', { ...dateOptions, timeZone: 'UTC' })
  }
  const time = new Intl.DateTimeFormat('en-GB', { timeZone: date.resolvedOptions().timeZone, hour: '2-digit', minute: '2-digit', hour12: false })
  return { date, time }
}

function fenceWidth(text: string) {
  if (!/[\n\r]/.test(text)) return 0
  let width = 3
  for (const run of text.matchAll(/^(<{3,}|>{3,})/gm)) width = Math.max(width, run[0].length + 1)
  return width
}

// JSON 中的短转义多占一个字节，其他控制符多占五个，未配对代理项由三个字节变为六个。
function textBytes(text: string, serialized: boolean) {
  let bytes = Buffer.byteLength(text)
  if (serialized) {
    for (const match of text.matchAll(/(["\\\b\t\n\f\r]+)|([\u0000-\u0007\u000b\u000e-\u001f]+)|[\ud800-\udfff]+/gu)) {
      bytes += match[0].length * (match[1] ? 1 : match[2] ? 5 : 3)
    }
  }
  return bytes
}

export function measureInsightMessage({ id, senderName, isSelf, sentAtMs, replyToMessageId, text, fragment }: InsightReadMessage, serialized = false): MeasuredInsightMessage {
  const width = fenceWidth(text)
  const bodyBytes = textBytes(text, serialized) + (width ? 4 + 2 * width + (serialized ? 3 : 0) : 2)
  return { id, senderName, isSelf, sentAtMs, replyToMessageId, fragment, bodyBytes }
}

function visitTranscript<T extends TranscriptHeader>(messages: readonly T[], timezone: string,
  append: (text: string) => void, appendBody: (message: T) => void) {
  if (!messages.length) return
  const { entries, labels } = speakers(messages)
  append('发言人：')
  entries.forEach((entry, index) => { if (index) append('，'); append(entry) })
  const formats = dateFormatters(timezone)
  let lastDate: string | undefined
  let lastTime: string | undefined
  for (const message of messages) {
    const { sentAtMs, replyToMessageId, fragment } = message
    const dated = sentAtMs !== null && Number.isFinite(new Date(sentAtMs).getTime())
    const date = dated ? formats.date.format(sentAtMs).padStart(10, '0') : '未知日期'
    const time = dated ? formats.time.format(sentAtMs) : ''
    if (date !== lastDate) {
      append('\n## ' + date)
      lastTime = undefined
    }
    const speaker = message.isSelf ? '我' : labels.get(message.senderName)!
    const reply = replyToMessageId === null ? '' : ' >' + replyToMessageId
    const part = fragment && (fragment.start > 0 || fragment.end < fragment.length)
      ? ` [片段 ${fragment.start}-${fragment.end}/${fragment.length}]` : ''
    append(`\n${message.id} ${time && time !== lastTime ? time + ' ' : ''}${speaker}${reply}${part}`)
    appendBody(message)
    lastDate = date
    lastTime = time
  }
}

export function measuredTranscriptBytes(messages: readonly MeasuredInsightMessage[], timezone: string, serialized = false) {
  let bytes = serialized ? 2 : 0
  visitTranscript(messages, timezone, text => { bytes += textBytes(text, serialized) }, message => { bytes += message.bodyBytes })
  return bytes
}

export function formatInsightTranscript(messages: readonly InsightReadMessage[], timezone: string): string {
  const parts: string[] = []
  visitTranscript(messages, timezone, text => parts.push(text), ({ text }) => {
    const width = fenceWidth(text)
    if (width) parts.push(':\n', '<'.repeat(width), '\n', text, '\n', '>'.repeat(width))
    else parts.push(': ', text)
  })
  return parts.join('')
}
