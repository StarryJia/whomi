import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createRef } from 'react'
import { expect, test, vi } from 'vitest'
import { InsightSourceDialog } from './insight-source-dialog'
import { InsightsLibrary, type RenderInsightSource } from './insights-library'
import { dimensionKeys, type InsightCitationWindow } from '../../shared/conversation-insights'
import { fixtureInsightReport } from '../../../tests/backend/insight-report-fixture'
import type { MessagePage, MessageView } from '../../shared/desktop-api'
import { deferred } from '../../test/import-api'

function message(id: string): MessageView {
  return { id, conversationId: '9', memberId: '2', senderKind: 'member', senderName: '原始名字', isSelf: id === '12', sentAtMs: Number(id) * 1000,
    timeRaw: null, timePrecision: 'second', timezone: 'Asia/Shanghai', timeBucket: 0, sortTime: Number(id), ordinal: Number(id),
    kind: 'text', sourceType: null, text: '原文' + id, reply: null, attachments: [] }
}
function source(ids = ['10', '11', '12'], highlightIds = [ids[0]]): InsightCitationWindow {
  const first = highlightIds[0] ?? ids[0], last = highlightIds.at(-1) ?? ids.at(-1)!
  return { status: 'available', conversationId: '9', startMessageId: first, endMessageId: last,
    start: { id: first, timeBucket: 0, sortTime: Number(first) }, end: { id: last, timeBucket: 0, sortTime: Number(last) }, rangeEndCursor: 'end',
    page: { items: ids.map(message), beforeCursor: 'before', afterCursor: 'after', snapshotMaxId: String(Math.max(40, ...ids.map(Number), ...highlightIds.map(Number))) }, highlightIds }
}
test('报告引用的系统消息按系统通知展示，保留高亮和原文', async () => {
  const data = source(['10'], ['10'])
  if (data.status !== 'available') throw Error('缺少测试原文')
  Object.assign(data.page.items[0], { kind: 'system', senderKind: 'system', memberId: null, senderName: '旧导出昵称', text: '你撤回了一条消息' })
  render(<InsightSourceDialog {...props(vi.fn(async () => data))} />)
  const notice = await screen.findByText('你撤回了一条消息')
  expect(notice.closest('[data-citation="true"]')).toHaveAttribute('data-message-id', '10')
  expect(notice.closest('li')?.querySelector('.conversation-avatar,.message-meta,.message-text')).toBeNull()
  expect(screen.queryByText('旧导出昵称')).not.toBeInTheDocument()
})
test('超高引用消息按顶部对齐滚动，普通高度消息保持居中滚动', async () => {
  const scrollIntoView = vi.fn()
  const originalScroll = HTMLElement.prototype.scrollIntoView
  const protoClientHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientHeight')
  HTMLElement.prototype.scrollIntoView = scrollIntoView
  Object.defineProperty(HTMLElement.prototype, 'clientHeight', { get() { return this.classList.contains('insight-source-scroll') ? 400 : 0 }, configurable: true })
  const rectSpy = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect')
  try {
    rectSpy.mockImplementation(function (this: HTMLElement) {
      const height = this.getAttribute('data-citation') === 'true' ? 900 : 40
      return { x: 0, y: 0, top: 0, left: 0, right: 300, bottom: height, width: 300, height, toJSON: () => ({}) }
    })
    const first = render(<InsightSourceDialog {...props(vi.fn(async () => source(['10'], ['10'])))} />)
    await screen.findByText('原文10')
    expect(scrollIntoView).toHaveBeenLastCalledWith({ block: 'start', behavior: 'instant' })
    first.unmount()

    rectSpy.mockImplementation(function (this: HTMLElement) {
      const height = this.getAttribute('data-citation') === 'true' ? 120 : 40
      return { x: 0, y: 0, top: 0, left: 0, right: 300, bottom: height, width: 300, height, toJSON: () => ({}) }
    })
    const second = render(<InsightSourceDialog {...props(vi.fn(async () => source(['10'], ['10'])))} />)
    await screen.findByText('原文10')
    expect(scrollIntoView).toHaveBeenLastCalledWith({ block: 'center', behavior: 'instant' })
    second.unmount()
  } finally {
    rectSpy.mockRestore()
    if (protoClientHeight) Object.defineProperty(HTMLElement.prototype, 'clientHeight', protoClientHeight)
    else delete (HTMLElement.prototype as { clientHeight?: number }).clientHeight
    HTMLElement.prototype.scrollIntoView = originalScroll
  }
})
function props(readCitation = vi.fn(async () => source())) {
  return { taskId: '7', citationId: 'c1', phrase: '那次准备', conversationTitle: '小林', onClose: vi.fn(), returnFocus: createRef<HTMLButtonElement>(),
    readCitation, client: { locateSource: vi.fn(), readMessages: vi.fn(async (input: { limit?: number }): Promise<MessagePage> => {
      if (input.limit !== undefined && input.limit !== 100) throw new Error('INVALID_CURSOR')
      return { items: [message('9')], beforeCursor: null, afterCursor: 'before', snapshotMaxId: '40' }
    }) } }
}
test('新报告四维的场景短语打开对应原文，仅高亮引用消息并在关闭后恢复焦点', async () => {
  const phrases = ['与朋友交谈后恢复了精力', '核对场地开放时间', '先询问对方能否提早出门', '提议把集合点定下来']
  const observations = Object.fromEntries(dimensionKeys.map((axis, index) => [axis,
    '你[' + phrases[index] + '](cite:' + (10 + index) + ',20)。']))
  const sources = ['10', '11', '12', '13', '20'].map(messageId => ({ messageId, revision: 'a'.repeat(64) }))
  const report = fixtureInsightReport({ observations }, sources, '9')
  const { citations, format, dimensions } = report
  const readCitation = vi.fn(async ({ citationId }: { citationId: string }) => {
    const ids = citations.find(ref => ref.id === citationId)!.sources.map(ref => ref.messageId)
    return source([ids[0], '19', ids[1]], ids)
  })
  const renderSource = vi.fn<RenderInsightSource>(target => <InsightSourceDialog {...target} readCitation={readCitation} client={props().client} />)
  render(<InsightsLibrary selectedId="7" tasks={[{ id: '7', conversationId: '9', conversationTitle: '小林', modelId: 'm',
    state: 'completed', analyzedMessages: 20, totalMessages: 20, skippedMessages: 0, usage: {}, valid: true, eventSequence: 1, reportSummary: { format, dimensions } }]}
    conversations={[]} loading={false} error="" retry={vi.fn()} onSelect={vi.fn()} onReturn={vi.fn()} onTask={vi.fn()}
    onConversations={vi.fn()} onRenameBusy={vi.fn()} getReport={async () => report} renderSource={renderSource} />)
  for (const [i, phrase] of phrases.entries()) {
    const link = await screen.findByRole('button', { name: phrase })
    await waitFor(() => expect(link).not.toHaveAttribute('aria-disabled'))
    fireEvent.click(link)
    const dialog = screen.getByRole('dialog')
    const citation = citations[i]
    expect(renderSource).toHaveBeenLastCalledWith(expect.objectContaining({ citationId: citation.id, phrase }))
    expect(readCitation).toHaveBeenLastCalledWith({ taskId: '7', citationId: citation.id })
    expect(dialog).toHaveTextContent('引用：' + phrase)
    await screen.findByText('原文' + citation.sources[0].messageId)
    expect([...dialog.querySelectorAll('.message-source')].map(row => row.getAttribute('data-message-id')))
      .toEqual(citation.sources.map(ref => ref.messageId))
    expect(dialog.querySelector('mark')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '关闭原文' }))
    expect(link).toHaveFocus()
  }
  expect(screen.getAllByRole('button').filter(button => button.getAttribute('aria-haspopup') === 'dialog')).toHaveLength(4)
})
test('署名旁显示完整日期，并保留无法解析的原始时间', async () => {
  const data = source(['1', '2', '3'])
  if (data.status !== 'available') throw Error('缺少测试原文')
  for (const [index, row] of data.page.items.entries()) {
    row.sentAtMs = new Date(2026, 9, 10 + index, 9, 30).getTime()
  }
  Object.assign(data.page.items[2], { sentAtMs: null, timeBucket: 1, timeRaw: '周三上午' })
  render(<InsightSourceDialog {...props(vi.fn(async () => data))} />)
  await screen.findByText('原文1')
  const meta = (id: string) => document.querySelector(`[data-message-id="${id}"] .message-meta`)
  expect(meta('1')).toHaveTextContent('2026/10/10 09:30:00')
  expect(meta('2')).toHaveTextContent('2026/10/11 09:30:00')
  expect(meta('3')).toHaveTextContent('周三上午')
})
function replySource(targetId: string, ids = ['10', '11', '12'], highlightIds = [ids[0]]) {
  const data = source(ids, highlightIds)
  if (data.status !== 'available') throw Error('缺少测试原文')
  data.page.items[1].reply = { targetMessageId: targetId, originalId: null, idNamespace: null, text: '被回复的消息',
    senderName: null, sentAtMs: null, state: 'resolved' }
  data.page.items[2].reply = { ...data.page.items[1].reply, targetMessageId: null, state: 'unresolved' }
  return data
}
test.each(['12', '90'])('点回复定位原消息 %s，返回同一条回复并保留引用高亮', async target => {
  const p = props(vi.fn(async () => replySource(target)))
  p.client.locateSource.mockResolvedValue(source(['89', '90']))
  render(<InsightSourceDialog {...p} />)
  const quote = await screen.findByRole('button', { name: /查看引用原消息/ })
  expect(screen.getByRole('blockquote')).toHaveTextContent('被回复的消息')
  fireEvent.click(quote)
  const row = (id: string) => document.querySelector(`[data-message-id="${id}"]`)
  await waitFor(() => expect(row(target)).toHaveFocus())
  expect(row(target)).toHaveClass('message-reference-target')
  expect(row(target)).toHaveAttribute('data-citation', 'false')
  if (target === '90') {
    expect(p.client.locateSource).toHaveBeenCalledWith({ conversationId: '9', messageId: '90' })
    expect(row('10')).toBeNull()
  } else expect(p.client.locateSource).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: '返回引用位置' }))
  expect(screen.getByRole('button', { name: /查看引用原消息/ })).toHaveFocus()
  expect(row('10')).toHaveAttribute('data-citation', 'true')
  expect(screen.queryByRole('button', { name: '返回引用位置' })).toBeNull()
})
test('跨页读取重试后，返回长回复底部卡片最初所在的位置', async () => {
  const data = replySource('90')
  data.page.items[1].text = '长回复正文\n'.repeat(100)
  const p = props(vi.fn(async () => data))
  p.client.locateSource.mockRejectedValueOnce(new Error()).mockResolvedValueOnce(source(['90']))
  render(<InsightSourceDialog {...p} />)
  const button = await screen.findByRole('button', { name: /查看引用原消息/ })
  const viewport = screen.getByRole('region', { name: '引用聊天记录' })
  Object.defineProperty(viewport, 'clientHeight', { value: 300 })
  const geometry = HTMLElement.prototype.getBoundingClientRect
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    if (this === viewport) return new DOMRect(0, 50, 400, 300)
    if (this.matches('button.message-quote')) return new DOMRect(0, 1350 - viewport.scrollTop, 200, 44)
    return geometry.call(this)
  })
  viewport.scrollTop = 1100
  fireEvent.click(button)
  await screen.findByRole('alert')
  viewport.scrollTop = 1200
  fireEvent.click(screen.getByRole('button', { name: '重试' }))
  await screen.findByText('原文90')
  viewport.scrollTop = 0
  fireEvent.click(screen.getByRole('button', { name: '返回引用位置' }))
  const restored = screen.getByRole('button', { name: /查看引用原消息/ })
  expect(restored.getBoundingClientRect().top - viewport.getBoundingClientRect().top).toBe(200)
  expect(restored).toHaveFocus()
})
test('回复定位提示自动消退，保留报告证据和返回入口', async () => {
  render(<InsightSourceDialog {...props(vi.fn(async () => replySource('12')))} />)
  const link = await screen.findByRole('button', { name: /查看引用原消息/ })
  vi.useFakeTimers()
  try {
    fireEvent.click(link)
    const row = screen.getByText('原文12').closest('li')
    expect(row).toHaveClass('message-reference-target')
    act(() => vi.advanceTimersByTime(1800))
    expect(row).not.toHaveClass('message-reference-target')
    expect(screen.getByText('原文10').closest('li')).toHaveAttribute('data-citation', 'true')
    expect(screen.getByRole('button', { name: '返回引用位置' })).toBeEnabled()
  } finally { vi.useRealTimers() }
})
test('跨页原消息读取失败后可重试，打开另一处引用时丢弃迟到的定位结果', async () => {
  let finish!: (value: InsightCitationWindow) => void
  const p = props(vi.fn().mockResolvedValueOnce(replySource('90')).mockResolvedValueOnce(source(['30'], ['30'])))
  p.client.locateSource.mockResolvedValueOnce({ status: 'unavailable' }).mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  const view = render(<InsightSourceDialog {...p} />)
  fireEvent.click(await screen.findByRole('button', { name: /查看引用原消息/ }))
  expect(await screen.findByRole('alert')).toHaveTextContent('未找到原消息')
  expect(screen.getByText('原文11')).toBeVisible()
  fireEvent.click(screen.getByRole('button', { name: '重试' }))
  view.rerender(<InsightSourceDialog {...p} citationId="c2" phrase="另一次准备" />)
  await screen.findByText('原文30')
  await act(async () => { finish(source(['90'], ['90'])) })
  expect(screen.queryByText('原文90')).not.toBeInTheDocument()
  expect(screen.getByText('原文30').closest('li')).toHaveClass('message-source')
  expect(screen.queryByRole('button', { name: '返回引用位置' })).toBeNull()
})
test('从跨页回复直接回到最初打开的报告引用', async () => {
  const read = vi.fn().mockResolvedValue(replySource('90'))
  const p = props(read)
  p.client.locateSource.mockResolvedValue(source(['90'], []))
  render(<InsightSourceDialog {...p} />)
  fireEvent.click(await screen.findByRole('button', { name: /查看引用原消息/ }))
  await screen.findByText('原文90')
  fireEvent.click(screen.getByRole('button', { name: '回到引用' }))
  expect(await screen.findByText('原文10')).toBeVisible()
  expect(screen.queryByRole('button', { name: '返回引用位置' })).toBeNull()
  expect(read.mock.calls).toEqual([[{ taskId: '7', citationId: 'c1' }], [{ taskId: '7', citationId: 'c1' }]])
  expect(screen.getByRole('region', { name: '引用聊天记录' })).toHaveFocus()
})
test('records the actual missing highlight separately from a successful citation read', async () => {
  const saved = window.whomi, conversation = vi.fn()
  window.whomi = { ...saved, operationDiagnostics: { conversation, importRefresh: vi.fn(), openBootLog: vi.fn(), openInsightLog: vi.fn() } } as NonNullable<typeof saved>
  try {
    render(<InsightSourceDialog {...props(vi.fn(async () => source(['10'], ['99'])))} />)
    expect(await screen.findByText('原文10')).toBeVisible()
    await waitFor(() => expect(conversation).toHaveBeenCalledWith(expect.objectContaining({ kind: 'end', outcome: 'failed' })))
    expect(conversation).toHaveBeenCalledWith(expect.objectContaining({ stage: 'read', count: 1 }))
    expect(conversation).toHaveBeenCalledWith(expect.objectContaining({ stage: 'display', found: false }))
    expect(JSON.stringify(conversation.mock.calls)).not.toContain('原文10')
  } finally { window.whomi = saved }
})
test('原文读取失败可重试，成功后仅保留当前引用及高亮', async () => {
  const read = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(source())
  render(<InsightSourceDialog {...props(read)} />)
  expect(await screen.findByRole('alert')).toHaveTextContent('发生未知错误')
  fireEvent.click(screen.getByRole('button', { name: '重试' }))
  expect(await screen.findByText('原文10')).toBeInTheDocument()
  expect(screen.getByText('原文10').closest('li')).toHaveClass('message-source')
  expect(screen.getByText('原文11').closest('li')).not.toHaveClass('message-source')
  expect(screen.queryByRole('button', { name: '回到引用' })).not.toBeInTheDocument()
  expect(screen.queryByRole('button', { name: /上一段|下一段/ })).toBeNull()
  expect(screen.getByText('1 / 1')).toBeVisible()
  for (const name of ['上一条', '下一条']) {
    const button = screen.getByRole('button', { name })
    expect(button).toBeDisabled()
    fireEvent.click(button)
  }
  expect(screen.queryByText('正在读取原文…')).toBeNull()
  expect(screen.getByRole('region', { name: '引用聊天记录' })).toHaveFocus()
  expect(read.mock.calls).toEqual([[{ taskId: '7', citationId: 'c1' }], [{ taskId: '7', citationId: 'c1' }]])
})

