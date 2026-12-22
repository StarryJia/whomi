import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { expect, it, vi } from 'vitest'
import App from '../../App'
import type { AiEvent, AnalysisTask } from '../../shared/ai-contract'
import { fixtureInsightReport } from '../../../tests/backend/insight-report-fixture'
import type { DesktopApi } from '../../shared/desktop-api'
import { ConversationWorkspace } from '../conversation-ai/workspace'
import type { ConversationAiAdapter } from '../conversation-ai/types'
import { ConversationReader } from '../conversations'
import { InsightResumeModel } from './insight-resume-model'
import { InsightsLibrary } from './insights-library'
import { ExceptionNoticeProvider } from '../ui/exception-notices'

const report = fixtureInsightReport({
  personal: '你提议[那次改期](cite:10)。', relationship: '你和 ta 一起核对了时间。',
}, [{ messageId: '10', revision: 'a'.repeat(64) }])
const reportSummary = { format: report.format, dimensions: report.dimensions }
const completed: AnalysisTask = {
  id: '24', conversationId: '1', conversationTitle: '小林', modelId: 'm', state: 'completed',
  analyzedMessages: 12, totalMessages: 12, skippedMessages: 0, usage: {}, valid: true, eventSequence: 3, reportSummary,
  scope: { kind: 'dates', startDate: '2026-10-01', endDate: '2026-10-31', timezone: 'Asia/Shanghai' },
  sourceStartTimeMs: Date.UTC(2026, 9, 3), sourceEndTimeMs: Date.UTC(2026, 9, 3),
}
const baseAdapter: ConversationAiAdapter = { models: [{ id: 'm', label: '本机模型' }], skills: [], analyze: vi.fn(), respond: vi.fn() }

