import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import App from './App'
import { createPreviewClient } from './data/preview-client'
import { ConversationNavigation, ConversationReader } from './components/conversations'
import { TooltipProvider } from './components/ui/tooltip'
import { fakeImportApi, saved, snapshot } from './test/import-api'
import { clearFixtureDrafts, expectComposerText, pasteComposerText } from './test/cherry-composer-helpers'

const conversations = [{
  id: 'sample', title: '项目讨论', messages: [
    { id: '1', sender: '小林', text: '先确认页面范围。', isSelf: false },
    { id: '2', sender: '我', text: '<script>原文不是网页</script>', isSelf: true },
  ],
}]

function setViewport(mobile = false) {
  const media = window.matchMedia('')
  vi.spyOn(window, 'matchMedia').mockImplementation(query => ({
    ...media, media: query,
    matches: query === '(prefers-reduced-motion: reduce)' || (mobile && query === '(max-width: 640px)'),
  }))
}

beforeEach(() => { setViewport(); for (const id of ['long', 'sample']) clearFixtureDrafts(id) })

describe('文件选择与会话前端', () => {
  it('已选消息移出分页窗口后引用仍能跳回，草稿与选择保持', async () => {
    const user = userEvent.setup()
    const client = createPreviewClient([{ id: 'long', title: '长会话引用', messages: Array.from({ length: 24 }, (_, index) => ({
      id: String(index + 1), sender: '成员', text: `引用原文 ${index + 1}`,
    })) }])
    // 六页即可驱逐第一页；桌面验收另用正式分页大小。
    const readPage = client.readMessages
    client.readMessages = input => readPage({ ...input, limit: 4 })
    const locate = vi.spyOn(client, 'locateSource')
    render(<App client={client} />)
    await user.click(screen.getByRole('button', { name: '展开会话列表' }))
    await user.click(await screen.findByRole('button', { name: '长会话引用' }))
    await user.click(screen.getByRole('button', { name: '选择消息' }))
    expect(document.querySelectorAll('.message[tabindex="0"]')).toHaveLength(1)
    const firstMessage = screen.getByRole('option', { name: '成员：引用原文 1' })
    firstMessage.focus()
    await user.keyboard('{ArrowDown}')
    expect(screen.getByRole('option', { name: '成员：引用原文 2' })).toHaveFocus()
    expect(document.querySelectorAll('.message[tabindex="0"]')).toHaveLength(1)
    await user.click(screen.getByRole('option', { name: '成员：引用原文 1' }))
    await user.click(screen.getByRole('button', { name: 'AI 对话' }))
    await pasteComposerText('保留这个问题')
    for (let index = 0; index < 5; index++) await user.click(screen.getByRole('button', { name: '加载后文' }))
    expect(screen.queryByRole('option', { name: '成员：引用原文 1' })).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: '1 组引用' }))
    expect(locate).not.toHaveBeenCalled()
    await user.click(within(screen.getByRole('region', { name: '引用预览' })).getByRole('button', { name: /引用 1 · 成员/ }))
    const target = await screen.findByText('引用原文 1', { selector: '.message-text' })
    expect(target.closest('li')).toHaveClass('message-reference-target')
    expect(document.querySelectorAll('.message-selected')).toHaveLength(0)
    expect(screen.getByRole('button', { name: '选择消息' })).toHaveAttribute('aria-pressed', 'false')
    expect(locate).toHaveBeenCalledExactlyOnceWith({ conversationId: 'long', messageId: '1' })
    await expectComposerText('保留这个问题')
    await user.click(screen.getByRole('button', { name: '选择消息' }))
    expect(screen.getByRole('option', { name: '成员：引用原文 1' })).toHaveAttribute('aria-selected', 'true')
    expect(document.querySelectorAll('.message-reference-target')).toHaveLength(0)
  }, 15000)

  it('移除上方页和恢复前文时，保留消息的可见位置不变', async () => {
    const user = userEvent.setup()
    const data = [{ id: 'long', title: '虚构长会话', messages: Array.from({ length: 650 }, (_, index) => ({
      id: String(index + 1), sender: '示例成员', text: `锚点消息 ${index + 1}`,
    })) }]
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const firstId = (this.parentElement?.firstElementChild as HTMLElement | null)?.dataset.messageId ?? '0'
      const index = this.dataset.messageId ? Number(this.dataset.messageId) - Number(firstId) : 0
      const container = this.closest<HTMLElement>('.reader-scroll')
      return new DOMRect(0, this.dataset.messageId ? index * 20 - (container?.scrollTop ?? 0) : 0, 100, 20)
    })
    render(<App client={createPreviewClient(data)} />)
    await user.click(screen.getByRole('button', { name: '展开会话列表' }))
    await user.click(await screen.findByRole('button', { name: '虚构长会话' }))
    for (let index = 0; index < 4; index++) await user.click(screen.getByRole('button', { name: '加载后文' }))
    const reader = screen.getByRole('region', { name: '聊天记录' })
    reader.scrollTop = 8800
    fireEvent.scroll(reader)
    const anchor = within(reader).getByText('锚点消息 450').closest('li')!
    const top = anchor.getBoundingClientRect().top
    await user.click(screen.getByRole('button', { name: '加载后文' }))
    expect(reader.querySelectorAll('.message')).toHaveLength(500)
    expect(anchor.getBoundingClientRect().top).toBe(top)
    expect(reader.scrollTop).toBe(6800)
    await user.click(screen.getByRole('button', { name: '加载前文' }))
    expect(anchor.getBoundingClientRect().top).toBe(top)
    expect(reader.scrollTop).toBe(8800)
  }, 15000)

  it('相同时间的大整数编号范围准确高亮，未知时间不编造日期', async () => {
    const api = createPreviewClient([{ id: 'large', title: '虚构大编号', messages: Array.from({ length: 4 }, (_, index) => ({
      id: (9007199254740992n + BigInt(index)).toString(), sender: '示例成员', text: `大编号消息 ${index}`, time: '导出中没有日期',
    })) }])
    const page = await api.readMessages({ conversationId: 'large', direction: 'after' })
    const messages = page.items.map(item => ({ ...item, timeBucket: 1 as const, sortTime: 0 }))
    render(<ConversationReader conversation={{ id: 'large', title: '虚构大编号', messages }} range={{ start: messages[1], end: messages[2] }} sourceStatus="available" />)
    expect(screen.getByText('大编号消息 0').closest('li')).not.toHaveClass('message-source')
    expect(screen.getByText('大编号消息 1').closest('li')).toHaveClass('message-source')
    expect(screen.getByText('大编号消息 2').closest('li')).toHaveClass('message-source')
    expect(screen.getByText('大编号消息 3').closest('li')).not.toHaveClass('message-source')
    expect(screen.getAllByText('导出中没有日期')).toHaveLength(4)
    expect(screen.getByText('时间未知')).toBeInTheDocument()
    expect(screen.queryByText(/1970/)).not.toBeInTheDocument()
  })

  it('首次持久保存刷新摘要，打开后返回导入结果，重启仍由后台列表读取', async () => {
    const user = userEvent.setup()
    const { api, emit } = fakeImportApi()
    const query = createPreviewClient([{ id: '7', title: '新保存的虚构会话', messages: [{ id: '1', sender: '成员', text: '持久阅读样例' }] }])
    const summary = await query.listConversations({})
    vi.mocked(api.listConversations).mockResolvedValueOnce({ items: [], nextCursor: null }).mockResolvedValue(summary)
    api.readMessages = vi.fn(query.readMessages)
    const first = render(<App importApi={api} />)
    await waitFor(() => expect(api.listConversations).toHaveBeenCalledTimes(1))
    await user.click(screen.getByRole('button', { name: '导入会话' }))
    await user.click(screen.getByRole('button', { name: '选择文件' }))
    await waitFor(() => expect(api.startImport).toHaveBeenCalled())
    const value = snapshot({ status: 'completed', results: [saved('a', '7')] })
    vi.mocked(api.getImport).mockResolvedValue(value)
    act(() => emit(value))
    await waitFor(() => expect(api.listConversations).toHaveBeenCalledTimes(2))
    await user.click(await screen.findByRole('button', { name: '打开会话' }))
    expect(await screen.findByText('持久阅读样例')).toBeInTheDocument()
    expect(api.readMessages).toHaveBeenCalledExactlyOnceWith({ conversationId: '7', direction: 'after', limit: 100 })
    await user.click(screen.getByRole('button', { name: '返回导入结果' }))
    expect(await screen.findByText('已保存 500 条消息。')).toBeInTheDocument()
    await waitFor(() => expect(screen.getByRole('button', { name: '打开会话' })).toHaveFocus())
    first.unmount()
    render(<App importApi={api} />)
    await user.click(screen.getByRole('button', { name: '展开会话列表' }))
    expect(await screen.findByRole('button', { name: '新保存的虚构会话' })).toBeInTheDocument()
  })

  it('从批量导入明细打开会话后，返回摘要并聚焦查看结果入口', async () => {
    const user = userEvent.setup()
    const { api, emit } = fakeImportApi()
    api.readMessages = createPreviewClient([{ id: '9', title: '已有会话', messages: [] }]).readMessages
    render(<App importApi={api} />)
    await user.click(screen.getByRole('button', { name: '导入会话' }))
    await user.click(screen.getByRole('button', { name: '选择文件' }))
    await waitFor(() => expect(api.startImport).toHaveBeenCalled())
    act(() => emit(snapshot({ status: 'completed', results: [saved('a', '7'), saved('b', '9')] })))
    await user.click(await screen.findByRole('button', { name: '查看导入结果' }))
    await user.click(screen.getAllByRole('button', { name: '打开会话' })[1])
    await user.click(await screen.findByRole('button', { name: '返回导入结果' }))
    await waitFor(() => expect(screen.getByRole('button', { name: '查看导入结果' })).toHaveFocus())
    expect(screen.queryByRole('dialog', { name: '导入结果' })).toBeNull()
  })

  it('正式查询只取摘要和第一页，未知时间保留原始文本并标明时间未知', async () => {
    const user = userEvent.setup()
    const api = createPreviewClient(conversations)
    const list = vi.spyOn(api, 'listConversations')
    const read = vi.spyOn(api, 'readMessages')
    render(<App client={api} />)
    await user.click(screen.getByRole('button', { name: '展开会话列表' }))
    await user.click(await screen.findByRole('button', { name: '项目讨论' }))
    expect(list).toHaveBeenCalledTimes(1)
    expect(read).toHaveBeenCalledExactlyOnceWith({ conversationId: 'sample', direction: 'after', limit: 100 })
    expect(await screen.findByText('时间未知')).toBeInTheDocument()
    expect(screen.getByText('<script>原文不是网页</script>').closest('li')).toHaveClass('message-self')
    expect(screen.queryByText(/1970/)).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: '个人总览' }))
    expect(screen.queryByText(/完成会话分析后/)).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: '打开会话整理' }))
    expect(await screen.findByRole('heading', { name: '项目讨论' })).toBeVisible()
  })

  it('加号进入导入页，不改变抽屉状态；保留行内管理空间', async () => {
    const user = userEvent.setup()
    render(<App />)
    await user.click(screen.getByRole('button', { name: '导入会话' }))
    expect(screen.getByRole('button', { name: '展开会话列表' })).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByRole('button', { name: '数据导入' })).not.toBeInTheDocument()
    await waitFor(() => expect(screen.getByRole('button', { name: '选择文件' })).toHaveFocus())
    expect(screen.queryByRole('button', { name: '管理会话' })).not.toBeInTheDocument()
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
    expect(screen.getByRole('region', { name: '文件导入' })).toBeInTheDocument()
  })

  it('选择和拖入文件只显示文件名，不读取正文、不创建会话', async () => {
    const user = userEvent.setup()
    render(<App />)
    await user.click(screen.getByRole('button', { name: '导入会话' }))
    const file = new File(['private content'], '聊天记录.json', { type: 'application/json' })
    const read = vi.fn()
    Object.defineProperty(file, 'text', { value: read })
    await user.upload(screen.getByLabelText('选择聊天记录文件'), file)
    expect(screen.getByRole('status')).toHaveTextContent('聊天记录.json')
    expect(screen.getByRole('status')).toHaveTextContent('尚未导入')
    expect(read).not.toHaveBeenCalled()
    const next = new File(['other'], '另一份.txt')
    fireEvent.drop(screen.getByRole('region', { name: '文件导入' }), {
      dataTransfer: { files: [next], types: ['Files'], items: [] },
    })
    expect(screen.getByRole('status')).toHaveTextContent('另一份.txt')
    expect(screen.getByRole('status')).not.toHaveTextContent('聊天记录.json')
    await user.click(screen.getByRole('button', { name: '展开会话列表' }))
    const drawer = screen.getByLabelText('会话列表', { selector: 'div' })
    expect(drawer.firstElementChild).toBeEmptyDOMElement()
    await user.click(screen.getByRole('button', { name: '收起侧栏' }))
    expect(drawer.firstElementChild).toBeEmptyDOMElement()
    expect(screen.queryByLabelText('暂无会话')).not.toBeInTheDocument()
    expect(screen.queryByText('导入成功')).not.toBeInTheDocument()
  })

  it('一次拖入多个文件提示重新选择，不丢弃已选文件', async () => {
    const user = userEvent.setup()
    render(<App />)
    await user.click(screen.getByRole('button', { name: '导入会话' }))
    await user.upload(screen.getByLabelText('选择聊天记录文件'), new File(['a'], '保留.txt'))
    fireEvent.drop(screen.getByRole('region', { name: '文件导入' }), {
      dataTransfer: { files: [new File(['b'], 'b.txt'), new File(['c'], 'c.txt')], types: ['Files'], items: [] },
    })
    expect(screen.getByRole('alert')).toHaveTextContent('请一次选择一个文件')
    expect(screen.getByRole('status')).toHaveTextContent('保留.txt')
  })

  it('折叠后仍能用键盘继续加载和重试，展开时恢复文字且保留列表状态', async () => {
    const user = userEvent.setup()
    const load = vi.fn(), retry = vi.fn()
    const sidebar = (wide: boolean, loading = false) => <TooltipProvider>
      <ConversationNavigation wide={wide} conversations={conversations} onSelect={vi.fn()} onImport={vi.fn()}
        hasMore loading={loading} error="读取失败" onLoadMore={load} onRefresh={retry} />
    </TooltipProvider>
    const { rerender } = render(sidebar(false))
    await user.click(screen.getByRole('button', { name: '展开会话列表' }))
    const button = (name: string) => screen.getByRole('button', { name })
    expect(button('加载更多会话')).toHaveTextContent('')
    await user.tab()
    await user.tab()
    expect(button('加载更多会话')).toHaveFocus()
    expect(await screen.findByRole('tooltip')).toHaveTextContent('加载更多会话')
    await user.keyboard('{Enter}')
    expect(load).toHaveBeenCalledTimes(1)
    await user.tab()
    expect(button('重试会话列表')).toHaveFocus()
    await user.keyboard(' ')
    expect(retry).toHaveBeenCalledTimes(1)
    rerender(sidebar(false, true))
    expect(button('加载更多会话')).toBeDisabled()
    rerender(sidebar(true))
    expect(button('加载更多会话')).toHaveTextContent('加载更多会话')
    expect(button('重试会话列表')).toHaveTextContent('重试会话列表')
    expect(button('收起会话列表')).toHaveAttribute('aria-expanded', 'true')
  })

  it('侧栏只在会话切换时露出当前行，列表刷新不打断手动滚动', async () => {
    const items = [{ id: '1', title: '第一段' }, { id: '2', title: '第二段' }]
    const sidebar = (activeId?: string) => <TooltipProvider>
      <ConversationNavigation wide activeId={activeId} conversations={[...items]} onSelect={vi.fn()} onImport={vi.fn()} />
    </TooltipProvider>
    const { rerender } = render(sidebar())
    await userEvent.click(screen.getByRole('button', { name: '展开会话列表' }))
    const list = screen.getByLabelText('会话列表', { selector: 'div' }).firstElementChild!
    const row = screen.getByRole('button', { name: '第二段' })
    vi.spyOn(list, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 100, 200, 80))
    vi.spyOn(row, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 188, 200, 48))
    rerender(sidebar('2'))
    expect(list.scrollTop).toBe(56)
    list.scrollTop = 0
    rerender(sidebar('2'))
    expect(list.scrollTop).toBe(0)
  })

  it('抽屉与侧栏独立，收起抽屉保留同一正文元素及阅读位置', async () => {
    const user = userEvent.setup()
    render(<App conversations={conversations} />)
    await user.click(screen.getByRole('button', { name: '展开会话列表' }))
    await user.click(screen.getByRole('button', { name: '项目讨论' }))
    const reader = screen.getByRole('region', { name: '聊天记录' })
    reader.scrollTop = 120
    expect(within(reader).getByText('<script>原文不是网页</script>')).toBeInTheDocument()
    expect(reader.querySelector('script')).toBeNull()
    await user.click(screen.getByRole('button', { name: '收起侧栏' }))
    expect(screen.getByRole('button', { name: '项目讨论' })).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: '收起会话列表' }))
    expect(screen.getByLabelText('会话列表', { selector: 'div' })).toHaveAttribute('inert')
    expect(screen.getByRole('region', { name: '聊天记录' })).toBe(reader)
    expect(reader.scrollTop).toBe(120)
    await user.click(screen.getByRole('button', { name: '展开会话列表' }))
    expect(screen.getByRole('button', { name: '项目讨论' })).toHaveAttribute('aria-current', 'true')
    expect(screen.getByRole('region', { name: '聊天记录' })).toBe(reader)
  })

  it('阅读可草拟 AI 问题，无模型时不发送，品牌返回封面后卸载正文', async () => {
    const user = userEvent.setup()
    render(<App conversations={conversations} />)
    await user.click(screen.getByRole('button', { name: '展开会话列表' }))
    await user.click(screen.getByRole('button', { name: '项目讨论' }))
    await user.click(screen.getByRole('button', { name: 'AI 对话' }))
    expect(screen.getByRole('textbox', { name: '向 AI 提问' })).toBeInTheDocument()
    await pasteComposerText('帮我看看这段交流')
    expect(screen.getByRole('button', { name: '发送给 AI' })).toHaveAttribute('aria-disabled', 'true')
    await user.click(screen.getByRole('link', { name: 'Whomi 首页' }))
    expect(screen.queryByText('先确认页面范围。')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: '收起侧栏' })).toBeInTheDocument()
  })

  it('窄屏用键盘进入导入页时关闭覆盖面板并转移焦点', async () => {
    setViewport(true)
    const user = userEvent.setup()
    render(<App />)
    await user.click(screen.getByRole('button', { name: '展开侧栏' }))
    screen.getByRole('button', { name: '导入会话' }).focus()
    await user.keyboard('{Enter}')
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    await waitFor(() => expect(screen.getByRole('button', { name: '选择文件' })).toHaveFocus())
    expect(screen.getByRole('main')).not.toHaveAttribute('inert')
    await user.click(screen.getByRole('button', { name: '展开侧栏' }))
    await user.click(screen.getByRole('button', { name: '导入会话' }))
    await waitFor(() => expect(screen.getByRole('button', { name: '选择文件' })).toHaveFocus())
  })
})
