# 007 · 封面随机双语短句

- **提出日期**　2026-12-13
- **用户原意**　维护者希望用片头格言的形式，把「人的本质是一切社会关系的总和」这一观念融入 Whomi。用户读到一句关于自我认知或人与人之间关系的题词，想起自己的经历，再点开封面进入个人总览。
- **状态**　2026-12-17 按维护者要求收录十条双语题词及出处，明确统一字色。展示方式待评估，未排期，未授权开发。
- **下一步**　确认何时换句、是否保留原有称呼。

## 使用场景

目前[封面](../../../src/components/hello-cover.tsx)显示 Hello，有称呼时会一并显示。点击封面或用键盘激活即可进入[个人总览](../../../src/components/overview/personal-overview.tsx)。

假设小禾一直觉得自己话少。她读到布伯的「人通过“你”而成为“我”」，想起自己和老朋友常聊到深夜。点开封面后，她可以在总览的[你在不同关系中的表现](../../../src/components/overview/relationship-observations.tsx)里找到已有的会话洞察，回看自己当时说了什么。若还没有导入聊天，总览仍显示导入入口。

## 封面题词与排版

从下表随机展示一组，中文主句居中，下方配一行英文，再列作者和作品。中文、英文、出处和句中引号内的文字全部使用同一种字色，仅用字号、字重和留白区分层次。例如第一条中的“你”和“我”与其余文字同色，不用橙色强调，也不把英文或出处调成浅灰。

采用有出处的哲学名言和已有译文，不使用人工智能生成的格言或译文。节选仅调整独立成句所需的大小写和标点。第 10 条沿用讨论中的中英文精简表述，署名保留「摘意自」，与逐字引文区分。

| 序号 | 中文主句 | 英文 | 出处与版本 |
| --- | --- | --- | --- |
| 1 | 人通过“你”而成为“我”。 | Man becomes an I through a You. | 马丁·布伯[《我与你》](https://wxpl.ajcass.com/Admin/UploadFile/Issue/20210116120657WU_FILE_0.pdf#page=17)，陈维纲译。[Walter Kaufmann 英译，第 80 页](https://bpb-us-w2.wpmucdn.com/voices.uchicago.edu/dist/9/177/files/2007/10/Buber-I-and-Thou.pdf#page=16) |
| 2 | 人起初是以别人来反映自己的。 | Man first sees and recognises himself in other men. | 卡尔·马克思[《资本论》第一卷第一章](https://www.marxists.org/chinese/marx-engels/23/008.htm)（节选）。[英译本注 19](https://www.marxists.org/archive/marx/works/1867-c1/ch01.htm) |
| 3 | 知人者智，自知者明。 | One who knows others is clever, but one who knows himself is enlightened. | 老子[《道德经》第三十三章](https://www.yellowbridge.com/onlinelit/daodejing33.php)。[铃木大拙与 Paul Carus 英译](https://www.sacred-texts.com/tao/crv/crv039.htm) |
| 4 | 你看不见你自己，你所看见的只是你的影子。 | What you are you do not see, what you see is your shadow. | 泰戈尔[《飞鸟集》第十八首](https://zh.wikisource.org/zh-hans/飛鳥集)，郑振铎译。[英文原作](https://www.gutenberg.org/files/6524/6524-h/6524-h.htm) |
| 5 | 朋友是另一个自身。 | A friend is another self. | 亚里士多德[《尼各马可伦理学》第九卷第四章](https://greekstudy.sdu.edu.cn/info/1081/1234.htm)（节选）。[Harris Rackham 英译](https://beta.perseus.tufts.edu/urn:cts:greekLit:tlg0086.tlg010.perseus-eng2:9/) |
| 6 | 不患人之不己知，患不知人也。 | Don’t worry that other people don’t know you. Worry that you don’t know other people. | 孔子[《论语·学而》第十六章](https://zh.wikisource.org/zh-hans/論語/學而第一)。[哈佛大学刊载的英译](https://bulletin.hds.harvard.edu/morality-begins-at-the-top/) |
| 7 | 我的语言的界限就是我的世界的界限。 | The limits of my language mean the limits of my world. | 路德维希·维特根斯坦[《逻辑哲学论》命题 5.6](https://www.sigs.tsinghua.edu.cn/2025/1021/c8178a286228/page.htm)。[德英对照本](https://people.umass.edu/klement/tlp/tlp-hyperlinked.html) |
| 8 | 没有人是一座孤岛，自成一体。 | No man is an island, entire of itself. | 约翰·多恩[《祈祷文集》第十七篇](https://ccj.pku.edu.cn/Article/DownLoad?id=271011451&type=ArticleFile#page=2)（节选）。[英文原作](https://www.gutenberg.org/cache/epub/23772/pg23772-images.html) |
| 9 | 凡真实的人生皆是相遇。 | All real living is meeting. | 马丁·布伯[《我与你》](https://media.whu.edu.cn/c/20230606dypm)，陈维纲译。[Ronald Gregor Smith 英译](https://web.ics.purdue.edu/~akantor/readings/BuberMartin-i-and-thou.pdf#page=21) |
| 10 | 人的本质，是一切社会关系的总和。 | The human essence is the ensemble of the social relations. | 摘意自卡尔·马克思[《关于费尔巴哈的提纲》第六条](https://www.marxists.org/chinese/marx-engels2/01/15.htm)。[英译本第六条](https://www.marxists.org/archive/marx/works/1845/theses/theses.htm) |

## 待确认的展示方式

建议每次启动时从内置题词中随机选一组，停留、悬停或从总览返回时保留同一句，下次启动再抽取。选句不读取聊天或报告，沿用[封面的遮挡与键盘操作](../../../DESIGN.md#品牌导航与动效)。

评估时可让试用者读完一句，看看能否想起一段具体交流，点开后能否找到相关报告。
