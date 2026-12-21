import { Alert, Button, ReadingCard } from '../../../packages/whomi-ui'
import Descriptions from 'antd/es/descriptions'
import Empty from 'antd/es/empty'
import Flex from 'antd/es/flex'
import Skeleton from 'antd/es/skeleton'
import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react'
import { flushSync } from 'react-dom'
import { ArrowLeft, ChevronDown, Download, FileText, FileWarning, LoaderCircle, Pencil } from 'lucide-react'
import type { AiApi, AnalysisTask, ResumeAnalysisModel } from '../../shared/ai-contract'
import { operationFailure, type OperationFailure } from '../../shared/operation-diagnostics'
import { requiresInsightRestart, type InsightCitation, type InsightReport } from '../../shared/conversation-insights'
import type { ListArrangement } from '../../shared/desktop-api'
import { actionError } from '../ui/managed-row'
import { ExceptionNotice, ExceptionNoticeScope } from '../ui/exception-notices'
import { InsightArticle } from './insight-article'
import { InsightRenameForm, InsightReportRow, type RenameReport } from './insight-report-menu'
import { formatInsightNumber, insightCompletedAt, insightElapsed, insightPercentage, insightRange, insightReportRange, insightSpeed, InsightFailureNotice, InsightRing, InsightStatus, insightTaskFailed, insightTaskNumber, insightTaskTitle, InsightTaskDetails, InsightTaskModel, useInsightRunDuration } from './insight-task'
import { InsightResumeModel } from './insight-resume-model'
import type { ModelOption } from '../conversation-ai/model-selector'
import './insights.css'

type CitationTarget = {
  taskId: string; citationId: string; phrase: string; conversationTitle: string
}
export type RenderInsightSource = (target: CitationTarget & { onClose: () => void; returnFocus: RefObject<HTMLElement | null> }) => ReactNode