it('从任务行任意内容打开指定任务，详情和任务控制按钮单独操作', async () => {
  const user = userEvent.setup()
  const onTask = vi.fn()
  let finishPause!: () => void
  const onStop = vi.fn(() => new Promise<void>(resolve => { finishPause = resolve }))
  const onContinue = vi.fn(async () => {})
  const { reportSummary: _summary, ...base } = completed
  const running: AnalysisTask = { ...base, state: 'running', analyzedMessages: 6, elapsedMs: 2500, modelId: '示例模型' }
  render(<InsightsLibrary tasks={[running, { ...running, id: '25', state: 'stopped' }, { ...running, id: '26', state: 'failed' },
    { ...running, id: '27', state: 'queued' }]}
    conversations={[]} loading={false} error="" retry={() => {}} onSelect={() => {}} onReturn={() => {}}
    onTask={onTask} onStop={onStop} onContinue={onContinue} onConversations={() => {}} onRenameBusy={() => {}} />)
  const [runningRow, pausedRow, failedRow, queuedRow] = screen.getAllByRole('listitem')
  const row = within(runningRow)
  const title = row.getByRole('button', { name: /会话洞察 #24/ })
  for (const target of [title, row.getByRole('status'), row.getByText(/已运行 00:02/), row.getByText('示例模型'), runningRow]) {
    await user.click(target)
    expect(onTask).toHaveBeenLastCalledWith('1', '24')
  }
  expect(onTask).toHaveBeenCalledTimes(5)

  title.focus()
  await user.keyboard('{Enter}')
  expect(onTask).toHaveBeenCalledTimes(6)
  await user.tab()
  expect(row.getByRole('button', { name: '暂停' })).toHaveFocus()
  await user.keyboard(' ')
  expect(onStop).toHaveBeenCalledExactlyOnceWith('24')
  expect(row.getByRole('status')).toHaveTextContent('正在暂停')
  expect(row.getByRole('button', { name: '暂停' })).toBeDisabled()
  await act(async () => finishPause())
  await user.click(row.getByRole('button', { name: '详情' }))
  await waitFor(() => expect(row.getByRole('group', { name: '分析用量' })).toBeVisible())
  await user.click(within(pausedRow).getByRole('button', { name: '继续洞察' }))
  await user.click(within(failedRow).getByRole('button', { name: '重试' }))
  expect(onContinue.mock.calls).toEqual([['25'], ['26']])
  expect(onTask).toHaveBeenCalledTimes(6)
  await user.click(within(pausedRow).getByRole('status'))
  expect(onTask).toHaveBeenLastCalledWith('1', '25')
  const queued = within(queuedRow)
  expect(queued.getByRole('status')).toHaveTextContent('排队中')
  expect(queued.queryByRole('button', { name: '更换模型并继续' })).not.toBeInTheDocument()
  await user.click(queued.getByRole('button', { name: '暂停' }))
  expect(onStop).toHaveBeenLastCalledWith('27')
  expect(queued.getByRole('status')).toHaveTextContent('正在暂停')
  expect(queued.getByRole('button', { name: '暂停' })).toBeDisabled()
  await act(async () => finishPause())
})

it('排队期间运行时间冻结，开始生成才递增，失败后保留覆盖和耗时', () => {
  vi.useFakeTimers()
  const startInterval = vi.spyOn(globalThis, 'setInterval')
  try {
    const running: AnalysisTask = { ...completed, reportSummary: undefined, state: 'running',
      analyzedMessages: 6, elapsedMs: 3000, elapsedSampledAtMs: Date.now() }
    const library = (task: AnalysisTask) => <InsightsLibrary tasks={[task]} conversations={[]} loading={false} error=""
      retry={() => {}} onSelect={() => {}} onReturn={() => {}} onTask={() => {}} onConversations={() => {}} onRenameBusy={() => {}} />
    const { rerender } = render(library({ ...running, state: 'queued' }))
    expect(screen.getByRole('status')).toHaveTextContent('排队中')
    act(() => vi.advanceTimersByTime(10_000))
    expect(screen.getByText('已运行 00:03 · 2 消息数/s')).toBeVisible()
    expect(startInterval).not.toHaveBeenCalled()
    rerender(library({ ...running, elapsedSampledAtMs: Date.now() }))
    expect(screen.getByRole('status')).toHaveTextContent('生成中')
    expect(startInterval).toHaveBeenCalledWith(expect.any(Function), 1000)
    expect(screen.getByText('已运行 00:03 · 2 消息数/s')).toBeVisible()
    act(() => vi.advanceTimersByTime(3000))
    expect(screen.getByText('已运行 00:06 · 1 消息数/s')).toBeVisible()
    rerender(library({ ...running, state: 'failed', elapsedMs: 6000, elapsedSampledAtMs: undefined }))
    act(() => vi.advanceTimersByTime(3000))
    expect(screen.getByRole('status')).toHaveTextContent('生成失败')
    expect(screen.getByText(/6 \/ 12 条/)).toBeVisible()
    expect(screen.getByText(/已运行 00:06 · 1 消息数\/s/)).toBeVisible()
  } finally {
    startInterval.mockRestore()
    vi.useRealTimers()
  }
})

it.each([
  ['找不到来源', []],
  ['来源为空', [{ ...report.citations[0], sources: [] }]],
  ['来源属于其他会话', [{ ...report.citations[0], conversationId: '2' }]],
] as const)('报告中的引用%s时提示无法定位，保留报告且不读取聊天', async (_reason, citations) => {
  const user = userEvent.setup()
  const readInsightCitation = vi.fn()
  const api = { ai: {
    listAnalyses: async () => [completed], getReport: async () => ({ ...report, citations }),
    readInsightCitation, onEvent: () => () => {},
  } } as unknown as DesktopApi
  render(<App preview conversations={[]} importApi={api} />)
  await user.click(screen.getByRole('button', { name: '会话洞察列表' }))
  await user.click(await screen.findByRole('button', { name: /小林.*会话洞察.*#24/ }))
  expect(screen.queryByRole('button', { name: '你和 ta 一起核对了时间。' })).toBeNull()
  const citation = screen.getByRole('button', { name: '那次改期' })
  expect(citation).not.toHaveAttribute('aria-haspopup')
  await user.click(citation)
  expect(screen.getByRole('alert')).toHaveTextContent('无法定位这处引用的原文')
  await user.click(screen.getByRole('button', { name: '关闭提醒' }))
  expect(citation).toHaveFocus()
  await user.keyboard('{Enter}')
  expect(screen.getByRole('alert')).toHaveTextContent('无法定位这处引用的原文')
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(readInsightCitation).not.toHaveBeenCalled()
})

it('管理正常读取后可浏览同名报告并在原位改名，失败保留输入及旧标题', async () => {
  const user = userEvent.setup()
  const renameAnalysis = vi.fn()
    .mockRejectedValueOnce(new Error('保存失败'))
    .mockResolvedValueOnce({ ...completed, title: '那次合作', eventSequence: 4 })
  const listAnalyses = vi.fn(async () => [completed, { ...completed, id: '23' }])
  const api = { ai: { listAnalyses, getReport: async () => report, renameAnalysis, onEvent: () => () => {} } } as unknown as DesktopApi
  render(<App preview conversations={[]} importApi={api} />)
  await user.click(screen.getByRole('button', { name: '会话洞察列表' }))
  const row = await screen.findByRole('button', { name: /小林.*会话洞察.*#24/ })
  expect(screen.getByRole('button', { name: /小林.*会话洞察.*#23/ })).toBeVisible()
  expect(screen.queryByRole('button', { name: /新建报告|开始洞察/ })).toBeNull()
  await user.click(row)
  expect(screen.getByRole('heading', { name: '会话洞察', level: 1 })).toBeVisible()
  expect(screen.getByRole('heading', { name: '关于你' })).toBeVisible()
  expect(screen.getByRole('heading', { name: '你们的相处' })).toBeVisible()
  expect(screen.getByText('2026.10.03—2026.10.03')).toBeVisible()
  await user.click(screen.getByRole('button', { name: '重命名' }))
  const title = screen.getByRole('textbox', { name: '报告名称' })
  expect(title).toHaveFocus()
  await user.clear(title)
  await user.type(title, '  那次合作  ')
  await user.click(screen.getByRole('button', { name: '保存' }))
  const notice = within(screen.getByRole('region', { name: '异常提醒' }))
  expect(await notice.findByRole('alert')).toHaveTextContent('无法保存报告名称')
  await user.click(notice.getByRole('button', { name: '展开详情' }))
  expect(notice.getByText('发生未知错误')).toBeVisible()
  expect(title).toHaveValue('  那次合作  ')
  await user.click(screen.getByRole('button', { name: '保存' }))
  expect(await screen.findByRole('heading', { name: '那次合作', level: 1 })).toBeVisible()
  expect(renameAnalysis).toHaveBeenLastCalledWith({ taskId: '24', title: '那次合作' })
  await user.click(screen.getByRole('button', { name: '返回' }))
  expect(await screen.findByRole('button', { name: /小林.*那次合作.*#24/ })).toBeVisible()
  expect(screen.getByRole('button', { name: /小林.*会话洞察.*#23/ })).toBeVisible()
})

it.each([
  { scope: completed.scope, timezone: 'Asia/Shanghai', hour: 16 },
  { scope: { kind: 'all' } as const, timezone: 'Pacific/Kiritimati', hour: 10 },
])('按报告冻结的时区展示实际首末消息日期 ($timezone)', async ({ scope, timezone, hour }) => {
  const user = userEvent.setup()
  const reportWithTwoDays = {
    ...completed, scope, timezone,
    sourceStartTimeMs: Date.UTC(2026, 9, 2, hour, 30),
    sourceEndTimeMs: Date.UTC(2026, 9, 3, hour, 30),
  }
  const api = { ai: { listAnalyses: async () => [reportWithTwoDays], onEvent: () => () => {} } } as unknown as DesktopApi
  render(<App preview conversations={[]} importApi={api} />)
  await user.click(screen.getByRole('button', { name: '会话洞察列表' }))
  const row = await screen.findByRole('button', { name: /小林.*会话洞察.*#24/ })
  expect(row).toHaveTextContent('对话范围 2026.10.03—2026.10.04')
  await user.click(row)
  expect(screen.getByText('2026.10.03—2026.10.04')).toBeVisible()
})

it('打开短报告再返回时恢复列表原有滚动位置、分组和行焦点', async () => {
  const user = userEvent.setup()
  const api = { ai: {
    listAnalyses: async () => [completed, { ...completed, id: '25', conversationId: '2', conversationTitle: '小陈' }],
    onEvent: () => () => {},
  } } as unknown as DesktopApi
  render(<App preview conversations={[]} importApi={api} />)
  await user.click(screen.getByRole('button', { name: '会话洞察列表' }))
  const row = await screen.findByRole('button', { name: /小林.*会话洞察.*#24/ })
  const group = screen.getByRole('button', { name: '小陈（1）' })
  await user.click(group)
  const main = screen.getByRole('main')
  const list = row.closest('.insights-list')!
  let scrollTop = 420
  Object.defineProperty(main, 'scrollTop', {
    // 短报告替换长列表时，浏览器把滚动位置限制为 0。
    get: () => list.hasAttribute('hidden') ? 0 : scrollTop,
    set: (value: number) => { scrollTop = value },
  })

  await user.click(row)
  expect(main.scrollTop).toBe(0)
  await user.click(screen.getByRole('button', { name: '返回' }))
  expect(main.scrollTop).toBe(420)
  expect(group).toHaveAttribute('aria-expanded', 'false')
  expect(row).toHaveFocus()
})

it('列表从无数据读取失败后重试，只有成功返回空结果才显示前往会话', async () => {
  const user = userEvent.setup()
  let fail!: (reason: Error) => void
  const listAnalyses = vi.fn(async (): Promise<AnalysisTask[]> => [])
    .mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = reject }))
  const api = { ai: { listAnalyses, onEvent: () => () => {} } } as unknown as DesktopApi
  render(<App preview conversations={[]} importApi={api} />)
  await user.click(screen.getByRole('button', { name: '会话洞察列表' }))
  expect(screen.getByRole('status')).toHaveTextContent('正在读取报告列表')
  expect(screen.queryByText('暂无洞察报告')).toBeNull()
  await act(async () => fail(new Error('网络不可用')))
  const error = await screen.findByRole('alert')
  expect(error).toHaveTextContent('报告列表读取失败')
  expect(error).not.toHaveTextContent('网络')
  await user.click(screen.getByRole('button', { name: '重试' }))
  expect(await screen.findByRole('button', { name: '前往会话' })).toBeVisible()
  expect(listAnalyses).toHaveBeenCalledTimes(2)
})

it('读取或保存本人失败时保留选择，成功后需再次点击洞察才显示范围', async () => {
  const user = userEvent.setup()
  const adapter = { ...baseAdapter, analyze: vi.fn() }
  const listMembers = vi.fn(async () => [{ id: '1', displayName: '小周', accountId: null, confirmedSelf: false, selfHint: true }])
    .mockRejectedValueOnce({ code: 'MEMBER_MISSING', action: '重新读取成员。' })
  const confirmSelf = vi.fn(async () => undefined).mockRejectedValueOnce({ code: 'INVALID_MEMBER', action: '重新保存本人。' })
  render(<ConversationReader conversation={{ id: '1', title: '小林', messages: [] }} messageCount={12}
    aiAdapter={adapter} api={{ listMembers, confirmSelf } as unknown as DesktopApi} />)
  await user.click(await screen.findByRole('button', { name: '取消' }))
  const entry = screen.getByRole('button', { name: '会话洞察' })
  await user.click(entry)
  expect(screen.getByRole('dialog')).toHaveTextContent('请先选择本人，再开始会话洞察。')
  expect(screen.queryByRole('button', { name: '开始洞察' })).toBeNull()
  await user.click(screen.getByRole('button', { name: '重新读取成员' }))
  expect(await screen.findByText('来源推测')).toBeVisible()
  expect(screen.getByRole('button', { name: '设为本人' })).toBeDisabled()
  await user.click(await screen.findByRole('radio', { name: /小周/ }))
  expect(screen.queryByRole('button', { name: '开始洞察' })).toBeNull()
  await user.click(screen.getByRole('button', { name: '设为本人' }))
  expect(await screen.findByRole('alert')).toHaveTextContent('重新保存本人')
  expect(screen.getByRole('radio', { name: /小周/ })).toBeChecked()
  expect(screen.queryByRole('button', { name: '开始洞察' })).toBeNull()
  await user.click(screen.getByRole('button', { name: '设为本人' }))
  expect(confirmSelf).toHaveBeenCalledWith('1', '1')
  expect(screen.queryByRole('button', { name: '开始洞察' })).toBeNull()
  await user.click(entry)
  expect(screen.getByRole('button', { name: '开始洞察' })).toBeVisible()
  expect(adapter.analyze).not.toHaveBeenCalled()
})

it('删除后迟到的报告事件和列表结果都不会恢复已删除的报告', async () => {
  const user = userEvent.setup()
  let publish!: (event: AiEvent) => void
  let resolveList!: (value: AnalysisTask[]) => void
  const listAnalyses = vi.fn(() => new Promise<AnalysisTask[]>(resolve => { resolveList = resolve }))
  const deleteAnalysis = vi.fn(async () => {})
  const api = { ai: { listAnalyses, deleteAnalysis, onEvent: (listener: typeof publish) => { publish = listener; return () => {} } } } as unknown as DesktopApi
  render(<App preview conversations={[]} importApi={api} />)
  await user.click(screen.getByRole('button', { name: '会话洞察列表' }))
  await act(async () => publish({ kind: 'analysis', snapshot: { ...completed, eventSequence: 2, state: 'running', reportSummary: undefined } }))
  await act(async () => resolveList([completed, { ...completed, id: '23' }]))
  await act(async () => publish({ kind: 'analysis', snapshot: completed }))
  expect(listAnalyses).toHaveBeenCalledTimes(2)
  const row = screen.getByRole('button', { name: /小林.*会话洞察.*#24/ })
  fireEvent.contextMenu(row)
  await user.click(await screen.findByRole('menuitem', { name: '删除' }))
  const dialog = await screen.findByRole('dialog', { name: '删除报告' })
  expect(dialog).toHaveTextContent('#24')
  expect(dialog).toHaveTextContent('小林')
  expect(dialog).toHaveTextContent('对话范围：2026.10.03—2026.10.03')
  await user.click(within(dialog).getByRole('button', { name: '确认删除' }))
  expect(deleteAnalysis).toHaveBeenCalledWith('24')
  await act(async () => publish({ kind: 'analysis', snapshot: { ...completed, eventSequence: 30 } }))
  await act(async () => resolveList([completed, { ...completed, id: '23' }]))
  expect(screen.queryByRole('button', { name: /小林.*会话洞察.*#24/ })).not.toBeInTheDocument()
  expect(screen.getByRole('button', { name: /小林.*会话洞察.*#23/ })).toBeVisible()
})

it.each(['报告', '会话'])('原文读取期间删除%s后退出到列表，不向已删除的引用交还焦点', async target => {
  const user = userEvent.setup()
  let publish!: (event: AiEvent) => void
  let conversationDeleted!: (id: string) => void
  let release!: () => void
  const api = {
    onConversationDeleted: (listener: typeof conversationDeleted) => { conversationDeleted = listener; return () => {} },
    ai: {
      listAnalyses: async () => [completed, { ...completed, id: '23' }],
      getReport: async () => report,
      readInsightCitation: async () => {
        await new Promise<void>(resolve => { release = resolve })
        return { status: 'unavailable' }
      },
      onEvent: (listener: typeof publish) => { publish = listener; return () => {} },
    },
  } as unknown as DesktopApi
  render(<App preview conversations={[]} importApi={api} />)
  await user.click(screen.getByRole('button', { name: '会话洞察列表' }))
  await user.click(await screen.findByRole('button', { name: /小林.*会话洞察.*#24/ }))
  const citation = screen.getByRole('button', { name: '那次改期' })
  await user.click(citation)
  const dialog = screen.getByRole('dialog')
  within(dialog).getByRole('button', { name: '关闭原文' }).focus()
  const restored = vi.fn()
  citation.addEventListener('focus', restored)
  await act(async () => {
    if (target === '报告') publish({ kind: 'analysis-deleted', taskId: '24', conversationId: '1' })
    else conversationDeleted('1')
  })
  await act(async () => release())
  expect(restored).not.toHaveBeenCalled()
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(screen.queryByRole('alert')).toBeNull()
  expect(screen.getByRole('heading', { name: '会话洞察' })).toHaveFocus()
  if (target === '报告') expect(screen.getByRole('button', { name: /小林.*会话洞察.*#23/ })).toBeVisible()
  else expect(screen.getByRole('heading', { name: '暂无洞察报告' })).toBeVisible()
})

it.each(['下一行', '页面标题'])('删除通知先于请求回执时聚焦%s，跳过同时移除的相邻报告', async target => {
  const user = userEvent.setup()
  let publish!: (event: AiEvent) => void
  let finishDelete!: () => void
  const deleteAnalysis = vi.fn(() => new Promise<void>(resolve => { finishDelete = resolve }))
  const candidates = [completed, { ...completed, id: '23' }]
  if (target === '下一行') candidates.push({ ...completed, id: '22' })
  const api = { ai: {
    listAnalyses: async () => candidates, deleteAnalysis,
    onEvent: (listener: typeof publish) => { publish = listener; return () => {} },
  } } as unknown as DesktopApi
  render(<App preview conversations={[]} importApi={api} />)
  await user.click(screen.getByRole('button', { name: '会话洞察列表' }))
  fireEvent.contextMenu(await screen.findByRole('button', { name: /小林.*会话洞察.*#24/ }))
  await user.click(await screen.findByRole('menuitem', { name: '删除' }))
  await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: '确认删除' }))
  expect(deleteAnalysis).toHaveBeenCalledExactlyOnceWith('24')

  await act(async () => {
    for (const taskId of ['23', '24']) publish({ kind: 'analysis-deleted', taskId, conversationId: '1' })
  })
  expect(screen.queryByRole('dialog')).toBeNull()
  const destination = target === '下一行'
    ? screen.getByRole('button', { name: /小林.*会话洞察.*#22/ })
    : screen.getByRole('heading', { name: '会话洞察' })
  expect(destination).toHaveFocus()
  await act(async () => finishDelete())
  expect(destination).toHaveFocus()
})

it('指定暂停任务只显示进度，关窗和开窗都不自动续跑，开始原任务后才允许继续', async () => {
  const user = userEvent.setup()
  const paused: AnalysisTask = { ...completed, state: 'stopped', analyzedMessages: 6, reportSummary: undefined,
    usage: { totalInputTokens: 100, cacheWriteTokens: 0 } }
  const continueAnalysis = vi.fn(async () => ({ taskId: paused.id, task: paused }))
  const adapter = { ...baseAdapter, continueAnalysis, watchAnalysis: vi.fn(async (_id, update) => update(paused)) } satisfies ConversationAiAdapter
  render(<ConversationWorkspace conversationId="1" title="小林" messageCount={12} references={[]}
    onClearReferences={() => {}} onJumpReference={() => {}} adapter={adapter} openAnalysisOnEntry initialAnalysisTaskId={paused.id}>
    {({ analysisControl }) => analysisControl}
  </ConversationWorkspace>)
  expect(await screen.findByText('已暂停', { exact: true })).toBeVisible()
  expect(continueAnalysis).not.toHaveBeenCalled()
  await user.click(screen.getByRole('button', { name: '详情' }))
  expect(screen.getByText('缓存写入').nextElementSibling).toHaveTextContent('0 token')
  expect(screen.getByText('缓存读取').nextElementSibling).toHaveTextContent('—')
  await user.click(screen.getByRole('button', { name: '关闭会话洞察' }))
  await user.click(screen.getByRole('button', { name: '会话洞察' }))
  expect(continueAnalysis).not.toHaveBeenCalled()
  await user.click(screen.getByRole('button', { name: '继续洞察' }))
  expect(continueAnalysis).toHaveBeenCalledOnce()
  expect(continueAnalysis).toHaveBeenCalledWith(paused.id, expect.any(AbortSignal), expect.any(Function))
})

it('范围日期倒置后直接定位输入错误并阻止开始', async () => {
  const user = userEvent.setup()
  const adapter = { ...baseAdapter, analyze: vi.fn() }
  render(<ConversationWorkspace conversationId="1" title="小林" messageCount={12} references={[]}
    onClearReferences={() => {}} onJumpReference={() => {}} adapter={adapter}>
    {({ analysisControl }) => analysisControl}
  </ConversationWorkspace>)
  await user.click(screen.getByRole('button', { name: '会话洞察' }))
  await user.click(screen.getByRole('radio', { name: '日期范围' }))
  fireEvent.change(screen.getByLabelText('开始日期'), { target: { value: '2026-10-31' } })
  fireEvent.change(screen.getByLabelText('结束日期'), { target: { value: '2026-10-01' } })
  expect(screen.getByRole('alert')).toHaveTextContent('开始日期不能晚于结束日期')
  expect(screen.getByRole('button', { name: '开始洞察' })).toBeDisabled()
  expect(adapter.analyze).not.toHaveBeenCalled()
})

it('预算耗尽时仍可在原会话选择新范围，重新选择不会续跑耗尽的任务', async () => {
  const user = userEvent.setup()
  const expired: AnalysisTask = { ...completed, state: 'failed', reportSummary: undefined, error: '分析已达用量上限，请缩小范围。' }
  const continueAnalysis = vi.fn()
  const adapter = { ...baseAdapter, analyze: vi.fn(), continueAnalysis, watchAnalysis: async (_id, update) => update(expired) } satisfies ConversationAiAdapter
  render(<ConversationWorkspace conversationId="1" title="小林" messageCount={12} references={[]}
    onClearReferences={() => {}} onJumpReference={() => {}} adapter={adapter} openAnalysisOnEntry initialAnalysisTaskId={expired.id}>
    {({ analysisControl }) => analysisControl}
  </ConversationWorkspace>)
  expect(await screen.findByRole('button', { name: '重试' })).toBeVisible()
  await user.click(screen.getByRole('button', { name: '再次洞察' }))
  expect(screen.getByRole('radio', { name: '日期范围' })).toBeInTheDocument()
  expect(continueAnalysis).not.toHaveBeenCalled()
  expect(adapter.analyze).not.toHaveBeenCalled()
})

it('洞察异常首屏显示正文，原会话保留进度和恢复操作', async () => {
  const expired: AnalysisTask = { ...completed, state: 'failed', reportSummary: undefined, error: '分析已达用量上限，请缩小范围。' }
  const adapter = { ...baseAdapter, watchAnalysis: async (_id, update) => update(expired) } satisfies ConversationAiAdapter
  render(<ExceptionNoticeProvider><ConversationWorkspace conversationId="1" title="小林" messageCount={12} references={[]}
    onClearReferences={() => {}} onJumpReference={() => {}} adapter={adapter} openAnalysisOnEntry initialAnalysisTaskId={expired.id}>
    {({ analysisControl }) => analysisControl}
  </ConversationWorkspace></ExceptionNoticeProvider>)

  const notices = await screen.findByRole('region', { name: '异常提醒' })
  expect(screen.getByRole('status')).toHaveTextContent('生成失败')
  expect(screen.getByRole('alert')).toHaveTextContent('洞察 #' + expired.id + ' 生成失败')
  expect(within(notices).queryByRole('button', { name: /展开|重试/ })).not.toBeInTheDocument()
  const detail = screen.getByText(expired.error!)
  expect(notices).toContainElement(detail)
  expect(detail).toBeVisible()
  expect(screen.getByRole('button', { name: '再次洞察' })).toBeVisible()
})

it('同一任务连续失败时，从提醒定位各自的操作日志，定位失败可原位重试', async () => {
  const user = userEvent.setup()
  const firstId = '29aabf7e-983a-4eb9-8205-68d91dc2d566'
  const secondId = 'c8995227-0e57-47f7-9906-83e97ce81a14'
  const resumeId = 'a13228fd-b21f-4c03-bd16-16292fd0b0a8'
  const resume = vi.fn().mockRejectedValue({ code: 'MODEL_CHANGED', action: '模型配置已更新，请从会话重新开始洞察。',
    operationId: resumeId, failureAtMs: Date.UTC(2026, 10, 24, 4, 32, 57) })
  const openInsightLog = vi.fn().mockRejectedValueOnce({ code: 'ERROR_LOG_OPEN_FAILED', action: '无法定位日志，请检查日志目录权限后重试。' }).mockResolvedValue(undefined)
  vi.stubGlobal('whomi', { operationDiagnostics: { openInsightLog } })
  const failed: AnalysisTask = { ...completed, state: 'failed', reportSummary: undefined, error: '模型拒绝了本次参数。' }
  const library = (failureOperationId: string) => <ExceptionNoticeProvider>
    <InsightsLibrary tasks={[{ ...failed, failureOperationId }]} conversations={[]} loading={false} error=""
      onContinue={resume} retry={() => {}} onSelect={() => {}} onReturn={() => {}} onTask={() => {}} onConversations={() => {}} onRenameBusy={() => {}} />
  </ExceptionNoticeProvider>
  try {
    const view = render(library(firstId))
    const open = screen.getByRole('button', { name: '定位本次操作日志' })
    await user.click(open)
    expect(screen.getByText('无法定位日志，请检查日志目录权限后重试。')).toBeVisible()
    await user.click(open)
    expect(screen.queryByText('无法定位日志，请检查日志目录权限后重试。')).toBeNull()
    await user.click(screen.getByRole('button', { name: '关闭提醒' }))
    view.rerender(library(secondId))
    await user.click(screen.getByRole('button', { name: '定位本次操作日志' }))
    await user.click(screen.getByRole('button', { name: '关闭提醒' }))
    await user.click(screen.getByRole('button', { name: '重试' }))
    expect(screen.getByText('模型配置已更新，请从会话重新开始洞察。')).toBeVisible()
    await user.click(screen.getByRole('button', { name: '定位本次操作日志' }))
    expect(openInsightLog.mock.calls).toEqual([[firstId], [firstId], [secondId], [resumeId]])
  } finally { vi.unstubAllGlobals() }
})

it('同一次洞察失败关闭后可折叠和重访列表，任务重试后的失败重新提醒', async () => {
  const user = userEvent.setup()
  const failed: AnalysisTask = { ...completed, state: 'failed', reportSummary: undefined, error: '连接失败，请重试。' }
  let publish!: (event: AiEvent) => void
  const api = { ai: { listAnalyses: async () => [failed],
    onEvent: (listener: typeof publish) => { publish = listener; return () => {} } } } as unknown as DesktopApi
  render(<App preview conversations={[]} importApi={api} />)
  const openLibrary = () => user.click(screen.getByRole('button', { name: '会话洞察列表' }))
  const notices = () => screen.queryByRole('region', { name: '异常提醒' })
  await openLibrary()
  const first = within(await screen.findByRole('region', { name: '异常提醒' }))
  expect(first.getByRole('alert')).toHaveTextContent('生成失败')
  await user.click(first.getByRole('button', { name: '关闭提醒' }))
  const group = screen.getByRole('button', { name: /小林（1）/ })
  await user.click(group)
  await user.click(group)
  expect(notices()).not.toBeInTheDocument()
  await user.click(screen.getByRole('button', { name: '个人总览' }))
  await openLibrary()
  expect(notices()).not.toBeInTheDocument()
  await act(async () => publish({ kind: 'analysis', snapshot: { ...failed, eventSequence: 4, usage: { inputTokens: 100 } } }))
  expect(notices()).not.toBeInTheDocument()

  await act(async () => publish({ kind: 'analysis', snapshot: { ...failed, state: 'running', error: undefined, eventSequence: 5 } }))
  expect(screen.getByRole('status')).toHaveTextContent('生成中')
  await act(async () => publish({ kind: 'analysis', snapshot: { ...failed, eventSequence: 6 } }))
  const next = within(await screen.findByRole('region', { name: '异常提醒' }))
  expect(next.getAllByRole('alert')).toHaveLength(1)
  expect(next.getByText('连接失败，请重试。')).toBeVisible()
  await user.click(next.getByRole('button', { name: '关闭提醒' }))
  await user.click(screen.getByRole('button', { name: '个人总览' }))
  await act(async () => {
    publish({ kind: 'analysis', snapshot: { ...failed, state: 'running', error: undefined, eventSequence: 7 } })
    publish({ kind: 'analysis', snapshot: { ...failed, eventSequence: 8 } })
  })
  expect(notices()).not.toBeInTheDocument()
  await openLibrary()
  expect(within(await screen.findByRole('region', { name: '异常提醒' })).getByRole('alert')).toHaveTextContent('生成失败')
})

it('列表原位改名保存期间阻止取消和打开另一份报告，回执后恢复入口', async () => {
  const user = userEvent.setup()
  let finish!: (value: AnalysisTask) => void
  const renameAnalysis = vi.fn(() => new Promise<AnalysisTask>(resolve => { finish = resolve }))
  const api = { ai: { listAnalyses: async () => [completed, { ...completed, id: '23' }], renameAnalysis, onEvent: () => () => {} } } as unknown as DesktopApi
  render(<App preview conversations={[]} importApi={api} />)
  await user.click(screen.getByRole('button', { name: '会话洞察列表' }))
  fireEvent.contextMenu(await screen.findByRole('button', { name: /小林.*会话洞察.*#24/ }))
  await user.click(await screen.findByRole('menuitem', { name: '重命名' }))
  const input = screen.getByRole('textbox', { name: '报告名称' })
  await user.clear(input)
  await user.type(input, '合作')
  await user.click(screen.getByRole('button', { name: '保存' }))
  expect(screen.getByRole('button', { name: '取消' })).toBeDisabled()
  await user.click(screen.getByRole('button', { name: /小林.*会话洞察.*#23/ }))
  expect(input).toBeVisible()
  expect(screen.queryByRole('heading', { name: '关于你' })).not.toBeInTheDocument()
  await act(async () => finish({ ...completed, title: '合作', eventSequence: 4 }))
  expect(screen.getByRole('button', { name: /小林.*合作.*#24/ })).toBeVisible()
})


it.each([
  ['任务列表', 'INVALID_INSIGHT_CHECKPOINT'], ['会话浮窗', 'INVALID_INSIGHT_CHECKPOINT'],
  ['任务列表', 'PROCESSING_CHANGED'], ['会话浮窗', 'PROCESSING_CHANGED'],
])('%s 取消换模后焦点回到原按钮，遇到 %s 时说明原因并聚焦恢复入口', async (surface, code) => {
  const user = userEvent.setup()
  const privacy = code === 'PROCESSING_CHANGED'
  const task: AnalysisTask = { ...completed, state: privacy ? 'failed' : 'stopped', error: privacy ? '模型请求超时，请稍后继续。' : undefined,
    analyzedMessages: 6, reportSummary: undefined }
  const action = privacy ? '消息处理设置已更新，请在原会话中选择「再次洞察」。' : '请在原会话中选择「再次洞察」。'
  const resume = vi.fn().mockRejectedValue({ code, action })
  const models = [{ id: 'new', version: 1, label: '新模型' }]
  const adapter: ConversationAiAdapter = { ...baseAdapter, models, continueAnalysis: resume, watchAnalysis: async (_id, publish) => publish(task) }
  const library = surface === '任务列表'
  render(library
    ? <InsightsLibrary tasks={[task]} models={models} conversations={[]} loading={false} error="" retry={() => {}}
      onSelect={() => {}} onReturn={() => {}} onTask={() => {}} onConversations={() => {}} onRenameBusy={() => {}} onContinue={resume} />
    : <ConversationWorkspace conversationId="1" title="小林" references={[]} onClearReferences={() => {}} onJumpReference={() => {}}
      adapter={adapter} openAnalysisOnEntry initialAnalysisTaskId={task.id}>{({ analysisControl }) => analysisControl}</ConversationWorkspace>)

  const replace = { name: '更换模型并继续' }
  await user.click(await screen.findByRole('button', replace))
  await user.tab()
  expect(screen.getByRole('button', { name: '取消' })).toHaveFocus()
  await user.keyboard('{Enter}')
  expect(screen.getByRole('button', replace)).toHaveFocus()
  expect(resume).not.toHaveBeenCalled()
  await user.keyboard('{Enter}')
  await user.tab()
  await user.tab()
  expect(screen.getByRole('button', { name: '确认并继续' })).toHaveFocus()
  await user.keyboard('{Enter}')
  expect(await screen.findByRole('button', { name: library ? '返回会话' : '再次洞察' })).toHaveFocus()
  expect(screen.queryByRole('form', replace)).toBeNull()
  expect(screen.getByText(action)).toBeVisible()
  expect(screen.getByText('需重新生成')).toBeVisible()
  expect(screen.queryByRole('button', { name: /继续|重试/ })).toBeNull()
})

it.each([
  ['已暂停', undefined, undefined],
  ['生成失败', '还有原文未提交分析，请继续洞察。', '还有原文未提交分析'],
  ['请求超时', '模型请求超时，请稍后继续。', '模型请求超时'],
  ['网络异常', '未连到模型服务，请检查网络后重试。', '未连到模型服务'],
  ['模型变化', '模型配置已更新，请重新选择接续模型。', '模型配置已更新'],
  ['接续时识别', '模型服务暂时繁忙，请稍后继续洞察。', '模型服务暂时繁忙'],
])('旧断点保留进度，任务列表和浮窗引导重新确认原日期范围：%s', async (scenario, error, reason) => {
  const user = userEvent.setup()
  const known = scenario !== '接续时识别'
  const paused: AnalysisTask = { ...completed, analyzedMessages: 6, reportSummary: undefined, restartRequired: known,
    state: error ? 'failed' : 'stopped', error }
  function checkGuidance() {
    expect(screen.queryByText(/请继续洞察|稍后继续|检查网络后重试|选择接续模型/)).toBeNull()
    if (reason) expect(screen.getByText(reason + '，请在原会话中选择「再次洞察」。')).toBeVisible()
    expect(screen.queryAllByRole('alert')).toHaveLength(reason ? 1 : 0)
  }
  const resume = vi.fn().mockRejectedValue({ code: 'INVALID_INSIGHT_CHECKPOINT', action: '请在原会话中选择「再次洞察」。' })
  const models = [{ id: 'm', version: 1, label: '原模型' }]
  const api = { ai: { listAnalyses: async () => [paused], continueAnalysis: resume, onEvent: () => () => {} } } as unknown as DesktopApi
  const adapter: ConversationAiAdapter = { ...baseAdapter, analyze: vi.fn(), models, continueAnalysis: resume, watchAnalysis: async (_id, publish) => publish(paused) }
  render(<App conversations={[{ id: '1', title: '小林', messages: [] }]} importApi={api} conversationAiAdapter={adapter} />)
  await user.click(screen.getByRole('button', { name: '会话洞察列表' }))
  if (!known) {
    await user.click(screen.getByRole('button', { name: '更换模型并继续' }))
    await user.click(screen.getByRole('button', { name: '确认并继续' }))
  }
  expect(screen.queryByRole('button', { name: /继续|重试/ })).toBeNull()
  expect(screen.getByText('需重新生成')).toBeVisible()
  expect(screen.getByText(/6 \/ 12 条/)).toBeVisible()
  checkGuidance()
  await user.click(screen.getByRole('button', { name: '返回会话' }))
  expect(await screen.findByText('已提交分析 6 / 12 条')).toBeVisible()
  expect(screen.getByText('需重新生成')).toBeVisible()
  expect(screen.queryByRole('button', { name: /继续|重试/ })).toBeNull()
  checkGuidance()
  await user.click(screen.getByRole('button', { name: '再次洞察' }))
  expect(screen.getByLabelText('开始日期')).toHaveValue('2026-10-01')
  expect(screen.getByLabelText('结束日期')).toHaveValue('2026-10-31')
  await user.click(screen.getByRole('button', { name: '取消' }))
  await user.click(screen.getByRole('button', { name: '会话洞察' }))
  expect(screen.getByText('已提交分析 6 / 12 条')).toBeVisible()
  expect(screen.queryByRole('button', { name: /继续|重试/ })).toBeNull()
  expect(resume).toHaveBeenCalledTimes(known ? 0 : 1)
  expect(adapter.analyze).not.toHaveBeenCalled()
  await user.click(screen.getByRole('button', { name: '返回会话洞察' }))
  expect(await screen.findByText('需重新生成')).toBeVisible()
  expect(screen.queryByRole('button', { name: /继续|重试/ })).toBeNull()
})

it.each([
  ['请求过多，请稍后再试。', '请求过多'],
  ['模型服务暂不可用，请在服务恢复后重试。', '模型服务暂不可用'],
  ['模型服务返回 HTTP 503', '模型服务返回 HTTP 503'],
  ['未连到模型服务。请在网络恢复后重试。如需修改服务地址，请保存后从会话重新开始洞察。', '未连到模型服务'],
])('旧任务保留失败原因，可接续任务保留原提示：%s', (error, reason) => {
  const view = (restartRequired: boolean) => <InsightsLibrary tasks={[{ ...completed, state: 'failed', reportSummary: undefined, error, restartRequired }]}
    models={[]} conversations={[]} loading={false} error="" retry={() => {}} onSelect={() => {}} onReturn={() => {}}
    onTask={() => {}} onConversations={() => {}} onRenameBusy={() => {}} onContinue={vi.fn()} />
  const { rerender } = render(view(false))
  expect(screen.getByText(error)).toBeVisible()
  rerender(view(true))
  expect(screen.getByText(reason + '，请在原会话中选择「再次洞察」。')).toBeVisible()
})

it('失败洞察换服务商保留任务编号，取消不提交，切换失败后可继续选择', async () => {
  const user = userEvent.setup()
  const paused: AnalysisTask = { ...completed, id: '38', reportSummary: undefined, state: 'failed', analyzedMessages: 6 }
  const onContinue = vi.fn().mockRejectedValueOnce({ action: '请检查模型权限后重试。' }).mockResolvedValue(undefined)
  const models = [{ id: 'm', version: 1, label: '原模型', providerName: '原服务商' },
    { id: 'replacement', version: 7, label: '新模型', providerName: '新服务商', insightThinkingLevels: ['low', 'high'] as const }]
  render(<InsightsLibrary tasks={[paused]} models={models} conversations={[]} loading={false} error="" retry={() => {}}
    onSelect={() => {}} onReturn={() => {}} onTask={() => {}} onConversations={() => {}} onRenameBusy={() => {}} onContinue={onContinue} />)
  await user.click(screen.getByRole('button', { name: '更换模型并继续' }))
  expect(screen.getByText('已用模型')).toBeVisible()
  expect(screen.getByText('接续模型')).toBeVisible()
  await user.click(screen.getByRole('combobox', { name: '接续模型' }))
  await user.click(screen.getByRole('option', { name: /新模型/ }))
  expect(screen.getByText('新服务商')).toBeVisible()
  await user.click(screen.getByRole('button', { name: '取消' }))
  expect(onContinue).not.toHaveBeenCalled()
  expect(screen.getByText('分析模型')).toBeVisible()
  expect(screen.queryByText('已用模型')).not.toBeInTheDocument()
  expect(screen.getByText(/6 \/ 12 条/)).toBeVisible()
  await user.click(screen.getByRole('button', { name: '更换模型并继续' }))
  await user.click(screen.getByRole('combobox', { name: '接续模型' }))
  await user.click(screen.getByRole('option', { name: /新模型/ }))
  await user.click(screen.getByRole('button', { name: '思考强度：默认' }))
  await user.click(screen.getByRole('option', { name: '高' }))
  await user.click(screen.getByRole('button', { name: '确认并继续' }))
  expect(onContinue).toHaveBeenLastCalledWith('38', { modelId: 'replacement', version: 7, thinkingLevel: 'high' })
  expect(screen.getByRole('combobox', { name: '接续模型' })).toHaveTextContent('新模型')
  expect(screen.getByText(/6 \/ 12 条/)).toBeVisible()
  await user.click(screen.getByRole('button', { name: '确认并继续' }))
  expect(onContinue).toHaveBeenCalledTimes(2)
})

it('已完成报告列表与阅读页不显示生成模型', async () => {
  const task = { ...completed, modelId: 'private-model', modelIdentity: { ...completed.modelIdentity!, label: '生成模型名称' } }
  const props = { tasks: [task], conversations: [], loading: false, error: '', retry: () => {}, onSelect: () => {},
    onReturn: () => {}, onTask: () => {}, onConversations: () => {}, onRenameBusy: () => {} }
  const view = render(<InsightsLibrary {...props} />)
  expect(screen.queryByText('生成模型名称')).toBeNull()
  expect(screen.queryByText('模型')).toBeNull()
  view.rerender(<InsightsLibrary {...props} selectedId={task.id} getReport={async () => report} />)
  expect(await screen.findByRole('article')).toBeVisible()
  expect(screen.queryByText('生成模型名称')).toBeNull()
  expect(screen.queryByText('模型')).toBeNull()
})

it('接续模型配置刷新后必须重新选择该版本才能发送', async () => {
  const user = userEvent.setup()
  const initial = { id: 'm', label: '接续模型甲', version: 1 }
  const replacement = { ...initial, label: '接续模型乙', version: 2 }
  const latest = { ...replacement, label: '接续模型丙', version: 3 }
  const onContinue = vi.fn()
  const props = { task: completed, busy: false, onContinue, onCancel: vi.fn(), reloadModels: vi.fn().mockResolvedValue([latest]) }
  const view = render(<InsightResumeModel {...props} models={[initial]} />)
  const confirm = screen.getByRole('button', { name: '确认并继续' })
  expect(confirm).toBeEnabled()
  view.rerender(<InsightResumeModel {...props} models={[replacement]} />)
  expect(confirm).toBeDisabled()
  expect(screen.getByRole('status')).toHaveTextContent('请重新选择接续模型')
  await user.click(screen.getByRole('combobox', { name: '接续模型' }))
  await user.click(await screen.findByRole('option', { name: '接续模型丙' }))
  await user.click(confirm)
  expect(onContinue).toHaveBeenCalledExactlyOnceWith({ modelId: 'm', version: 3 })
})


it('会话浮窗可在原模型失效后换模型接续，取消不更改默认模型', async () => {
  const user = userEvent.setup()
  const paused: AnalysisTask = { ...completed, state: 'stopped', analyzedMessages: 6, reportSummary: undefined }
  const resume = vi.fn().mockRejectedValueOnce({ code: 'MODEL_CHANGED', action: '请更换模型后继续。' })
    .mockResolvedValue({ taskId: paused.id, task: { ...paused, modelId: 'replacement', state: 'running' } })
  const selectModel = vi.fn()
  const adapter: ConversationAiAdapter = { ...baseAdapter, models: [...baseAdapter.models, { id: 'replacement', version: 3, label: '接续模型', providerName: '另一服务商' }],
    continueAnalysis: resume, selectModel, watchAnalysis: async (_id, publish) => publish(paused) }
  render(<ConversationWorkspace conversationId="1" title="小林" references={[]} onClearReferences={() => {}} onJumpReference={() => {}}
    adapter={adapter} openAnalysisOnEntry initialAnalysisTaskId={paused.id}>{({ analysisControl }) => analysisControl}</ConversationWorkspace>)
  await user.click(await screen.findByRole('button', { name: '继续洞察' }))
  await user.click(screen.getByRole('button', { name: '更换模型并继续' }))
  expect(screen.getByText('已用模型')).toBeVisible()
  expect(screen.getByText('接续模型')).toBeVisible()
  await user.click(screen.getByRole('button', { name: '取消' }))
  expect(selectModel).not.toHaveBeenCalled()
  await user.click(screen.getByRole('button', { name: '更换模型并继续' }))
  await user.click(screen.getByRole('combobox', { name: '接续模型' }))
  await user.click(screen.getByRole('option', { name: '接续模型' }))
  await user.click(screen.getByRole('button', { name: '确认并继续' }))
  expect(resume).toHaveBeenLastCalledWith(paused.id, expect.any(AbortSignal), expect.any(Function), { modelId: 'replacement', version: 3 })
  expect(screen.getByText('已提交分析 6 / 12 条')).toBeVisible()
  expect(selectModel).not.toHaveBeenCalled()
  expect(adapter.analyze).not.toHaveBeenCalled()
})
