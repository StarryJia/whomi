import Alert from 'antd/es/alert'
import { ReadingCard } from '../../../packages/whomi-ui'
import Descriptions from 'antd/es/descriptions'
import Empty from 'antd/es/empty'
import Flex from 'antd/es/flex'
import Form from 'antd/es/form'
import Spin from 'antd/es/spin'
import TextArea, { type TextAreaRef } from 'antd/es/input/TextArea'
import Button from '../ui/button'
import { useEffect, useId, useRef, type RefObject, type ReactNode } from 'react'
import { ArrowLeft, ArrowRight, ChevronRight, FileInput, MessageSquare, ThumbsDown, ThumbsUp } from 'lucide-react'
import type { OverviewData, PreferenceEstimate, SourceReference, SparkDiscovery, SparkScene } from './types'
import type { useOverviewFeedback } from './use-overview-feedback'
import { dimensionKeys, type InsightDimensions } from '../../shared/conversation-insights'
import { personalityDimensions } from '../personality-dimensions'
import { ExceptionNotice } from '../ui/exception-notices'
import './personal-overview.css'

interface PersonalOverviewProps {
  concealed?: boolean
  status?: 'loading' | 'error' | 'ready'
  readingError?: { title: string; detail?: string; noticeKey: string } | null
  retry?: () => void
  data?: OverviewData
  headingRef: RefObject<HTMLHeadingElement | null>
  onReturnToCover: () => void
  children?: ReactNode
  hasRelationshipObservations?: boolean
  conversationTitle?: string
  onOpenConversation?: () => void
  onOpenReport?: (triggerId: string) => void
  onImport: () => void
  onOpenSource: (source: SourceReference, triggerId: string) => void
  isSourceAvailable: (source: SourceReference) => boolean
  feedback: ReturnType<typeof useOverviewFeedback>
}

const unknownEstimate: PreferenceEstimate = { status: 'unknown' }
const noDiscoveries: readonly SparkDiscovery[] = []

function PreferenceRow({ axis, estimate }: { axis: keyof InsightDimensions; estimate: PreferenceEstimate }) {
  const { name, left, right } = personalityDimensions[axis]
  let result = '尚待了解'
  let evidence: ReactNode
  if (estimate.status === 'unknown') {
    evidence = estimate.reason
  } else if (estimate.status === 'split') {
    result = '较均衡'
    evidence = estimate.contexts.map(context => <p key={context}>{context}</p>)
  } else {
    result = '偏向' + (estimate.leaning === 'left' ? left : right)
    evidence = estimate.context
  }

  return <div className="overview-preference-row" role="group" aria-label={`${left} / ${right}`}>
    <div className="overview-preference-name"><h3>{name}</h3><p>{left} · {right}</p></div>
    <strong className={`overview-preference-result${estimate.status === 'unknown' ? ' is-unknown' : ''}`}>{result}</strong>
    {evidence && <div className="overview-preference-evidence">{evidence}</div>}
  </div>
}

function contextualScenes(discovery: SparkDiscovery) {
  return discovery.scenes.filter((scene) => scene.context.trim() && scene.interaction.trim() && scene.behavior.trim() &&
    scene.sourceIds.some((id) => discovery.sources.some((source) => source.id === id && source.context.trim() &&
      source.conversationId && source.messageId)))
}

function SourceRow({ id, source, onOpen, available }: { id: string; source: SourceReference; onOpen: PersonalOverviewProps['onOpenSource']; available: boolean }) {
  return <Button type="text" className="overview-source-row" id={id} aria-disabled={!available}
    onClick={() => { if (available) onOpen(source, id) }}>
    <MessageSquare aria-hidden="true" />
    <strong>{source.title}</strong>
    <span className="overview-source-context">{source.context}</span>
    {!available && <span className="overview-source-unavailable">原文暂不可用</span>}
    <ChevronRight className="overview-source-arrow" aria-hidden="true" />
  </Button>
}