function ReportPage({ task, onBack, rename, onRenameBusy, renderSource, getReport, exportReport }: {
  task: AnalysisTask; onBack: () => void; rename?: RenameReport
  onRenameBusy: (busy: boolean) => void; renderSource?: RenderInsightSource
  getReport?: AiApi['getReport']
  exportReport?: AiApi['exportReport']
}) {
  const [editing, setEditing] = useState(false)
  const [saving, setSaving] = useState(false)
  const [citation, setCitation] = useState<CitationTarget>()
  const [citationErrorAttempt, setCitationErrorAttempt] = useState(0)
  const [detail, setDetail] = useState<InsightReport | string>()
  const [readAttempt, setReadAttempt] = useState(0)
  const [exporting, setExporting] = useState(false)
  const [exportError, setExportError] = useState('')
  const verifiedReport = typeof detail === 'string' ? undefined : detail
  const heading = useRef<HTMLHeadingElement>(null)
  const edit = useRef<HTMLButtonElement>(null)
  const sourceTrigger = useRef<HTMLElement>(null)
  const title = insightTaskTitle(task)
  useEffect(() => {
    setDetail(undefined)
    if (!getReport) return
    let active = true
    void getReport(task.id).then(value => {
      if (active) setDetail(value)
    }, error => {
      if (active) setDetail(actionError(error))
    })
    return () => { active = false }
  }, [task.id, getReport, readAttempt])
  useLayoutEffect(() => {
    heading.current?.focus({ preventScroll: true })
    return () => { sourceTrigger.current = null }
  }, [])
  function endEdit() {
    setEditing(false)
    requestAnimationFrame(() => edit.current?.focus({ preventScroll: true }))
  }
  async function saveMarkdown() {
    if (!exportReport || !verifiedReport || exporting) return
    setExporting(true)
    setExportError('')
    try { await exportReport(task.id) }
    catch (error) { setExportError(actionError(error)) }
    finally { setExporting(false) }
  }
  function openCitation(reference: InsightCitation | undefined, trigger: HTMLElement) {
    if (!reference) {
      setCitationErrorAttempt(attempt => attempt + 1)
      return
    }
    setCitationErrorAttempt(0)
    sourceTrigger.current = trigger
    setCitation({
      taskId: task.id, citationId: reference.id,
      phrase: trigger.getAttribute('aria-label') ?? trigger.textContent ?? '',
      conversationTitle: task.conversationTitle ?? '会话',
    })
  }
  return <section className="insight-reader">
    <Button type="text" className="overview-return" onClick={onBack} disabled={saving}><ArrowLeft aria-hidden="true" />返回</Button>
    <ReadingCard className="insight-reader-content">
      <header className="insight-reader-header">
        {editing && rename ? <InsightRenameForm title={title} onCancel={endEdit} onSave={value => rename(task.id, value)}
          onBusy={value => { setSaving(value); onRenameBusy(value) }} /> :
          <Flex className="insight-reader-title" wrap align="center" gap={8}><h1 ref={heading} tabIndex={-1}>{title}</h1>
            {rename && <Button ref={edit} type="text" onClick={() => setEditing(true)}><Pencil size={16} aria-hidden="true" />重命名</Button>}
            {exportReport && <Button disabled={!verifiedReport || exporting}
              onClick={() => void saveMarkdown()}><Download size={16} aria-hidden="true" />导出 Markdown</Button>}
          </Flex>}
        {exportError && <Alert type="error" showIcon title={`导出失败。${exportError}`}
          action={<Button size="small" onClick={() => void saveMarkdown()}>重试导出</Button>} />}
        <Descriptions className="insight-reader-meta" size="small" column={{ xs: 1, sm: 2, lg: 3 }} colon={false} items={[
          { key: 'range', label: '对话范围', children: insightReportRange(task) },
          { key: 'time', label: '生成时间', children: insightCompletedAt(task.completedAtMs) },
          { key: 'number', label: '报告编号', children: insightTaskNumber(task) },
        ]} />
      </header>
      {verifiedReport && <InsightArticle report={verifiedReport} conversationId={task.conversationId}
        onOpenCitation={renderSource && openCitation} />}
      {citationErrorAttempt > 0 && <ExceptionNotice key={citationErrorAttempt} title="无法定位这处引用的原文。" />}
      {(!getReport || typeof detail === 'string') && <Alert type="error" showIcon
        title={`报告读取失败。${typeof detail === 'string' ? detail : ''}`}
        action={getReport && <Button size="small" onClick={() => {
          setDetail(undefined)
          setReadAttempt(value => value + 1)
        }}>重新读取报告</Button>} />}
      {getReport && !detail && <p role="status">正在读取报告…</p>}
    </ReadingCard>
    {citation && renderSource?.({ ...citation, onClose: () => setCitation(undefined), returnFocus: sourceTrigger })}
  </section>
}