const spacedIds = ['10', '200', '400']
const citationInput = { taskId: '7', citationId: 'c1' }
const button = (name: string) => screen.getByRole('button', { name })
const citedPage = (id: string) => source([id], spacedIds)

function expectActiveCitation(id: string, counter: string) {
  const count = screen.getByText(counter, { exact: true })
  expect(count).toBeVisible()
  expect(count).toHaveAttribute('aria-live', 'polite')
  const active = document.querySelectorAll('[data-citation-active="true"]')
  expect(active).toHaveLength(1)
  expect(active[0]).toHaveAttribute('data-message-id', id)
  expect(active[0]).toHaveClass('message-source', 'message-source-active')
}

function expectLocating(position: number) {
  const status = screen.getByRole('status')
  expect(button('下一条').closest('footer')).toContainElement(status)
  expect(status).toBeVisible()
  expect(status).not.toHaveClass('insight-source-loading-hidden')
  expect(status).toHaveTextContent(`正在定位第 ${position} 条`)
}

test('同页逐条定位并按消息高度对齐，首尾按钮禁用且保留全部引用高亮', async () => {
  const user = userEvent.setup()
  const ids = ['10', '12', '14']
  const read = vi.fn(async () => source(['10', '11', '12', '14'], ids))
  render(<InsightSourceDialog {...props(read)} />)
  await screen.findByText('原文10')
  const region = screen.getByRole('region', { name: '引用聊天记录' })
  Object.defineProperty(region, 'clientHeight', { value: 300 })
  const first = screen.getByText('原文10').closest('li')!, second = screen.getByText('原文12').closest('li')!
  vi.spyOn(second, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 400, 500))
  const scroll = vi.spyOn(HTMLElement.prototype, 'scrollIntoView')
  const prev = button('上一条'), next = button('下一条')
  expect(prev).toBeDisabled()
  expect(next).toBeEnabled()
  expectActiveCitation('10', '1 / 3')
  next.focus()
  await user.keyboard('{Enter}')
  expectActiveCitation('12', '2 / 3')
  expect(next).toHaveFocus()
  expect([...region.querySelectorAll<HTMLElement>('[data-citation=true]')].map(row => row.dataset.messageId)).toEqual(ids)
  expect(scroll.mock.contexts.at(-1)).toBe(second)
  expect(scroll).toHaveBeenLastCalledWith({ block: 'start', behavior: 'instant' })
  prev.focus()
  await user.keyboard('{Enter}')
  expectActiveCitation('10', '1 / 3')
  expect(prev).toBeDisabled()
  expect(region).toHaveFocus()
  expect(scroll.mock.contexts.at(-1)).toBe(first)
  expect(scroll).toHaveBeenLastCalledWith({ block: 'center', behavior: 'instant' })
  const close = button('关闭原文')
  close.focus()
  fireEvent.click(next); fireEvent.click(next)
  expect(close).toHaveFocus()
  expect(next).toBeDisabled()
  expect(prev).toBeEnabled()
  fireEvent.click(next)
  expectActiveCitation('14', '3 / 3')
  expect(read).toHaveBeenCalledTimes(1)
})

