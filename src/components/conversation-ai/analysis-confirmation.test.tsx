import { fixtureInsightReport } from '../../../tests/backend/insight-report-fixture'
import { INSIGHT_REPORT_FORMAT } from '../../shared/conversation-insights'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { Profiler } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { ConversationWorkspace } from './workspace'
import type { AnalysisResult, ConversationAiAdapter, GenerationUsage } from './types'
import type { AnalysisPreparation, AnalysisTask } from '../../shared/ai-contract'

const fullPreparation: AnalysisPreparation = {
  token: 'full', conversationId: 'c', title: '示例会话', selfName: '本人', scope: { kind: 'all' },
  totalMessages: 50_000, analyzableMessages: 50_000, snapshotMaxId: '50000', expiresAt: Date.now() + 60_000,
  model: { id: 'm', label: '示例模型', model: 'example', baseUrl: 'https://example.test', version: 1,
    contextWindow: 8000, maxTokens: 1000, enabled: true, hasCredential: true },
}

function setupAnalysis(onOpenAnalysisResult?: (taskId: string) => void, messageCount = 7) {
  let complete: (result: { taskId: string; usage?: GenerationUsage }) => void = () => {}
  let progress: Parameters<ConversationAiAdapter['analyze']>[1]['onProgress'] = () => {}
  const adapter: ConversationAiAdapter = {
    models: [{ id: 'example-model', label: '示例模型' }], skills: [],
    respond: async () => ({ text: '示例回答' }),
    analyze: vi.fn((_request, options) => {
      progress = options.onProgress
      return new Promise<AnalysisResult>(resolve => { complete = resolve })
    }),
  }
  render(<ConversationWorkspace conversationId="example-conversation" title="示例会话" messageCount={messageCount}
    references={[]} onClearReferences={() => {}} onJumpReference={() => {}} adapter={adapter}
    onOpenAnalysisResult={onOpenAnalysisResult}>
    {({ analysisControl, chatControl }) => <>{analysisControl}{chatControl}</>}
  </ConversationWorkspace>)
  return { adapter, finish: (result: Parameters<typeof complete>[0]) => complete(result), update: (value: Parameters<typeof progress>[0]) => progress(value) }
}

