import { fireEvent, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { expect, it, vi } from 'vitest'
import type { InsightCitation } from '../../shared/conversation-insights'
import * as insightMarkdown from '../../shared/insight-markdown'
import { InsightMarkdownView } from './insight-markdown-view'

const dimensions: insightMarkdown.InsightDocumentOptions['dimensions'] = {
  EI: { direction: 'I', confidence: 'mild' },
  SN: { direction: 'N', confidence: 'clear' },
  TF: { direction: null, confidence: 'insufficient' },
  JP: { direction: 'P', confidence: 'mild' },
}
const unknown = { direction: null, confidence: 'insufficient' } as const
const citation: InsightCitation = { id: 'c1', conversationId: '1', sources: [{ messageId: '10', revision: 'r10' }] }
function reportBody(relationship: string) {
  return [
    '## 关于你', '### MBTI 人格倾向', '### EI · 社交倾向', '发言有限。', '#### SN', '发言有限。',
    '#### TF', '发言有限。', '#### JP · 统筹习惯', '发言有限。', '### 个人观察', '样本不足。',
    '## 你们的相处', relationship,
  ].join('\n\n')
}
const scenario = '改期前[先***确认时间***](whomi-cite:c1)。'
const scenarioProps = { markdown: reportBody(scenario), dimensions, conversationId: '1', citations: [citation] }

it('按风险提示、人格大字和正文的顺序阅读，分项显示明确与温和的方向', () => {
  render(<InsightMarkdownView dimensions={dimensions} riskNotice="聊天里提到了受伤。" markdown={reportBody('双方商量日期。')} />)
  const article = screen.getByRole('article')
  expect(article).toHaveClass('insight-prose')
  const note = within(article).getByRole('note', { name: '风险提示' })
  expect(note).toBe(article.querySelector('aside.insight-safety-notice'))
  expect(note.querySelector('p')).toHaveTextContent('聊天里提到了受伤。')
  const prediction = article.querySelector('.insight-prediction')!
  expect(prediction.querySelector('abbr')).toHaveAttribute('title', '迈尔斯–布里格斯性格类型指标')
  expect(prediction).toHaveTextContent('在这段关系里的 MBTI 倾向')
  const letters = prediction.querySelector('.insight-prediction-letters')!
  expect(letters.textContent).toBe('IN?P')
  expect(letters).toHaveAttribute('aria-label', expect.stringMatching(/I · 温和倾向.*N · 明显倾向.*T \/ F · 线索不足.*P · 温和倾向/))
  expect([...letters.querySelectorAll('.insight-prediction-mild')].map(item => item.textContent)).toEqual(['I', 'P'])
  expect(letters.querySelector('.insight-prediction-unknown')).toHaveTextContent('?')
  const meanings = prediction.querySelector('.insight-prediction-meaning')!
  const labels = ['I · 温和倾向', 'N · 明显倾向', 'P · 温和倾向']
  expect([...meanings.querySelectorAll('span')].map(item => item.textContent)).toEqual(labels)
  expect(meanings.textContent).toBe(labels.join(' '))
  const body = article.querySelector('.insight-markdown-body')!
  expect(note.compareDocumentPosition(letters)).toBe(Node.DOCUMENT_POSITION_FOLLOWING)
  expect(letters.compareDocumentPosition(body)).toBe(Node.DOCUMENT_POSITION_FOLLOWING)
  expect(body).toContainElement(screen.getByRole('heading', { name: '关于你' }))
})

it('四维线索都不足时逐字显示问号，无风险提示时不占用提示区域', () => {
  const { container } = render(<InsightMarkdownView markdown={reportBody('正文')}
    dimensions={{ EI: unknown, SN: unknown, TF: unknown, JP: unknown }} />)
  expect(container.querySelector('aside')).toBeNull()
  const letters = container.querySelector('.insight-prediction-letters')!
  expect(container.querySelector('.insight-prediction-label')).toHaveTextContent('MBTI 倾向 · 线索不足')
  expect(letters.textContent).toBe('????')
  expect(letters.querySelectorAll('.insight-prediction-unknown')).toHaveLength(4)
  expect(letters.querySelector('.insight-prediction-mild')).toBeNull()
  expect(container.querySelector('.insight-prediction-meaning')).toBeNull()
})

it('用对应维度的方向和强度替换占位标题，保留其标题级别', () => {
  render(<InsightMarkdownView dimensions={{ ...dimensions, JP: unknown }}
    markdown={reportBody('双方商量日期。')} />)
  expect(screen.getByRole('heading', { level: 3, name: '社交倾向 · I · 温和倾向' })).toBeVisible()
  expect(screen.getByRole('heading', { level: 4, name: '统筹习惯 · 线索不足' })).toBeVisible()
})

it('依次展示开篇总览、人格倾向与模型写的维度标题', () => {
  const ei = '社交倾向：略偏外向，但会按关系分配表达'
  const markdown = reportBody('双方商量日期。')
    .replace('### MBTI 人格倾向', '你先提议散步，再一起确认时间。\n\n### 人格倾向')
    .replace('### EI · 社交倾向', '#### ' + ei)
    .replace('#### SN', '### SN · 感知方式：先**想象**行程')
  render(<InsightMarkdownView dimensions={dimensions} markdown={markdown} />)
  const overview = screen.getByRole('heading', { name: '关于你' }).nextElementSibling
  expect(overview).toHaveTextContent('你先提议散步，再一起确认时间。')
  const personality = screen.getByRole('heading', { name: '人格倾向' })
  expect(overview?.nextElementSibling).toBe(personality)
  expect(personality.nextElementSibling).toBe(screen.getByRole('heading', { level: 4, name: ei }))
  expect(screen.getByRole('heading', { level: 3, name: '感知方式：先想象行程' }).querySelector('strong')).toHaveTextContent('想象')
})

it('保留标题、行内格式、引用块及列表语义，任务项仅供阅读', () => {
  const markdown = [
    '> # 报告开头', '##### 观察细节', '###### 补充材料',
    '使用 `示例` 记录~~原定日期~~。  \n另约周末。',
    '> 我们商量一下。',
    '- [x] 确认日期\n- [ ] 选择地点', '3. 商量时间\n4. 一起出发', '---',
  ].join('\n\n')
  const { container } = render(<InsightMarkdownView dimensions={dimensions} markdown={reportBody(markdown)} />)
  expect(screen.queryByRole('heading', { level: 1 })).toBeNull()
  for (const [level, name] of [[2, '报告开头'], [3, 'MBTI 人格倾向'], [5, '观察细节'], [6, '补充材料']] as const) {
    expect(screen.getByRole('heading', { level, name })).toBeVisible()
  }
  expect(container.querySelector('p code')).toHaveTextContent('示例')
  expect(container.querySelector('del')).toHaveTextContent('原定日期')
  expect(container.querySelector('p br')).toBeInTheDocument()
  expect(container.querySelector('blockquote p')).toHaveTextContent('我们商量一下。')
  expect(container.querySelectorAll('ul > li')).toHaveLength(2)
  expect(container.querySelector('ol')).toHaveAttribute('start', '3')
  expect(container.querySelectorAll('ol > li')).toHaveLength(2)
  const [checked, unchecked] = screen.getAllByRole('checkbox')
  expect(checked).toBeChecked()
  expect(unchecked).not.toBeChecked()
  expect(checked).toBeDisabled()
  expect(unchecked).toBeDisabled()
  expect(screen.getByRole('separator')).toBeInTheDocument()
})

it('将代码块和表格置于可用键盘聚焦的滚动区域', () => {
  const markdown = [
    '~~~text\n第一行\n第二行\n~~~', '',
    '| 日期 | 安排 |', '| --- | :---: |', '| 周六 | 散步 | 多余列 |', '| 周日 |',
  ].join('\n')
  const { container } = render(<InsightMarkdownView dimensions={dimensions} markdown={reportBody(markdown)} />)
  expect(container.querySelector('pre')).toHaveAttribute('tabindex', '0')
  expect(container.querySelector('pre > code')?.textContent).toContain('第一行\n第二行')
  const table = screen.getByRole('table')
  expect(table.parentElement).toBe(container.querySelector('div.insight-markdown-table[tabindex="0"]'))
  expect(within(table).getByRole('columnheader', { name: '日期' })).toBeVisible()
  expect(within(table).getByRole('cell', { name: '散步' })).toHaveStyle({ textAlign: 'center' })
  expect(table).not.toHaveTextContent('多余列')
  const shortRow = within(table).getByRole('row', { name: '周日' })
  expect(within(shortRow).getAllByRole('cell').map(cell => cell.textContent)).toEqual(['周日', ''])
})

it.each([
  ['**F 是最一致、最清楚的倾向。**你做取舍时', 'F 是最一致、最清楚的倾向。你做取舍时', [['strong', 'F 是最一致、最清楚的倾向。']]],
  ['**F（情感）**是你最明显的倾向', 'F（情感）是你最明显的倾向', [['strong', 'F（情感）']]],
  ['你在**「主动确认时间」**上很稳定', '你在「主动确认时间」上很稳定', [['strong', '「主动确认时间」']]],
  ['中文**[场景](whomi-cite:c1)**中文', '中文场景中文', [['strong', '场景']]],
  ['中文[**「场景短语」**](whomi-cite:c1)中文', '中文「场景短语」中文', [['strong', '「场景短语」']]],
  ['***重点。***后面', '重点。后面', [['em', '重点。'], ['strong', '重点。']]],
  ['**带*斜体*的句子。**后面', '带斜体的句子。后面', [['strong', '带斜体的句子。'], ['em', '斜体']]],
  ['你在**「先核对时间」**和**「再定地点」**时', '你在「先核对时间」和「再定地点」时',
    [['strong', '「先核对时间」'], ['strong', '「再定地点」']]],
  ['你会*「先确认」*再出发', '你会「先确认」再出发', [['em', '「先确认」']]],
  ['原定~~「周五」~~改期', '原定「周五」改期', [['del', '「周五」']]],
] as const)('阅读页按原文间距显示 %s 的行内格式', (source, visible, spans) => {
  render(<InsightMarkdownView {...scenarioProps} markdown={reportBody(source)} onOpenCitation={vi.fn()} />)
  const paragraph = screen.getAllByRole('paragraph').at(-1)!
  expect(paragraph.textContent).toBe(visible)
  expect(Array.from(paragraph.querySelectorAll('strong, em, del'), node => [node.localName, node.textContent])).toEqual(spans)
})

it('跳过原始标签，Markdown 图片与外部链接只留下可见文字', () => {
  const markdown = [
    '<script>未公开的脚本文本</script>', '<iframe></iframe>', '<svg></svg>',
    '<img src="https://example.test/ignored.png">',
    '![图示](https://example.test/figure.png)', '[外链](https://example.test)', '[危险](javascript:alert(1))',
  ].join('\n\n')
  const { container } = render(<InsightMarkdownView dimensions={dimensions} markdown={reportBody(markdown)} onOpenCitation={vi.fn()} />)
  expect(container.querySelectorAll('script, iframe, svg, img, a')).toHaveLength(0)
  expect(screen.queryByRole('button')).toBeNull()
  expect(container).not.toHaveTextContent('未公开的脚本文本')
  for (const label of ['图示', '外链', '危险']) expect(screen.getByText(label)).toBeVisible()
})

it('即使解析树仍带有原始标签和图片，渲染器也只保留图片替代文字', () => {
  const tree = insightMarkdown.parseStoredInsightMarkdown(reportBody('对方发来地点示意图。'))
  tree.children.push({ type: 'paragraph', children: [
      { type: 'html', value: '<iframe>原始标签</iframe>' },
      { type: 'image', url: 'https://example.test/figure.png', alt: '地点示意图' },
  ] })
  vi.spyOn(insightMarkdown, 'parseStoredInsightMarkdown').mockReturnValueOnce(tree)
  const { container } = render(<InsightMarkdownView dimensions={dimensions} markdown="合成解析树" />)
  expect(container.querySelectorAll('script, iframe, svg, img, a')).toHaveLength(0)
  expect(container).not.toHaveTextContent('原始标签')
  expect(screen.getByText('地点示意图')).toBeVisible()
})

it('场景短语保留行内格式，点击、回车和空格均回传短语本身以便关闭后恢复焦点', async () => {
  const user = userEvent.setup()
  const open = vi.fn()
  render(<InsightMarkdownView {...scenarioProps} onOpenCitation={open} />)
  const trigger = screen.getByRole('button', { name: '先确认时间' })
  expect(trigger).toBe(screen.getByRole('article').querySelector('p span.insight-citation'))
  expect(trigger).toHaveAttribute('aria-haspopup', 'dialog')
  expect(trigger).toHaveAttribute('aria-label', '先确认时间')
  expect(trigger.querySelector('em')).toHaveTextContent('确认时间')
  const strong = trigger.querySelector('strong')!
  expect(strong).toHaveTextContent('确认时间')
  await user.tab()
  expect(trigger).toHaveFocus()
  await user.click(strong)
  fireEvent.keyDown(trigger, { key: 'Enter' })
  fireEvent.keyDown(trigger, { key: 'Enter', repeat: true })
  fireEvent.keyUp(trigger, { key: 'Enter' })
  expect(open.mock.calls).toEqual([[citation, trigger], [citation, trigger]])
  expect(fireEvent.keyDown(trigger, { key: ' ' })).toBe(false)
  expect(open).toHaveBeenCalledTimes(2)
  fireEvent.keyUp(trigger, { key: ' ' })
  expect(open).toHaveBeenCalledTimes(3)
  expect(open).toHaveBeenLastCalledWith(citation, trigger)
})

it('引用加载时禁用操作，加载完成后复用正文并恢复键盘入口', async () => {
  const user = userEvent.setup()
  const open = vi.fn()
  const parse = vi.spyOn(insightMarkdown, 'parseStoredInsightMarkdown')
  const { rerender } = render(<InsightMarkdownView {...scenarioProps} citations={[]} citationsLoading onOpenCitation={open} />)
  const trigger = screen.getByRole('button', { name: '先确认时间' })
  expect(trigger).toHaveAttribute('tabindex', '-1')
  expect(trigger).toHaveAttribute('aria-disabled', 'true')
  await user.tab()
  expect(trigger).not.toHaveFocus()
  await user.click(trigger)
  await user.keyboard('{Enter} ')
  expect(open).not.toHaveBeenCalled()

  rerender(<InsightMarkdownView {...scenarioProps} onOpenCitation={open} />)
  expect(parse).toHaveBeenCalledTimes(1)
  expect(trigger).toHaveAttribute('tabindex', '0')
  expect(trigger).not.toHaveAttribute('aria-disabled')
  expect(trigger).toHaveAttribute('aria-haspopup', 'dialog')
  await user.click(trigger)
  expect(open).toHaveBeenCalledExactlyOnceWith(citation, trigger)
})

it.each([
  ['编号不同', { ...citation, id: 'c2' }],
  ['会话不同', { ...citation, conversationId: '2' }],
  ['没有来源消息', { ...citation, sources: [] }],
] satisfies [string, InsightCitation][])('引用%s时仍可激活，回传缺失状态', async (_reason, unavailable) => {
  const user = userEvent.setup()
  const open = vi.fn()
  render(<InsightMarkdownView {...scenarioProps} citations={[unavailable]} onOpenCitation={open} />)
  const trigger = screen.getByRole('button', { name: '先确认时间' })
  expect(trigger).not.toHaveAttribute('aria-haspopup')
  await user.click(trigger)
  expect(open).toHaveBeenCalledExactlyOnceWith(undefined, trigger)
})

it('未提供打开操作时，短语保留可见文字和格式', () => {
  const { container } = render(<InsightMarkdownView {...scenarioProps} />)
  expect(container).toHaveTextContent('改期前先确认时间。')
  expect(container.querySelector('.insight-markdown-body strong')).toHaveTextContent('确认时间')
  expect(screen.queryByRole('button')).toBeNull()
  expect(screen.queryByRole('link')).toBeNull()
})

it('存档引用格式损坏时保留风险提示和人格汇总，切换到有效正文后可继续阅读', () => {
  const { container, rerender } = render(<InsightMarkdownView dimensions={dimensions} riskNotice="记录提到受伤。"
    markdown="[商量时间](whomi-cite:missing)" />)
  const body = container.querySelector('.insight-markdown-body')!
  expect(body).toHaveTextContent(/格式无效.*重新生成/)
  expect(screen.getByRole('note', { name: '风险提示' })).toHaveTextContent('记录提到受伤。')
  expect(container.querySelector('.insight-prediction-letters')).toHaveTextContent('IN?P')
  rerender(<InsightMarkdownView dimensions={dimensions} markdown={reportBody('他们商量了周末的时间。')} />)
  expect(screen.getByText('他们商量了周末的时间。')).toBeVisible()
  expect(screen.queryByText(/格式无效/)).toBeNull()
})

it('引用块内的同名维度标题保留场景文字，回车和空格均可打开引用', async () => {
  const user = userEvent.setup(), open = vi.fn()
  const markdown = reportBody('> #### EI [核对周五安排](whomi-cite:c1)\n>\n> 双方商量日期。')
  render(<InsightMarkdownView dimensions={{ EI: unknown, SN: unknown, TF: unknown, JP: unknown }}
    markdown={markdown} conversationId="1" citations={[citation]} onOpenCitation={open} />)
  expect(screen.getByRole('heading', { name: '社交倾向 · 线索不足' })).toBeVisible()
  const heading = screen.getByRole('heading', { level: 4, name: 'EI 核对周五安排' })
  const trigger = within(heading).getByRole('button', { name: '核对周五安排' })
  await user.tab()
  expect(trigger).toHaveFocus()
  await user.keyboard('{Enter} ')
  expect(open.mock.calls).toEqual([[citation, trigger], [citation, trigger]])
})

it('结构标题顺序损坏时显示重新生成提示', () => {
  const markdown = reportBody('双方商量日期。').replace('#### SN', '#### 临时').replace('#### TF', '#### SN').replace('#### 临时', '#### TF')
  render(<InsightMarkdownView dimensions={dimensions} markdown={markdown} />)
  expect(screen.getByText('这份报告的内容格式无效，请重新生成。')).toBeVisible()
})