test('两条跨页引用用回车到达首尾时交回焦点，读取完成后保留用户移走的焦点', async () => {
  const user = userEvent.setup()
  const ids = ['10', '200'], first = source(['10'], ids)
  const second = deferred<InsightCitationWindow>()
  const read = vi.fn().mockResolvedValueOnce(first).mockReturnValueOnce(second.promise).mockResolvedValueOnce(first)
  render(<InsightSourceDialog {...props(read)} />)
  await screen.findByText('原文10')
  const region = screen.getByRole('region', { name: '引用聊天记录' })
  const prev = button('上一条'), next = button('下一条')

  next.focus()
  await user.keyboard('{Enter}')
  expect(next).toBeDisabled()
  expect(region).toHaveFocus()
  expectActiveCitation('10', '1 / 2')
  expectLocating(2)
  await user.tab()
  expect(prev).toHaveFocus()
  await act(async () => second.resolve(source(['200'], ids)))
  expectActiveCitation('200', '2 / 2')
  expect(prev).toHaveFocus()

  await user.keyboard('{Enter}')
  await screen.findByText('原文10')
  expectActiveCitation('10', '1 / 2')
  expect(prev).toBeDisabled()
  expect(region).toHaveFocus()
})

test.each([
  ['unavailable', '上一条'], ['reject', '上一条'], ['reject', '下一条'],
  ['unavailable', '关闭原文'], ['reject', '关闭原文'],
])('两条引用跨页定位 %s 回退时只接管即将禁用的按钮，等待时焦点在%s', async (failure, focused) => {
  const user = userEvent.setup()
  const ids = ['10', '200']
  const response = deferred<void>()
  const read = vi.fn().mockResolvedValueOnce(source(['10'], ids))
  const fromLast = focused === '下一条'
  if (fromLast) read.mockResolvedValueOnce(source(['200'], ids))
  read.mockImplementationOnce(async () => {
    await response.promise
    if (failure === 'reject') throw Error('合成读取失败')
    return { status: 'unavailable' }
  })
  render(<InsightSourceDialog {...props(read)} />)
  await screen.findByText('原文10')
  if (fromLast) {
    await user.click(button('下一条'))
    await screen.findByText('原文200')
  }
  const region = screen.getByRole('region', { name: '引用聊天记录' })
  const boundary = button(fromLast ? '下一条' : '上一条')
  const trigger = button(fromLast ? '上一条' : '下一条')
  expect(boundary).toBeDisabled()
  trigger.focus()
  await user.keyboard('{Enter}')
  expectLocating(fromLast ? 1 : 2)
  expect(region).toHaveFocus()
  expect(boundary).toBeEnabled()
  await user.tab({ shift: focused === '关闭原文' })
  expect(button(focused)).toHaveFocus()

  const focusRegion = vi.spyOn(region, 'focus')
  await act(async () => response.resolve())
  expect(screen.getByRole('alert')).toBeVisible()
  expectActiveCitation(fromLast ? '200' : '10', fromLast ? '2 / 2' : '1 / 2')
  expect(screen.queryByRole('status')).toBeNull()
  expect(boundary).toBeDisabled()
  expect(trigger).toBeEnabled()
  if (focused === '关闭原文') {
    expect(focusRegion).not.toHaveBeenCalled()
    expect(button('关闭原文')).toHaveFocus()
  } else {
    expect(focusRegion).toHaveBeenCalledWith({ preventScroll: true })
    expect(region).toHaveFocus()
  }
})

