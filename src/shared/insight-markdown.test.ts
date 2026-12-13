import type { Root, RootContent } from 'mdast'
import remarkGfm from 'remark-gfm'
import remarkParse from 'remark-parse'
import { unified } from 'unified'
import { visit } from 'unist-util-visit'
import { describe, expect, test } from 'vitest'
import {
  extractInsightVisibleDocument, formatExportInsightMarkdown, formatInsightDimensionHeading,
  formatInsightDirectionLabel, insightCitationId, insightDimensionFromHeading,
  InsightMarkdownParseError, parseModelInsightMarkdown, parseStoredInsightMarkdown,
} from './insight-markdown'

// 合成报告使用虚构消息编号，覆盖短聊和多段长聊共用的文档格式。
const metadata = ['---', 'EI: I / mild', 'SN: N / clear', 'TF: null / insufficient', 'JP: P / mild', '---'].join('\n')
const body = [
  '## 关于你',
  '#### EI · 社交倾向', '散步后再回复。',
  '### SN · 感知方式', '会先猜测行程。',
  '#### TF · 处事风格', '现有发言不足以判断。',
  '#### JP · 统筹习惯', '临时决定时间。',
  '### 个人观察', '你会留出空闲。',
  '## 你们的相处', '双方轮流确认时间。',
].join('\n\n')
const report = metadata + '\n\n' + body
const labels = { title: '周末 *安排*', rangeLabel: '十月聊天', completedAtLabel: '示例日期', reportNumber: '42' }

function expectInvalid(raw: string, rule?: string) {
  try {
    parseModelInsightMarkdown(raw)
  } catch (error) {
    expect(error).toBeInstanceOf(InsightMarkdownParseError)
    expect(error).toMatchObject({
      rule: rule ?? expect.stringMatching(/\S/), fieldPath: expect.stringMatching(/\S/), action: expect.stringMatching(/\S/),
    })
    expect(error).toHaveProperty('expected')
    expect(error).toHaveProperty('observed')
    return
  }
  expect.unreachable('应返回结构化校验错误')
}

function nodeTypes(root: Root) {
  const types: string[] = []
  visit(root, node => { types.push(node.type) })
  return types
}

function formattedSpans(block: RootContent) {
  const spans: string[][] = []
  visit(block, ['strong', 'emphasis', 'delete'], node => {
    const words: string[] = []
    visit(node, child => {
      if (child.type === 'text' || child.type === 'inlineCode') words.push(child.value)
    })
    spans.push([node.type, words.join('')])
  })
  return spans
}

