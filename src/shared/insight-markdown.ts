import type { Break, Heading, Link, Nodes, Parents, Root, RootContent, Text } from 'mdast'
import remarkCjkFriendly from 'remark-cjk-friendly'
import remarkCjkFriendlyGfmStrikethrough from 'remark-cjk-friendly-gfm-strikethrough'
import remarkGfm from 'remark-gfm'
import remarkParse from 'remark-parse'
import remarkStringify from 'remark-stringify'
import { unified } from 'unified'
import {
  dimensionKeys, MAX_INSIGHT_CITATIONS, MAX_INSIGHT_MESSAGES_PER_CITATION, MAX_INSIGHT_SOURCE_REFS,
  type InsightAxis, type InsightDimensions, type InsightJudgmentConfidence,
} from './conversation-insights'
import { localId } from './local-id'

export type { InsightAxis } from './conversation-insights'
type Direction = InsightDimensions[InsightAxis]

export type InsightDimensionValue<Axis extends InsightAxis = InsightAxis> = {
  direction: InsightDimensions[Axis]
  confidence: InsightJudgmentConfidence
}
type MarkdownDimensions = { [Axis in InsightAxis]: InsightDimensionValue<Axis> }
export type InsightDocumentOptions = {
  dimensions: MarkdownDimensions
  markdown: string
  riskNotice?: string
}

const axisNames = { EI: '社交倾向', SN: '感知方式', TF: '处事风格', JP: '统筹习惯' } as const

export function formatInsightDirectionLabel(axis: InsightAxis, direction: Direction, confidence: InsightJudgmentConfidence) {
  if (direction === null) return axis.split('').join(' / ') + ' · 线索不足'
  return direction + ' · ' + (confidence === 'clear' ? '明显倾向' : '温和倾向')
}

export function formatInsightDimensionHeading(axis: InsightAxis, direction: Direction, confidence: InsightJudgmentConfidence) {
  return axisNames[axis] + ' · ' + (direction === null ? '线索不足' : formatInsightDirectionLabel(axis, direction, confidence))
}

export class InsightMarkdownParseError extends Error {
  constructor(
    readonly rule: string,
    readonly fieldPath: string,
    readonly expected: string | number,
    readonly observed: string | number,
    readonly action: string,
  ) {
    super(action)
    this.name = 'InsightMarkdownParseError'
  }
}

const insightMarkdown = unified()
  .use(remarkParse)
  .use(remarkGfm)
  .use(remarkCjkFriendly)
  .use(remarkCjkFriendlyGfmStrikethrough)
  .use(remarkStringify, { bullet: '-', emphasis: '*', strong: '*' })

function visibleSegments(node: Nodes, segments: string[] = []): string[] {
  if (node.type === 'text' || node.type === 'inlineCode' || node.type === 'code') segments.push(node.value)
  else if (node.type === 'break') segments.push('\n')
  else if (node.type === 'image' || node.type === 'imageReference') segments.push(node.alt ?? '')
  else if ('children' in node) {
    let separator = ''
    if (['root', 'blockquote', 'list', 'listItem', 'table', 'footnoteDefinition'].includes(node.type)) separator = '\n'
    if (node.type === 'tableRow') separator = '\t'
    node.children.forEach((child, index) => {
      if (separator && index) segments.push(separator)
      visibleSegments(child, segments)
    })
  }
  return segments
}

const axisCodePrefix = /^(EI|SN|TF|JP)(?![a-zA-Z0-9_])[\s·:：—/／|｜-]*/

function dimensionHeadingParts(node: Heading) {
  const title = visibleSegments(node).join('')
  const trimmed = title.trimStart()
  const prefix = axisCodePrefix.exec(trimmed)
  const code = prefix?.[1] as InsightAxis | undefined
  const subtitle = trimmed.slice(prefix?.[0].length ?? 0).trimEnd()
  // 括号等标点可能是自拟标题的一部分，只在核对代号与维度名时跳过。
  const label = code ? subtitle.replace(/^[\s\p{P}]+/u, '') : subtitle
  const named = dimensionKeys.find(axis => label.startsWith(axisNames[axis]))
  const prefixLength = prefix ? title.length - trimmed.length + prefix[0].length : 0
  return { code, named, label, subtitle, prefixLength }
}

function headingConflict(parts: ReturnType<typeof dimensionHeadingParts>, axis: InsightAxis, value: InsightDimensionValue) {
  const { named, label } = parts
  if (named && named !== axis) return axisNames[named]
  // 只核对紧随维度名或代号的结构化标记，自拟标题后文可以讨论其他维度。
  const tail = label.slice(named ? axisNames[named].length : 0)
  const markers = tail.split(/[\s\p{P}|｜]+/u, 5).filter(Boolean)
  const code = dimensionKeys.find(key => key === markers[0])
  if (code && code !== axis) return code
  if (code) markers.shift()
  const [direction, strength, verdict] = markers
  if (direction === '线索不足' && markers.length === 1 && value.direction !== null) return direction
  if (verdict === '线索不足' && dimensionKeys.some(key => key === direction + strength)) {
    if (direction + strength !== axis || value.direction !== null) return direction + ' / ' + strength + ' · 线索不足'
  }
  if (/^[EISNTFJP]$/.test(direction) && (strength === '明显倾向' || strength === '温和倾向')) {
    const judgment = direction + ' · ' + strength
    if (judgment !== formatInsightDirectionLabel(axis, value.direction, value.confidence)) return judgment
  }
}