function SparkArticle({ discovery, scenes, feedback, onOpenSource, isSourceAvailable }: {
  discovery: SparkDiscovery; scenes: readonly SparkScene[]; feedback: ReturnType<typeof useOverviewFeedback>
  onOpenSource: PersonalOverviewProps['onOpenSource']; isSourceAvailable: (source: SourceReference) => boolean
}) {
  const id = useId()
  const commentRef = useRef<TextAreaRef>(null)
  const entry = feedback.get(discovery.id)
  const sources = discovery.sources.filter((source) => scenes.some((scene) => scene.sourceIds.includes(source.id)))
  const unavailableSource = sources.some((source) => source.unavailable || !isSourceAvailable(source))

  return <article className="overview-spark-article" aria-labelledby={`${id}-title`}>
    <h3 id={`${id}-title`}>{discovery.title}</h3>
    {discovery.selfDescription && <p className="overview-spark-self">你曾提到：{discovery.selfDescription}</p>}
    <div className="overview-spark-scenes">
      {scenes.map((scene, index) => <div key={`${scene.title}-${index}`} className="overview-spark-scene" role="group" aria-label={scene.title}>
        <h4>{scene.title}</h4>
        <Descriptions column={1} colon={false} items={[
          { key: 'context', label: '当时的背景', children: scene.context },
          { key: 'interaction', label: '你们的交流', children: scene.interaction },
          { key: 'behavior', label: '你的回应', children: scene.behavior },
        ]} />
      </div>)}
    </div>
    <p className="overview-spark-observation">{discovery.observation}</p>
    {discovery.qualification && <p className="overview-spark-qualification">{discovery.qualification}</p>}
    <div className="overview-spark-sources" role="group" aria-label="相关原文">
      <h4>相关原文</h4>
      {sources.map((source) => <SourceRow key={source.id} id={`overview-source-${discovery.id}-${source.id}`} source={source} onOpen={onOpenSource}
        available={!source.unavailable && isSourceAvailable(source)} />)}
      {unavailableSource && <p className="overview-source-notice">原文暂不可用，这条观察仍待核对。</p>}
    </div>
    <Form className="overview-feedback" layout="vertical" onFinish={() => { void feedback.submit(discovery.id) }}>
      <Flex className="overview-feedback-actions" wrap gap={12} role="group" aria-label="对这条发现的看法">
        <Button color={entry.draft.vote === 'agree' ? 'primary' : 'default'} variant="outlined" aria-pressed={entry.draft.vote === 'agree'} onClick={() => feedback.toggleVote(discovery.id, 'agree')}>
          <ThumbsUp aria-hidden="true" />赞同
        </Button>
        <Button color={entry.draft.vote === 'disagree' ? 'primary' : 'default'} variant="outlined" aria-pressed={entry.draft.vote === 'disagree'} onClick={() => feedback.toggleVote(discovery.id, 'disagree')}>
          <ThumbsDown aria-hidden="true" />不赞同
        </Button>
        <Button onClick={() => commentRef.current?.focus()}><MessageSquare aria-hidden="true" />说说看法</Button>
      </Flex>
      <Form.Item label="我的补充" htmlFor={`${id}-comment`}>
        <TextArea ref={commentRef} id={`${id}-comment`} rows={2} value={entry.draft.comment} placeholder="说说你的看法，也可以补充当时的情境。"
          onChange={(event) => feedback.setComment(discovery.id, event.target.value)} />
      </Form.Item>
      <div className="overview-feedback-footer">
        <div className="overview-feedback-state" role="status" aria-live="polite">
          {!feedback.canSave && <span>暂时无法保存，草稿仅保留在本次浏览中。</span>}
          {entry.submitting && <span>正在提交…</span>}
          {!entry.submitting && entry.error && <ExceptionNotice title="反馈提交失败。" detail="请重试上次内容，或提交当前草稿。" />}
          {!entry.submitting && !entry.error && entry.receiptMatchesDraft &&
            <span>{entry.receipt?.persistence === 'saved' ? '已保存' : '模拟完成 · 未保存'}</span>}
          {!entry.submitting && !entry.error && !entry.receiptMatchesDraft && feedback.canSave && entry.isDirty &&
            <span>有未提交的修改</span>}
          {entry.receipt?.analysis === 'pending' && <span className="overview-feedback-analysis">待后续分析</span>}
        </div>
        <div className="overview-feedback-submit">
          {entry.error && <Button disabled={entry.submitting || !feedback.canSave}
            onClick={() => { void feedback.retry(discovery.id) }}>重试上次提交</Button>}
          <Button type="primary" htmlType="submit" disabled={entry.submitting || !feedback.canSave || !entry.isDirty}>提交反馈</Button>
        </div>
      </div>
    </Form>
  </article>
}