describe('会话洞察确认与任务用量', () => {
  it.each([true, false])('超限时仅在范围内提示，缩短日期后可准备并开始洞察（支持预览：%s）', async hasPreview => {
    const user = userEvent.setup()
    const prepareAnalysis = vi.fn<NonNullable<ConversationAiAdapter['prepareAnalysis']>>(async ({ conversationId, scope }) => {
      if (scope?.kind !== 'dates') throw new Error('单次洞察超出消息上限。')
      return { ...fullPreparation, token: 'november', conversationId, scope }
    })
    const adapter: ConversationAiAdapter = {
      models: [{ id: 'm', label: '示例模型' }], skills: [], analyze: vi.fn(), respond: vi.fn(), prepareAnalysis,
      previewInsightScope: hasPreview ? async ({ scope = { kind: 'all' } }) => {
        const count = scope.kind === 'all' ? 50_001 : 50_000
        return { scope, timezone: 'Asia/Shanghai', analyzableMessages: count, totalMessages: count,
          sourceStartTimeMs: null, sourceEndTimeMs: null }
      } : undefined,
    }
    render(<ConversationWorkspace conversationId="c" title="示例会话" messageCount={50_001} references={[]}
      onClearReferences={() => {}} onJumpReference={() => {}} adapter={adapter}>
      {({ analysisControl }) => analysisControl}
    </ConversationWorkspace>)
    await user.click(screen.getByRole('button', { name: '会话洞察' }))
    const range = within(screen.getByRole('group', { name: '范围' }))
    expect(await range.findByText('50,001 条消息')).toBeVisible()
    expect(range.getByRole('alert')).toHaveTextContent(/50,000.*缩小日期范围/)
    expect(screen.getAllByRole('alert')).toHaveLength(1)
    expect(prepareAnalysis).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: '开始洞察' })).toBeDisabled()

    await user.click(range.getByRole('radio', { name: '日期范围' }))
    fireEvent.change(range.getByLabelText('开始日期'), { target: { value: '2026-11-01' } })
    fireEvent.change(range.getByLabelText('结束日期'), { target: { value: '2026-11-30' } })
    await waitFor(() => expect(screen.getByRole('button', { name: '开始洞察' })).toBeEnabled())
    expect(range.getByText('50,000 条消息')).toBeVisible()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(prepareAnalysis).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      scope: expect.objectContaining({ kind: 'dates', startDate: '2026-11-01', endDate: '2026-11-30' }),
    }))
  })

  it('仅有会话消息总数时也禁用超限的全部记录', async () => {
    const user = userEvent.setup()
    setupAnalysis(undefined, 50_001)
    await user.click(screen.getByRole('button', { name: '会话洞察' }))
    expect(screen.getByRole('button', { name: '开始洞察' })).toBeDisabled()
    expect(screen.getByRole('alert')).toHaveTextContent(/50,000.*缩小日期范围/)
  })

  it('无预览的会话新增消息导致超限时，首次渲染就禁用已准备的旧范围', async () => {
    const adapter: ConversationAiAdapter = {
      models: [{ id: 'm', label: '示例模型' }], skills: [], analyze: vi.fn(), respond: vi.fn(),
      prepareAnalysis: vi.fn().mockResolvedValue(fullPreparation), discardAnalysisPreparation: vi.fn(async () => {}),
    }
    const frames: { countVisible: boolean; startDisabled: boolean }[] = []
    const workspace = (messageCount: number) => <Profiler id="范围" onRender={() => {
      if (messageCount === 50_001) frames.push({
        countVisible: !!screen.queryByText('50,001 条消息'),
        startDisabled: screen.getByRole<HTMLButtonElement>('button', { name: '开始洞察' }).disabled,
      })
    }}>
      <ConversationWorkspace conversationId="c" title="示例会话" messageCount={messageCount} references={[]}
        openAnalysisOnEntry onClearReferences={() => {}} onJumpReference={() => {}} adapter={adapter}>
        {({ analysisControl }) => analysisControl}
      </ConversationWorkspace>
    </Profiler>
    const view = render(workspace(50_000))
    await waitFor(() => expect(screen.getByRole('button', { name: '开始洞察' })).toBeEnabled())
    view.rerender(workspace(50_001))
    expect(frames[0]).toEqual({ countVisible: true, startDisabled: true })
    expect(adapter.discardAnalysisPreparation).toHaveBeenCalledExactlyOnceWith('full')
    expect(adapter.prepareAnalysis).toHaveBeenCalledOnce()
  })

  it.each(['暂停', '开始运行'])('排队中的浮窗保留耗时并支持%s', async action => {
    vi.useFakeTimers()
    try {
      const queued: AnalysisTask = { id: '7', conversationId: 'c', modelId: 'm', state: 'queued',
        analyzedMessages: 8, totalMessages: 24, elapsedMs: 3000, skippedMessages: 0, usage: {}, valid: true, eventSequence: 2 }
      let publish!: (snapshot: AnalysisTask) => void
      const stopAnalysis = vi.fn(async (): Promise<AnalysisTask> => ({ ...queued, state: 'stopped', eventSequence: 3 }))
      const adapter: ConversationAiAdapter = {
        models: [{ id: 'm', label: '示例模型' }], skills: [], analyze: vi.fn(), respond: vi.fn(), continueAnalysis: vi.fn(), stopAnalysis,
        watchAnalysis: async (_id, update) => { publish = update; update(queued) },
      }
      render(<ConversationWorkspace conversationId="c" title="示例会话" references={[]} initialAnalysisTaskId={queued.id}
        openAnalysisOnEntry onClearReferences={() => {}} onJumpReference={() => {}} adapter={adapter}>
        {({ analysisControl }) => analysisControl}
      </ConversationWorkspace>)
      const elapsed = screen.getByText('已运行时间').nextElementSibling
      expect(screen.getByRole('status')).toHaveTextContent('排队中')
      expect(screen.getByRole('button', { name: '会话洞察' })).toHaveAccessibleDescription('排队中，已提交分析 8 / 24 条')
      expect(screen.getByRole('button', { name: '暂停生成' })).toBeEnabled()
      act(() => vi.advanceTimersByTime(10_000))
      expect(elapsed).toHaveTextContent('00:03')
      if (action === '暂停') {
        await act(async () => { fireEvent.click(screen.getByRole('button', { name: '暂停生成' })) })
        expect(stopAnalysis).toHaveBeenCalledExactlyOnceWith(queued.id)
        expect(screen.getByRole('status')).toHaveTextContent('已暂停')
        expect(elapsed).toHaveTextContent('00:03')
      } else {
        act(() => publish({ ...queued, state: 'running', eventSequence: 3, elapsedSampledAtMs: Date.now() }))
        expect(screen.getByRole('status')).toHaveTextContent('生成中')
        act(() => vi.advanceTimersByTime(2000))
        expect(elapsed).toHaveTextContent('00:05')
      }
    } finally {
      vi.useRealTimers()
    }
  })

  it.each([
    { state: 'stopped', action: '继续洞察', pending: '正在继续', previous: '已暂停' },
    { state: 'failed', action: '重试', pending: '正在重试', previous: '生成失败' },
  ] as const)('等待后端确认期间显示$pending，收到进度后才显示生成中', async ({ state, action, pending, previous }) => {
    const user = userEvent.setup()
    const saved: AnalysisTask = { id: '7', conversationId: 'c', modelId: 'm', state,
      analyzedMessages: 8, totalMessages: 24, skippedMessages: 0, usage: {}, valid: true, eventSequence: 2,
      ...(state === 'failed' && { error: '发生未知错误', failureOperationId: '29aabf7e-983a-4eb9-8205-68d91dc2d566' }) }
    let rejectResume: (reason: Error) => void = () => {}
    let publish: Parameters<NonNullable<ConversationAiAdapter['continueAnalysis']>>[2] = () => {}
    const continueAnalysis = vi.fn<NonNullable<ConversationAiAdapter['continueAnalysis']>>()
      .mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectResume = reject }))
      .mockImplementation((_id, _signal, update) => {
        publish = update
        return new Promise(() => {})
      })
    const adapter: ConversationAiAdapter = {
      models: [{ id: 'm', label: '本机模型' }], skills: [], respond: vi.fn(), analyze: vi.fn(),
      watchAnalysis: async (_id, update) => update(saved), continueAnalysis,
    }
    render(<ConversationWorkspace conversationId="c" title="测试" references={[]}
      onClearReferences={() => {}} onJumpReference={() => {}} adapter={adapter}>
      {({ analysisControl }) => analysisControl}
    </ConversationWorkspace>)
    await user.click(screen.getByRole('button', { name: '会话洞察' }))
    await user.click(screen.getByRole('button', { name: action }))
    expect(screen.getByRole('status')).toHaveTextContent(pending)
    expect(screen.getByRole('button', { name: action })).toBeDisabled()
    expect(screen.getByRole('button', { name: '再次洞察' })).toBeDisabled()
    expect(screen.getByText('已提交分析 8 / 24 条')).toBeVisible()

    await act(async () => rejectResume(new Error('请重试。')))
    expect(screen.getByRole('status')).toHaveTextContent(previous)
    expect(await screen.findByRole('alert')).toHaveTextContent('洞察 #7 操作失败')
    expect(screen.getByText('发生未知错误')).toBeVisible()
    expect(screen.queryByRole('button', { name: '打开本次操作日志' })).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: action }))
    act(() => publish({ task: { ...saved, state: 'running', eventSequence: 3, error: undefined, failureOperationId: undefined }, analyzedMessages: 8, totalMessages: 24 }))
    expect(screen.getByRole('status')).toHaveTextContent('生成中')
    expect(screen.getByRole('button', { name: '暂停生成' })).toBeEnabled()
    expect(continueAnalysis.mock.calls.map(([id]) => id)).toEqual(['7', '7'])
    expect(adapter.analyze).not.toHaveBeenCalled()
  })

  it('重试受理后生成失败，展示本次生成原因、时间和日志', async () => {
    const user = userEvent.setup()
    const paused: AnalysisTask = { id: '17', conversationId: 'c', modelId: 'm', state: 'stopped',
      valid: true, usage: {}, eventSequence: 2, totalMessages: 24, analyzedMessages: 8, skippedMessages: 0 }
    const failureAtMs = Date.UTC(2026, 10, 23, 12, 1)
    const adapter: ConversationAiAdapter = {
      models: [{ id: 'm', label: '本机模型' }], skills: [], respond: vi.fn(), analyze: vi.fn(),
      watchAnalysis: async (_id, update) => update(paused),
      continueAnalysis: async (_id, _signal, update) => {
        update({ analyzedMessages: 8, totalMessages: 24, task: { ...paused, state: 'running', eventSequence: 3 } })
        throw { code: 'INSIGHT_NO_PROGRESS', action: '未读到更多原文，请缩小范围。', failureAtMs,
          operationId: '29aabf7e-983a-4eb9-8205-68d91dc2d566' }
      },
    }
    render(<ConversationWorkspace conversationId="c" title="测试" references={[]}
      onClearReferences={() => {}} onJumpReference={() => {}} adapter={adapter}>
      {({ analysisControl }) => analysisControl}
    </ConversationWorkspace>)
    await user.click(screen.getByRole('button', { name: '会话洞察' }))
    await user.click(screen.getByRole('button', { name: '继续洞察' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('洞察 #17 生成失败')
    expect(screen.getByText('未读到更多原文，请缩小范围。')).toBeVisible()
    expect(screen.getByRole('time')).toHaveAttribute('datetime', new Date(failureAtMs).toISOString())
    expect(screen.getByRole('button', { name: '打开本次操作日志' })).toBeVisible()
  })

  it.each([
    { previous: '没有旧任务', state: undefined },
    { previous: '九月任务已完成', state: 'completed' },
    { previous: '九月任务已暂停', state: 'stopped' },
    { previous: '九月任务已失败', state: 'failed' },
  ] as const)('十月创建失败后独立显示失败并按原日期重试（$previous）', async ({ state }) => {
    const user = userEvent.setup()
    const openReport = vi.fn()
    const saved: AnalysisTask | undefined = state && {
      id: '7', conversationId: 'c', modelId: 'm', state, analyzedMessages: 8, totalMessages: 24,
      skippedMessages: 0, usage: {}, valid: true, eventSequence: 2,
      scope: { kind: 'dates', startDate: '2026-09-01', endDate: '2026-09-30', timezone: 'Asia/Shanghai' },
      ...(state === 'completed' && {
        analyzedMessages: 24,
        reportSummary: { format: INSIGHT_REPORT_FORMAT, dimensions: fixtureInsightReport().dimensions },
      }),
    }
    const adapter: ConversationAiAdapter = {
      models: [{ id: 'm', label: '本机模型' }], skills: [], respond: vi.fn(),
      analyze: vi.fn().mockRejectedValue(new Error('请重新准备分析。')),
      watchAnalysis: async (_id, update) => { if (saved) update(saved) },
      continueAnalysis: vi.fn(),
      previewInsightScope: async ({ scope = { kind: 'all' } }) => ({
        scope, timezone: 'Asia/Shanghai', totalMessages: 3, analyzableMessages: 3,
        sourceStartTimeMs: null, sourceEndTimeMs: null,
      }),
    }
    render(<ConversationWorkspace conversationId="c" title="测试" references={[]}
      onClearReferences={() => {}} onJumpReference={() => {}} adapter={adapter} onOpenAnalysisResult={openReport}>
      {({ analysisControl }) => analysisControl}
    </ConversationWorkspace>)

    const entry = screen.getByRole('button', { name: '会话洞察' })
    await user.click(entry)
    if (saved) await user.click(screen.getByRole('button', { name: '再次洞察' }))
    await user.click(screen.getByRole('radio', { name: '日期范围' }))
    await user.type(screen.getByLabelText('开始日期'), '2026-10-01')
    await user.type(screen.getByLabelText('结束日期'), '2026-10-31')
    await waitFor(() => expect(screen.getByRole('button', { name: '开始洞察' })).toBeEnabled())
    await user.click(screen.getByRole('button', { name: '开始洞察' }))

    expect(await screen.findByRole('alert')).toHaveTextContent('发生未知错误')
    expect(screen.getByRole('status')).toHaveTextContent('生成失败')
    expect(screen.getByText(/2026.10.01.*2026.10.31/)).toBeVisible()
    expect(entry).toHaveAccessibleDescription('生成失败')
    expect(screen.queryByRole('progressbar')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '继续洞察' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '重试' })).not.toBeInTheDocument()
    if (state === 'completed') {
      await user.click(screen.getByRole('button', { name: '查看上次报告' }))
      expect(openReport).toHaveBeenCalledWith('7')
      await user.click(entry)
    } else {
      expect(screen.queryByRole('button', { name: '查看上次报告' })).not.toBeInTheDocument()
    }

    await user.click(screen.getByRole('button', { name: '重试生成' }))
    await user.click(screen.getByRole('radio', { name: '全部记录' }))
    await user.click(screen.getByRole('button', { name: '取消' }))
    await user.click(entry)
    expect(screen.getByRole('status')).toHaveTextContent('生成失败')
    expect(screen.getByRole('alert')).toHaveTextContent('发生未知错误')
    expect(adapter.analyze).toHaveBeenCalledTimes(1)

    await user.click(screen.getByRole('button', { name: '重试生成' }))
    expect(screen.getByRole('radio', { name: '日期范围' })).toBeChecked()
    expect(screen.getByLabelText('开始日期')).toHaveValue('2026-10-01')
    expect(screen.getByLabelText('结束日期')).toHaveValue('2026-10-31')
    await waitFor(() => expect(screen.getByRole('button', { name: '开始洞察' })).toBeEnabled())
    await user.click(screen.getByRole('button', { name: '开始洞察' }))
    expect(adapter.analyze).toHaveBeenCalledTimes(2)
    expect(adapter.analyze).toHaveBeenLastCalledWith(expect.objectContaining({
      scope: expect.objectContaining({ kind: 'dates', startDate: '2026-10-01', endDate: '2026-10-31' }),
    }), expect.anything())
    expect(adapter.continueAnalysis).not.toHaveBeenCalled()

    if (state === 'failed' || state === 'stopped') {
      await user.click(screen.getByRole('button', { name: '返回上次任务' }))
      expect(screen.getByText('已提交分析 8 / 24 条')).toBeVisible()
      expect(screen.getByRole('button', { name: state === 'stopped' ? '继续洞察' : '重试' })).toBeEnabled()
      expect(adapter.continueAnalysis).not.toHaveBeenCalled()
    }
  })

  it('恢复暂停任务后，设置不兼容时保留断点并允许重新确认', async () => {
    const user = userEvent.setup()
    const paused: AnalysisTask = { id: 'saved', conversationId: 'c', modelId: 'm', state: 'stopped',
      analyzedMessages: 8, totalMessages: 24, skippedMessages: 0, usage: {}, valid: true, eventSequence: 2 }
    const adapter: ConversationAiAdapter = {
      models: [{ id: 'm', label: '本机模型' }], skills: [], respond: vi.fn(), analyze: vi.fn(),
      watchAnalysis: async (_id, update) => update(paused),
      continueAnalysis: vi.fn().mockRejectedValue({ code: 'PROCESSING_CHANGED', action: '请恢复原消息处理设置或重新生成。' }),
    }
    render(<ConversationWorkspace conversationId="c" title="测试" messageCount={24} references={[]}
      onClearReferences={() => {}} onJumpReference={() => {}} adapter={adapter}>
      {({ analysisControl }) => analysisControl}
    </ConversationWorkspace>)
    await user.click(screen.getByRole('button', { name: '会话洞察' }))
    await user.click(screen.getByRole('button', { name: '继续洞察' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('洞察 #saved 操作失败')
    expect(screen.getByText('请恢复原消息处理设置或重新生成。')).toBeVisible()
    expect(screen.getByText('已提交分析 8 / 24 条')).toBeVisible()
    expect(screen.queryByRole('button', { name: '继续洞察' })).toBeNull()
    await user.click(screen.getByRole('button', { name: '再次洞察' }))
    expect(screen.getByRole('button', { name: '开始洞察' })).toBeEnabled()
    expect(adapter.analyze).not.toHaveBeenCalled()
  })
  it('打开浮窗和取消确认都不开始任务，确认后才显示进度', async () => {
    const user = userEvent.setup()
    const { adapter } = setupAnalysis()
    await user.click(screen.getByRole('button', { name: '会话洞察' }))
    const confirmation = screen.getByRole('region', { name: '会话洞察状态' })
    expect(within(confirmation).getByText('当前会话：示例会话')).toBeInTheDocument()
    expect(within(confirmation).getByText('7 条消息')).toBeInTheDocument()
    expect(within(confirmation).queryByText('示例会话')).not.toBeInTheDocument()
    expect(within(confirmation).queryByText(/当前会话 7 条消息/)).not.toBeInTheDocument()
    expect(screen.queryByRole('progressbar')).not.toBeInTheDocument()
    expect(adapter.analyze).not.toHaveBeenCalled()
    await user.click(screen.getByRole('button', { name: '取消' }))
    expect(screen.queryByRole('region', { name: '会话洞察状态' })).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: '会话洞察' }))
    await user.click(screen.getByRole('button', { name: '开始洞察' }))
    expect(screen.getByRole('progressbar')).toBeInTheDocument()
    expect(adapter.analyze).toHaveBeenCalledWith({ conversationId: 'example-conversation', modelId: 'example-model' }, expect.anything())
  })

  it('显示累计用量并将完成任务标识交给结果导航，重新生成仍需确认', async () => {
    const user = userEvent.setup()
    const navigate = vi.fn()
    const { adapter, finish, update } = setupAnalysis(navigate)
    await user.click(screen.getByRole('button', { name: '会话洞察' }))
    await user.click(screen.getByRole('button', { name: '开始洞察' }))
    act(() => update({ analyzedMessages: 3, totalMessages: 7, usage: { inputTokens: 1200, outputTokens: 180 }, outputTokensPerSecond: 58.3 }))
    await user.click(screen.getByRole('button', { name: '详情' }))
    const stats = screen.getByRole('group', { name: '分析用量' })
    expect(within(stats).getByText('1,200')).toBeInTheDocument()
    expect(within(stats).getByText('180')).toBeInTheDocument()
    expect(within(stats).getByText('平均输出速度').nextElementSibling).toHaveTextContent('58.3 token/秒')
    expect(within(stats).queryByText('总耗时')).not.toBeInTheDocument()
    await act(async () => finish({ taskId: 'analysis-example-42', usage: { inputTokens: 2400, outputTokens: 386, outputTokensPerSecond: 58.3, durationMs: 2000 } }))
    expect(screen.getByText('已完成')).toBeInTheDocument()
    expect(within(stats).getByText('2,400')).toBeInTheDocument()
    expect(within(stats).getByText('386')).toBeInTheDocument()
    expect(within(stats).getByText('平均输出速度').nextElementSibling).toHaveTextContent('193 token/秒')
    expect(within(stats).queryByText('总耗时')).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: '查看报告' }))
    expect(navigate).toHaveBeenCalledWith('analysis-example-42')
    await user.click(screen.getByRole('button', { name: '会话洞察' }))
    await user.click(screen.getByRole('button', { name: '再次洞察' }))
    expect(screen.getByRole('button', { name: '开始洞察' })).toBeInTheDocument()
    expect(adapter.analyze).toHaveBeenCalledTimes(1)
    await user.click(screen.getByRole('button', { name: '开始洞察' }))
    expect(adapter.analyze).toHaveBeenCalledTimes(2)
  })

  it('没有报告页面或用量回执时不假跳转、不补零', async () => {
    const user = userEvent.setup()
    const { finish } = setupAnalysis()
    await user.click(screen.getByRole('button', { name: '会话洞察' }))
    await user.click(screen.getByRole('button', { name: '开始洞察' }))
    await act(async () => finish({ taskId: 'analysis-example-42' }))
    expect(screen.queryByRole('button', { name: '查看报告' })).not.toBeInTheDocument()
    expect(screen.queryByText('分析管理尚未开放。')).not.toBeInTheDocument()
    expect(screen.queryByRole('group', { name: '分析用量' })).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: '详情' }))
    const stats = screen.getByRole('group', { name: '分析用量' })
    expect(within(stats).getByText('输入 token').nextElementSibling).toHaveTextContent('—')
    expect(within(stats).getByText('输出 token').nextElementSibling).toHaveTextContent('—')
  })

  it('停止后重新生成先回到确认，不将重新请求表达为恢复任务', async () => {
    const user = userEvent.setup()
    const { adapter } = setupAnalysis()
    await user.click(screen.getByRole('button', { name: '会话洞察' }))
    await user.click(screen.getByRole('button', { name: '开始洞察' }))
    await user.click(screen.getByRole('button', { name: '停止生成' }))
    expect(screen.getByText('已停止')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: '再次洞察' }))
    expect(screen.queryByRole('progressbar')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: '开始洞察' })).toBeInTheDocument()
    expect(adapter.analyze).toHaveBeenCalledTimes(1)
    await user.click(screen.getByRole('button', { name: '开始洞察' }))
    expect(adapter.analyze).toHaveBeenCalledTimes(2)
    expect(screen.getByText('生成中')).toBeInTheDocument()
  })
})