export function insightDimensionFromHeading(node: Heading, naturalNames = true): InsightAxis | undefined {
  if (node.depth !== 3 && node.depth !== 4) return
  const { code, named } = dimensionHeadingParts(node)
  return code ?? (naturalNames ? named : undefined)
}

export function insightCitationId(url: string): string | undefined {
  return /^whomi-cite:(c[1-9][0-9]*)$/.exec(url)?.[1]
}

function* descendants(block: Nodes): Generator<Nodes> {
  const pending = [block]
  while (pending.length) {
    const node = pending.pop()!
    yield node
    if ('children' in node) {
      for (let i = node.children.length - 1; i >= 0; i--) pending.push(node.children[i])
    }
  }
}

export function insightBlockCitationIds(blocks: readonly RootContent[]): string[] {
  const ids: string[] = []
  for (const block of blocks) {
    for (const node of descendants(block)) {
      if (node.type !== 'link') continue
      const id = insightCitationId(node.url)
      if (id) ids.push(id)
    }
  }
  return ids
}

function nodePath(node: Nodes) {
  return 'markdown.line[' + (node.position?.start.line ?? 1) + ']'
}

const citationAction = '将场景写成 [场景短语](cite:101,102)，用英文逗号分隔消息编号。'
const citationMarker = /(?:^|[^a-zA-Z0-9_])(?:whomi-)?cite:/i
const numeral = '[0-9０-９〇零一二三四五六七八九十百千万亿两廿卅卌壹贰叁肆伍陆柒捌玖拾佰仟萬億兩貳參陸]+'
const placeholderLabel = new RegExp('^(?:第\\s*' + numeral + '\\s*条(?:引用)?消息|(?:引用|来源)消息\\s*#?\\s*' + numeral + '|不同的?线索)$')
const mechanicalPrefix = /(?:不同的线索见|这项观察可以对照)\s*[:：]?\s*(\*{1,3}|_{1,3}|~~)?$/

function hasMechanicalPrefix(before: string, link: Link, markdown: string) {
  const prefix = mechanicalPrefix.exec(before)
  if (!prefix) return false
  const marker = prefix[1]
  if (!marker) return true
  // 中文后紧接 **[引用]** 时，Markdown 可能把成对的星号解析成普通文本。
  const start = link.position?.start.offset, end = link.position?.end.offset
  return start !== undefined && end !== undefined && markdown.slice(start - marker.length, start) === marker &&
    markdown[start - marker.length - 1] !== '\\' && markdown.startsWith(marker, end)
}

function checkModelCitationLabels(block: Nodes, markdown: string) {
  if (block.type !== 'paragraph' && block.type !== 'heading' && block.type !== 'tableCell') return
  let before = ''
  for (const node of descendants(block)) {
    if (node.type === 'link' && /^cite:/i.test(node.url)) {
      if (placeholderLabel.test(visibleSegments(node).join('').trim()) || hasMechanicalPrefix(before, node, markdown)) {
        throw new InsightMarkdownParseError('citationText', nodePath(node), '具体场景短语', '占位引用',
          '将引用写进分析句，用场景中的具体动作作为链接文字。')
      }
    }
    if (node.type === 'break') before = ''
    else if (!('children' in node)) before += visibleSegments(node).join('')
  }
}

function checkCitationFields(node: Nodes, citationLink: boolean) {
  const fields = [
    // 行内格式可拆开同一个单词，普通文本的词边界以整段可见文字为准。
    'value' in node && node.type !== 'text' && node.value,
    (node.type === 'paragraph' || node.type === 'heading' || node.type === 'tableCell') && visibleSegments(node).join(''),
    'url' in node && !citationLink && node.url,
    'alt' in node && node.alt,
    'title' in node && node.title,
    'label' in node && node.label,
    'identifier' in node && node.identifier,
    'lang' in node && node.lang,
    'meta' in node && node.meta,
  ]
  if (fields.some(field => typeof field === 'string' && citationMarker.test(field))) {
    throw new InsightMarkdownParseError('citationSyntax', nodePath(node), '[场景短语](cite:101,102)', node.type, citationAction)
  }
}

export function parseStoredInsightMarkdown(markdown: string, riskNotice?: string): Root {
  validateRiskNotice(riskNotice)
  return withinMarkdownNesting(() => readStoredDocument(markdown))
}

