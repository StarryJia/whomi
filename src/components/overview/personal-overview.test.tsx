import { createRef } from 'react'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { PersonalOverview } from './personal-overview'
import { useOverviewFeedback } from './use-overview-feedback'
import type { FeedbackSaver, OverviewData, SourceReference } from './types'

const data: OverviewData = {
  materialStatus: 'partial',
  preferences: {
    energy: { status: 'known', leaning: 'left' },
    decisions: { status: 'known', leaning: 'right' },
  },
  discoveries: [{
    id: 'care', title: '你可能会用记得，来表达关心。',
    selfDescription: '回顾与朋友相处时，你觉得自己不太会表达关心。',
    observation: '在这些熟悉朋友的交流中，你可能更常通过后续跟进表达关心。',
    scenes: [{
      title: '朋友准备答辩的那几天',
      context: '朋友准备答辩，担心临场忘词。',
      interaction: '你们聊过准备情况，朋友说自己还有些紧张。',
      behavior: '答辩结束后，你主动问起结果，又询问对方有没有休息。',
      sourceIds: ['friend'],
    }],
    qualification: '这些线索来自熟悉朋友之间的交流，还不足以概括其他关系。',
    sources: [{ id: 'friend', conversationId: 'c1', messageId: 'm1', title: '朋友近况', context: '答辩前的担忧与结束后的跟进。' }],
  }],
}

function Harness({ overview = data, saveFeedback, onImport = () => {}, onOpenSource = () => {}, onOpenReport, available = true }: {
  overview?: OverviewData | null; saveFeedback?: FeedbackSaver; onImport?: () => void
  onOpenSource?: (source: SourceReference) => void; onOpenReport?: () => void; available?: boolean
}) {
  const feedback = useOverviewFeedback(saveFeedback)
  return <PersonalOverview data={overview ?? undefined} headingRef={createRef()} onReturnToCover={() => {}} onImport={onImport}
    onOpenSource={onOpenSource} onOpenReport={onOpenReport} isSourceAvailable={() => available} feedback={feedback} />
}