test('另一条证据仍在视口时，回到引用定位已选的第二条', async () => {
  const read = vi.fn(async () => source(['10', '11', '12'], ['10', '12', '400']))
  render(<InsightSourceDialog {...props(read)} />)
  await screen.findByText('原文10')
  fireEvent.click(button('下一条'))
  const region = screen.getByRole('region', { name: '引用聊天记录' })
  Object.defineProperties(region, { clientHeight: { value: 300 }, scrollHeight: { value: 1500 } })
  vi.spyOn(region, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 400, 300))
  const first = screen.getByText('原文10').closest('li')!, second = screen.getByText('原文12').closest('li')!
  vi.spyOn(first, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 80, 400, 50))
  vi.spyOn(second, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 350, 400, 400))
  const scroll = vi.spyOn(second, 'scrollIntoView')
  fireEvent.scroll(region, { target: { scrollTop: 500 } })
  fireEvent.click(button('回到引用'))
  expect(scroll).toHaveBeenCalledWith({ block: 'start', behavior: 'instant' })
  expectActiveCitation('12', '2 / 3')
  expect(screen.queryByRole('button', { name: '回到引用' })).toBeNull()
  expect(region).toHaveFocus()
  expect(read).toHaveBeenCalledTimes(1)
})

test('按编号跨页打开第二条证据，查看回复后可回到第二条，再跨页选回第一条', async () => {
  const read = vi.fn().mockResolvedValueOnce(citedPage('10')).mockResolvedValueOnce(replySource('90', ['199', '200', '201'], spacedIds))
    .mockResolvedValueOnce(citedPage('200')).mockResolvedValueOnce(citedPage('10'))
  const p = props(read)
  p.client.locateSource.mockResolvedValue(source(['90']))
  render(<InsightSourceDialog {...p} />)
  await screen.findByText('原文10')
  const region = screen.getByRole('region', { name: '引用聊天记录' })
  Object.defineProperty(region, 'clientHeight', { value: 300 })
  const geometry = HTMLElement.prototype.getBoundingClientRect
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    return this.dataset.messageId === '200' ? new DOMRect(0, 0, 400, 500) : geometry.call(this)
  })
  const scroll = vi.spyOn(HTMLElement.prototype, 'scrollIntoView')
  fireEvent.click(button('下一条'))
  const quote = await screen.findByRole('button', { name: /查看引用原消息/ })
  expectActiveCitation('200', '2 / 3')
  expect(scroll.mock.contexts.at(-1)).toBe(screen.getByText('原文200').closest('li'))
  expect(scroll).toHaveBeenLastCalledWith({ block: 'start', behavior: 'instant' })
  fireEvent.click(quote)
  await screen.findByText('原文90')
  expect(button('返回引用位置')).toBeVisible()
  fireEvent.click(button('回到引用'))
  await screen.findByText('原文200')
  expect(read.mock.calls).toEqual([[citationInput], [{ ...citationInput, messageId: '200' }], [{ ...citationInput, messageId: '200' }]])
  expectActiveCitation('200', '2 / 3')
  expect(screen.queryByRole('button', { name: '返回引用位置' })).toBeNull()
  expect(screen.queryByRole('button', { name: '回到引用' })).toBeNull()
  expect(document.querySelector('.message-reference-target')).toBeNull()
  fireEvent.click(button('上一条'))
  await screen.findByText('原文10')
  expectActiveCitation('10', '1 / 3')
  expect(read).toHaveBeenLastCalledWith({ ...citationInput, messageId: '10' })
})

