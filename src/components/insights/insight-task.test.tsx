import { fireEvent, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { expect, it, vi } from 'vitest'
import type { AnalysisTask } from '../../shared/ai-contract'
import { ExceptionNoticeProvider } from '../ui/exception-notices'
import { InsightFailureNotice, InsightTaskDetails } from './insight-task'

const failedTask: AnalysisTask = { id: '42', conversationId: '1', modelId: 'm', state: 'failed', valid: true,
  analyzedMessages: 3, totalMessages: 7, skippedMessages: 0, usage: {}, eventSequence: 2 }

it.each(['Unsupported request parameter', '服务商拒绝了参数', '模型服务返回 HTTP 503', '证据卡缺少引用编号。', '发生未知错误', undefined])(
  '首屏直接显示洞察失败正文 %s', text => {
    render(<ExceptionNoticeProvider><InsightFailureNotice task={{ ...failedTask, error: text }} /></ExceptionNoticeProvider>)
    const notice = within(screen.getByRole('region', { name: '异常提醒' }))
    expect(notice.getByRole('alert')).toHaveTextContent('洞察 #42 生成失败')
    expect(notice.getByText(text ?? '发生未知错误')).toBeVisible()
    expect(notice.getByRole('button', { name: '复制错误' })).toBeVisible()
    expect(notice.queryByRole('button', { name: /展开|重试|日志/ })).toBeNull()
  })

it('长错误默认三行，展开收起保留换行，复制完整正文并可直接定位日志', async () => {
  const text = '模型服务拒绝了本次参数。'.repeat(25) + '\n' + 'Unsupported reasoning_effort. '.repeat(12)
  const user = userEvent.setup(), copy = vi.spyOn(navigator.clipboard, 'writeText')
  const openInsightLog = vi.fn().mockResolvedValue(undefined)
  vi.stubGlobal('whomi', { operationDiagnostics: { openInsightLog } })
  try {
    const at = Date.UTC(2026, 10, 24, 4, 32, 57)
    render(<ExceptionNoticeProvider><InsightFailureNotice task={failedTask} actionFailure={{ detail: text,
      operation: { operationId: 'failure-op', failureAtMs: at } }} /></ExceptionNoticeProvider>)
    expect(screen.getByRole('alert')).toHaveTextContent('洞察 #42 操作失败')
    expect(screen.getByText(new Date(at).toLocaleString('zh-CN', { hour12: false }))).toHaveAttribute('datetime', new Date(at).toISOString())
    const toggle = screen.getByRole('button', { name: '展开全文' })
    const body = document.getElementById(toggle.getAttribute('aria-controls')!)!
    expect(body).toHaveAttribute('data-expanded', 'false')
    expect(body.textContent).toBe(text)
    await user.click(toggle)
    expect(screen.getByRole('button', { name: '收起' })).toHaveAttribute('aria-expanded', 'true')
    expect(body).toHaveAttribute('data-expanded', 'true')
    await user.click(toggle)
    const copyButton = screen.getByRole('button', { name: '复制错误' })
    expect(copyButton).toHaveTextContent('')
    await user.tab()
    expect(screen.getByRole('button', { name: '定位本次操作日志' })).toHaveFocus()
    await user.tab()
    expect(copyButton).toHaveFocus()
    const notice = screen.getByRole('region', { name: '异常提醒' })
    expect(await within(notice).findByRole('tooltip')).toHaveTextContent('复制错误')
    await user.keyboard('{Enter}')
    expect(copy).toHaveBeenCalledWith(text)
    expect(screen.getByRole('button', { name: '已复制' })).toBeVisible()
    expect(within(notice).getByRole('status')).toHaveTextContent('已复制')
    await user.click(screen.getByRole('button', { name: '定位本次操作日志' }))
    expect(openInsightLog).toHaveBeenCalledWith('failure-op')
    copy.mockRejectedValueOnce(new Error('clipboard unavailable'))
    await user.click(screen.getByRole('button', { name: '已复制' }))
    expect(await screen.findByText('复制失败，可选中正文手动复制。')).toHaveAttribute('role', 'alert')
  } finally { copy.mockRestore(); vi.unstubAllGlobals() }
})

it('长错误在三行内显示完整时只需复制，无需展开', async () => {
  const text = '模型服务拒绝了本次参数。'.repeat(18)
  const user = userEvent.setup()
  render(<ExceptionNoticeProvider><InsightFailureNotice task={{ ...failedTask, error: text }} /></ExceptionNoticeProvider>)
  const body = screen.getByText(text)
  Object.defineProperties(body, { clientHeight: { value: 63 }, scrollHeight: { value: 63 } })
  fireEvent.resize(window)
  expect(screen.queryByRole('button', { name: '展开全文' })).toBeNull()
  await user.click(screen.getByRole('button', { name: '复制错误' }))
  expect(await navigator.clipboard.readText()).toBe(text)
})

it.each(['21px', 'normal'])('短句在窄窗口换成四行时可展开，变宽后恢复折叠（行高 %s）', lineHeight => {
  const text = 'Request could not be validated for the configured reasoning level.'
  render(<ExceptionNoticeProvider><InsightFailureNotice task={{ ...failedTask, error: text }} /></ExceptionNoticeProvider>)
  const body = screen.getByText(text)
  body.style.lineHeight = lineHeight
  let fullHeight = 63
  Object.defineProperties(body, {
    clientHeight: { get: () => body.dataset.expanded === 'true' ? fullHeight : Math.min(fullHeight, 63) },
    scrollHeight: { get: () => fullHeight },
  })
  fireEvent.resize(window)
  expect(screen.queryByRole('button', { name: '展开全文' })).toBeNull()
  fullHeight = 84
  fireEvent.resize(window)
  expect(screen.getByRole('button', { name: '展开全文' })).toHaveAttribute('aria-expanded', 'false')
  fireEvent.click(screen.getByRole('button', { name: '展开全文' }))
  expect(screen.getByRole('button', { name: '收起' })).toHaveAttribute('aria-expanded', 'true')
  fullHeight = 63
  fireEvent.resize(window)
  expect(screen.queryByRole('button', { name: /展开全文|收起/ })).toBeNull()
  expect(body).toHaveAttribute('data-expanded', 'false')
})

it('保留服务商正文中的标记文字和换行，四行短文也可展开', () => {
  const text = '<b>Request failed</b>\nquota\nretry tomorrow\nend'
  render(<ExceptionNoticeProvider><InsightFailureNotice task={{ ...failedTask, error: text }} /></ExceptionNoticeProvider>)
  const toggle = screen.getByRole('button', { name: '展开全文' })
  const body = document.getElementById(toggle.getAttribute('aria-controls')!)!
  expect(body.textContent).toBe(text)
  expect(body.querySelector('b')).toBeNull()
})

it.each([
  {
    label: '读取只获得零值，写入均返回零值',
    usage: { totalInputTokens: 100, cacheReadTokens: 0, cacheReadTokensIncomplete: true, cacheWriteTokens: 0 },
    expected: { input: '100', read: '0 token', write: '0 token' },
  },
  {
    label: '写入只有部分非零值，读取完整',
    usage: { inputTokens: 100, cacheReadTokens: 35, cacheWriteTokens: 8, cacheWriteTokensIncomplete: true },
    expected: { input: '143', read: '35 token', write: '8 token' },
  },
])('任务详情显示截至当前回执的累计用量：$label', ({ usage, expected }) => {
  render(<InsightTaskDetails usage={usage} />)
  fireEvent.click(screen.getByRole('button', { name: '详情' }))

  expect(screen.getByText('输入 token').nextElementSibling?.textContent).toBe(expected.input)
  expect(screen.getByText('缓存读取').nextElementSibling?.textContent).toBe(expected.read)
  expect(screen.getByText('缓存写入').nextElementSibling?.textContent).toBe(expected.write)
})

it('等待回执时保留已知输入，回执到达后更新累计值', () => {
  const view = render(<InsightTaskDetails usage={{ incomplete: true }} />)
  fireEvent.click(screen.getByRole('button', { name: '详情' }))
  const input = screen.getByText('输入 token').nextElementSibling
  expect(input?.textContent).toBe('—')

  view.rerender(<InsightTaskDetails usage={{ totalInputTokens: 149736, incomplete: true }} />)
  expect(input?.textContent).toBe('149,736')
  view.rerender(<InsightTaskDetails usage={{ totalInputTokens: 150000 }} />)
  expect(input?.textContent).toBe('150,000')
})
