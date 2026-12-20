import type { Conversation } from '../../components/conversations'
import { relationshipPreferences } from '../../components/overview/relationship-observations'
import { currentOverviewContributions } from '../../shared/insight-overview'
import type { OverviewData } from '../../components/overview/types'
import { INSIGHT_REPORT_FORMAT, type InsightDimensions, type InsightReport } from '../../shared/conversation-insights'
import type { AnalysisTask } from '../../shared/ai-contract'

const stories = [
  {
    name: '林夏', title: '给迟到的人留一盏灯', topic: '等人到齐再出发',
    lines: [
      '周六还去江边拍日落吗？我看天气终于放晴了。', '去呀。你几点能从工作室出来？',
      '四点半吧。最近修路，怕赶不上你们那班船。', '那就不赶船了。我们在南岸走走，桥底下有一条小路。',
      '可你不是想拍对岸的灯塔吗？', '想啊，不过上次你说过，最喜欢看灯一盏一盏亮起来。',
      '哈哈，你居然还记得。', '五点在旧书店见？我先去占个靠窗的位置，到了给我发消息。',
      '好，我带两杯热桂花茶。', '那我带相机。晚一点也没事，等你到了再走。',
    ],
    dimensions: { EI: 'I', SN: 'S', TF: 'F', JP: 'J' },
    observation: '你把碰面的地点从码头换到旧书店。对方不用一路看表，等候也变成了你可以享受的时间。',
    focus: '你还记得她想看江边亮灯。把共同的期待说出来，比只说一句「没关系」多给了她一个安心赴约的理由。',
    question: '这段话里，我是怎么让她放下顾虑的？',
    answer: '你先接住了她最担心的事——赶不上船。说「那就不赶船了」，她就不用再解释路上有多堵。\n\n接着你提到她喜欢看灯一盏一盏亮起来。**换一条路，还是能一起看喜欢的风景。** 这让她知道，你也期待这次新安排。\n\n她后来主动说要带两杯热桂花茶。至少在这段交流里，她已经开始和你一起计划周六了。',
  },
  {
    name: '周屿', title: '第一次一起策展', topic: '把分歧留给小样',
    lines: ['海报上要不要放全部作品？大家都想露个脸。', '先拿三张做个小样？我想看看从门口走过能不能认出主题。', '那其他作品放哪儿？', '入口放一张全员合照，旁边贴索引。两版都印出来，明天请大家投票。'],
    dimensions: { EI: 'E', SN: 'N', TF: 'T', JP: 'J' },
    observation: '你提议试印两个版本，让原本抽象的争论有了可以一起观察的对象。',
    focus: '周屿担心有人被落下。你补上全员合照和索引，保留了他在意的公平。',
  },
  {
    name: '许棠', title: '排练前的十分钟', topic: '陪她试讲一遍',
    lines: ['有点紧张，明早要上台了。', '我在。要我听一遍开头吗？', '好呀，我怕自己越讲越快。', '那我们现在就试试，我来计时。你想停就停。'],
    dimensions: { EI: 'I', SN: 'S', TF: 'F', JP: 'P' },
    observation: '你先问她要不要试讲，把决定权留在她手里。她说出担心后，你才拿出计时器。',
    focus: '你们把「紧张」缩小到可以试一次的开场白。她愿意练多久，仍由她决定。',
  },
] satisfies Array<{ name: string; title: string; topic: string; lines: string[]; dimensions: InsightDimensions
  observation: string; focus: string; question?: string; answer?: string }>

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