test('从回复页跨页定位失败后保留返回入口和高亮，重试成功后清除', async () => {
  const first = source(['10', '60'], spacedIds)
  const retry = deferred<InsightCitationWindow>()
  const read = vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(replySource('60', ['199', '200', '201'], spacedIds))
    .mockResolvedValueOnce({ status: 'unavailable' }).mockReturnValueOnce(retry.promise)
  const p = props(read)
  p.client.locateSource.mockResolvedValue(source(['60']))
  render(<InsightSourceDialog {...p} />)
  await screen.findByText('原文10')
  fireEvent.click(button('下一条'))
  fireEvent.click(await screen.findByRole('button', { name: /查看引用原消息/ }))
  await screen.findByText('原文60')
  fireEvent.click(button('上一条'))
  expect(await screen.findByRole('alert')).toBeVisible()
  expect(screen.getByText('2 / 3')).toBeVisible()
  expect(button('返回引用位置')).toBeEnabled()
  expect(screen.getByText('原文60').closest('li')).toHaveClass('message-reference-target')

  fireEvent.click(button('重试'))
  expect(button('返回引用位置')).toBeVisible()
  expect(read.mock.calls.slice(-2)).toEqual([[{ ...citationInput, messageId: '10' }], [{ ...citationInput, messageId: '10' }]])
  await act(async () => retry.resolve(first))
  expectActiveCitation('10', '1 / 3')
  expect(screen.queryByRole('button', { name: '返回引用位置' })).toBeNull()
  expect(screen.getByText('原文60').closest('li')).not.toHaveClass('message-reference-target')
})

