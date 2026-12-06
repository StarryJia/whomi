import type { Heading, PhrasingContent, RootContent, Table, TableRow } from 'mdast'
import { Fragment, useMemo, type ReactNode } from 'react'
import { dimensionKeys, type InsightAxis, type InsightCitation } from '../../shared/conversation-insights'
import {
  formatInsightDimensionHeading, formatInsightDirectionLabel, insightCitationId,
  parseStoredInsightMarkdown, sectionBlocks, type InsightDocumentOptions,
} from '../../shared/insight-markdown'
import './insights.css'

export type InsightMarkdownViewProps = InsightDocumentOptions & {
  citations?: readonly InsightCitation[]
  conversationId?: string
  citationsLoading?: boolean
  onOpenCitation?: (citation: InsightCitation | undefined, trigger: HTMLElement) => void
}

function Prediction({ dimensions }: Pick<InsightDocumentOptions, 'dimensions'>) {
  const rows = dimensionKeys.map(axis => {
    const { direction, confidence } = dimensions[axis]
    return { axis, direction, confidence, label: formatInsightDirectionLabel(axis, direction, confidence) }
  })
  const known = rows.filter(row => row.direction !== null)
  return <section className="insight-prediction" aria-label="MBTI 人格倾向">
    <p className="insight-prediction-label">在这段关系里的 <abbr title="迈尔斯–布里格斯性格类型指标">MBTI</abbr> 倾向</p>
    <div className="insight-prediction-letters" role="group"
      aria-label={'在这段关系里的 MBTI 倾向，' + rows.map(row => row.label).join('，')}>
      {rows.map(({ axis, direction, confidence }) => <span key={axis} aria-hidden="true"
        className={direction === null ? 'insight-prediction-unknown' : confidence === 'mild' ? 'insight-prediction-mild' : undefined}>
        {direction ?? '?'}
      </span>)}
    </div>
    {known.length > 0 && <p className="insight-prediction-meaning">{known.map(({ axis, label }, index) =>
      <Fragment key={axis}>{index > 0 && ' '}<span>{label}</span></Fragment>)}</p>}
  </section>
}

function plainText(nodes: PhrasingContent[]): string {
  return nodes.map(node => {
    if (node.type === 'text' || node.type === 'inlineCode') return node.value
    if (node.type === 'break') return ' '
    if (node.type === 'image' || node.type === 'imageReference') return node.alt ?? ''
    return 'children' in node ? plainText(node.children) : ''
  }).join('')
}

const headingTags = ['h2', 'h2', 'h3', 'h4', 'h5', 'h6'] as const

export function InsightMarkdownView({
  markdown, riskNotice, dimensions, citations, conversationId, citationsLoading, onOpenCitation,
}: InsightMarkdownViewProps) {
  const document = useMemo(() => {
    try {
      const tree = parseStoredInsightMarkdown(markdown)
      const { headings } = sectionBlocks(tree)
      const axes = new Map<Heading, InsightAxis>(dimensionKeys.map(axis => [headings.get(axis)!, axis]))
      return { tree, axes }
    } catch {
      return null
    }
  }, [markdown])
  const citationsById = new Map(citations?.filter(item => item.conversationId === conversationId && item.sources.length > 0)
    .map(item => [item.id, item]))

  function renderChildren(nodes: RootContent[]): ReactNode {
    return nodes.map((node, index) => <Fragment key={index}>{renderNode(node)}</Fragment>)
  }

  function renderTable(table: Table) {
    const [header, ...rows] = table.children
    if (!header) return null
    function cells(row: TableRow, Cell: 'th' | 'td') {
      return header.children.map((_, column) =>
        <Cell key={column} scope={Cell === 'th' ? 'col' : undefined} style={{ textAlign: table.align?.[column] ?? undefined }}>
          {renderChildren(row.children[column]?.children ?? [])}
        </Cell>)
    }
    return <div className="insight-markdown-table" tabIndex={0}>
      <table>
        <thead><tr>{cells(header, 'th')}</tr></thead>
        <tbody>{rows.map((row, index) => <tr key={index}>{cells(row, 'td')}</tr>)}</tbody>
      </table>
    </div>
  }

  function renderNode(node: RootContent): ReactNode {
    switch (node.type) {
      case 'heading': {
        const Heading = headingTags[node.depth - 1]
        const axis = document?.axes.get(node)
        return <Heading>{axis
          ? formatInsightDimensionHeading(axis, dimensions[axis].direction, dimensions[axis].confidence)
          : renderChildren(node.children)}</Heading>
      }
      case 'paragraph': return <p>{renderChildren(node.children)}</p>
      case 'text': return node.value
      case 'strong': return <strong>{renderChildren(node.children)}</strong>
      case 'emphasis': return <em>{renderChildren(node.children)}</em>
      case 'delete': return <del>{renderChildren(node.children)}</del>
      case 'inlineCode': return <code>{node.value}</code>
      case 'code': return <pre tabIndex={0}><code>{node.value}</code></pre>
      case 'blockquote': return <blockquote>{renderChildren(node.children)}</blockquote>
      case 'list': return node.ordered
        ? <ol start={node.start ?? undefined}>{renderChildren(node.children)}</ol>
        : <ul>{renderChildren(node.children)}</ul>
      case 'listItem': {
        const [first, ...rest] = node.children
        if (typeof node.checked === 'boolean' && first?.type === 'paragraph') {
          return <li>
            <p><input type="checkbox" checked={node.checked} disabled aria-label={plainText(first.children)} />
              {' '}{renderChildren(first.children)}</p>
            {renderChildren(rest)}
          </li>
        }
        return <li>{renderChildren(node.children)}</li>
      }
      case 'thematicBreak': return <hr />
      case 'table': return renderTable(node)
      case 'break': return <br />
      case 'link': {
        const children = renderChildren(node.children)
        const id = insightCitationId(node.url)
        if (!id || !onOpenCitation) return children
        const citation = citationsById.get(id)
        const open = (trigger: HTMLElement) => {
          if (!citationsLoading) onOpenCitation(citation, trigger)
        }
        return <span role="button" className="insight-citation" tabIndex={citationsLoading ? -1 : 0}
          aria-disabled={citationsLoading || undefined} aria-haspopup={citation ? 'dialog' : undefined}
          aria-label={plainText(node.children)} onClick={event => open(event.currentTarget)}
          onKeyDown={event => {
            if (event.key !== 'Enter' && event.key !== ' ') return
            event.preventDefault()
            if (event.key === 'Enter' && !event.repeat) open(event.currentTarget)
          }}
          onKeyUp={event => {
            if (event.key !== ' ') return
            event.preventDefault()
            open(event.currentTarget)
          }}>{children}</span>
      }
      case 'image':
      case 'imageReference': return node.alt ?? ''
      case 'html':
      default: return null
    }
  }

  return <article className="insight-prose">
    {riskNotice && <aside className="insight-safety-notice" role="note" aria-label="风险提示"><p>{riskNotice}</p></aside>}
    <Prediction dimensions={dimensions} />
    <div className="insight-markdown-body">
      {document ? renderChildren(document.tree.children) : <p>这份报告的内容格式无效，请重新生成。</p>}
    </div>
  </article>
}
