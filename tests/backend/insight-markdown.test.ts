import { expect, it } from 'vitest'
import {
  extractInsightVisibleDocument, formatExportInsightMarkdown, InsightMarkdownParseError,
  parseModelInsightMarkdown, parseStoredInsightMarkdown,
} from '../../src/shared/insight-markdown'
import { modelInsightMarkdown } from './insight-report-fixture'

const exportDetails = { title: '周五安排', rangeLabel: '全部记录', completedAtLabel: '示例日期', reportNumber: '1' }

it.each([
  '[第 **１** 条引用消息](cite:101)', '[第十六条消息](cite:101)',
  '[引用消息 #三](cite:101)', '[来源消息１２](cite:101)',
  '[不同线索](cite:101)', '[不同的线索](cite:101)',
  '不同的线索见[第 1 条引用消息](cite:101)', '不同的线索见[周二晚上约时间](cite:101)',
  '这项观察可以对照 ： [核对周五安排](cite:101)',
  '**不同的线索见**[核对周五安排](cite:101)',
  '不同的线索见**[核对周五安排](cite:101)**',
  '*这项观察可以对照*：[核对周五安排](cite:101)',
  '不同的~~线索~~见[核对周五安排](cite:101)',
  '不同的线索见\n[核对周五安排](cite:101)',
])('模型引用写出具体场景，拒绝 %s', relationship => {
  expect(() => parseModelInsightMarkdown(modelInsightMarkdown({ relationship }))).toThrow(InsightMarkdownParseError)
  expect(() => parseStoredInsightMarkdown(relationship.replace('cite:101', 'whomi-cite:c1'))).not.toThrow()
})

it.each([
  '这项观察可以对照双方后来各自确认日期的经过。',
  '不同场景下给出的线索包括[周二晚上约时间](cite:101)。',
  '[从不同的线索确定时间](cite:101)，[第十条消息提到改期](cite:101)。',
  '不同的线索见下文：[核对周五安排](cite:101)。',
  '这项观察可以对照\n\n[核对周五安排](cite:101)。',
  '**不同的线索见**  \n[核对周五安排](cite:101)。',
  '不同的线索见\\*\\*[核对周五安排](cite:101)\\*\\*。',
  '| 说明 | 日期 |\n| --- | --- |\n| **不同的线索见** | [核对周五安排](cite:101) |',
  '这项观察可以对照[两次安排](https://example.test)。',
])('保留自然表述和非相邻的引用 %s', relationship => {
  expect(() => parseModelInsightMarkdown(modelInsightMarkdown({ relationship }))).not.toThrow()
})

it('只按固定顺序接受结构标题，允许省略人格倾向和增加小节内的子标题', () => {
  const raw = modelInsightMarkdown({ personal: '#### 周五改期\n\n讨论了出发时间。' })
  const sections = raw.replace('### MBTI 人格倾向\n\n', '')
  expect(parseModelInsightMarkdown(sections).markdown).toContain('#### 周五改期')
  for (const reordered of [
    raw.replace('#### SN', '#### 临时').replace('#### TF', '#### SN').replace('#### 临时', '#### TF'),
    raw.replace('#### EI · 精力来源', '### 个人观察').replace('### 个人观察\n\n#### 周五', '#### EI · 精力来源\n\n#### 周五'),
  ]) expect(() => parseModelInsightMarkdown(reordered)).toThrow(expect.objectContaining({ rule: 'headingOrder' }))
})

it('只替换结构维度标题，导出保留引用块标题中的场景文字', () => {
  const report = parseModelInsightMarkdown(modelInsightMarkdown({ relationship: '> #### EI [核对周五安排](cite:2)\n>\n> 双方商量日期。' }))
  expect(report.relationshipCitationIds).toEqual(['c1'])
  const output = formatExportInsightMarkdown({ ...report, ...exportDetails })
  expect(output).toContain('#### 精力来源 · 线索不足')
  expect(output).toContain('> #### EI 核对周五安排')
  expect(output).not.toContain('cite:')
})

it.each([
  ['footnoteDefinition', '周五出发。\n\n[^a]: 核对周五安排'],
  ['footnoteReference', '周五出发[^a]。\n\n[^a]: 核对周五安排'],
])('拒收模型报告中的脚注节点 %s', (observed, relationship) => {
  expect(() => parseModelInsightMarkdown(modelInsightMarkdown({ relationship }))).toThrow(
    expect.objectContaining({ rule: 'unsupportedMarkdown', observed }))
})

it('模型表格拒收超出表头的内容及隐藏引用，保留空单元格、短行、行末分隔符和转义分隔符', () => {
  const table = '| 日期 | 安排 |\n| --- | --- |\n'
  const parseTable = (rows: string) => parseModelInsightMarkdown(modelInsightMarkdown({ relationship: table + rows }))
  expect(() => parseTable('| 周五 | 散步 | 补充 |')).toThrow(expect.objectContaining({ rule: 'unsupportedMarkdown' }))
  expect(() => parseTable('| 周五 | 散步 | [补充](cite:3) |')).toThrow(expect.objectContaining({ rule: 'citationSyntax' }))
  const accepted = parseTable('| 周二 | 散步 |  |\n| 周三 |\n| 周四 | 聊天 |\n| 周五 | 公园\\|散步 |')
  expect(extractInsightVisibleDocument(accepted).relationship.map(p => p.text)).toEqual(
    ['日期', '安排', '周二', '散步', '周三', '周四', '聊天', '周五', '公园|散步'])
})

it('导出普通链接的标签保留加粗、斜体、行内代码和硬换行', () => {
  const report = parseModelInsightMarkdown(modelInsightMarkdown({ relationship:
    '一起[**看日历**、*确认时间*、`核对地点`  \n再出发](https://example.test)。' }))
  const output = formatExportInsightMarkdown({ ...report, ...exportDetails })
  expect(output).not.toContain('example.test')
  expect(parseStoredInsightMarkdown(output).children.at(-1)).toMatchObject({
    type: 'paragraph', children: [
      { type: 'text', value: '一起' }, { type: 'strong' }, { type: 'text', value: '、' },
      { type: 'emphasis' }, { type: 'text', value: '、' }, { type: 'inlineCode', value: '核对地点' },
      { type: 'break' }, { type: 'text', value: '再出发。' },
    ],
  })
})