export function PersonalOverview({ data, concealed = false, status = 'ready', readingError, retry, headingRef, onReturnToCover, onImport, onOpenConversation, conversationTitle, hasRelationshipObservations, children, onOpenReport, onOpenSource, isSourceAvailable, feedback }: PersonalOverviewProps) {
  const discoveries = data?.discoveries ?? noDiscoveries
  const initialize = feedback.initialize
  useEffect(() => { initialize(discoveries) }, [discoveries, initialize])
  const summary = dimensionKeys.map(axis => {
    const estimate = data?.preferences?.[personalityDimensions[axis].id]
    return estimate?.status === 'known' ? axis[estimate.leaning === 'left' ? 0 : 1] : '?'
  }).join('')
  const visibleDiscoveries = discoveries.map((discovery) => ({ discovery, scenes: contextualScenes(discovery) }))
    .filter(({ discovery, scenes }) => discovery.observation.trim() && scenes.length)
  const hasKnownPreferences = dimensionKeys.some(axis => {
    const estimate = data?.preferences?.[personalityDimensions[axis].id]
    return estimate && estimate.status !== 'unknown'
  })
  const noRecords = !data || data.materialStatus === 'none'
  const noAnalysis = data?.materialStatus === 'unanalysed'
  return <div className="personal-overview">
    <Flex className="overview-header" align="center" gap={12}>
      <Button type="text" className="overview-return" aria-label="返回封面" onClick={onReturnToCover}><ArrowLeft aria-hidden="true" />返回</Button>
      <h1 ref={headingRef} tabIndex={-1}>个人总览</h1>
    </Flex>
    <ReadingCard className="overview-personality" role="region" aria-labelledby="overview-personality-title"
      title={<Flex wrap align="center" justify="space-between" gap={8}>
        <h2 id="overview-personality-title">你的人格倾向</h2>
        {!concealed && status === 'ready' && hasKnownPreferences && <Flex align="center" gap={10}>
          <span className="overview-estimate-label">当前推测</span>
          <strong className="overview-type" aria-label="当前推测类型">{summary}</strong>
        </Flex>}
      </Flex>}>
      {concealed ? <div className="overview-preferences">{dimensionKeys.map(axis => <div key={axis} className="overview-preference-row">
        <strong>{personalityDimensions[axis].name}</strong><span className="overview-masked-value" aria-hidden="true" /></div>)}</div>
      : status !== 'ready' ? <Flex wrap align="center" justify="center" gap={12} role={status === 'loading' ? 'status' : undefined}>
        {status === 'loading' ? <><Spin /><span>正在读取个人总览…</span></> : <>
          {readingError !== null && <ExceptionNotice {...(readingError ?? { title: '读取总览失败。' })} />}
          <Button onClick={retry}>重试</Button>
        </>}
      </Flex> : <>
        {noRecords || noAnalysis ? <Alert className="overview-start" variant="filled" role="note"
          title={noRecords ? '导入一段聊天，回看自己在不同关系里的习惯。' : conversationTitle ? <>从「{conversationTitle}」开始，生成第一份会话洞察。</> : '选择一段聊天，生成第一份会话洞察。'}
          action={(noRecords || onOpenConversation) && <Button type="primary" onClick={noRecords ? onImport : onOpenConversation}
            icon={noRecords ? <FileInput size={17} aria-hidden="true" /> : <ArrowRight size={17} aria-hidden="true" />}>
            {noRecords ? '导入聊天记录' : '打开会话整理'}
          </Button>} /> : data?.materialStatus === 'partial' && <p className="overview-material-note">当前观察仅来自已分析的部分记录。</p>}
        <div className="overview-preferences">
          {dimensionKeys.map(axis => <PreferenceRow key={axis} axis={axis} estimate={data?.preferences?.[personalityDimensions[axis].id] ?? unknownEstimate} />)}
        </div>
        {!noRecords && onOpenReport && !hasRelationshipObservations && <Button className="overview-return" id="overview-report" type="link"
          onClick={event => onOpenReport(event.currentTarget.id)}>查看会话洞察<ChevronRight aria-hidden="true" /></Button>}
        {children}
      </>}
    </ReadingCard>
    <ReadingCard className="overview-sparks" role="region" aria-labelledby="overview-sparks-title"
      title={<h2 id="overview-sparks-title"><span>Spark</span> · 不一样的自己</h2>}>
      {!concealed && status === 'ready' && (visibleDiscoveries.length
        ? visibleDiscoveries.map(({ discovery, scenes }) => <SparkArticle key={discovery.id}
          discovery={discovery} scenes={scenes} feedback={feedback} onOpenSource={onOpenSource} isSourceAvailable={isSourceAvailable} />)
        : <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="还没有可查看的发现。" />)}
    </ReadingCard>
  </div>
}