function TaskRow({ task, models, reloadModels, onOpen, onStop, onContinue }: {
  task: AnalysisTask
  models: readonly ModelOption[]
  reloadModels?: () => Promise<readonly ModelOption[]>
  onOpen: () => void
  onStop?: (taskId: string) => Promise<void>
  onContinue?: (taskId: string, replacement?: ResumeAnalysisModel) => Promise<void>
}) {
  const [replacing, setReplacing] = useState(false)
  const replaceTrigger = useRef<HTMLButtonElement>(null)
  function cancelReplacement() {
    flushSync(() => setReplacing(false))
    replaceTrigger.current?.focus()
  }
  const [busy, setBusy] = useState<'正在暂停' | '正在继续' | '正在重试'>()
  const [error, setError] = useState<{ detail: string; attempt: number; operation?: OperationFailure; restartRequired: boolean }>()
  const pending = useRef(false)
  const attempt = useRef(0)
  const status = insightTaskFailed(task) ? '生成失败'
    : task.state === 'stopped' ? '已暂停' : task.state === 'queued' ? '排队中' : '生成中'
  const active = status === '生成中' || status === '排队中'
  const failed = status === '生成失败'
  useEffect(() => { setReplacing(false) }, [task.state])
  const elapsed = useInsightRunDuration(task)
  const count = '已提交分析 ' + formatInsightNumber(task.analyzedMessages) + ' / ' + formatInsightNumber(task.totalMessages) + ' 条'
  const number = insightTaskNumber(task)
  const restartRequired = task.restartRequired || error?.restartRequired
  const start = active ? onStop : task.valid && !restartRequired ? onContinue : undefined
  async function run(replacement?: ResumeAnalysisModel) {
    if (!start || pending.current) return
    pending.current = true
    setError(undefined)
    const currentAttempt = ++attempt.current
    setBusy(active ? '正在暂停' : failed ? '正在重试' : '正在继续')
    try {
      if (replacement && onContinue) await onContinue(task.id, replacement)
      else await start(task.id)
      setReplacing(false)
    }
    catch (cause) {
      const restartRequired = requiresInsightRestart(cause)
      if (restartRequired) setReplacing(false)
      setError({ detail: actionError(cause), attempt: currentAttempt, operation: operationFailure(cause), restartRequired })
    }
    finally { pending.current = false; setBusy(undefined) }
  }
  return <li className="insight-task-row" data-insight-task={task.id} onClick={event => {
    const target = event.target
    if (target instanceof Element && event.currentTarget.contains(target) && !target.closest('button, a, form, [role="button"]')) onOpen()
  }}>
    <div className="insight-task-row-main">
      <Button type="text" className="insight-task-link" data-list-id={task.id} onClick={onOpen} aria-label={`${insightTaskTitle(task)} ${number}`}>
        <FileText aria-hidden="true" /><span><strong>{insightTaskTitle(task)}</strong><span>{number}</span></span>
      </Button>
      <div className="insight-task-row-status">
        {!failed && <InsightRing size={34} percentage={insightPercentage(task.analyzedMessages, task.totalMessages)} />}
        <div><InsightStatus status={busy ?? (restartRequired ? '需重新生成' : status)} />
          {restartRequired ? <small>{count}</small> : !failed && <span> {count}</span>}
          {failed && !restartRequired && task.analyzedMessages > 0 && <span>，已保留进度</span>}
          <small>{failed && !restartRequired && count + ' · '}已运行 {insightElapsed(elapsed)} · {insightSpeed(task.analyzedMessages, elapsed)}</small>
        </div>
      </div>
      {!replacing && <Flex className="insight-task-row-actions" wrap gap={8}>
        {start && <Button type={active ? 'default' : 'primary'} disabled={!!busy}
          onClick={() => void run()}>{active ? '暂停' : failed ? '重试' : '继续洞察'}</Button>}
        {!active && start && <Button ref={replaceTrigger} disabled={!!busy}
          onClick={() => setReplacing(true)}>更换模型并继续</Button>}
        {restartRequired ? <Button type="primary" autoFocus={error?.restartRequired} onClick={onOpen}>返回会话</Button>
          : failed && <Button onClick={onOpen}>返回</Button>}
      </Flex>}
    </div>
    <div className="insight-task-row-details">
      <InsightTaskModel task={task} replacing={replacing && !active} /><InsightTaskDetails usage={task.usage} range={insightRange(task)} />
    </div>
    {replacing && !active && <InsightResumeModel task={task} models={models} reloadModels={reloadModels} busy={!!busy}
      onCancel={cancelReplacement} onContinue={replacement => void run(replacement)} />}
    {(error || failed) && <InsightFailureNotice task={task} actionFailure={error} className="insight-error" />}
  </li>
}

function visibleTaskRows(list: HTMLElement | null) {
  return Array.from(list?.querySelectorAll<HTMLButtonElement>('[data-insight-task] button[data-list-id]') ?? [])
    .filter(row => !row.disabled && !row.closest('[hidden]'))
}