describe('个人总览', () => {
  it('没有总览数据时保留诚实空状态，并提供明确的返回 Hello 操作', () => {
    render(<Harness overview={null} />)
    expect(screen.getByText('导入一段聊天，回看自己在不同关系里的习惯。')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '返回 Hello' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '导入聊天记录' })).toBeInTheDocument()
    expect(screen.queryByLabelText('当前推测类型')).not.toBeInTheDocument()
  })

  it('已生成的报告四维均无线索时保留阅读入口，打开前不显示人格推测', async () => {
    const openReport = vi.fn()
    render(<Harness overview={{ materialStatus: 'ready', discoveries: [], preferences: {} }} onOpenReport={openReport} />)
    expect(screen.queryByLabelText('当前推测类型')).toBeNull()
    expect(screen.getAllByText('尚待了解')).toHaveLength(4)
    expect(openReport).not.toHaveBeenCalled()
    await userEvent.click(screen.getByRole('button', { name: '查看对话洞察' }))
    expect(openReport).toHaveBeenCalledOnce()
  })

  it('说说看法将焦点移到已有输入框，并保留已写的草稿', async () => {
    render(<Harness />)
    const user = userEvent.setup()
    const comment = screen.getByRole('textbox', { name: '我的补充' })
    await user.type(comment, '先写下的情境。')
    await user.click(screen.getByRole('button', { name: '说说看法' }))
    expect(comment).toHaveFocus()
    expect(comment).toHaveValue('先写下的情境。')
  })

  it('未知偏好显示问号且没有倾向轨道，四组偏好都有完整说明', () => {
    render(<Harness />)
    expect(screen.getByRole('heading', { name: '你的人格倾向' })).toBeVisible()
    expect(screen.getByLabelText('当前推测类型')).toHaveTextContent('E?F?')
    expect(screen.getByText('偏向外向 E')).toBeVisible()
    expect(screen.queryByRole('img')).not.toBeInTheDocument()
    expect(screen.queryByText(/保留问号/)).not.toBeInTheDocument()
    const unknown = screen.getByRole('group', { name: '实感 S / 直觉 N' })
    expect(within(unknown).getByText('尚待了解')).toBeVisible()
    expect(within(unknown).queryByRole('img')).not.toBeInTheDocument()
    expect(screen.getByRole('heading', {name:'社交倾向'})).toBeInTheDocument()
    expect(screen.getByRole('heading', {name:'感知方式'})).toBeInTheDocument()
    expect(screen.getByRole('heading', {name:'处事风格'})).toBeInTheDocument()
    expect(screen.getByRole('heading', {name:'统筹习惯'})).toBeInTheDocument()
  })

  it('两段关系方向相反且平票时显示较均衡和两段情境，汇总对应位仍为问号', () => {
    const contexts = ['与朋友相处时，你常主动发起交流。', '与同事相处时，你习惯先独自思考。']
    render(<Harness overview={{ ...data, preferences: { ...data.preferences, energy: { status: 'split', contexts } } }} />)
    expect(screen.getByLabelText('当前推测类型')).toHaveTextContent('??F?')
    const balanced = screen.getByRole('group', { name: '外向 E / 内向 I' })
    expect(within(balanced).getByText('较均衡')).toBeVisible()
    for (const context of contexts) expect(within(balanced).getByText(context)).toBeVisible()
    expect(within(balanced).queryByRole('img')).not.toBeInTheDocument()
    expect(screen.queryByText(/保留问号/)).not.toBeInTheDocument()
  })

  it('先呈现背景、交流和行为，再呈现观察，原文入口包含情境摘要并可打开', async () => {
    const opened: SourceReference[] = []
    render(<Harness onOpenSource={(source) => opened.push(source)} />)
    const user = userEvent.setup()
    const scene = screen.getByRole('group', { name: '朋友准备答辩的那几天' })
    expect(scene).toHaveTextContent('朋友准备答辩，担心临场忘词。')
    expect(scene).toHaveTextContent('你们聊过准备情况，朋友说自己还有些紧张。')
    expect(scene).toHaveTextContent('答辩结束后，你主动问起结果，又询问对方有没有休息。')
    const observation = screen.getByText(data.discoveries[0].observation)
    expect(scene.compareDocumentPosition(observation) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    await user.click(screen.getByRole('button', { name: /朋友近况.*答辩前的担忧与结束后的跟进/ }))
    expect(opened[0]?.messageId).toBe('m1')
  })

  it('来源不可回查时保留键盘入口并说明不可用，点击不会打开', async () => {
    const opened: SourceReference[] = []
    render(<Harness available={false} onOpenSource={(source) => opened.push(source)} />)
    const source = screen.getByRole('button', { name: /朋友近况.*原文暂不可用/ })
    expect(source).toHaveAttribute('aria-disabled', 'true')
    expect(source).not.toBeDisabled()
    await userEvent.setup().click(source)
    expect(opened).toHaveLength(0)
    expect(screen.getByText('原文暂不可用，这条观察仍待核对。')).toBeInTheDocument()
  })

  it('可以不投票直接评论，未接入保存时保留输入并说明未保存', async () => {
    render(<Harness />)
    const user = userEvent.setup()
    await user.type(screen.getByRole('textbox', { name: '我的补充' }), '只在熟悉的朋友面前这样。')
    expect(screen.getByRole('button', { name: '赞同' })).toHaveAttribute('aria-pressed', 'false')
    expect(screen.getByRole('textbox', { name: '我的补充' })).toHaveValue('只在熟悉的朋友面前这样。')
    expect(screen.getByText('暂时无法保存，草稿仅保留在本次浏览中。')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '提交反馈' })).toBeDisabled()
    expect(screen.queryByText('已保存')).not.toBeInTheDocument()
  })

  it('模拟回执明确未保存，后续分析状态与保存反馈分开', async () => {
    render(<Harness saveFeedback={async () => ({ persistence: 'preview', analysis: 'pending' })} />)
    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: '赞同' }))
    await user.click(screen.getByRole('button', { name: '提交反馈' }))
    expect(await screen.findByText('模拟完成 · 未保存')).toBeInTheDocument()
    expect(screen.getByText('待后续分析')).toBeInTheDocument()
    expect(screen.queryByText('已保存')).not.toBeInTheDocument()
  })

  it('没有材料时选择记录只触发选择入口，未分析记录不声称已开始分析', async () => {
    let importCount = 0
    const { rerender } = render(<Harness overview={{ materialStatus: 'none', discoveries: [] }} onImport={() => { importCount++ }} />)
    expect(screen.queryByLabelText('当前推测类型')).not.toBeInTheDocument()
    await userEvent.setup().click(screen.getByRole('button', { name: '导入聊天记录' }))
    expect(importCount).toBe(1)
    rerender(<Harness overview={{ materialStatus: 'unanalysed', discoveries: [] }} />)
    expect(screen.getByText('选择一段聊天，生成第一份会话洞察。')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '开始分析' })).not.toBeInTheDocument()
  })
})