function readStoredDocument(markdown: string): Root {
  const root = parseInsightTree(markdown, false)
  const definitions = new Map<string, Extract<Nodes, { type: 'definition' }>>()
  for (const node of descendants(root)) {
    checkCitationFields(node, node.type === 'link' && !!insightCitationId(node.url))
    // 同名定义按 Markdown 约定使用首次出现的目标。
    if (node.type === 'definition' && !definitions.has(node.identifier)) definitions.set(node.identifier, node)
  }
  for (const parent of descendants(root)) {
    if (!('children' in parent)) continue
    parent.children = parent.children.flatMap((node): RootContent[] => {
      if (node.type === 'definition') return []
      if (node.type === 'image' || node.type === 'imageReference') return [{ type: 'text', value: node.alt ?? '' }]
      if (node.type !== 'link' && node.type !== 'linkReference') return [node]
      const target = node.type === 'link' ? node : definitions.get(node.identifier)
      if (!target || !(/^https?:\/\//i.test(target.url) || insightCitationId(target.url))) {
        return visibleSegments(node).map(value => ({ type: 'text', value }))
      }
      if (node.type === 'link') return [node]
      return [{ type: 'link', url: target.url, title: target.title, children: node.children, position: node.position }]
    })
  }
  return root
}

function normalizeCitations(root: Root) {
  const citations: { id: string; messageIds: string[] }[] = []
  const idsByBlock = new Map<RootContent, string[]>()
  const allMessageIds = new Set<string>()
  for (const block of root.children) {
    const blockIds: string[] = []
    for (const node of descendants(block)) {
      const citationLink = node.type === 'link' && /^cite:/i.test(node.url)
      checkCitationFields(node, citationLink)
      if (!citationLink) continue
      if (!visibleSegments(node).join('').trim()) {
        throw new InsightMarkdownParseError('citationText', nodePath(node), '非空场景短语', 'empty', '在方括号内写明引用对应的场景。')
      }
      if (citations.length >= MAX_INSIGHT_CITATIONS) {
        throw new InsightMarkdownParseError('arrayLimit', 'citations', MAX_INSIGHT_CITATIONS, citations.length + 1, '将报告精简到 200 处引用以内。')
      }
      const rawIds = node.url.slice(5).split(',')
      if (rawIds.length > MAX_INSIGHT_MESSAGES_PER_CITATION) {
        throw new InsightMarkdownParseError('arrayLimit', nodePath(node), MAX_INSIGHT_MESSAGES_PER_CITATION, rawIds.length, '每处引用最多选取 50 条消息。')
      }
      if (!rawIds.every(id => localId(id))) {
        throw new InsightMarkdownParseError('citationMessageId', nodePath(node), '规范十进制消息编号', 'invalid', citationAction)
      }
      const messageIds = [...new Set(rawIds)]
      for (const messageId of messageIds) allMessageIds.add(messageId)
      if (allMessageIds.size > MAX_INSIGHT_SOURCE_REFS) {
        throw new InsightMarkdownParseError('arrayLimit', 'allCitedMessageIds', MAX_INSIGHT_SOURCE_REFS, allMessageIds.size,
          '将报告引用的不同消息精简到 2,000 条以内。')
      }
      const id = 'c' + (citations.length + 1)
      citations.push({ id, messageIds })
      blockIds.push(id)
      node.url = 'whomi-cite:' + id
    }
    if (blockIds.length) idsByBlock.set(block, blockIds)
  }
  return { citations, idsByBlock, allCitedMessageIds: [...allMessageIds] }
}

function takeRiskNotice(root: Root) {
  const block = root.children[0]
  if (block?.type !== 'blockquote' || block.children[0]?.type !== 'paragraph') return
  const prefix = /^(?:\[!IMPORTANT\][ \t]*\n[ \t]*)?风险提示\s*[:：]?\s*/i
  const first = visibleSegments(block.children[0]).join('').trimStart()
  if (!prefix.test(first)) return
  for (const node of descendants(block)) {
    if (node.type === 'link' && /^cite:/i.test(node.url)) {
      throw new InsightMarkdownParseError('riskNoticeCitation', 'riskNotice', '简短事实说明', '场景引用',
        '风险提示只写简短事实说明，将场景引用放在正文分析中。')
    }
    checkCitationFields(node, false)
  }
  const notice = [first.replace(prefix, ''), ...block.children.slice(1).map(node => visibleSegments(node).join(''))]
    .join('\n\n').trim()
  validateRiskNotice(notice)
  root.children.shift()
  return notice
}

function validateRiskNotice(notice: string | undefined) {
  if (notice === undefined) return
  if (!notice || notice.length > 1_000) {
    throw new InsightMarkdownParseError('boundedTextRequired', 'riskNotice', '1–1000', notice.length, '将风险提示写成 1 至 1,000 个字符的事实说明。')
  }
  if (citationMarker.test(notice)) {
    throw new InsightMarkdownParseError('citationSyntax', 'riskNotice', '可见文字', '引用标记', '在风险提示中只保留可见的场景描述。')
  }
}

function parseModelEnvelope(rawText: string): { dimensions: MarkdownDimensions; body: string } {
  if (rawText.length > 200_000) {
    throw new InsightMarkdownParseError('textLimit', 'report', 200_000, rawText.length, '请将整份报告缩短至 200,000 字符以内。')
  }
  let lines = rawText.trim().split(/\r\n?|\n/)
  const wrapper = /^(`{3,})markdown[ \t]*$/.exec(lines[0])
  if (wrapper) {
    const end = lines.findIndex(line => {
      const fence = /^ {0,3}(`{3,})[ \t]*$/.exec(line)
      return fence !== null && fence[1].length >= wrapper[1].length
    })
    if (end !== lines.length - 1) {
      throw new InsightMarkdownParseError('markdownFence', 'report', '完整的 markdown 围栏', '结束位置无效', '请用匹配的独立围栏行包住整份报告，或移除外层围栏。')
    }
    lines = lines.slice(1, -1)
  }
  const start = lines.findIndex(line => !!line.trim())
  if (!/^---[ \t]*$/.test(lines[start] ?? '')) {
    throw new InsightMarkdownParseError('metadataHeader', 'metadata', '---', '缺少起始行', '请在报告首行写 ---，随后逐行填写四个维度。')
  }
  const end = lines.findIndex((line, index) => index > start && /^---[ \t]*$/.test(line))
  if (end < 0) {
    throw new InsightMarkdownParseError('metadataHeader', 'metadata', '---', '缺少结束行', '请在四行维度数据之后独立写一行 ---。')
  }
  const dimensions: Partial<Record<InsightAxis, InsightDimensionValue>> = {}
  for (let index = start + 1; index < end; index++) {
    const line = lines[index]
    if (!line.trim()) continue
    const match = /^(EI|SN|TF|JP):[ \t]*(null|[EISNTFJP])[ \t]*\/[ \t]*(clear|mild|insufficient)[ \t]*$/.exec(line)
    if (!match) {
      throw new InsightMarkdownParseError('metadataEntry', 'metadata.line.' + (index + 1), '维度: 方向 / 强度', '格式无效', '请按 EI: I / mild 的格式填写 EI、SN、TF、JP 各一行。')
    }
    const axis = match[1] as InsightAxis
    const direction = match[2] === 'null' ? null : match[2] as NonNullable<Direction>
    const confidence = match[3] as InsightJudgmentConfidence
    if (dimensions[axis]) {
      throw new InsightMarkdownParseError('duplicateDimension', 'metadata.' + axis, 1, 2, '请只保留一行 ' + axis + '。')
    }
    if (direction !== null && !axis.includes(direction)) {
      throw new InsightMarkdownParseError('invalidDirection', 'metadata.' + axis, axis, direction, '请填写 ' + axis + ' 中的一个字母，或填写 null / insufficient。')
    }
    if ((confidence === 'insufficient') !== (direction === null)) {
      throw new InsightMarkdownParseError('invalidConfidence', 'metadata.' + axis, direction === null ? 'insufficient' : 'clear / mild', confidence, '请将 null 与 insufficient 配对，有方向时使用 clear 或 mild。')
    }
    dimensions[axis] = { direction, confidence }
  }
  for (const axis of dimensionKeys) {
    if (!dimensions[axis]) {
      throw new InsightMarkdownParseError('missingDimensions', 'metadata.' + axis, 1, 0, '请补上 ' + axis + ' 的方向与强度。')
    }
  }
  return { dimensions: dimensions as MarkdownDimensions, body: lines.slice(end + 1).join('\n') }
}