test('上一条正在读取首条证据时，回到引用复用该请求', async () => {
  const ids = ['200', '400']
  const first = replySource('10', ['199', '200', '201'], ids)
  const toSecond = deferred<InsightCitationWindow>(), toFirst = deferred<InsightCitationWindow>()
  const read = vi.fn().mockResolvedValueOnce(first).mockReturnValueOnce(toSecond.promise).mockReturnValue(toFirst.promise)
  const p = props(read)
  p.client.locateSource.mockResolvedValue(source(['10']))
  render(<InsightSourceDialog {...p} />)
  fireEvent.click(await screen.findByRole('button', { name: /查看引用原消息/ }))
  await screen.findByText('原文10')
  fireEvent.click(button('下一条'))
  fireEvent.click(button('上一条'))
  fireEvent.click(button('回到引用'))
  expect(read.mock.calls).toEqual([[citationInput], [{ ...citationInput, messageId: '400' }], [{ ...citationInput, messageId: '200' }]])
  await act(async () => toFirst.resolve(first))
  await act(async () => toSecond.resolve(source(['400'], ids)))
  expectActiveCitation('200', '1 / 2')
})

test.each(['前文', '回复'])('同页切换证据后丢弃仍在读取的%s', async kind => {
  const p = props(vi.fn(async () => replySource('90', ['10', '11', '12'], ['10', '12'])))
  const reply = deferred<InsightCitationWindow>(), context = deferred<MessagePage>()
  p.client.locateSource.mockReturnValueOnce(reply.promise)
  p.client.readMessages.mockReturnValueOnce(context.promise)
  render(<InsightSourceDialog {...p} />)
  const quote = await screen.findByRole('button', { name: /查看引用原消息/ })
  const region = screen.getByRole('region', { name: '引用聊天记录' })
  if (kind === '回复') fireEvent.click(quote)
  else fireEvent.scroll(region, { target: { scrollTop: 0 } })
  expect(region).toHaveAttribute('aria-busy', 'true')
  fireEvent.click(button('下一条'))
  expect(region).toHaveAttribute('aria-busy', 'false')
  await act(async () => {
    if (kind === '回复') reply.resolve(source(['90']))
    else context.resolve({ items: [message('90')], beforeCursor: null, afterCursor: 'before', snapshotMaxId: '90' })
  })
  expectActiveCitation('12', '2 / 2')
  expect(screen.queryByText('原文90')).toBeNull()
  expect(screen.queryByRole('button', { name: '返回引用位置' })).toBeNull()
  expect(p.readCitation).toHaveBeenCalledOnce()
})

test.each(['先完成', '后完成'])('连续跨页选择第三条时忽略第二条%s的结果', async order => {
  const second = deferred<InsightCitationWindow>(), third = deferred<InsightCitationWindow>()
  const read = vi.fn().mockResolvedValueOnce(citedPage('10')).mockReturnValueOnce(second.promise).mockReturnValueOnce(third.promise)
  render(<InsightSourceDialog {...props(read)} />)
  await screen.findByText('原文10')
  const prev = button('上一条'), next = button('下一条')
  fireEvent.click(next)
  expectActiveCitation('10', '1 / 3')
  expectLocating(2)
  expect(prev).toBeEnabled()
  expect(next).toBeEnabled()
  fireEvent.click(next)
  expectActiveCitation('10', '1 / 3')
  expectLocating(3)
  expect(prev).toBeEnabled()
  expect(next).toBeDisabled()
  expect(read.mock.calls).toEqual([[citationInput], [{ ...citationInput, messageId: '200' }], [{ ...citationInput, messageId: '400' }]])
  if (order === '先完成') {
    await act(async () => second.resolve(citedPage('200')))
    expectActiveCitation('10', '1 / 3')
    expectLocating(3)
    expect(screen.getByRole('region', { name: '引用聊天记录' })).toHaveAttribute('aria-busy', 'true')
  }
  const scroll = vi.spyOn(HTMLElement.prototype, 'scrollIntoView')
  await act(async () => third.resolve(citedPage('400')))
  expect(scroll.mock.contexts.at(-1)).toBe(screen.getByText('原文400').closest('li'))
  expect(scroll).toHaveBeenLastCalledWith({ block: 'center', behavior: 'instant' })
  if (order === '后完成') {
    expectActiveCitation('400', '3 / 3')
    expect(screen.queryByRole('status')).toBeNull()
    await act(async () => second.resolve(citedPage('200')))
  }
  expectActiveCitation('400', '3 / 3')
  expect(screen.queryByRole('status')).toBeNull()
  expect(screen.queryByText('原文200')).toBeNull()
  expect(screen.queryByRole('alert')).toBeNull()
})

