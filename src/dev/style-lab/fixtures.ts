import type { Conversation } from '../../components/conversations'
import { relationshipPreferences } from '../../components/overview/relationship-observations'
import { currentOverviewContributions } from '../../shared/insight-overview'
import type { OverviewData } from '../../components/overview/types'
import { INSIGHT_REPORT_FORMAT, type InsightDimensions, type InsightReport } from '../../shared/conversation-insights'
import type { AnalysisTask } from '../../shared/ai-contract'
import { stories } from './stories'

export function conversation({ name, lines }: { name: string; lines: string[] }, index: number): Conversation {
  return {
    id: String(index + 1), title: name,
    messages: lines.map((text, i) => ({ id: String(100 * (index + 1) + i + 1), text, time: '18:' + (30 + i * 2),
      sender: i % 2 ? '我' : name, isSelf: Boolean(i % 2) })),
  }
}

export const records = stories.map(conversation)
export function sampleRange(id: string, count: number) {
  const start = Date.UTC(2026, 10, 14 - Number(id), 10, 30)
  return { timezone: 'Asia/Shanghai', sourceStartTimeMs: start, sourceEndTimeMs: start + (count - 1) * 120000 }
}
export const reports = new Map<string, InsightReport>()
export function prepareStory({ name, dimensions, title, topic, observation, focus }: {
  name: string; dimensions: InsightDimensions; title: string; topic: string; observation: string; focus: string
}, index: number): AnalysisTask {
  const { id: conversationId, messages } = records.find(item => item.id === String(index + 1))!
  const id = String(11 + index)
  const sources = messages.slice(0, 4).map(message => ({ messageId: message.id, revision: '1' }))
  const reportSummary: AnalysisTask['reportSummary'] = {
    format: INSIGHT_REPORT_FORMAT,
    dimensions: {
      EI: { dimension: 'EI', direction: dimensions.EI, confidence: 'mild', sources },
      SN: { dimension: 'SN', direction: dimensions.SN, confidence: 'mild', sources },
      TF: { dimension: 'TF', direction: dimensions.TF, confidence: 'clear', sources },
      JP: { dimension: 'JP', direction: dimensions.JP, confidence: 'mild', sources },
    },
  }
  reports.set(id, { ...reportSummary, citations: [{ id: 'c1', conversationId, sources }],
    markdown: [
      '## 关于你', observation, '### MBTI 人格倾向',
      '#### EI · 社交倾向', dimensions.EI === 'E' ? '你主动请大家一起讨论。' : '你把注意力放在眼前这位朋友身上。',
      '#### SN · 信息获取', dimensions.SN === 'S' ? '你留意对方刚刚说过的细节。' : '你从现有安排里想到了另一种可能。',
      '#### TF · 决策方式', focus, '#### JP · 统筹习惯', dimensions.JP === 'J' ? '你把下一步安排得很具体。' : '你为临时调整留了余地。',
      '### 个人观察', '从这次交流还看不出你在陌生环境中是否也会这样回应。',
      '## 你们的相处', '回到这一次[' + topic + '](whomi-cite:c1)，' + focus,
    ].join('\n\n'),
  })
  return { id, conversationId, title, counterpartName: name, conversationTitle: name, modelId: 'm1', reportSummary,
    state: 'completed', valid: true, eventSequence: 1, analyzedMessages: messages.length, totalMessages: messages.length,
    ...sampleRange(conversationId, messages.length),
    skippedMessages: 0, scope: { kind: 'all' }, completedAtMs: Date.UTC(2026, 10, 13 - index, 11), usage: {} }
}

export const tasks = stories.map(prepareStory)

export const overview: OverviewData = {
  materialStatus: 'ready',
  get preferences() {
    return relationshipPreferences(currentOverviewContributions(tasks).map(item => {
      const name = records.find(record => record.id === item.conversationId)?.title ?? '会话'
      return { ...item, title: name, counterpartName: name }
    }))
  },
  discoveries: [{
    id: 'spark-1', title: '你会替别人把第一步变小', selfDescription: '朋友紧张的时候，我总是想不出什么安慰的话。',
    scenes: [
      { title: '赶不上船的周六', context: '林夏担心修路会耽误碰面。', interaction: '她怕你错过想拍的灯塔。', behavior: '你提议在旧书店等她，一起走到江边。', sourceIds: ['river'] },
      { title: '明天就要上台', context: '许棠在演讲前一晚找你聊天。', interaction: '她怕自己越说越快。', behavior: '你只邀请她试讲开头，还说随时可以停。', sourceIds: ['talk'] },
    ],
    observation: '这两次，你都把一件有压力的事变成了可以一起做的小事。等一等，或是先试一次，就是你表达关心的方式。',
    qualification: '这两位朋友都主动说出了担心。面对沉默的人，你可能有别的做法。',
    sources: [
      { id: 'river', conversationId: '1', messageId: '103', endMessageId: '108', title: '林夏', context: '在旧书店碰面' },
      { id: 'talk', conversationId: '3', messageId: '301', endMessageId: '304', title: '许棠', context: '一起试讲开头' },
    ],
  }],
}
export const opening = stories[0]