function checkCodeFence(node: Extract<Nodes, { type: 'code' }>, body: string) {
  const position = node.position!
  const source = body.slice(position.start.offset, position.end.offset)
  const opening = /^(`{3,}|~{3,})/.exec(source)?.[1]
  if (!opening) return
  const lastLine = source.slice(source.lastIndexOf('\n') + 1)
  const closing = /^[\t >]*(`{3,}|~{3,})[\t ]*$/.exec(lastLine)?.[1]
  // 未闭合围栏的最后一行仍在代码值中，缩进的反引号也可能只是代码。
  const contentLines = node.value ? node.value.split('\n').length : 0
  if (!closing || !closing.startsWith(opening) || position.end.line - position.start.line <= contentLines) {
    throw new InsightMarkdownParseError('markdownFence', 'markdown.line.' + position.start.line, '匹配的结束围栏', '缺少结束行', '请补全代码块的结束围栏。')
  }
}

function withinMarkdownNesting<T>(operation: () => T): T {
  try {
    return operation()
  } catch (error) {
    if (!(error instanceof RangeError)) throw error
    throw new InsightMarkdownParseError('markdownNesting', 'markdown', '可解析的嵌套深度', '嵌套过深', '请减少 Markdown 的嵌套层数。')
  }
}

function parseInsightTree(body: string, model: boolean): Root {
  const tree = insightMarkdown.parse(body)
  let count = 0
  for (const node of descendants(tree)) {
    if (model && ++count > 10_000) {
      throw new InsightMarkdownParseError('nodeLimit', 'markdown', 10_000, count, '请减少报告的段落或行内格式，使节点数不超过 10,000。')
    }
    if (model && node.type === 'html') {
      throw new InsightMarkdownParseError('rawHtml', nodePath(node), 'Markdown', 'HTML', '请将 HTML 标签改为 Markdown 或纯文本。')
    }
    if (model && (node.type === 'footnoteDefinition' || node.type === 'footnoteReference')) {
      throw new InsightMarkdownParseError('unsupportedMarkdown', nodePath(node), '正文', node.type, '将脚注内容写入正文。')
    }
    if (model) checkModelCitationLabels(node, body)
    if (model && node.type === 'code') checkCodeFence(node, body)
    if (!model && 'children' in node) node.children = node.children.filter(child => child.type !== 'html')
  }
  // 阅读页只展示表头定义的列，且没有脚注区。导出和外发画像共享同一份可见内容。
  function checkHiddenBlock(node: Nodes) {
    for (const child of descendants(node)) checkCitationFields(child, false)
  }
  for (const node of descendants(tree)) {
    if (node.type === 'table' && node.children.length) {
      const columns = node.children[0].children.length
      for (const row of node.children) {
        const extra = row.children.slice(columns)
        extra.forEach(checkHiddenBlock)
        if (model && extra.some(cell => cell.children.length > 0)) {
          throw new InsightMarkdownParseError('unsupportedMarkdown', nodePath(row), columns, row.children.length,
            '为多出的表格内容补上列标题，或将它移入已有列。')
        }
        row.children.splice(columns)
      }
    }
    if ('children' in node) node.children = node.children.filter(child => {
      if (child.type !== 'footnoteDefinition' && child.type !== 'footnoteReference') return true
      checkHiddenBlock(child)
      return false
    })
  }
  return tree
}

type ReportSection = InsightAxis | 'aboutYouPersonal' | 'relationship'
type ReportHeading = ReportSection | 'aboutYou' | 'personality'

function reportHeading(node: Heading, naturalNames: boolean): ReportHeading | undefined {
  const title = visibleSegments(node).join('').trim()
  if (node.depth === 2 && title === '关于你') return 'aboutYou'
  if (node.depth === 2 && title === '你们的相处') return 'relationship'
  if (node.depth === 3 && (title === 'MBTI 人格倾向' || (naturalNames && title === '人格倾向'))) return 'personality'
  if (node.depth === 3 && title === '个人观察') return 'aboutYouPersonal'
  return insightDimensionFromHeading(node, naturalNames)
}