test.each(['成功', '失败'])('跨页请求尚未返回就选回第一页，忽略迟到的%s回执', async outcome => {
  const later = deferred<void>()
  const read = vi.fn().mockResolvedValueOnce(citedPage('10')).mockImplementationOnce(async () => {
    await later.promise
    if (outcome === '失败') throw Error('合成读取失败')
    return citedPage('200')
  })
  render(<InsightSourceDialog {...props(read)} />)
  await screen.findByText('原文10')
  fireEvent.click(button('下一条'))
  fireEvent.click(button('上一条'))
  expectActiveCitation('10', '1 / 3')
  expect(screen.queryByRole('status')).toBeNull()
  expect(button('上一条')).toBeDisabled()
  expect(button('下一条')).toBeEnabled()
  await act(async () => later.resolve())
  expectActiveCitation('10', '1 / 3')
  expect(screen.queryByRole('alert')).toBeNull()
  expect(screen.queryByText('原文200')).toBeNull()
  expect(read).toHaveBeenCalledTimes(2)
})

test.each(['unavailable', 'reject'])('跨页读取 %s 后保留原页和已选序号，重试同一条后居中', async failure => {
  const ids = ['10', '12', '200']
  const response = deferred<void>()
  const read = vi.fn().mockResolvedValueOnce(source(['10', '12'], ids))
    .mockImplementationOnce(async () => {
      await response.promise
      if (failure === 'reject') throw Error('合成读取失败')
      return { status: 'unavailable' }
    }).mockResolvedValueOnce(source(['200'], ids))
  render(<InsightSourceDialog {...props(read)} />)
  await screen.findByText('原文10')
  fireEvent.click(button('下一条'))
  expectActiveCitation('12', '2 / 3')
  fireEvent.click(button('下一条'))
  expectActiveCitation('12', '2 / 3')
  expectLocating(3)
  expect(button('下一条')).toBeDisabled()
  await act(async () => response.resolve())
  expect(await screen.findByRole('alert')).toBeVisible()
  expectActiveCitation('12', '2 / 3')
  expect(screen.queryByRole('status')).toBeNull()
  expect(button('上一条')).toBeEnabled()
  expect(button('下一条')).toBeEnabled()
  expect(screen.getByText('原文10')).toBeVisible()
  const scroll = vi.spyOn(HTMLElement.prototype, 'scrollIntoView')
  fireEvent.click(button('重试'))
  await screen.findByText('原文200')
  expectActiveCitation('200', '3 / 3')
  expect(scroll.mock.contexts.at(-1)).toBe(screen.getByText('原文200').closest('li'))
  expect(scroll).toHaveBeenLastCalledWith({ block: 'center', behavior: 'instant' })
  expect(screen.queryByRole('alert')).toBeNull()
  expect(read.mock.calls).toEqual([[citationInput], [{ ...citationInput, messageId: '200' }], [{ ...citationInput, messageId: '200' }]])
})

test.each([{ taskId: '7', citationId: 'c2' }, { taskId: '8', citationId: 'c1' }])('切换到 $taskId/$citationId 从第一条开始并丢弃旧请求', async input => {
  const late = deferred<InsightCitationWindow>()
  const read = vi.fn().mockResolvedValueOnce(source(['10', '200'], spacedIds)).mockReturnValueOnce(late.promise)
    .mockResolvedValueOnce(source(['50', '51'], ['50', '51']))
  const p = props(read)
  const view = render(<InsightSourceDialog {...p} />)
  await screen.findByText('原文10')
  fireEvent.click(button('下一条'))
  expectActiveCitation('200', '2 / 3')
  fireEvent.click(button('下一条'))
  view.rerender(<InsightSourceDialog {...p} {...input} />)
  await screen.findByText('原文50')
  await act(async () => late.resolve(citedPage('400')))
  expectActiveCitation('50', '1 / 2')
  expect(button('上一条')).toBeDisabled()
  expect(read).toHaveBeenLastCalledWith(input)
  expect(screen.queryByText('原文400')).toBeNull()
})

