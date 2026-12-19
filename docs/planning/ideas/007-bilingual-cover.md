# 007 · 封面随机双语短句

- **提出日期**　2026-12-13
- **用户原意**　维护者希望用片头格言的形式，把「人的本质是一切社会关系的总和」这一观念融入 Whomi。用户读到一句关于自我认知或人与人之间关系的题词，想起自己的经历，再点开封面进入个人总览。
- **状态**　待验收。2026-12-17 确定十条题词与统一字色。2026-12-19 维护者要求实现并提交拉取请求，确认每次重新进入封面抽一句，题词替代 Hello 和称呼。
- **下一步**　由维护者复核排版、换句时机和封面进入总览的体验，留意悬停预览能否稳定出现。

## 使用场景

用户在[封面](../../../src/components/hello-cover.tsx)读到一组题词，点击主区或用键盘激活即可进入[个人总览](../../../src/components/overview/personal-overview.tsx)。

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

## 方案第 1 版与验收场景

1. 首次打开从十条内置题词中随机选一组。通过总览的返回按钮、侧栏品牌或关闭设置回到封面时重新抽取，跳过上一条。选句不读取聊天或报告，不向模型发请求。
2. 停留、调整窗口、收展侧栏、悬停或移开指针都保留当前题词。窄窗口允许自然换行，三部分均须完整可读。
3. 沿用[封面的遮挡与键盘操作](../../../DESIGN.md#品牌导航与动效)。悬停仅模糊预览，移开恢复遮挡。点击、回车或空格进入总览，进入途中点击品牌可以取消。总览读取失败时仍可重试，返回封面后焦点回到入口。

## 2026-12-19 · 第 1 版待验收

在 `45a84c6` 基础上实现了[题词库与选句](../../../src/components/cover-epigraphs.ts)。类型检查、桌面构建及前端 1063 项测试通过。以下桌面检查使用 Windows 下的独立空资料库。

- [封面操作测试](../../../src/privacy-cover.test.tsx)和[桌面测试](../../../tests/desktop/cover-epigraphs.spec.mjs)覆盖进入与返回。点击、回车和空格均可进入总览。进入途中点击品牌可取消，之后仍停在封面。从总览返回后焦点回到入口，关闭设置后焦点回到设置按钮。两种返回均换句。
- 将十组题词逐条与上表核对，在 1200、960 和模拟的 360 像素宽度下，中文、英文、出处均同色且完整。第十条的[常规窗口](007/cover.png)和[窄窗口](007/cover-narrow.png)均保留「摘意自」。
- 模拟首次读取报告列表失败，进入总览后可见错误和重试按钮。重试后错误消失，恢复导入入口。
- 首轮桌面测试通过，后续一次悬停检查等待 5 秒未见预览。改为开场结束后先从封面外移入，再验证悬停和移开，独立复跑三次均通过。该次超时的原因尚未确认。

## 2026-12-19 · #70 审查修复，待验收

开场时把指针停在主区，按 Escape 后，入口已收到 `pointerover`，但 React 未触发原来的 `onPointerEnter`。基线和本分支均能复现。按维护者要求，[封面入口](../../../src/components/hello-cover.tsx)直接处理鼠标和笔的 `pointerover`，触摸仍不触发预览。尚不能确认上一次超时是否同因。

新增[组件用例](../../../src/components/hello-cover.test.tsx)修复前两项失败，修复后通过。[桌面用例](../../../tests/desktop/cover-epigraphs.spec.mjs)首轮提前刷新打断启动，保留日志和跟踪文件，未取得截图。改为等待封面加载后，修复前等待 5 秒仍无预览。修复后，按 Escape 或自然播完均能原地显示模糊、不可操作的预览，移开恢复遮挡，题词不变。十组题词在 1200、960 和模拟 360 像素下均同色、完整且未被收稳的侧栏遮挡。取消进入和读取失败后重试均通过。

类型检查、桌面构建及前端 1065 项测试通过。桌面启动日志仍有既有的 `crypto.randomUUID` 预加载错误。下一步由维护者试用封面，复核悬停、换句与进入总览的体验。

尚未评估题词能否让试用者想起一段具体交流，以及点开后能否找到相关报告。