const sectionTitles = { ...axisNames, aboutYou: '关于你', personality: 'MBTI 人格倾向', aboutYouPersonal: '个人观察', relationship: '你们的相处' }
const sectionOrder: readonly ReportHeading[] = ['aboutYou', 'personality', ...dimensionKeys, 'aboutYouPersonal', 'relationship']
const summaryPrefix = /^(?:MBTI(?:\s*(?:汇总行?|人格倾向|类型))?|人格类型)\s*[:：]?\s*/i
const summaryType = /^[EI?][SN?][TF?][JP?](?=$|[\s、，,|｜·])/i
const summaryItem = '(?:[EISNTFJP]\\s*·\\s*(?:温和|明显)(?:倾向|外向|内向|实感|直觉|思考|情感|判断|感知)|[ESTJ]\\s*/\\s*[INFP]\\s*·\\s*线索不足)'
const summaryItems = new RegExp('^(?:' + summaryItem + '[\\s、，,|｜·]*){4}$')

function standaloneSummary(line: string) {
  const summary = line.trim().replace(summaryPrefix, '')
  if (summaryType.test(summary)) {
    const remainder = summary.slice(4).replace(/^[\s、，,|｜·]+/, '')
    return !remainder || summaryItems.test(remainder)
  }
  return summaryItems.test(summary)
}

export function sectionBlocks(root: Root, { strictOrder = true } = {}) {
  try {
    return collectSectionBlocks(root, { strictOrder })
  } catch (error) {
    if (!(error instanceof InsightMarkdownParseError)) throw error
    // 第 19 版存档可在结论内另写以中文维度名开头的普通子标题。
    return collectSectionBlocks(root, { strictOrder, naturalNames: false })
  }
}

function collectSectionBlocks(root: Root, { strictOrder = true, naturalNames = true } = {}) {
  const blocks: Record<ReportSection, RootContent[]> = { EI: [], SN: [], TF: [], JP: [], aboutYouPersonal: [], relationship: [] }
  const introduction: RootContent[] = []
  const headings = new Map<ReportHeading, Heading>()
  let lastHeadingIndex = -1
  let active: ReportSection | undefined
  for (const node of root.children) {
    if (node.type === 'heading' || node.type === 'paragraph') {
      const lines = visibleSegments(node).join('').split('\n')
      if (lines.some(standaloneSummary)) {
        throw new InsightMarkdownParseError('duplicateSummary', nodePath(node), '正文分析', '独立人格汇总',
          '移除正文中的独立人格汇总行，将四维结论填写在元数据头。')
      }
    }
    if (node.type === 'heading') {
      const section = reportHeading(node, naturalNames)
      if (node.depth <= 2 && !section) {
        throw new InsightMarkdownParseError('reportHeading', nodePath(node), '关于你、你们的相处', node.depth,
          '只保留关于你和你们的相处两个二级章节，移除额外的报告标题。')
      }
      if (section) {
        if (headings.has(section)) {
          throw new InsightMarkdownParseError('duplicateHeading', 'markdown.' + section, 1, 2, '只保留一个「' + sectionTitles[section] + '」小节。')
        }
        const index = sectionOrder.indexOf(section)
        const outOfOrder = strictOrder ? index < lastHeadingIndex :
          (section !== 'aboutYou' && (!headings.has('aboutYou') || headings.has('relationship'))) ||
          (section === 'personality' && dimensionKeys.some(axis => headings.has(axis)))
        if (outOfOrder) {
          throw new InsightMarkdownParseError('headingOrder', nodePath(node), sectionTitles[sectionOrder[lastHeadingIndex] ?? 'aboutYou'], sectionTitles[section],
            '在「关于你」中依次写社交倾向、感知方式、处事风格、统筹习惯和个人观察，最后写「你们的相处」。')
        }
        if ([...descendants(node)].some(child => child.type === 'link' && insightCitationId(child.url))) {
          throw new InsightMarkdownParseError('headingCitation', nodePath(node), '正文中的场景引用', '标题引用',
            '将场景引用移到对应小节的分析文字中。')
        }
        headings.set(section, node)
        lastHeadingIndex = index
        active = section === 'aboutYou' || section === 'personality' ? undefined : section
        continue
      }
      if (active && node.depth <= headings.get(active)!.depth) {
        throw new InsightMarkdownParseError('headingDepth', nodePath(node), '当前小节内的子标题', node.depth,
          '将补充标题放在对应小节内，使用比小节标题低一级的标题。')
      }
    }
    if (active) blocks[active].push(node)
    else introduction.push(node)
  }
  for (const section of ['aboutYou', ...dimensionKeys, 'aboutYouPersonal', 'relationship'] as const) {
    if (!headings.has(section)) {
      throw new InsightMarkdownParseError('missingReportSection', 'markdown.' + section, 1, 0, '补全「' + sectionTitles[section] + '」标题和正文。')
    }
    if (section === 'aboutYou') continue
    const hasContent = blocks[section].some(block => {
      for (const node of descendants(block)) {
        if (['paragraph', 'tableCell', 'code'].includes(node.type) && visibleSegments(node).join('').trim()) return true
      }
      return false
    })
    if (!hasContent) {
      throw new InsightMarkdownParseError('emptyParagraph', 'markdown.' + section, '非空正文', 'empty',
        '为「' + sectionTitles[section] + '」补写分析文字。')
    }
  }
  return {
    dimensions: { EI: blocks.EI, SN: blocks.SN, TF: blocks.TF, JP: blocks.JP },
    aboutYouPersonal: blocks.aboutYouPersonal, relationship: blocks.relationship, introduction, headings,
  }
}

