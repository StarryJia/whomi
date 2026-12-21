import type { InsightDimensions } from '../../src/shared/conversation-insights'

export const stories = [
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
] satisfies Array<{ name: '林夏' | '周屿' | '许棠'; title: string; topic: string; lines: string[]; dimensions: InsightDimensions
  observation: string; focus: string; question?: string; answer?: string }>

// 预置报告和本机模拟模型共用同一组场景，引用编号取自本次导入。
export function sampleInsight(story: typeof stories[number], messageIds: string[]) {
  const { dimensions: { EI, SN, TF, JP }, observation, focus } = story
  const cite = (scene: string, ...lines: number[]) => `[${scene}](cite:${lines.map(n => messageIds[n - 1]).join(',')})`
  const link = (text: string, scene: string, ...lines: number[]) => text.replace(scene, cite(scene, ...lines))
  const { personal, relationship, ...observations } = {
    林夏: {
      EI: `你愿意${cite('先到书店等她', 8)}。这一次，独自坐一会儿也在你的计划里。`,
      SN: `你记得她喜欢${cite('看江边的灯一盏一盏亮起来', 5, 6, 7)}，这个细节让你们想到了另一种走法。`,
      TF: `听见她担心迟到，你先${cite('提议不赶船了', 3, 4)}，给她留出了从工作室过来的时间。`,
      JP: `路线可以换，你仍然把${cite('碰面的时间和地点', 8, 9, 10)}说得很清楚。`,
      personal: link(observation, '把碰面的地点从码头换到旧书店', 3, 4, 8, 10),
      relationship: link(focus, '她想看江边亮灯', 5, 6, 7),
    },
    周屿: {
      EI: `你邀请${cite('大家一起投票', 4)}，愿意把还没定下来的方案拿出来讨论。`,
      SN: `你想象${cite('路人从门口走过的那一刻', 2)}，从他们的角度考虑海报的效果。`,
      TF: `你提出${cite('先印三张作品的小样', 1, 2)}，想用实际效果来判断取舍。`,
      JP: `你们还在商量海报放什么，你已经安排了${cite('印两版、明天投票', 3, 4)}这两步。`,
      personal: link(observation, '试印两个版本', 2, 4),
      relationship: link(focus, '补上全员合照和索引', 1, 3, 4),
    },
    许棠: {
      EI: `你愿意${cite('单独听她试讲开头', 1, 2)}。这次你把注意力放在眼前这一位朋友身上。`,
      SN: `她担心语速快，你想到${cite('试讲时帮她计时', 3, 4)}，让她能听到具体的反馈。`,
      TF: `你先说「我在」，再${cite('问她需不需要听众', 1, 2)}。这给了她说出顾虑的机会。`,
      JP: `你答应帮忙，也说好${cite('想停就停', 4)}，把练习的长短留给她决定。`,
      personal: link(observation, '先问她要不要试讲', 1, 2, 3, 4),
      relationship: link(focus, '可以试一次的开场白', 1, 2, 3, 4),
    },
  }[story.name]
  return {
    dimensions: { EI: EI + ' / mild', SN: SN + ' / mild', TF: TF + ' / clear', JP: JP + ' / mild' },
    observations, personal, relationship,
  }
}