export function InsightsLibrary({ tasks, conversations, selectedId, onSelect, onReturn, onTask, onConversations, loading, error, retry, arrange, rename,
  remove, onStop, onContinue, onRenameBusy, renderSource, getReport, exportReport, models = [], reloadModels }: {
  models?: readonly ModelOption[]
  reloadModels?: () => Promise<readonly ModelOption[]>
  tasks: readonly AnalysisTask[]
  conversations: readonly { id: string; title: string; pinned?: boolean }[]
  selectedId?: string
  onSelect: (taskId: string) => void
  onReturn: () => void
  onTask: (conversationId: string, taskId: string) => void
  onConversations: () => void
  loading: boolean
  error: string
  retry: () => void
  arrange?: (change: ListArrangement) => Promise<void>
  rename?: RenameReport
  remove?: (id: string) => Promise<void>
  onStop?: (id: string) => Promise<void>
  onContinue?: (id: string, replacement?: ResumeAnalysisModel) => Promise<void>
  onRenameBusy: (busy: boolean) => void
  renderSource?: RenderInsightSource
  getReport?: AiApi['getReport']
  exportReport?: AiApi['exportReport']
}) {
  const id = useId()
  const [collapsed, setCollapsed] = useState(() => new Set<string>())
  const [savingTitle, setSavingTitle] = useState(false)
  const list = useRef<HTMLElement>(null)
  const heading = useRef<HTMLHeadingElement>(null)
  const previous = useRef<string | undefined>(undefined)
  const listPosition = useRef<number | undefined>(undefined)
  const retryPressed = useRef(false)
  const deleteFocus = useRef<{ taskId: string; nearbyIds: string[] } | undefined>(undefined)
  const selected = tasks.find(task => task.id === selectedId && task.state === 'completed' && task.reportSummary)
  const readingReport = !!selected
  const groups = new Map<string, { title: string; pinned: boolean; tasks: AnalysisTask[] }>()
  for (const task of tasks) {
    const conversation = conversations.find(item => item.id === task.conversationId)
    const group = groups.get(task.conversationId) ?? {
      title: conversation?.title ?? task.conversationTitle ?? `会话 ${task.conversationId}`,
      pinned: !!conversation?.pinned, tasks: [],
    }
    group.tasks.push(task)
    groups.set(task.conversationId, group)
  }
  for (const group of groups.values()) group.tasks.sort((a, b) => Number(!!b.pinned) - Number(!!a.pinned))
  const orderedGroups = [...groups.entries()].sort((a, b) => Number(b[1].pinned) - Number(a[1].pinned))

  function rowFor(taskId: string) {
    return list.current?.querySelector<HTMLButtonElement>(`[data-insight-task="${CSS.escape(taskId)}"] button[data-list-id]`)
  }

  useLayoutEffect(() => {
    const scroll = list.current?.closest('main')
    const oldId = previous.current
    previous.current = selected?.id
    if (selected && readingReport) {
      if (scroll) scroll.scrollTop = 0
    } else if (!selected) {
      const position = listPosition.current
      listPosition.current = undefined
      if (scroll && oldId && position !== undefined) scroll.scrollTop = position
      const row = oldId ? rowFor(oldId) : undefined
      if (row && !row.closest('[hidden]')) {
        row.focus({ preventScroll: true })
        const rowBounds = row.getBoundingClientRect()
        const viewport = scroll?.getBoundingClientRect()
        if (position === undefined || (viewport && (rowBounds.top < viewport.top || rowBounds.bottom > viewport.bottom))) {
          row.scrollIntoView({ block: 'nearest' })
        }
      } else heading.current?.focus({ preventScroll: true })
    }
  }, [selected?.id, readingReport])

  useLayoutEffect(() => {
    const intent = deleteFocus.current
    if (!intent || tasks.some(task => task.id === intent.taskId)) return
    deleteFocus.current = undefined
    const rows = visibleTaskRows(list.current)
    const visible = new Map(rows.map(row => [row.dataset.listId, row]))
    const nextId = intent.nearbyIds.find(id => visible.has(id))
    const group = list.current?.querySelector<HTMLButtonElement>('.insight-group-toggle')
    const next = (nextId ? visible.get(nextId) : rows[0]) ?? group ?? heading.current
    next?.focus({ preventScroll: true })
    next?.scrollIntoView({ block: 'nearest' })
  }, [tasks])

  useEffect(() => {
    if (!retryPressed.current || loading) return
    retryPressed.current = false
    const focused = document.activeElement
    if (focused && focused !== document.body && focused !== heading.current && !focused.hasAttribute('data-insight-retry')) return
    const retryButton = list.current?.querySelector<HTMLButtonElement>('[data-insight-retry]')
    ;(retryButton ?? heading.current)?.focus({ preventScroll: true })
  }, [loading, error])

  function toggle(groupId: string) {
    if (savingTitle) return
    setCollapsed(current => {
      const next = new Set(current)
      if (!next.delete(groupId)) next.add(groupId)
      return next
    })
  }

  function locate(task: AnalysisTask) {
    if (savingTitle) return
    listPosition.current = list.current?.closest('main')?.scrollTop
    onSelect(task.id)
  }

  async function removeTask(task: AnalysisTask) {
    const ids = visibleTaskRows(list.current).map(row => row.dataset.listId!)
    const index = ids.indexOf(task.id)
    const intent = { taskId: task.id, nearbyIds: [...ids.slice(index + 1), ...ids.slice(0, index).reverse()] }
    // 删除通知可能早于请求回执，待目标行和弹窗卸载后恢复焦点。
    deleteFocus.current = intent
    try {
      await remove!(task.id)
    } catch (error) {
      if (deleteFocus.current === intent) deleteFocus.current = undefined
      throw error
    }
  }

  const empty = groups.size === 0
  const retryButton = <Button type={empty ? 'primary' : 'default'} data-insight-retry
    aria-disabled={loading} onClick={() => {
      if (loading) return
      retryPressed.current = true
      retry()
    }}>重试</Button>

  return <>
    <ExceptionNoticeScope active={!readingReport}><section className="insights-list" ref={list} hidden={readingReport}>
      <h1 ref={heading} tabIndex={-1}>会话洞察</h1>
      {empty && loading ? <div className="insight-list-loading" aria-busy="true">
        <p role="status"><LoaderCircle aria-hidden="true" />正在读取报告列表…</p>
        <Skeleton className="insight-skeleton" title={false} paragraph={{ rows: 2, width: ['40%', '60%'] }} />
        <Skeleton className="insight-skeleton" title={false} paragraph={{ rows: 2, width: ['40%', '60%'] }} />
      </div> : empty ? <ReadingCard className="insight-list-empty">
        <Empty image={error ? <FileWarning aria-hidden="true" /> : <FileText aria-hidden="true" />} description={error
          ? <ExceptionNotice title="报告列表读取失败" detail={error} noticeKey="reports-list" />
          : <><h2>暂无洞察报告</h2><p>在会话中点击会话洞察。</p></>}>
          {error ? retryButton : <Button type="primary" onClick={onConversations}>前往会话</Button>}
        </Empty>
      </ReadingCard> : <>
        {error && <p className="insight-list-error"><ExceptionNotice title="报告列表读取失败" detail={error} noticeKey="reports-list" /> {retryButton}</p>}
        {orderedGroups.map(([groupId, group]) => {
          const open = !collapsed.has(groupId)
          const listId = id + '-' + groupId
          return <ReadingCard key={groupId} className="insight-group" size="small" title={
            <h2><Button type="text" block className="insight-group-toggle" aria-expanded={open} aria-controls={listId} onClick={() => toggle(groupId)}>
              <ChevronDown aria-hidden="true" /><span title={group.title}>{group.title}（{formatInsightNumber(group.tasks.length)}）</span>
            </Button></h2>
          }>
            <ExceptionNoticeScope active={open}><ul id={listId} hidden={!open}>{group.tasks.map(task => task.state === 'completed'
              ? <InsightReportRow key={task.id} task={task} conversationTitle={group.title} onOpen={task.reportSummary && (() => locate(task))}
                onRename={task.reportSummary && rename} onRenameBusy={busy => { setSavingTitle(busy); onRenameBusy(busy) }}
                disabled={savingTitle} arrange={task.reportSummary && arrange} remove={remove && (() => removeTask(task))} />
              : <TaskRow key={task.id} task={task} models={models} reloadModels={reloadModels} onOpen={() => { if (!savingTitle) onTask(task.conversationId, task.id) }} onContinue={onContinue} onStop={onStop} />)}</ul></ExceptionNoticeScope>
          </ReadingCard>
        })}
      </>}
    </section></ExceptionNoticeScope>
    {selected && <ReportPage key={selected.id + ':' + (selected.insightContentRevision ?? '')}
      task={selected} onBack={onReturn} getReport={getReport} exportReport={exportReport}
      rename={rename} onRenameBusy={onRenameBusy} renderSource={renderSource} />}
  </>
}