export function normalizeLegacyV19InsightMarkdown(markdown: string, riskNotice?: string): string | null {
  try {
    const { headings } = sectionBlocks(parseStoredInsightMarkdown(markdown, riskNotice), { strictOrder: false })
    const canonical = sectionOrder.filter(section => headings.has(section))
    if ([...headings.keys()].every((section, index) => section === canonical[index])) return null

    // 按原文节点移动整节，保留阅读视图会折叠的链接定义、图片和段落格式。
    const root = insightMarkdown.parse(markdown)
    const firstDefinition = new Map<string, Nodes>()
    for (const node of descendants(root)) {
      if (node.type === 'definition' && !firstDefinition.has(node.identifier)) firstDefinition.set(node.identifier, node)
    }
    for (const parent of descendants(root)) {
      if (!('children' in parent)) continue
      parent.children = parent.children.filter(child =>
        child.type !== 'definition' || firstDefinition.get(child.identifier) === child) as typeof parent.children
    }
    const headingAt = new Map([...headings].map(([section, node]) => [node.position!.start.offset!, section]))
    const blocks = new Map<ReportHeading, RootContent[]>()
    const prefix: RootContent[] = []
    const definitions: RootContent[] = []
    let group = prefix
    for (const node of root.children) {
      if (node.type === 'definition') {
        definitions.push(node)
        continue
      }
      const section = headingAt.get(node.position!.start.offset!)
      if (section) {
        group = []
        blocks.set(section, group)
      }
      group.push(node)
    }
    root.children = prefix.concat(canonical.flatMap(section => blocks.get(section)!), definitions)
    return insightMarkdown.stringify(root)
  } catch (error) {
    if (error instanceof InsightMarkdownParseError || error instanceof RangeError) return null
    throw error
  }
}

export function parseModelInsightMarkdown(rawText: string) {
  return withinMarkdownNesting(() => normalizeModelDocument(rawText))
}

function normalizeModelDocument(rawText: string) {
  const { dimensions, body } = parseModelEnvelope(rawText)
  const root = parseInsightTree(body, true)
  const riskNotice = takeRiskNotice(root)
  const { citations, idsByBlock, allCitedMessageIds } = normalizeCitations(root)
  const sections = collectSectionBlocks(root)
  const messageIdsByCitation = new Map(citations.map(citation => [citation.id, citation.messageIds]))
  const citationIdsIn = (blocks: RootContent[]) => blocks.flatMap(block => idsByBlock.get(block) ?? [])
  function dimension<Axis extends InsightAxis>(axis: Axis) {
    const heading = sections.headings.get(axis)!
    const conflict = headingConflict(dimensionHeadingParts(heading), axis, dimensions[axis])
    if (conflict) {
      throw new InsightMarkdownParseError('dimensionHeadingMismatch', nodePath(heading), axisNames[axis], conflict,
        '请将 ' + axis + ' 小节的维度名称改为「' + axisNames[axis] + '」，移除与元数据不一致的代号或判断，并核对正文。')
    }
    const citationIds = citationIdsIn(sections.dimensions[axis])
    const messageIds = [...new Set(citationIds.flatMap(id => messageIdsByCitation.get(id)!))]
    return { ...dimensions[axis], citationIds, messageIds }
  }
  return {
    markdown: insightMarkdown.stringify(root),
    ...(riskNotice && { riskNotice }),
    ...(sections.introduction.length > 0 && { introductionCitationIds: citationIdsIn(sections.introduction) }),
    dimensions: { EI: dimension('EI'), SN: dimension('SN'), TF: dimension('TF'), JP: dimension('JP') },
    citations, aboutYouPersonalCitationIds: citationIdsIn(sections.aboutYouPersonal),
    relationshipCitationIds: citationIdsIn(sections.relationship), allCitedMessageIds,
  }
}

type InsightVisibleParagraph = { segments: string[]; text: string; heading?: true }

function visibleParagraphs(blocks: RootContent[]) {
  const paragraphs: InsightVisibleParagraph[] = []
  function collect(node: RootContent) {
    if (node.type === 'paragraph' || node.type === 'heading' || node.type === 'code' || node.type === 'tableCell') {
      const segments = visibleSegments(node)
      const text = segments.join('')
      if (text.trim()) paragraphs.push({ segments, text, ...(node.type === 'heading' && { heading: true as const }) })
    } else if ('children' in node) {
      for (const child of node.children) collect(child)
    }
  }
  for (const block of blocks) collect(block)
  return paragraphs
}

export function extractInsightVisibleDocument({ markdown, riskNotice, dimensions }: InsightDocumentOptions,
  onCitation?: (id: string, label: string) => void) {
  const root = parseStoredInsightMarkdown(markdown, riskNotice)
  const sections = formatInsightDocumentHeadings(root, dimensions)
  if (onCitation) {
    for (const node of descendants(root)) {
      const id = node.type === 'link' && insightCitationId(node.url)
      if (id) onCitation(id, visibleSegments(node).join(''))
    }
  }
  function dimension(axis: InsightAxis) {
    const { direction, confidence } = dimensions[axis]
    const headingSegments = visibleSegments(sections.headings.get(axis)!)
    return {
      heading: headingSegments.join(''), headingSegments,
      label: formatInsightDirectionLabel(axis, direction, confidence),
      paragraphs: visibleParagraphs(sections.dimensions[axis]),
    }
  }
  return {
    ...(riskNotice && { riskNotice }),
    ...(sections.introduction.length > 0 && { introduction: visibleParagraphs(sections.introduction) }),
    dimensions: { EI: dimension('EI'), SN: dimension('SN'), TF: dimension('TF'), JP: dimension('JP') },
    aboutYouPersonal: visibleParagraphs(sections.aboutYouPersonal),
    relationship: visibleParagraphs(sections.relationship),
  }
}

