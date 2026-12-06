import type { InsightReport } from '../../shared/conversation-insights'
import { InsightMarkdownView, type InsightMarkdownViewProps } from './insight-markdown-view'

export function InsightArticle({ report, conversationId, onOpenCitation }: {
  report: InsightReport
  conversationId: string
  onOpenCitation?: InsightMarkdownViewProps['onOpenCitation']
}) {
  return <InsightMarkdownView {...report} conversationId={conversationId} onOpenCitation={onOpenCitation} />
}
