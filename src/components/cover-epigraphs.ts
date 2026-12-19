export interface CoverEpigraph {
  zh: string
  en: string
  source: string
}

// 引文、译本及节选依据见 docs/planning/ideas/007-bilingual-cover.md。
export const epigraphs: readonly CoverEpigraph[] = [
  {
    zh: '人通过“你”而成为“我”。',
    en: 'Man becomes an I through a You.',
    source: '马丁·布伯《我与你》',
  },
  {
    zh: '人起初是以别人来反映自己的。',
    en: 'Man first sees and recognises himself in other men.',
    source: '卡尔·马克思《资本论》第一卷第一章（节选）',
  },
  {
    zh: '知人者智，自知者明。',
    en: 'One who knows others is clever, but one who knows himself is enlightened.',
    source: '老子《道德经》第三十三章',
  },
  {
    zh: '你看不见你自己，你所看见的只是你的影子。',
    en: 'What you are you do not see, what you see is your shadow.',
    source: '泰戈尔《飞鸟集》第十八首',
  },
  {
    zh: '朋友是另一个自身。',
    en: 'A friend is another self.',
    source: '亚里士多德《尼各马可伦理学》第九卷第四章（节选）',
  },
  {
    zh: '不患人之不己知，患不知人也。',
    en: 'Don’t worry that other people don’t know you. Worry that you don’t know other people.',
    source: '孔子《论语·学而》第十六章',
  },
  {
    zh: '我的语言的界限就是我的世界的界限。',
    en: 'The limits of my language mean the limits of my world.',
    source: '路德维希·维特根斯坦《逻辑哲学论》命题 5.6',
  },
  {
    zh: '没有人是一座孤岛，自成一体。',
    en: 'No man is an island, entire of itself.',
    source: '约翰·多恩《祈祷文集》第十七篇（节选）',
  },
  {
    zh: '凡真实的人生皆是相遇。',
    en: 'All real living is meeting.',
    source: '马丁·布伯《我与你》',
  },
  {
    zh: '人的本质，是一切社会关系的总和。',
    en: 'The human essence is the ensemble of the social relations.',
    source: '摘意自卡尔·马克思《关于费尔巴哈的提纲》第六条',
  },
]

export function pickEpigraph(previous?: CoverEpigraph) {
  const choices = epigraphs.filter(item => item !== previous)
  return choices[Math.floor(Math.random() * choices.length)]
}