type InlineFormat = 'strong' | 'emphasis' | 'delete'

function exportChildren(parent: Parents, activeFormats: ReadonlySet<InlineFormat> = new Set()) {
  const children = parent.children
  parent.children = []
  for (const child of children) appendExportChild(parent, child, activeFormats)
}

function isInlineFormatting(node: Nodes) {
  return node.type === 'strong' || node.type === 'emphasis' || node.type === 'delete'
}

function appendExportChild(parent: Parents, node: RootContent, activeFormats: ReadonlySet<InlineFormat>) {
  if (node.type === 'text' && !node.value) return
  const siblings: RootContent[] = parent.children
  const previous = siblings.at(-1)
  if (node.type === 'link' || (isInlineFormatting(node) && activeFormats.has(node.type))) {
    for (const child of node.children) appendExportChild(parent, child, activeFormats)
    return
  }
  const nestedFormats = isInlineFormatting(node) ? new Set(activeFormats).add(node.type) : activeFormats
  if (previous && isInlineFormatting(previous) && node.type === previous.type) {
    // 引用边界消失后，内层相接的同类标记也需要合并。
    for (const child of node.children) appendExportChild(previous, child, nestedFormats)
  } else {
    if ('children' in node) exportChildren(node, nestedFormats)
    if (!isInlineFormatting(node) || node.children.length) siblings.push(node)
  }
}

const markdownWhitespace = /[\t\n\f\r\p{Zs}]/u
const collapsibleWhitespace = /[\t\n\f\r ]/

function edgeWhitespaceLength(value: string, edge: 0 | -1, whitespace: RegExp) {
  let length = 0
  while (length < value.length && whitespace.test(value[edge === 0 ? length : value.length - 1 - length])) length++
  return length
}

function takeExportWhitespace(children: RootContent[], edge: 0 | -1, pattern = markdownWhitespace, includeBreaks = true) {
  const first = edge === 0
  const whitespace: (Text | Break)[] = []
  let emptyNodes = 0
  for (; emptyNodes < children.length; emptyNodes++) {
    const node = children.at(first ? emptyNodes : -1 - emptyNodes)!
    if (node.type === 'break' && includeBreaks) {
      whitespace.push(node)
      continue
    }
    if (node.type !== 'text') break
    const length = edgeWhitespaceLength(node.value, edge, pattern)
    if (!length) break
    const part = first ? node.value.slice(0, length) : node.value.slice(-length)
    whitespace.push({ type: 'text', value: part })
    node.value = first ? node.value.slice(length) : node.value.slice(0, -length)
    if (node.value) break
  }
  if (emptyNodes) children.splice(first ? 0 : children.length - emptyNodes, emptyNodes)
  return first ? whitespace : whitespace.reverse()
}

function liftExportWhitespace(parent: Parents) {
  const children: RootContent[] = []
  const keepEdgeWhitespace = isInlineFormatting(parent)
  let pendingWhitespace = ''
  function append(child?: RootContent) {
    let trailing = ''
    if (child?.type === 'text') {
      const { value } = child
      const start = edgeWhitespaceLength(value, 0, collapsibleWhitespace)
      pendingWhitespace += value.slice(0, start)
      if (start === value.length) return
      const end = value.length - edgeWhitespaceLength(value, -1, collapsibleWhitespace)
      child.value = value.slice(start, end)
      trailing = value.slice(end)
    }
    // 同一处软换行的空白可能来自多个引用或格式节点。
    if (pendingWhitespace) {
      const newline = /\r\n?|\n/.exec(pendingWhitespace)?.[0]
      if (children.at(-1)?.type !== 'break') {
        children.push({ type: 'text', value: newline ?? pendingWhitespace })
      }
    }
    if (child) children.push(child)
    pendingWhitespace = trailing
  }
  for (const child of parent.children) {
    if ('children' in child) liftExportWhitespace(child)
    if (isInlineFormatting(child)) {
      takeExportWhitespace(child.children, 0).forEach(append)
      if (!child.children.length) continue
      const trailing = takeExportWhitespace(child.children, -1)
      append(child)
      trailing.forEach(append)
    } else {
      append(child)
    }
  }
  append()
  if (!keepEdgeWhitespace) {
    // 段首可保留硬换行，段尾硬换行的反斜杠会被读作正文。
    takeExportWhitespace(children, 0, collapsibleWhitespace, false)
    takeExportWhitespace(children, -1, collapsibleWhitespace)
  }
  parent.children = children
}

function exportEdge(node: RootContent, index: 0 | -1, insideFormatting = false): string | undefined {
  if (isInlineFormatting(node)) {
    const child = node.children.at(index)
    if (!child) return
    // **_斜体_** 和 ~~**粗体**~~ 的内侧标记会阻止外层标记贴着文字开闭。
    if (insideFormatting && isInlineFormatting(child)) {
      if (node.type === 'delete') return '*'
      if (node.type === 'strong' && node.children.length === 1 && child.type === 'emphasis') return '_'
    }
    return exportEdge(child, index, insideFormatting && child.type !== 'delete')
  }
  if (node.type === 'inlineCode') return '`'
  if (node.type === 'text') return (index === 0 ? /^./su : /.$/su).exec(node.value)?.[0]
}