it('工具栏圆环按已保存原文计数，未保存完不能显示百分之百', async () => {
  const user = userEvent.setup()
  const { update } = setupAnalysis()
  const trigger = screen.getByRole('button', { name: '会话洞察' })
  await user.click(trigger)
  await user.click(screen.getByRole('button', { name: '开始洞察' }))
  act(() => update({ analyzedMessages: 8, totalMessages: 24 }))
  expect(trigger).toHaveAccessibleDescription(/8.*24/)
  expect(Number(trigger.querySelector('circle[pathLength]')?.getAttribute('stroke-dasharray')?.split(' ')[0])).toBeCloseTo(100 / 3)
  act(() => update({ analyzedMessages: 14638, totalMessages: 14639 }))
  expect(screen.getByText('>99%')).toBeVisible()
})

it('对话洞察列表只订阅选中的任务，新建洞察独立启动', async () => {
  const active: AnalysisTask = { id: '7', conversationId: 'c', modelId: 'm', state: 'running',
    analyzedMessages: 9, totalMessages: 16, skippedMessages: 0, usage: {}, valid: true, eventSequence: 3 }
  const adapter: ConversationAiAdapter = { models: [{ id: 'm', label: '本机模型' }], skills: [], respond: vi.fn(), analyze: vi.fn(),
    watchAnalysis: vi.fn(async (_id, publish) => publish(active)), continueAnalysis: vi.fn() }
  function workspace(taskId?: string) {
    return <ConversationWorkspace key={taskId ?? 'new'} conversationId="c" title="示例会话" messageCount={16} references={[]}
      openAnalysisOnEntry initialAnalysisTaskId={taskId} onClearReferences={() => {}} onJumpReference={() => {}} adapter={adapter}>
      {({ analysisControl }) => analysisControl}</ConversationWorkspace>
  }
  const { rerender } = render(workspace('7'))
  expect(await screen.findByText('已提交分析 9 / 16 条')).toBeVisible()
  expect(adapter.watchAnalysis).toHaveBeenCalledWith('c', expect.any(Function), expect.any(AbortSignal), '7')
  expect(adapter.continueAnalysis).not.toHaveBeenCalled()
  rerender(workspace())
  await waitFor(() => expect(screen.getByRole('button', { name: '开始洞察' })).toBeEnabled())
  expect(adapter.watchAnalysis).toHaveBeenCalledTimes(1)
  expect(adapter.analyze).not.toHaveBeenCalled()
})