describe('中文标点相邻的行内格式', () => {
  const standardMarkdown = unified().use(remarkParse).use(remarkGfm)

  function inlineCodeValues(block: RootContent) {
    const values: string[] = []
    visit(block, 'inlineCode', node => { values.push(node.value) })
    return values
  }

  function expectExport(output: string, visible: string, spans: readonly (readonly string[])[], code: readonly string[] = []) {
    expect(output).not.toMatch(/&(?:#x[\da-f]+|#\d+|[a-z][a-z\d]+);|(?:whomi-)?cite:/i)
    const block = standardMarkdown.parse(output).children.at(-1)!
    expect(formattedSpans(block)).toEqual(spans)
    expect(inlineCodeValues(block)).toEqual(code)
    const text: string[] = []
    visit(block, node => {
      if (node.type === 'text') expect(node.value).not.toMatch(/[*_~`]/)
      if (node.type === 'text' || node.type === 'inlineCode') text.push(node.value)
      if (node.type === 'break') text.push('\n')
    })
    expect(text.join('')).toBe(visible)
    return block
  }

  test.each([
    ['**F 是最一致、最清楚的倾向。**你做取舍时', ['F 是最一致、最清楚的倾向。你做取舍时', 'F 是最一致、最清楚的倾向。 你做取舍时'],
      '**F 是最一致、最清楚的倾向。** 你做取舍时', [['strong', 'F 是最一致、最清楚的倾向。']]],
    ['**F（情感）**是你最明显的倾向', ['F（情感）是你最明显的倾向', 'F（情感） 是你最明显的倾向'],
      '**F（情感）** 是你最明显的倾向', [['strong', 'F（情感）']]],
    ['你在**「主动确认时间」**上很稳定', ['你在「主动确认时间」上很稳定', '你在 「主动确认时间」 上很稳定'],
      '你在 **「主动确认时间」** 上很稳定', [['strong', '「主动确认时间」']]],
    ['中文**[场景](cite:1)**中文', '中文场景中文', '中文**场景**中文', [['strong', '场景']]],
    ['中文**[「场景短语」](cite:1)**中文', ['中文「场景短语」中文', '中文 「场景短语」 中文'],
      '中文 **「场景短语」** 中文', [['strong', '「场景短语」']]],
    ['中文[**「场景短语」**](cite:1)中文', ['中文「场景短语」中文', '中文 「场景短语」 中文'],
      '中文 **「场景短语」** 中文', [['strong', '「场景短语」']]],
    ['***重点。***后面', ['重点。后面', '重点。 后面'], '***重点。*** 后面', [['emphasis', '重点。'], ['strong', '重点。']]],
    ['中文***重点。***后面', ['中文重点。后面', '中文重点。 后面'], '中文***重点。*** 后面', [['emphasis', '重点。'], ['strong', '重点。']]],
    ['中文***重点***中文', '中文重点中文', '中文***重点***中文', [['emphasis', '重点'], ['strong', '重点']]],
    ['**带*斜体*的句子。**后面', ['带斜体的句子。后面', '带斜体的句子。 后面'],
      '**带*斜体*的句子。** 后面', [['strong', '带斜体的句子。'], ['emphasis', '斜体']]],
    ['你在**「先核对时间」**和**「再定地点」**时', ['你在「先核对时间」和「再定地点」时', '你在 「先核对时间」 和 「再定地点」 时'],
      '你在 **「先核对时间」** 和 **「再定地点」** 时', [['strong', '「先核对时间」'], ['strong', '「再定地点」']]],
    ['你会*「先确认」*再出发', ['你会「先确认」再出发', '你会 「先确认」 再出发'], '你会 *「先确认」* 再出发', [['emphasis', '「先确认」']]],
    ['原定~~「周五」~~改期', ['原定「周五」改期', '原定 「周五」 改期'], '原定 ~~「周五」~~ 改期', [['delete', '「周五」']]],
    ['中文**加粗**中文', '中文加粗中文', '中文**加粗**中文', [['strong', '加粗']]],
    ['先，**「确定」**。', '先，「确定」。', '先，**「确定」**。', [['strong', '「确定」']]],
    ['已经 **「留空」** 了', '已经 「留空」 了', '已经 **「留空」** 了', [['strong', '「留空」']]],
    ['前[文](cite:1)[**「重点」**](cite:2)[后](cite:3)文', ['前文「重点」后文', '前文 「重点」 后文'],
      '前文 **「重点」** 后文', [['strong', '「重点」']]],
    ['`前`**「重点」**`后`', '前「重点」后', '`前`**「重点」**`后`', [['strong', '「重点」']], undefined, ['前', '后']],
    ['中文[**`日期`**](cite:1)中文', ['中文日期中文', '中文 日期 中文'], '中文 **`日期`** 中文', [['strong', '日期']], undefined, ['日期']],
    ['你[**先核对。**](cite:1)[**再定地点**](cite:2)时', '你先核对。再定地点时',
      '你**先核对。再定地点**时', [['strong', '先核对。'], ['strong', '再定地点']], [['strong', '先核对。再定地点']]],
    ['中文[**甲**](cite:1)[**乙**](cite:2)中文', '中文甲乙中文', '中文**甲乙**中文',
      [['strong', '甲'], ['strong', '乙']], [['strong', '甲乙']]],
    ['中文[*甲*](cite:1)[*乙*](cite:2)中文', '中文甲乙中文', '中文*甲乙*中文',
      [['emphasis', '甲'], ['emphasis', '乙']], [['emphasis', '甲乙']]],
    ['中文[~~甲~~](cite:1)[~~乙~~](cite:2)中文', '中文甲乙中文', '中文~~甲乙~~中文',
      [['delete', '甲'], ['delete', '乙']], [['delete', '甲乙']]],
    ['中文[**「甲」**](cite:1)[**「乙」**](cite:2)中文', ['中文「甲」「乙」中文', '中文 「甲」「乙」 中文'], '中文 **「甲」「乙」** 中文',
      [['strong', '「甲」'], ['strong', '「乙」']], [['strong', '「甲」「乙」']]],
    ['中文[**甲。**](cite:1)[*乙*](cite:2)中文', ['中文甲。乙中文', '中文甲。 乙中文'], '中文**甲。** *乙*中文',
      [['strong', '甲。'], ['emphasis', '乙']]],
    ['中文[**甲**](cite:1)[*「乙」*](cite:2)中文', ['中文甲「乙」中文', '中文甲 「乙」 中文'], '中文**甲** *「乙」* 中文',
      [['strong', '甲'], ['emphasis', '「乙」']]],
    ['先[**~~周五~~**](cite:1)[*A*](cite:2)后', ['先周五A后', '先周五 A后'], '先**~~周五~~** *A*后',
      [['strong', '周五'], ['delete', '周五'], ['emphasis', 'A']]],
    ['先[*A*](cite:1)[**~~周五~~**](cite:2)后', ['先A周五后', '先A 周五后'], '先*A* **~~周五~~**后',
      [['emphasis', 'A'], ['strong', '周五'], ['delete', '周五']]],
    ['先[**甲**](cite:1)[*A*](cite:2)后', ['先甲A后', '先甲 A后'], '先**甲** *A*后',
      [['strong', '甲'], ['emphasis', 'A']]],
    ['中文[**_甲_**](cite:1)[**_乙_**](cite:2)中文', ['中文甲乙中文', '中文 甲乙 中文'], '中文 **_甲乙_** 中文',
      [['strong', '甲'], ['emphasis', '甲'], ['strong', '乙'], ['emphasis', '乙']], [['strong', '甲乙'], ['emphasis', '甲乙']]],
    ['中文[**先*甲***](cite:1)[***乙*后**](cite:2)中文', '中文先甲乙后中文', '中文**先*甲乙*后**中文',
      [['strong', '先甲'], ['emphasis', '甲'], ['strong', '乙后'], ['emphasis', '乙']], [['strong', '先甲乙后'], ['emphasis', '甲乙']]],
    ['中文[**甲**](cite:1)[**_「乙」_**](cite:2)中文', ['中文甲「乙」中文', '中文甲 「乙」 中文'], '中文**甲 *「乙」*** 中文',
      [['strong', '甲'], ['strong', '「乙」'], ['emphasis', '「乙」']], [['strong', '甲 「乙」'], ['emphasis', '「乙」']]],
    ['中文[~~**甲**~~](cite:1)[~~**乙**~~](cite:2)中文', ['中文甲乙中文', '中文 甲乙 中文'], '中文 ~~**甲乙**~~ 中文',
      [['delete', '甲'], ['strong', '甲'], ['delete', '乙'], ['strong', '乙']], [['delete', '甲乙'], ['strong', '甲乙']]],
    ['中文[**甲**](cite:1) [**乙**](cite:2)中文', '中文甲 乙中文', '中文**甲** **乙**中文', [['strong', '甲'], ['strong', '乙']]],
    ['中文[~~甲~~](cite:1)![](https://example.test/empty)[~~乙~~](cite:2)中文', '中文甲乙中文', '中文~~甲乙~~中文',
      [['delete', '甲'], ['delete', '乙']], [['delete', '甲乙']]],
    ['前  \n**「重点」**  \n后', '前\n「重点」\n后', '前\\\n**「重点」**\\\n后', [['strong', '「重点」']]],
    ['**先*[甲\\\n](cite:1)*\n乙**', ['先甲\n\n乙', '先甲\n乙'], '**先*甲*\\\n乙**',
      [['strong', '先甲\n乙'], ['emphasis', '甲']], [['strong', '先甲乙'], ['emphasis', '甲']]],
    ['**先*[甲\\\n](cite:1)*~~[\n乙](cite:2)~~后**', ['先甲\n\n乙后', '先甲\n乙后'], '**先*甲*\\\n~~乙~~后**',
      [['strong', '先甲\n乙后'], ['emphasis', '甲'], ['delete', '\n乙']], [['strong', '先甲乙后'], ['emphasis', '甲'], ['delete', '乙']]],
    ['用**★重点★**标记', ['用★重点★标记', '用 ★重点★ 标记'], '用 **★重点★** 标记', [['strong', '★重点★']]],
    ['你用👍**「确认」**表示同意', ['你用👍「确认」表示同意', '你用👍 「确认」 表示同意'], '你用👍 **「确认」** 表示同意', [['strong', '「确认」']]],
    ['👍**「甲」**👍', ['👍「甲」👍', '👍 「甲」 👍'], '👍 **「甲」** 👍', [['strong', '「甲」']]],
    ['😀**「甲」**😀', ['😀「甲」😀', '😀 「甲」 😀'], '😀 **「甲」** 😀', [['strong', '「甲」']]],
    ['𐄀**「甲」**𐄀', ['𐄀「甲」𐄀', '𐄀 「甲」 𐄀'], '𐄀 **「甲」** 𐄀', [['strong', '「甲」']]],
    ['★**「甲」**★', ['★「甲」★', '★ 「甲」 ★'], '★ **「甲」** ★', [['strong', '「甲」']]],
    ['$**「甲」**$', '$「甲」$', '$**「甲」**$', [['strong', '「甲」']]],
    ['在*[_确认日期_](cite:1)*时', '在确认日期时', '在*确认日期*时',
      [['emphasis', '确认日期'], ['emphasis', '确认日期']], [['emphasis', '确认日期']]],
    ['中文**甲[**乙**](cite:1)**中文', '中文甲乙中文', '中文**甲乙**中文',
      [['strong', '甲乙'], ['strong', '乙']], [['strong', '甲乙']]],
    ['中文~~[~~甲~~](cite:1)~~中文', '中文甲中文', '中文~~甲~~中文',
      [['delete', '甲'], ['delete', '甲']], [['delete', '甲']]],
    ['中文[**甲**](cite:1)**[**乙**](cite:2)**后', '中文甲乙后', '中文**甲乙**后',
      [['strong', '甲'], ['strong', '乙'], ['strong', '乙']], [['strong', '甲乙']]],
    ['在**[~~**F**~~](cite:1)**上', '在F上', '在**~~F~~**上',
      [['strong', 'F'], ['delete', 'F'], ['strong', 'F']], [['strong', 'F'], ['delete', 'F']]],
    ['中文**[***重点***](cite:1)**中文', ['中文重点中文', '中文 重点 中文'], '中文 **_重点_** 中文',
      [['strong', '重点'], ['emphasis', '重点'], ['strong', '重点']], [['strong', '重点'], ['emphasis', '重点']]],
    ['中文~~[*~~重点~~*](cite:1)~~中文', ['中文重点中文', '中文 重点 中文'], '中文 ~~*重点*~~ 中文',
      [['delete', '重点'], ['emphasis', '重点'], ['delete', '重点']], [['delete', '重点'], ['emphasis', '重点']]],
    ['先*[**_甲_**](cite:1)*后', '先甲后', '先***甲***后',
      [['emphasis', '甲'], ['strong', '甲'], ['emphasis', '甲']], [['emphasis', '甲'], ['strong', '甲']]],
    ['在[**~~甲~~**](cite:1)[**~~**乙**~~**](cite:2)上', '在甲乙上', '在**~~甲乙~~**上',
      [['strong', '甲'], ['delete', '甲'], ['strong', '乙'], ['delete', '乙'], ['strong', '乙']],
      [['strong', '甲乙'], ['delete', '甲乙']]],
  ] as const)('成稿、存档与独立导出保留 %s 的格式范围', (...example) => {
    const [source, visible, portable, storedSpans, exportSpans = storedSpans, code = []] = example
    const [storedText, exportText] = typeof visible === 'string' ? [visible, visible] : visible
    const model = parseModelInsightMarkdown(report + '\n\n' + source)
    expect(model.markdown).not.toMatch(/\\\*|&#x[\da-f]+;/i)
    expect(extractInsightVisibleDocument(model).relationship.at(-1)?.text).toBe(storedText)
    const stored = parseStoredInsightMarkdown(model.markdown).children.at(-1)!
    expect(formattedSpans(stored)).toEqual(storedSpans)
    expect(inlineCodeValues(stored)).toEqual(code)

    const output = formatExportInsightMarkdown({ ...model, ...labels })
    expectExport(output, exportText, exportSpans, code)
    expect(output.trimEnd().split('\n\n').at(-1)).toBe(portable)
  })

  test('拆链后三层粗体折叠为包含全部文字的一层', () => {
    const model = parseModelInsightMarkdown(report + '\n\n中文**[__甲**乙**丙__](cite:1)**后')
    expect(formattedSpans(parseStoredInsightMarkdown(model.markdown).children.at(-1)!))
      .toEqual([['strong', '甲乙丙'], ['strong', '甲乙丙'], ['strong', '乙']])
    expectExport(formatExportInsightMarkdown({ ...model, ...labels }), '中文甲乙丙后', [['strong', '甲乙丙']])
  })

  test.each([
    ['在[**`周一`**](cite:1)[**`周二`**](cite:2)见', '在 周一 周二 见', [['strong', '周一 周二']]],
    ['在[*`周一`*](cite:1)[*`周二`*](cite:2)见', '在 周一 周二 见', [['emphasis', '周一 周二']]],
    ['在[~~`周一`~~](cite:1)[~~`周二`~~](cite:2)见', '在 周一 周二 见', [['delete', '周一 周二']]],
    ['在[`周一`](cite:1)[`周二`](cite:2)见', '在周一 周二见', []],
    ['在[``周`一``](cite:1)[`周二`](cite:2)见', '在周`一 周二见', [], ['周`一', '周二']],
  ] as const)('标准解析器能分别读回相邻行内代码 %s', (...example) => {
    const [source, visible, spans, code = ['周一', '周二']] = example
    const model = parseModelInsightMarkdown(report + '\n\n' + source)
    expectExport(formatExportInsightMarkdown({ ...model, ...labels }), visible, spans, code)
  })

  test.each([
    ['先**[确认日期 ](cite:1)**再出门', '先确认日期 再出门', [['strong', '确认日期']]],
    ['先**[ 确认日期](cite:1)**再出门', '先 确认日期再出门', [['strong', '确认日期']]],
    ['先**[确认日期\u3000](cite:1)**再出门', '先确认日期\u3000再出门', [['strong', '确认日期']]],
    ['先**[\u3000确认日期](cite:1)**再出门', '先\u3000确认日期再出门', [['strong', '确认日期']]],
    ['先**[确认日期\u00a0](cite:1)**再出门', '先确认日期\u00a0再出门', [['strong', '确认日期']]],
    ['先**[\f确认日期\u2009](cite:1)**再出门', '先\f确认日期\u2009再出门', [['strong', '确认日期']]],
    ['先~~[确认日期 ](cite:1)~~再出门', '先确认日期 再出门', [['delete', '确认日期']]],
    ['中***[ 确认日期 ](cite:1)***后', '中 确认日期 后', [['emphasis', '确认日期'], ['strong', '确认日期']]],
    ['先**「[确认日期 ](cite:1)」**再出门', '先 「确认日期 」 再出门', [['strong', '「确认日期 」']]],
    ['***[ 确认日期 ](cite:1)***', '确认日期', [['emphasis', '确认日期'], ['strong', '确认日期']]],
    ['***[\u3000确认日期\u3000](cite:1)***', '\u3000确认日期\u3000', [['emphasis', '确认日期'], ['strong', '确认日期']]],
    ['***[\u00a0确认日期\u00a0](cite:1)***', '\u00a0确认日期\u00a0', [['emphasis', '确认日期'], ['strong', '确认日期']]],
    ['**[ \u3000 确认日期 \u00a0 ](cite:1)**', '\u3000 确认日期 \u00a0', [['strong', '确认日期']]],
    ['#### **[ 确认日期 ](cite:1)**', '确认日期', [['strong', '确认日期']]],
    ['| **[ 确认日期 ](cite:1)** |\n| --- |', '确认日期', [['strong', '确认日期']]],
    ['先**[  ](https://example.test/a)[ 确认  日期 ](cite:1)[ ](https://example.test/b)**后',
      '先   确认  日期  后', [['strong', '确认  日期']]],
    ['前***[  ](https://example.test/blank)***后', '前  后', []],
    ['前**[\t确认日期\t](cite:1)**后', '前\t确认日期\t后', [['strong', '确认日期']]],
    ['前**[\n确认日期\n](cite:1)**后', '前\n确认日期\n后', [['strong', '确认日期']]],
    ['先**[甲 ](cite:1)__[ 乙](cite:2)__**后', '先甲  乙后', [['strong', '甲  乙']]],
    ['先**[`  周一  `](cite:1)**再说', '先  周一  再说', [['strong', ' 周一 ']], [' 周一 ']],
    ['**[ 确认日期 ](cite:1)**后  \n再出门', '确认日期 后\n再出门', [['strong', '确认日期']]],
  ] as const)('导出只外移格式文本的边缘空白 %s', (...example) => {
    const [source, visible, spans, code] = example
    const model = parseModelInsightMarkdown(report + '\n\n' + source)
    expectExport(formatExportInsightMarkdown({ ...model, ...labels }), visible, spans, code)
  })

  test.each([
    ['前  \n**[ 甲](cite:1)**后', '前\n甲后', [['strong', '甲']]],
    ['前  \n**[ 确认日期 ](cite:1)**  \n后', '前\n确认日期 \n后', [['strong', '确认日期']]],
    ['**[ 甲](cite:1)**  \n**[ 乙](cite:2)**', '甲\n乙', [['strong', '甲'], ['strong', '乙']]],
    ['前**[甲 ](cite:1)**  \n后', '前甲 \n后', [['strong', '甲']]],
    ['前  \n**[\u3000甲](cite:1)**后', '前\n\u3000甲后', [['strong', '甲']]],
    ['前  \n***[ \t\u3000\u00a0 甲](cite:1)***后', '前\n\u3000\u00a0 甲后', [['emphasis', '甲'], ['strong', '甲']]],
  ] as const)('硬换行后只折叠行首的普通空白 %s', (source, visible, spans) => {
    const model = parseModelInsightMarkdown(report + '\n\n' + source)
    const block = expectExport(formatExportInsightMarkdown({ ...model, ...labels }), visible, spans)
    let hardBreaks = 0
    visit(block, 'break', () => { hardBreaks++ })
    expect(hardBreaks).toBe(visible.split('\n').length - 1)
  })

  test('拆链后只有硬换行的格式保留换行节点', () => {
    const model = parseModelInsightMarkdown(report + '\n\n前***[\\\n](https://example.test/blank)***后')
    const block = expectExport(formatExportInsightMarkdown({ ...model, ...labels }), '前\n后', [])
    expect(block).toMatchObject({ type: 'paragraph', children: [
      { type: 'text', value: '前' }, { type: 'break' }, { type: 'text', value: '后' },
    ] })
  })

  const baseBlockCount = standardMarkdown.parse(
    formatExportInsightMarkdown({ ...parseModelInsightMarkdown(report), ...labels }),
  ).children.length

  test.each([
    ['先**[\\\n甲](cite:1)**后', '先\\\n**甲**后', '先\n甲后', '甲', 1],
    ['先**[甲\\\n](cite:1)**后', '先**甲**\\\n后', '先甲\n后', '甲', 1],
    ['先**[甲\\\n乙](cite:1)**后', '先**甲\\\n乙**后', '先甲\n乙后', '甲乙', 1],
    ['先**[甲\\\n](cite:1)[ 乙](cite:2)**后', '先**甲\\\n乙**后', '先甲\n乙后', '甲乙', 1],
    ['先**[甲\\\n](cite:1)[ ](https://example.test/b)[\\\n乙](cite:2)**后',
      '先**甲\\\n\\\n乙**后', '先甲\n\n乙后', '甲乙', 2],
    ['**[甲\\\n ](cite:1)**', '**甲**', '甲', '甲', 0],
    ['**[甲\u3000 \t\\\n\\\n](cite:1)**', '**甲**\u3000', '甲\u3000', '甲', 0],
    ['**[甲\\\n\u00a0](cite:1)**', '**甲**\\\n\u00a0', '甲\n\u00a0', '甲', 1],
    ['**[甲\\\n](cite:1)**\n乙', '**甲**\\\n乙', '甲\n乙', '甲', 1],
    ['**[甲\\\n\\\n](cite:1)**\n\u3000乙', '**甲**\\\n\\\n\u3000乙', '甲\n\n\u3000乙', '甲', 2],
    ['前[**甲**\\\n](cite:1)', '前**甲**', '前甲', '甲', 0],
    ['前[**甲** \t\\\n\\\n](cite:1)', '前**甲**', '前甲', '甲', 0],
    ['前[**甲**\\\n](cite:1)\n乙', '前**甲**\\\n乙', '前甲\n乙', '甲', 1],
    ['前[**甲**\\\n](cite:1)[ ](https://example.test/blank)\n乙', '前**甲**\\\n乙', '前甲\n乙', '甲', 1],
    ['先**[ \\\n\\\n\u3000甲 \\\n\\\n\u00a0](cite:1)**后',
      '先 \\\n\\\n\u3000**甲** \\\n\\\n\u00a0后', '先 \n\n\u3000甲 \n\n\u00a0后', '甲', 4],
    ['先**[\\\n](https://example.test/a)[ 甲 ](cite:1)[\\\n](https://example.test/b)** 后',
      '先\\\n**甲** \\\n后', '先\n甲 \n后', '甲', 2],
    ['前**[确认 ](cite:1)**\n乙', '前**确认**\n乙', '前确认\n乙', '确认', 0],
    ['前**[确认 \t](cite:1)**\n乙', '前**确认**\n乙', '前确认\n乙', '确认', 0],
    ['前**[确认\u3000 ](cite:1)**\n乙', '前**确认**\u3000\n乙', '前确认\u3000\n乙', '确认', 0],
    ['前**[确认\u00a0\t](cite:1)**\n乙', '前**确认**\u00a0\n乙', '前确认\u00a0\n乙', '确认', 0],
    ['前[确认 ](cite:1)\n乙', '前确认\n乙', '前确认\n乙', null, 0],
    ['前[确认\u3000\u00a0 \t](cite:1)\n乙', '前确认\u3000\u00a0\n乙', '前确认\u3000\u00a0\n乙', null, 0],
    ['前[确认 ](cite:1)[ ](https://example.test/blank)\n乙', '前确认\n乙', '前确认\n乙', null, 0],
    ['前[确认 ](cite:1)**[\n乙](cite:2)**', '前确认\n**乙**', '前确认\n乙', '乙', 0],
    ['前[确认 ](cite:1)', '前确认', '前确认', null, 0],
    ['[ 确认](cite:1)后', '确认后', '确认后', null, 0],
    ['前[确认](cite:1)  \n[ 乙](cite:2)', '前确认\\\n乙', '前确认\n乙', null, 1],
    ['前[确认\u3000 ](cite:1)', '前确认\u3000', '前确认\u3000', null, 0],
    ['前[确认\u00a0\t](cite:1)', '前确认\u00a0', '前确认\u00a0', null, 0],
    ['[\\\n确认](cite:1)后', '\\\n确认后', '\n确认后', null, 1],
    ['前[确认](cite:1)\n[ 乙](cite:2)', '前确认\n乙', '前确认\n乙', null, 0],
    ['前**[确认](cite:1)**\n[ 乙](cite:2)', '前**确认**\n乙', '前确认\n乙', '确认', 0],
    ['前[确认](cite:1)\n**[ 乙](cite:2)**', '前确认\n**乙**', '前确认\n乙', '乙', 0],
    ['前**[确认](cite:1)**\n**[ 乙](cite:2)**', '前**确认**\n**乙**', '前确认\n乙', ['确认', '乙'], 0],
    ['前**[确认\n](cite:1)**[ 乙](cite:2)', '前**确认**\n乙', '前确认\n乙', '确认', 0],
    ['[\n确认](cite:1)', '确认', '确认', null, 0],
    ['[ \n确认](cite:1)', '确认', '确认', null, 0],
    ['前[确认\n](cite:1)[\n乙](cite:2)', '前确认\n乙', '前确认\n乙', null, 0],
    ['前**[确认\n](cite:1)** **[\n乙](cite:2)**', '前**确认**\n**乙**', '前确认\n乙', ['确认', '乙'], 0],
    ['前[确认](cite:1)\n[\u3000乙](cite:2)', '前确认\n\u3000乙', '前确认\n\u3000乙', null, 0],
    ['前[确认](cite:1)  \n[ \u3000乙](cite:2)', '前确认\\\n\u3000乙', '前确认\n\u3000乙', null, 1],
    ['前[确认\n](cite:1)[ \t\u00a0乙](cite:2)', '前确认\n\u00a0乙', '前确认\n\u00a0乙', null, 0],
  ] as const)('拆链后保留段落和换行类型 %s', (source, portable, visible, bold, breaks) => {
    const model = parseModelInsightMarkdown(report + '\n\n' + source)
    const output = formatExportInsightMarkdown({ ...model, ...labels })
    expect(output.split('\n\n').at(-1)).toBe(portable + '\n')
    expect(standardMarkdown.parse(output).children).toHaveLength(baseBlockCount + 1)
    const boldSpans = typeof bold === 'string' ? [bold] : bold ?? []
    const block = expectExport(output, visible, boldSpans.map(value => ['strong', value]))
    expect(block.type).toBe('paragraph')
    let hardBreaks = 0
    visit(block, 'break', () => { hardBreaks++ })
    expect(hardBreaks).toBe(breaks)
  })

  test('硬换行穿过两层格式后仍在代码两侧，代码值保留首尾空格', () => {
    const model = parseModelInsightMarkdown(report + '\n\n先***[\\\n`  甲  `\\\n](cite:1)***后')
    const output = formatExportInsightMarkdown({ ...model, ...labels })
    expect(output.trimEnd().split('\n\n').at(-1)).toBe('先\\\n***`  甲  `***\\\n后')
    const block = expectExport(output, '先\n 甲 \n后', [['emphasis', ' 甲 '], ['strong', ' 甲 ']], [' 甲 '])
    expect(block).toMatchObject({ type: 'paragraph', children: [
      { type: 'text' }, { type: 'break' }, { type: 'emphasis' }, { type: 'break' }, { type: 'text' },
    ] })
  })

  test.each([
    ['A***重点***B', 'A重点B', 'A ***重点*** B', 'A 重点 B', [['emphasis', '重点'], ['strong', '重点']]],
    ['F***情感***倾向', 'F情感倾向', 'F ***情感***倾向', 'F 情感倾向', [['emphasis', '情感'], ['strong', '情感']]],
    ['é***重点***9', 'é重点9', 'é ***重点*** 9', 'é 重点 9', [['emphasis', '重点'], ['strong', '重点']]],
    ['A***甲**乙*B', 'A甲乙B', 'A ***甲**乙*B', 'A 甲乙B', [['emphasis', '甲乙'], ['strong', '甲']]],
    ['A*甲**乙***B', 'A甲乙B', 'A*甲**乙*** B', 'A甲乙 B', [['emphasis', '甲乙'], ['strong', '乙']]],
    ['Ａ***重点***한', 'Ａ重点한', 'Ａ***重点***한', 'Ａ重点한', [['emphasis', '重点'], ['strong', '重点']]],
    ['𠀀***重点***ﾀ', '𠀀重点ﾀ', '𠀀***重点***ﾀ', '𠀀重点ﾀ', [['emphasis', '重点'], ['strong', '重点']]],
    ['かなー***重点***ㄅ', 'かなー重点ㄅ', 'かなー***重点***ㄅ', 'かなー重点ㄅ', [['emphasis', '重点'], ['strong', '重点']]],
    ['👍***重点***👍', '👍重点👍', '👍***重点***👍', '👍重点👍', [['emphasis', '重点'], ['strong', '重点']]],
    ['㉈***重点***㉏', '㉈重点㉏', '㉈ ***重点*** ㉏', '㉈ 重点 ㉏', [['emphasis', '重点'], ['strong', '重点']]],
    ['𝍠***重点***𝍠', '𝍠重点𝍠', '𝍠***重点***𝍠', '𝍠重点𝍠', [['emphasis', '重点'], ['strong', '重点']]],
    ['F**~~周五~~**时', 'F周五时', 'F **~~周五~~**时', 'F 周五时', [['strong', '周五'], ['delete', '周五']]],
    ['A*~~重点~~*B', 'A重点B', 'A *~~重点~~* B', 'A 重点 B', [['emphasis', '重点'], ['delete', '重点']]],
  ] as const)('粗斜体边界保留存档语义，导出不用字符实体 %s', (source, storedText, portable, visible, spans) => {
    const model = parseModelInsightMarkdown(report + '\n\n' + source)
    expect(extractInsightVisibleDocument(model).relationship.at(-1)?.text).toBe(storedText)
    expect(formattedSpans(parseStoredInsightMarkdown(model.markdown).children.at(-1)!)).toEqual(spans)
    const output = formatExportInsightMarkdown({ ...model, ...labels })
    expectExport(output, visible, spans)
    expect(output.trimEnd().split('\n\n').at(-1)).toBe(portable)
  })

  test('代码、转义星号与表格中的场景引用各自保留原意', () => {
    const literal = '**「原文」**后面'
    const source = ['```text', literal, '```', '', '`' + literal + '`', '',
      String.raw`转义\*\*「原文」\*\*后面`, '', '| 观察 |', '| --- |', '| 中文**[「场景」](cite:1)**中文 |'].join('\n')
    const model = parseModelInsightMarkdown(report + '\n\n' + source)
    const stored = parseStoredInsightMarkdown(model.markdown)
    const exported = standardMarkdown.parse(formatExportInsightMarkdown({ ...model, ...labels }))
    for (const root of [stored, exported]) {
      expect(root.children.slice(-4)).toMatchObject([
        { type: 'code', value: literal },
        { type: 'paragraph', children: [{ type: 'inlineCode', value: literal }] },
        { type: 'paragraph', children: [{ type: 'text', value: '转义' + literal }] },
        { type: 'table' },
      ])
      expect(formattedSpans(root.children.at(-1)!)).toEqual([['strong', '「场景」']])
    }
    expect(model.citations).toEqual([{ id: 'c1', messageIds: ['1'] }])
    expect(stored.children.at(-1)).toMatchObject({ children: [expect.anything(), { children: [{ children: [
      { type: 'text', value: '中文' }, { type: 'strong', children: [{ type: 'link', url: 'whomi-cite:c1' }] },
      { type: 'text', value: '中文' },
    ] }] }] })
    expect(parseStoredInsightMarkdown(String.raw`历史\*\*原文。\*\*后面`).children).toMatchObject([
      { type: 'paragraph', children: [{ type: 'text', value: '历史**原文。**后面' }] },
    ])
  })
})

describe('四维文案与章节', () => {
  test.each(['人格倾向', 'MBTI 人格倾向'])('提取与导出保留开篇、%s 和有解释的维度标题', personality => {
    const overview = '你在[约大家碰面](cite:101)时最主动。'
    const ei = '社交倾向：略偏外向，但会按关系分配表达'
    const raw = report.replace('EI: I / mild', 'EI: E / clear')
      .replace('## 关于你', '## 关于你\n\n' + overview + '\n\n### ' + personality)
      .replace('EI · 社交倾向', ei)
      .replace('SN · 感知方式', '**SN** · 感知方式：会先**想象**行程')
      .replace('TF · 处事风格', '处事风格')
      .replace('JP · 统筹习惯', 'JP · 留出调整的余地')
    const result = parseModelInsightMarkdown(raw)
    expect(result.introductionCitationIds).toEqual(['c1'])
    expect(result.dimensions.EI).toMatchObject({ direction: 'E', confidence: 'clear', citationIds: [] })
    expect(result.markdown).toContain('## 关于你\n\n你在[约大家碰面](whomi-cite:c1)时最主动。\n\n### ' + personality)
    const visible = extractInsightVisibleDocument(result)
    expect(visible.introduction?.map(block => block.text)).toEqual(['你在约大家碰面时最主动。'])
    expect(visible.dimensions.EI).toMatchObject({ heading: ei, label: 'E · 明显倾向' })
    expect(visible.dimensions.SN.heading).toBe('感知方式：会先想象行程')
    expect(visible.dimensions.TF.heading).toBe('处事风格 · 线索不足')
    expect(visible.dimensions.JP.heading).toBe('留出调整的余地')
    const output = formatExportInsightMarkdown({ ...result, ...labels })
    expect(output).toContain('EN?P')
    expect(output).toContain('## 关于你\n\n你在约大家碰面时最主动。\n\n### ' + personality + '\n\n#### ' + ei)
    expect(output).toContain('### 感知方式：会先**想象**行程')
    expect(output).toContain('#### 留出调整的余地')
  })

  test.each(['EI · 社交倾向', 'EI', '社交倾向'])('占位标题 %s 沿用结构化判断', placeholder => {
    const result = parseModelInsightMarkdown(report.replace('EI: I / mild', 'EI: E / clear').replace('EI · 社交倾向', placeholder))
    expect(extractInsightVisibleDocument(result).dimensions.EI.heading).toBe('社交倾向 · E · 明显倾向')
    expect(formatExportInsightMarkdown({ ...result, ...labels })).toContain('#### 社交倾向 · E · 明显倾向')
  })

  test.each([
    'JP · 社交倾向：会主动邀请朋友', '**JP** · **社交倾向**：会主动邀请朋友',
    'JP / 社交倾向', 'JP｜社交倾向', 'JP（社交倾向）', '**JP** | **社交倾向**：会主动邀请朋友',
    '统筹习惯 · EI', '**统筹习惯**（**EI**）：先核对人数', 'JP · 统筹习惯 / SN',
    'JP · 统筹习惯 · J · 明显倾向', '统筹习惯 · J · 温和倾向', '统筹习惯（JP）· P · 明显倾向',
    'JP · **P** · **明显倾向**', '统筹习惯 · 线索不足',
    '统筹习惯｜EI', '统筹习惯 | P | 明显倾向', '统筹习惯 · J / P · 线索不足',
    '统筹习惯（JP）｜J｜温和倾向', '统筹习惯 · P · 明显倾向：先听同行人意见',
  ])('新稿拒绝维度冲突，旧报告按结构化判断显示和导出：%s', heading => {
    expectInvalid(report.replace('JP · 统筹习惯', heading), 'dimensionHeadingMismatch')
    const saved = parseModelInsightMarkdown(report)
    saved.markdown = saved.markdown.replace('JP · 统筹习惯', heading)
    const visible = extractInsightVisibleDocument(saved)
    expect(visible.dimensions.JP.heading).toBe('统筹习惯 · P · 温和倾向')
    expect(visible.dimensions.JP.paragraphs[0].text).toBe('临时决定时间。')
    const exported = formatExportInsightMarkdown({ ...saved, ...labels })
    expect(exported).toContain('#### 统筹习惯 · P · 温和倾向')
    expect(exported).not.toContain('会主动邀请朋友')
    expect(saved.markdown).toContain(heading)
  })

  test.each([
    ['JP / 统筹习惯：先听同行人的意见', '统筹习惯：先听同行人的意见'],
    ['JP｜「再等等」也要看同伴的社交倾向', '「再等等」也要看同伴的社交倾向'],
    ['JP（约好时间），地点再议', '（约好时间），地点再议'],
    ['统筹习惯（JP）· P · 温和倾向', '统筹习惯（JP）· P · 温和倾向'],
    ['统筹习惯：Plan B 通常留到最后', '统筹习惯：Plan B 通常留到最后'],
    ['统筹习惯：先询问 EI 两类同伴的意见', '统筹习惯：先询问 EI 两类同伴的意见'],
    ['统筹习惯：线索不足时先问同行人', '统筹习惯：线索不足时先问同行人'],
    ['统筹习惯：「线索不足，就先列两种方案」', '统筹习惯：「线索不足，就先列两种方案」'],
    ['统筹习惯｜P｜温和倾向', '统筹习惯｜P｜温和倾向'],
  ])('维度代号后的自拟标题保留标点和文中的维度名：%s', (heading, title) => {
    const saved = parseModelInsightMarkdown(report.replace('JP · 统筹习惯', heading))
    expect(extractInsightVisibleDocument(saved).dimensions.JP.heading).toBe(title)
    expect(formatExportInsightMarkdown({ ...saved, ...labels })).toContain('#### ' + title)
  })

  test('第 19 版相处章节中的中文维度子标题仍可阅读和导出', () => {
    const saved = parseModelInsightMarkdown(report)
    saved.markdown += '\n\n#### 社交倾向：先约定下次见面\n\n每次离开前，你们会先约好时间。'
    const visible = extractInsightVisibleDocument(saved)
    expect(visible.relationship.at(-2)).toMatchObject({ heading: true, text: '社交倾向：先约定下次见面' })
    expect(formatExportInsightMarkdown({ ...saved, ...labels })).toContain('#### 社交倾向：先约定下次见面')
    expectInvalid(metadata + '\n\n' + saved.markdown, 'duplicateHeading')
  })

  test('读者标题与顶栏各只出现一次倾向强度', () => {
    expect(formatInsightDimensionHeading('EI', 'I', 'mild')).toBe('社交倾向 · I · 温和倾向')
    expect(formatInsightDimensionHeading('SN', 'N', 'clear')).toBe('感知方式 · N · 明显倾向')
    expect(formatInsightDimensionHeading('TF', 'F', 'clear')).toBe('处事风格 · F · 明显倾向')
    expect(formatInsightDimensionHeading('JP', null, 'insufficient')).toBe('统筹习惯 · 线索不足')
    expect(formatInsightDirectionLabel('EI', 'E', 'clear')).toBe('E · 明显倾向')
    expect(formatInsightDirectionLabel('SN', 'S', 'mild')).toBe('S · 温和倾向')
    expect(formatInsightDirectionLabel('TF', 'T', 'mild')).toBe('T · 温和倾向')
    expect(formatInsightDirectionLabel('JP', 'J', 'clear')).toBe('J · 明显倾向')
    expect(formatInsightDirectionLabel('JP', 'P', 'mild')).toBe('P · 温和倾向')
    expect(formatInsightDirectionLabel('JP', null, 'insufficient')).toBe('J / P · 线索不足')
  })

  test('短聊报告按行内顺序编号，各节分别归集，跨节只去重消息编号', () => {
    const largestId = '9223372036854775807'
    const raw = report.replace('散步后再回复。', `倾向于[散步](CiTe:${largestId},101,${largestId})，然后[回复](cite:101,102)。`)
      .replace('临时决定时间。', '[决定时间](cite:103)。')
      .replace('你会留出空闲。', '会[留出空闲](cite:102,104)。')
      .replace('## 关于你', '> 风险提示：还有一项等待确认。\n\n## 关于你')
      .replace('双方轮流确认时间。', '> 双方[轮流确认](cite:103,105)。')
    const result = parseModelInsightMarkdown('  \n```markdown\n' + raw.replaceAll('\n', '\r\n') + '\n```\n ')
    expect(result.riskNotice).toBe('还有一项等待确认。')
    expect(result).not.toHaveProperty('riskNoticeCitationIds')
    expect(result.citations).toEqual([
      { id: 'c1', messageIds: [largestId, '101'] }, { id: 'c2', messageIds: ['101', '102'] },
      { id: 'c3', messageIds: ['103'] }, { id: 'c4', messageIds: ['102', '104'] },
      { id: 'c5', messageIds: ['103', '105'] },
    ])
    expect(result.dimensions.EI).toMatchObject({
      direction: 'I', confidence: 'mild', citationIds: ['c1', 'c2'], messageIds: [largestId, '101', '102'],
    })
    expect(result.dimensions.JP).toMatchObject({ citationIds: ['c3'], messageIds: ['103'] })
    expect(result.dimensions.TF).toMatchObject({ direction: null, confidence: 'insufficient', citationIds: [], messageIds: [] })
    expect(result.aboutYouPersonalCitationIds).toEqual(['c4'])
    expect(result.relationshipCitationIds).toEqual(['c5'])
    expect(result.allCitedMessageIds).toEqual([largestId, '101', '102', '103', '104', '105'])
    expect(result.markdown).not.toContain('EI: I')
    expect(result.markdown).not.toContain(largestId)
    const ast = parseStoredInsightMarkdown(result.markdown)
    const urls: string[] = []
    const axes: string[] = []
    visit(ast, 'link', node => { urls.push(node.url) })
    visit(ast, 'heading', node => {
      const axis = insightDimensionFromHeading(node)
      if (axis) axes.push(axis)
    })
    expect(urls).toEqual(['c1', 'c2', 'c3', 'c4', 'c5'].map(id => 'whomi-cite:' + id))
    expect(urls.map(insightCitationId)).toEqual(result.citations.map(citation => citation.id))
    expect(insightCitationId('https://example.test/whomi-cite:c1')).toBeUndefined()
    expect(insightCitationId('whomi-cite:')).toBeUndefined()
    expect(axes).toEqual(['EI', 'SN', 'TF', 'JP'])
  })

  test('仅有对方发言时允许四维全部线索不足，无须虚构本人依据', () => {
    const header = ['---', ...['TF', 'JP', 'SN', 'EI'].map(axis => axis + ': null / insufficient'), '---'].join('\n')
    const result = parseModelInsightMarkdown(header + '\n' + body.replace('双方轮流确认时间。', '对方[发来可选时间](cite:88)。'))
    for (const dimension of Object.values(result.dimensions)) {
      expect(dimension).toMatchObject({ direction: null, confidence: 'insufficient', citationIds: [], messageIds: [] })
    }
    expect(result.relationshipCitationIds).toEqual(['c1'])
    const output = formatExportInsightMarkdown({ ...result, ...labels })
    expect(output).toContain('在这段关系里的 MBTI 倾向\n\n????\n\n## 关于你')
  })

  test('人格倾向子章只可在关于你的首个维度之前出现一次，标题内禁止引用', () => {
    const heading = '### MBTI 人格倾向'
    const beforeDimensions = (subheading: string) => report.replace('## 关于你', '## 关于你\n\n' + subheading)
    expectInvalid(beforeDimensions(heading + '\n\n' + heading), 'duplicateHeading')
    expectInvalid(report.replace('### SN · 感知方式', heading + '\n\n### SN · 感知方式'))
    expectInvalid(metadata + '\n\n' + heading + '\n\n' + body)
    expectInvalid(beforeDimensions('### [MBTI 人格倾向](cite:66)'), 'headingCitation')
  })

  test.each([
    ['缺键', 'TF: null / insufficient', ''], ['重键', 'TF: null / insufficient', 'EI: I / clear'],
    ['未知键', 'JP: P / mild', 'XY: X / clear'], ['跨维度字母', 'EI: I', 'EI: N'],
    ['缺方向', 'EI: I / mild', 'EI: null / mild'], ['方向与不足不符', 'SN: N / clear', 'SN: N / insufficient'],
    ['未知强度', 'P / mild', 'P / strong'], ['别名', 'I / mild', '*saved / mild'],
    ['锚点', 'I / mild', '&saved I / mild'], ['注释', 'I / mild', 'I / mild # 备注'],
    ['多行值', 'I / mild', '|\n  I / mild'],
  ])('%s 元数据返回可修正的错误', (_name, original, invalid) => {
    expectInvalid(report.replace(original, invalid))
  })

  test.each([
    ['缺头', body], ['缺头部结束行', metadata.slice(0, -3) + '\n' + body],
    ['头后截断', metadata], ['引用中途截断', report + '\n[补充](cite:101,'],
    ['截去末章', report.split('## 你们的相处')[0]], ['缺观察小节', report.replace('### 个人观察', '### 其他')],
    ['缺维度', report.replace('#### JP · 统筹习惯', '#### 其他线索')],
    ['维度无内容', report.replace('临时决定时间。', '')], ['观察无内容', report.replace('你会留出空闲。', '')],
    ['末章无内容', report.replace('双方轮流确认时间。', '')],
    ['重复维度', report.replace('### 个人观察', '#### EI · 社交倾向\n\n另一面。\n\n### 个人观察')],
    ['重复一级标题', metadata + '\n\n# 会话洞察\n\n' + body],
    ['重复二级标题', report + '\n\n## 你们的相处\n\n再次确认。'],
    ['章节倒序', [metadata, '## 你们的相处', '确认时间。', body.split('## 你们的相处')[0]].join('\n\n')],
    ['独立类型汇总', report.replace('散步后再回复。', '散步后再回复。\n\nMBTI：INTP')],
    ['类型和四维同列的汇总行', report + '\n\nINTP　I · 温和倾向　N · 明显倾向　T · 温和倾向　P · 温和倾向'],
    ['围栏缺尾', '```markdown\n' + report], ['围栏错误语言', '```json\n' + report + '\n```'],
    ['多出单独的结束围栏', report + '\n\n```'],
    ['围栏尾行有多余文字', '```markdown\n' + report + '\n```多余'],
    ['外层围栏已提前关闭', '```markdown\n' + report + '\n```\n多余说明\n```'],
  ])('%s 时拒收报告', (_name, raw) => {
    expectInvalid(raw)
  })

  test('分析段落中提及四字母类型时保留原文', () => {
    const result = parseModelInsightMarkdown(report + '\n\n你们把 INTP 作为一个待讨论的假设。')
    expect(result.markdown).toContain('你们把 INTP 作为一个待讨论的假设。')
  })
})

describe('行内场景引用与文档界限', () => {
  test('嵌套在列表和表格单元格内的引用按阅读顺序归集', () => {
    const raw = report.replace('临时决定时间。', '- 临时[商量出发](cite:81)。\n\n| 备选 |\n| --- |\n| ~~晚些~~[提前](cite:82) |')
    const result = parseModelInsightMarkdown(raw)
    expect(result.dimensions.JP).toMatchObject({ citationIds: ['c1', 'c2'], messageIds: ['81', '82'] })
    const types = nodeTypes(parseStoredInsightMarkdown(result.markdown))
    expect(types).toEqual(expect.arrayContaining(['list', 'table', 'tableCell', 'delete']))
  })

  test.each([
    ['全角括号', '[改期]（cite:101）'], ['全角逗号', '[改期](cite:101，102)'],
    ['未闭合', '[改期](cite:101,102'], ['断裂', '[改期]\n(cite:101)'],
    ['残留宿主标记', '[改期](whomi-cite:c1)'], ['行内代码', '`cite:101`'],
    ['跨行内格式的残留标记', 'who**mi-ci**te:c1'],
    ['普通链接地址', '[说明](https://example.test/cite:101)'], ['链接文字', '[whomi-cite:c1](https://example.test)'],
    ['链接标题', '[说明](https://example.test "cite:101")'], ['图片地址', '![示意](cite:101)'],
    ['图片说明', '![cite:101](https://example.test/x.png)'], ['定义节点', '[说明]: cite:101'],
    ['无文字', '[](cite:101)'], ['空编号', '[改期](cite:)'], ['空编号项', '[改期](cite:101,,102)'],
    ['零', '[改期](cite:0)'], ['前导零', '[改期](cite:001)'], ['负数', '[改期](cite:-1)'],
    ['小数', '[改期](cite:1.1)'], ['指数', '[改期](cite:1e2)'], ['超出编号上界', '[改期](cite:9223372036854775808)'],
  ])('拦截%s', (_name, malformed) => {
    expectInvalid(report + '\n\n' + malformed)
  })

  test('单处接受 50 条消息，超过时即使编号重复也拒收', () => {
    const ids = Array.from({ length: 50 }, (_, i) => String(i + 1))
    const citation = (items: string[]) => report + '\n\n[确认时间](cite:' + items.join(',') + ')'
    expect(parseModelInsightMarkdown(citation(ids)).allCitedMessageIds).toEqual(ids)
    expectInvalid(citation([...ids, '1']))
  })

  test('长聊的 200 处场景引用保持独立且按段落归集，第 201 处拒收', () => {
    const observed = '[先确认时间](cite:101)。'
    const raw = report + '\n\n' + Array(200).fill(observed).join('\n\n')
    const result = parseModelInsightMarkdown(raw)
    expect(result.relationshipCitationIds).toHaveLength(200)
    expect(result.relationshipCitationIds.at(-1)).toBe('c200')
    expect(result.allCitedMessageIds).toEqual(['101'])
    expectInvalid(raw + '\n\n' + observed)
  })

  test('全篇接受 2000 个不同编号，跨处重复不占额度', () => {
    const groups = Array.from({ length: 40 }, (_, group) => {
      const ids = Array.from({ length: 50 }, (_, i) => group * 50 + i + 1)
      return '[核对时间](cite:' + ids.join(',') + ')'
    })
    const raw = [report, ...groups, '[另外确认](cite:1,2000)'].join('\n\n')
    const result = parseModelInsightMarkdown(raw)
    expect(result.allCitedMessageIds).toHaveLength(2000)
    expect(result.allCitedMessageIds.at(-1)).toBe('2000')
    expectInvalid(raw + '与[最后补充](cite:2001)')
  })

  test('原稿上限包含外层空白，不能先裁剪再计数', () => {
    const raw = report.padEnd(200_000, ' ')
    expect(parseModelInsightMarkdown(raw).markdown).toContain('双方轮流确认时间。')
    expectInvalid(raw + ' ')
  })

  test('接受恰好 10000 个语法树节点，多一个节点即拒收', () => {
    // 用单节点分隔线对齐偶数预算，以完整段落填满上限。
    const prefix = body + '\n\n---'
    const remaining = 10_000 - nodeTypes(parseStoredInsightMarkdown(prefix)).length
    expect(remaining % 2).toBe(0)
    const raw = metadata + '\n\n' + prefix + '\n\n追加段。'.repeat(remaining / 2)
    expect(parseModelInsightMarkdown(raw).markdown).toContain('追加段。')
    expectInvalid(raw + '\n\n---')
  })
})

describe('风险提示与阅读安全', () => {
  test.each([
    '> 风险提示：请核对时间。', '> 风险提示: 请核对时间。', '> **风险提示**：请核对时间。',
    '> [!IMPORTANT]\n> 风险提示：请核对时间。',
  ])('提取文首引用块 %s', lead => {
    const result = parseModelInsightMarkdown(metadata + '\n\n' + lead + '\n\n' + body + '\n\n> 风险提示：这是后文引语。')
    expect(result.riskNotice).toBe('请核对时间。')
    expect(result.markdown).not.toContain('请核对时间')
    expect(result.markdown).toContain('这是后文引语')
  })

  test('正文中的首个引用块即使使用加粗标签也保持原位', () => {
    const result = parseModelInsightMarkdown(report + '\n\n> **风险提示**：后文引用。')
    expect(result.riskNotice).toBeUndefined()
    expect(result.markdown).toContain('后文引用')
  })

  test('普通引语与首个维度前的导语保留在外发文本中，第二个引用块也保持原位', () => {
    const raw = [metadata, '> 从一次改期说起。', '> **风险提示**：这是随后引用的备注。',
      body.replace('## 关于你', '## 关于你\n\n先[确认范围](cite:81)。')].join('\n\n')
    const result = parseModelInsightMarkdown(raw)
    expect(result.riskNotice).toBeUndefined()
    expect(result.introductionCitationIds).toEqual(['c1'])
    expect(result.citations).toEqual([{ id: 'c1', messageIds: ['81'] }])
    expect(result.markdown).toContain('**风险提示**：这是随后引用的备注。')
    const visible = extractInsightVisibleDocument(result)
    expect(visible.introduction?.map(p => p.text)).toEqual([
      '从一次改期说起。', '风险提示：这是随后引用的备注。', '先确认范围。',
    ])
    expect(visible.riskNotice).toBeUndefined()
  })

  test('剔除风险块前校验引用标记与可见文本长度', () => {
    const withNotice = (notice: string) => [metadata, '> 风险提示：' + notice, body].join('\n\n')
    expect(parseModelInsightMarkdown(withNotice('字'.repeat(1000))).riskNotice).toHaveLength(1000)
    expectInvalid(withNotice('字'.repeat(1001)))
    expectInvalid(withNotice('[联系]（cite:101）'))
  })

  test.each([
    '> 风险提示：[联系](cite:66)后再安排。',
    '> [!IMPORTANT]\n> **风险提示**：先核实。\n>\n> 再[联系](CITE:66)。',
  ])('拒收顶置风险提示任意段落中的场景引用 %s', lead => {
    expectInvalid([metadata, lead, body].join('\n\n'), 'riskNoticeCitation')
  })

  test.each(['<script>unsafe()</script>', '<iframe src="x"></iframe>', '<svg></svg>', '<img src="x">'])(
    '模型拒绝原始 HTML %s，存档阅读剔除对应节点', html => {
      expectInvalid(report + '\n\n' + html)
      expect(nodeTypes(parseStoredInsightMarkdown(body + '\n\n' + html))).not.toContain('html')
    },
  )

  test('普通小于号和聊天表情保留在可见文本中', () => {
    const result = parseModelInsightMarkdown(report + '\n\nA < B，送你 <3。')
    expect(extractInsightVisibleDocument(result).relationship.at(-1)?.text).toBe('A < B，送你 <3。')
  })

  test('完整代码块里的示例按可见文本保留', () => {
    const result = parseModelInsightMarkdown(report + '\n\n```text\n<3\n```')
    expect(extractInsightVisibleDocument(result).relationship.at(-1)?.text).toBe('<3')
  })

  test('存档阅读保留图片说明与链接名称，移除可加载图片和危险目的地', () => {
    const source = [
      '![手绘日历](https://example.test/a.png) 与 ![手写便签][图]。',
      '[说明](javascript:example) 或 [其他材料][资料]。',
      '[图]: https://example.test/b.png', '[资料]: data:text/plain,example',
    ].join('\n\n')
    const ast = parseStoredInsightMarkdown(source)
    const types = nodeTypes(ast)
    expect(types).not.toContain('image')
    expect(types).not.toContain('imageReference')
    const fragments: string[] = []
    visit(ast, node => {
      if (node.type === 'text') fragments.push(node.value)
      if ('url' in node) expect(node.url).not.toMatch(/^(?:javascript:|data:)/i)
    })
    expect(fragments.join('')).toBe('手绘日历 与 手写便签。说明 或 其他材料。')
  })
})

describe('独立导出与对话文本', () => {
  test('保留阅读标题、风险提示、四维汇总和场景格式，清除文件中的链接和图片地址', () => {
    const result = parseModelInsightMarkdown(metadata + '\n\n> **风险提示**：先核对。\n\n' + body
      .replace('## 关于你', '## 关于你\n\n### MBTI 人格倾向')
      .replace('### SN · 感知方式', '#### SN · 感知方式')
      .replace('散步后再回复。', '[**先核对时间**](cite:101)，再看[**日程**](https://example.test/a)。')
      .replace('双方轮流确认时间。', '参考![手写日历](https://example.test/image.png)和[纸条][外链]。\n\n[外链]: https://example.test/b'))
    expect(extractInsightVisibleDocument(result).introduction ?? []).toEqual([])
    const output = formatExportInsightMarkdown({ ...result, ...labels, markdown: result.markdown + '\n\n<img src="https://example.test/bad">' })
    const exported = unified().use(remarkParse).use(remarkGfm).parse(output)
    expect(exported.children[0]).toMatchObject({ type: 'heading', depth: 1, children: [{ type: 'text', value: labels.title }] })
    const ordered = [
      '对话范围：十月聊天', '生成时间：示例日期', '报告编号：42', '> **风险提示**：先核对。',
      '在这段关系里的 MBTI 倾向', 'IN?P', 'I · 温和倾向　　N · 明显倾向　　P · 温和倾向', '## 关于你', '### MBTI 人格倾向',
      '#### 社交倾向 · I · 温和倾向', '#### 感知方式 · N · 明显倾向', '#### 处事风格 · 线索不足',
      '#### 统筹习惯 · P · 温和倾向', '### 个人观察', '## 你们的相处',
    ]
    let previous = -1
    for (const fragment of ordered) {
      const index = output.indexOf(fragment)
      expect(index, fragment).toBeGreaterThan(previous)
      previous = index
    }
    expect(output.match(/风险提示/g)).toHaveLength(1)
    expect(output).toContain('**先核对时间**，再看**日程**。')
    expect(output).toContain('参考手写日历和纸条。')
    expect(output).not.toMatch(/cite:|example\.test|<img|、|EI: I|#### EI/i)
    expect(nodeTypes(exported)).not.toEqual(expect.arrayContaining(['link']))
    expect(nodeTypes(exported)).not.toEqual(expect.arrayContaining(['image']))
  })

  test('正文与风险提示保留英文词尾的 cite，导出标题保留用户输入的冒号', () => {
    const text = 'recite: 复述，excite: 鼓舞。'
    const raw = [metadata, '> 风险提示：' + text, body.replace('散步后再回复。', text)].join('\n\n')
    const result = parseModelInsightMarkdown(raw)
    const visible = extractInsightVisibleDocument(result)
    expect(visible.riskNotice).toBe(text)
    expect(visible.dimensions.EI.paragraphs[0].text).toBe(text)
    const title = 'recite: 和 cite: 的区别'
    const output = formatExportInsightMarkdown({ ...result, ...labels, title })
    expect(output.split('\n')[0]).toBe('# ' + title)
    expect(output).toContain(text)
  })

  test('加粗边界不会将英文单词的后半段误判为引用标记', () => {
    const result = parseModelInsightMarkdown(report.replace('散步后再回复。', '**re**cite: 复述。'))
    expect(extractInsightVisibleDocument(result).dimensions.EI.paragraphs[0].text).toBe('recite: 复述。')
    expect(result.citations).toEqual([])
  })

  test('同一引用中的斜体、加粗和标点导出后仍属于原段落', () => {
    const result = parseModelInsightMarkdown(report.replace('散步后再回复。', '你会[先 *散步*，再 **回复**。](cite:101)'))
    const output = formatExportInsightMarkdown({ ...result, ...labels })
    expect(output).toContain('你会先 *散步*，再 **回复**。')
    expect(output).not.toContain('cite:')
  })

  test('损坏的存档风险提示不能将内部引用地址带入外发文本或导出文件', () => {
    const result = { ...parseModelInsightMarkdown(report), riskNotice: '核对 whomi-cite:c1' }
    expect(() => extractInsightVisibleDocument(result)).toThrow(InsightMarkdownParseError)
    expect(() => formatExportInsightMarkdown({ ...result, ...labels })).toThrow(InsightMarkdownParseError)
  })

  test('跨粗体与引用的可见片段能无缝拼回整段，外发结构不携带地址', () => {
    const raw = [metadata, '> 风险提示：确认后再分享。', body
      .replace('散步后再回复。', '密**码**[是示例](cite:101)。')
      .replace('你会留出空闲。', '先[查日程](https://example.test/x)，再回复。\n\n第二次同样。')
      .replace('双方轮流确认时间。', '> 对方发来![日历](https://example.test/img)。')].join('\n\n')
    const result = extractInsightVisibleDocument(parseModelInsightMarkdown(raw))
    expect(result.riskNotice).toBe('确认后再分享。')
    expect(result.dimensions.EI).toMatchObject({ heading: '社交倾向 · I · 温和倾向', label: 'I · 温和倾向' })
    const [paragraph] = result.dimensions.EI.paragraphs
    expect(paragraph.segments).toEqual(['密', '码', '是示例', '。'])
    expect(paragraph.segments.join('')).toBe(paragraph.text)
    expect(paragraph.text.replace('密码', '已隐去')).toBe('已隐去是示例。')
    expect(result.aboutYouPersonal.map(p => p.text)).toEqual(['先查日程，再回复。', '第二次同样。'])
    expect(result.relationship.map(p => p.text)).toEqual(['对方发来日历。'])
    expect(JSON.stringify(result)).not.toMatch(/cite:|example\.test/)
  })

  test('存档导出和对话画像均省略阅读页隐藏的脚注和表格多余列', () => {
    const extra = '\n\n时间已确认[^a]。\n\n[^a]: 脚注内的文字\n\n| 时间 |\n| --- |\n| 周五 | 未显示的列 |'
    const result = { ...parseModelInsightMarkdown(report), markdown: body + extra }
    for (const content of [formatExportInsightMarkdown({ ...result, ...labels }),
      JSON.stringify(extractInsightVisibleDocument(result))]) {
      expect(content).toContain('周五')
      expect(content).not.toMatch(/脚注内的文字|未显示的列/)
    }
    expect(() => parseStoredInsightMarkdown(body + extra.replace('脚注内的文字', '[隐藏的引用](whomi-cite:c1)')))
      .toThrow(expect.objectContaining({ rule: 'citationSyntax' }))
  })
})