function isNonCjkExportWord(character: string) {
  if (/[\p{P}\p{S}\ufe00-\ufe0e\u{e0100}-\u{e01ef}]/u.test(character)) return false
  if (/[\p{Ideographic}\p{sc=Hangul}\p{sc=Hiragana}\p{sc=Katakana}]/u.test(character)) return false
  // 带圈数字 U+3248–U+324F 宽度不定，算筹数字 U+1D360–U+1D376 属于宽字符。
  return !/[\u2e80-\u3247\u3250-\ua4cf\uff00-\uffef\u{16fe0}-\u{16fff}\u{1d360}-\u{1d376}]/u.test(character)
}

function needsExportSpace(span: RootContent, neighbor: RootContent, side: 'before' | 'after') {
  if (!isInlineFormatting(span)) return false
  // 相邻的粗斜体标记会触发下划线切换和正文实体编码。
  if (span.type === 'strong' && neighbor.type === 'emphasis') return true
  const edge = side === 'before' ? 0 : -1
  const outside = exportEdge(neighbor, edge === 0 ? -1 : 0)
  if (!outside || /\s/u.test(outside)) return false
  const codePoint = outside.codePointAt(0)!
  // 外侧只信任各解析器都识别的标点，内侧按更宽的标点范围预留间距。
  if (codePoint <= 0xffff && (/\p{P}/u.test(outside) || (codePoint <= 0x7f && /\p{S}/u.test(outside)))) return false
  const inside = exportEdge(span, edge, true)
  if (inside && /[\p{P}\p{S}]/u.test(inside)) return true
  // 相邻的格式标记会让序列化器把外侧词字符写成实体。
  const childType = span.children.at(edge)?.type
  return ((span.type === 'emphasis' && childType === 'strong') || (span.type !== 'delete' && childType === 'delete')) &&
    neighbor.type === 'text' && isNonCjkExportWord(outside)
}

function spaceExportFormatting(root: Root) {
  for (const parent of descendants(root)) {
    if (!('children' in parent) || !parent.children.some(child => isInlineFormatting(child) || child.type === 'inlineCode')) continue
    const children: RootContent[] = []
    for (const child of parent.children) {
      const previous = children.at(-1)
      if (previous?.type === 'inlineCode' && child.type === 'inlineCode') {
        children.push({ type: 'text', value: ' ' })
      } else if (previous && (needsExportSpace(child, previous, 'before') || needsExportSpace(previous, child, 'after'))) {
        if (previous.type === 'text') previous.value += ' '
        else if (child.type === 'text') child.value = ' ' + child.value
        else children.push({ type: 'text', value: ' ' })
      }
      children.push(child)
    }
    parent.children = children
  }
}

type InsightExportOptions = InsightDocumentOptions & {
  title: string
  rangeLabel: string
  completedAtLabel: string
  reportNumber: string | number
}

function withoutHeadingPrefix(children: Heading['children'], count: number): Heading['children'] {
  const kept: Heading['children'] = []
  for (const child of children) {
    if (count === 0) {
      kept.push(child)
      continue
    }
    const length = visibleSegments(child).join('').length
    if (length <= count) {
      count -= length
      continue
    }
    if ('children' in child) kept.push({ ...child, children: withoutHeadingPrefix(child.children, count) })
    else if (child.type === 'text' || child.type === 'inlineCode') kept.push({ ...child, value: child.value.slice(count) })
    count = 0
  }
  return kept
}

export function formatInsightDocumentHeadings(root: Root, dimensions: MarkdownDimensions) {
  const sections = sectionBlocks(root)
  for (const axis of dimensionKeys) {
    const heading = sections.headings.get(axis)!
    const parts = dimensionHeadingParts(heading)
    const { subtitle, prefixLength } = parts
    if (!subtitle || subtitle === axisNames[axis] || headingConflict(parts, axis, dimensions[axis])) {
      const { direction, confidence } = dimensions[axis]
      heading.children = [{ type: 'text', value: formatInsightDimensionHeading(axis, direction, confidence) }]
    } else if (prefixLength) {
      heading.children = withoutHeadingPrefix(heading.children, prefixLength)
    }
  }
  return sections
}

export function formatExportInsightMarkdown(options: InsightExportOptions): string {
  const { dimensions, riskNotice } = options
  const root = parseStoredInsightMarkdown(options.markdown, riskNotice)
  formatInsightDocumentHeadings(root, dimensions)
  exportChildren(root)
  liftExportWhitespace(root)
  spaceExportFormatting(root)

  const paragraph = (value: string): RootContent => ({ type: 'paragraph', children: [{ type: 'text', value }] })
  const header: RootContent[] = [
    { type: 'heading', depth: 1, children: [{ type: 'text', value: options.title.replace(/[\r\n]+/g, ' ') }] },
    paragraph('对话范围：' + options.rangeLabel),
    paragraph('生成时间：' + options.completedAtLabel),
    paragraph('报告编号：' + options.reportNumber),
  ]
  if (riskNotice) {
    header.push({ type: 'blockquote', children: [{ type: 'paragraph', children: [
      { type: 'strong', children: [{ type: 'text', value: '风险提示' }] },
      { type: 'text', value: '：' + riskNotice },
    ] }] })
  }
  header.push(paragraph('在这段关系里的 MBTI 倾向'), paragraph(dimensionKeys.map(axis => dimensions[axis].direction ?? '?').join('')))
  const labels = dimensionKeys.filter(axis => dimensions[axis].direction).map(axis =>
    formatInsightDirectionLabel(axis, dimensions[axis].direction, dimensions[axis].confidence))
  if (labels.length) header.push(paragraph(labels.join('　　')))
  root.children.unshift(...header)
  return insightMarkdown.stringify(root)
}
