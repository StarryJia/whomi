import { act, fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { expect, it, vi } from 'vitest'
import App from '../../App'
import type { AiMethods, AnalysisTask } from '../../shared/ai-contract'
import type { InsightReport } from '../../shared/conversation-insights'
import type { DesktopApi } from '../../shared/desktop-api'
import { fixtureInsightReport } from '../../../tests/backend/insight-report-fixture'
import { InsightsLibrary } from './insights-library'

const report = fixtureInsightReport({ relationship: '你们一起商量了行程。' })
const task: AnalysisTask = { id: '24', conversationId: '1', conversationTitle: '小林', modelId: 'm', state: 'completed',
  analyzedMessages: 2, totalMessages: 2, skippedMessages: 0, usage: {}, valid: true, eventSequence: 3,
  reportSummary: { format: report.format, dimensions: report.dimensions } }
const library = { tasks: [task], conversations: [], loading: false, error: '', retry: vi.fn(), onReturn: vi.fn(),
  onSelect: vi.fn(), onTask: vi.fn(), onConversations: vi.fn(), onRenameBusy: vi.fn() }

it('损坏报告保留在原会话中，禁用打开，键盘菜单仍可删除', async () => {
  const user = userEvent.setup()
  const remove = vi.fn(async () => {}), onSelect = vi.fn(), getReport = vi.fn()
  render(<InsightsLibrary {...library} tasks={[{ ...task, title: '周五安排', reportSummary: undefined }]} selectedId={task.id}
    onSelect={onSelect} getReport={getReport} remove={remove} rename={vi.fn()} />)
  expect(screen.getByRole('heading', { name: '小林（1）' })).toBeVisible()
  expect(screen.getByText('报告无法读取')).toBeVisible()
  const row = screen.getByRole('button', { name: /周五安排.*#24.*报告无法读取/ })
  expect(row).toHaveAttribute('aria-disabled', 'true')
  await user.click(row)
  await user.keyboard('{Enter}')
  expect(onSelect).not.toHaveBeenCalled()
  expect(getReport).not.toHaveBeenCalled()
  expect(screen.queryByRole('article')).toBeNull()
  await user.keyboard('{Shift>}{F10}{/Shift}')
  expect(screen.queryByRole('menuitem', { name: '重命名' })).toBeNull()
  await user.click(screen.getByRole('menuitem', { name: '删除' }))
  await user.click(screen.getByRole('button', { name: '确认删除' }))
  expect(remove).toHaveBeenCalledExactlyOnceWith(task.id)
})

it('零引用报告按需读取，失败可原位重试，每次打开重新取得正文', async () => {
  const user = userEvent.setup()
  let finish!: (value: InsightReport) => void
  const getReport = vi.fn().mockRejectedValueOnce(new Error('offline'))
    .mockImplementationOnce(() => new Promise(resolve => { finish = resolve })).mockResolvedValue(report)
  const api = { ai: { listAnalyses: async () => [task], getReport, onEvent: () => () => {} } } as unknown as DesktopApi
  render(<App preview conversations={[]} importApi={api} />)
  await user.click(screen.getByRole('button', { name: '会话洞察列表' }))
  const entry = await screen.findByRole('button', { name: /小林.*会话洞察.*#24/ })
  expect(getReport).not.toHaveBeenCalled()
  await user.click(entry)
  await user.click(await screen.findByRole('button', { name: '重新读取报告' }))
  expect(screen.getByRole('status')).toHaveTextContent('正在读取报告')
  expect(screen.queryByRole('article')).toBeNull()
  await act(async () => finish(report))
  expect(await screen.findByRole('article')).toHaveTextContent('你们一起商量了行程。')
  await user.click(screen.getByRole('button', { name: '返回' }))
  expect(entry).toHaveFocus()
  await user.click(entry)
  expect(await screen.findByRole('article')).toBeVisible()
  expect(getReport.mock.calls).toEqual([['24'], ['24'], ['24']])
})

it.each(['切换', '删除'])('%s报告后丢弃上一份正文的迟到响应', async action => {
  let finish!: (value: InsightReport) => void
  const next = fixtureInsightReport({ relationship: '新报告的观察。' })
  const getReport = vi.fn().mockImplementationOnce(() => new Promise(resolve => { finish = resolve })).mockResolvedValue(next)
  const props = { ...library, tasks: [task, { ...task, id: '25' }], getReport }
  const view = render(<InsightsLibrary {...props} selectedId="24" />)
  expect(screen.getByRole('status')).toHaveTextContent('正在读取报告')
  view.rerender(<InsightsLibrary {...props} tasks={props.tasks.slice(1)} selectedId={action === '切换' ? '25' : undefined} />)
  await act(async () => finish(report))
  expect(screen.queryByText('你们一起商量了行程。')).toBeNull()
  if (action === '切换') expect(await screen.findByRole('article')).toHaveTextContent('新报告的观察。')
  else expect(screen.queryByRole('article')).toBeNull()
})

it('在报告顶栏导出，等待保存时屏蔽连点，取消与成功保留阅读位置，失败可重试', async () => {
  const user = userEvent.setup()
  let load!: (value: InsightReport) => void
  let cancel!: (value: { status: 'cancelled' }) => void
  const getReport = vi.fn(() => new Promise<InsightReport>(resolve => { load = resolve }))
  const exportReport = vi.fn<AiMethods['exportReport']>()
    .mockImplementationOnce(() => new Promise(resolve => { cancel = resolve }))
    .mockRejectedValueOnce(new Error('write failed')).mockResolvedValue({ status: 'saved' })
  const api = { ai: { listAnalyses: async () => [task], getReport, exportReport, onEvent: () => () => {} } } as unknown as DesktopApi
  render(<App preview conversations={[]} importApi={api} />)
  await user.click(screen.getByRole('button', { name: '会话洞察列表' }))
  const entry = await screen.findByRole('button', { name: /小林.*会话洞察.*#24/ })
  expect(screen.queryByRole('button', { name: '导出 Markdown' })).toBeNull()
  await user.click(entry)
  const button = screen.getByRole('button', { name: '导出 Markdown' })
  expect(button).toBeDisabled()
  await act(async () => load(report))
  const main = screen.getByRole('main')
  main.scrollTop = 432
  await user.click(button)
  expect(button).toBeDisabled()
  fireEvent.click(button)
  expect(exportReport).toHaveBeenCalledExactlyOnceWith('24')
  await act(async () => cancel({ status: 'cancelled' }))
  expect(main.scrollTop).toBe(432)
  expect(button).toBeEnabled()
  expect(screen.queryByRole('status')).toBeNull()
  expect(screen.queryByRole('alert')).toBeNull()
  await user.click(button)
  expect(await screen.findByRole('alert')).toHaveTextContent('导出失败')
  await user.click(screen.getByRole('button', { name: '重试导出' }))
  expect(screen.queryByRole('alert')).toBeNull()
  expect(screen.queryByRole('status')).toBeNull()
  expect(exportReport.mock.calls).toEqual([['24'], ['24'], ['24']])
  expect(main.scrollTop).toBe(432)
  expect(screen.getByRole('article')).toHaveTextContent('你们一起商量了行程。')
})