test('上下滚动分别加载前后文，每个方向读完后不会重复请求', async () => {
  const p = props()
  let finishPage!: (page: MessagePage) => void
  p.client.readMessages.mockImplementationOnce(() => new Promise(resolve => { finishPage = resolve }))
    .mockResolvedValueOnce({ items: [message('13')], beforeCursor: 'after', afterCursor: null, snapshotMaxId: '40' })
  render(<InsightSourceDialog {...p} />)
  await screen.findByText('原文10')
  const region = screen.getByRole('region', { name: '引用聊天记录' })
  Object.defineProperties(region, { clientHeight: { value: 300 }, scrollHeight: { value: 900, configurable: true } })
  fireEvent.scroll(region, { target: { scrollTop: 10 } })
  const status = screen.getByRole('status')
  expect(status).toHaveClass('insight-source-loading-hidden')
  expect(status).toHaveTextContent('正在读取原文…')
  expect(region).toHaveAttribute('aria-busy', 'true')
  expect(screen.getByText('原文10')).toBeVisible()
  await act(async () => { finishPage({ items: [message('9')], beforeCursor: null, afterCursor: 'before', snapshotMaxId: '40' }) })
  await screen.findByText('原文9')
  expect(screen.queryByRole('status')).toBeNull()
  expect(region).toHaveAttribute('aria-busy', 'false')
  expect(p.client.readMessages).toHaveBeenCalledWith({ conversationId: '9', cursor: 'before', direction: 'before' })
  fireEvent.scroll(region, { target: { scrollTop: 10 } })
  await waitFor(() => expect(p.client.readMessages).toHaveBeenCalledTimes(1))
  fireEvent.scroll(region, { target: { scrollTop: 600 } })
  expect(await screen.findByText('原文13')).toBeVisible()
  fireEvent.scroll(region, { target: { scrollTop: 600 } })
  expect(p.client.readMessages).toHaveBeenLastCalledWith({ conversationId: '9', cursor: 'after', direction: 'after' })
  expect(p.client.readMessages).toHaveBeenCalledTimes(2)
  expect(p.readCitation).toHaveBeenCalledOnce()
})
test('closing during the first read ignores late data and restores the existing trigger', async () => {
  let release!: (value: InsightCitationWindow) => void
  const p = props(vi.fn(() => new Promise<InsightCitationWindow>(resolve => { release = resolve })))
  const trigger = document.createElement('button'); document.body.append(trigger); p.returnFocus.current = trigger
  const page = render(<InsightSourceDialog {...p} />)
  expect(screen.getByRole('status')).toHaveTextContent('正在读取原文…')
  expect(screen.getByRole('status')).toHaveClass('insight-source-loading')
  fireEvent.click(screen.getByRole('button', { name: '关闭原文' }))
  expect(p.onClose).toHaveBeenCalledOnce()
  page.unmount()
  release(source())
  await waitFor(() => expect(screen.queryByText('原文10')).not.toBeInTheDocument())
  expect(document.activeElement).toBe(trigger)
  trigger.remove()
})

test('打开新引用后忽略前一处引用迟到的上下文', async () => {
  let finishPage!: (page: Awaited<ReturnType<typeof p.client.readMessages>>) => void
  const read = vi.fn().mockResolvedValueOnce(source()).mockResolvedValueOnce(source(['30'], ['30']))
  const p = props(read)
  p.client.readMessages.mockImplementationOnce(() => new Promise(resolve => { finishPage = resolve }))
  const view = render(<InsightSourceDialog {...p} />)
  await screen.findByText('原文10')
  const region = screen.getByRole('region', { name: '引用聊天记录' })
  fireEvent.scroll(region, { target: { scrollTop: 0 } })
  expect(p.client.readMessages).toHaveBeenCalledOnce()
  view.rerender(<InsightSourceDialog {...p} citationId="c2" phrase="另一次准备" />)
  await screen.findByText('原文30')
  await act(async () => { finishPage({ items: [message('9')], beforeCursor: null, afterCursor: 'before', snapshotMaxId: '40' }) })
  expect(screen.queryByText('原文9')).not.toBeInTheDocument()
  expect(screen.getByText('原文30')).toBeInTheDocument()
  expect(read).toHaveBeenLastCalledWith({ taskId: '7', citationId: 'c2' })
})

test('新引用载入期间只显示加载状态，旧请求不能覆盖新引用', async () => {
  let finishPrevious!: (value: InsightCitationWindow) => void
  let finishCitation!: (value: InsightCitationWindow) => void
  const read = vi.fn().mockImplementationOnce(() => new Promise(resolve => { finishPrevious = resolve }))
    .mockImplementationOnce(() => new Promise(resolve => { finishCitation = resolve }))
  const p = props(read)
  const view = render(<InsightSourceDialog {...p} />)
  view.rerender(<InsightSourceDialog {...p} citationId="c2" phrase="另一次准备" />)
  expect(screen.getByRole('status')).toHaveTextContent('正在读取原文…')
  await act(async () => { finishCitation(source(['40'], ['40'])) })
  await act(async () => { finishPrevious(source(['30'], ['30'])) })
  expect(screen.getByText('原文40')).toBeInTheDocument()
  expect(screen.queryByText('原文30')).not.toBeInTheDocument()
  expect(screen.queryByRole('status')).toBeNull()
})

test('回到当前引用后丢弃尚在加载的前文，焦点留在聊天记录', async () => {
  let finishPage!: (page: MessagePage) => void
  const p = props()
  p.client.readMessages.mockImplementationOnce(() => new Promise(resolve => { finishPage = resolve }))
  render(<InsightSourceDialog {...p} />)
  await screen.findByText('原文10')
  const region = screen.getByRole('region', { name: '引用聊天记录' })
  Object.defineProperties(region, { clientHeight: { value: 300 }, scrollHeight: { value: 1500 } })
  vi.spyOn(region, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 400, 300))
  for (const row of region.querySelectorAll('[data-citation=true]')) {
    vi.spyOn(row, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, -50, 400, 25))
  }
  fireEvent.scroll(region, { target: { scrollTop: 20 } })
  expect(p.client.readMessages).toHaveBeenCalledOnce()
  fireEvent.click(screen.getByRole('button', { name: '回到引用' }))
  await act(async () => { finishPage({ items: [message('9')], beforeCursor: null, afterCursor: 'before', snapshotMaxId: '40' }) })
  expect(screen.getByText('原文10')).toBeVisible()
  expect(screen.queryByText('原文9')).toBeNull()
  expect(screen.queryByRole('button', { name: '回到引用' })).toBeNull()
  expect(region).toHaveFocus()
  expect(p.readCitation).toHaveBeenCalledOnce()
})
