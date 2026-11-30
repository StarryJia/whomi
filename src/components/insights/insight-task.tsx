import { useEffect, useEffectEvent, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Check, ChevronDown, CircleAlert, Pause } from 'lucide-react'
import type { AnalysisTask, AnalysisUsage } from '../../shared/ai-contract'
import type { OperationFailure } from '../../shared/operation-diagnostics'
import { presentDiagnosticFailure, UNKNOWN_ERROR_MESSAGE } from '../../shared/failure-presentation'
import { defaultInsightTitle } from '../../shared/conversation-insights'
import { thinkingLevelLabel } from '../conversation-ai/model-selector'
import { ExceptionNotice, useUnresolvedExceptionNotices } from '../ui/exception-notices'

export const formatInsightNumber = (value: number) => new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 1 }).format(value)

export function insightTaskFailed(task: AnalysisTask) {
  return !task.valid || task.state === 'failed' || task.state === 'interrupted'
}

export function insightTaskFailureKey(task: AnalysisTask) {
  return `insight-task:${task.id}` + (task.failureOperationId ? ':' + task.failureOperationId : '')
}

export function useInsightTaskFailureNotices(tasks: readonly AnalysisTask[]) {
  const unresolved = useMemo(() => new Set(tasks.filter(insightTaskFailed).map(insightTaskFailureKey)), [tasks])
  const resolve = useUnresolvedExceptionNotices(unresolved)
  return useEffectEvent((snapshot: AnalysisTask) => {
    if (insightTaskFailed(snapshot)) return
    const previous = tasks.find(task => task.id === snapshot.id)
    // 恢复与下一次失败可能在同一次渲染前到达。
    if (previous && insightTaskFailed(previous) && snapshot.eventSequence > previous.eventSequence) resolve?.(insightTaskFailureKey(previous))
  })
}

function InsightFailureBody({ text, operationId, failedAt }: { text: string; operationId?: string; failedAt?: number | null }) {
  const body = useRef<HTMLParagraphElement>(null)
  const clampedHeight = useRef(0)
  const bodyId = useId()
  const [expanded, setExpanded] = useState(false)
  const [overflows, setOverflows] = useState<boolean | null>(null)
  const [copyState, setCopyState] = useState<'idle' | 'pending' | 'copied' | 'failed'>('idle')
  const [opening, setOpening] = useState(false)
  const [error, setError] = useState('')
  const open = window.whomi?.operationDiagnostics?.openInsightLog
  const time = failedAt != null ? new Date(failedAt) : undefined
  const long = overflows ?? (text.length > 180 || text.split(/\r\n|[\n\r]/).length > 3)
  useLayoutEffect(() => {
    const element = body.current
    if (!element) return
    const measure = () => {
      let limit = element.clientHeight
      if (limit === 0) {
        setOverflows(null)
        return
      }
      if (expanded) {
        const threeLines = Math.round(parseFloat(getComputedStyle(element).lineHeight) * 3)
        limit = Number.isFinite(threeLines) && threeLines > 0 ? threeLines : clampedHeight.current
        if (limit === 0) return
      }
      const clipped = element.scrollHeight > limit
      if (!expanded && clipped) clampedHeight.current = limit
      setOverflows(clipped)
      if (expanded && !clipped) setExpanded(false)
    }
    measure()
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(measure) : undefined
    observer?.observe(element)
    window.addEventListener('resize', measure)
    return () => { observer?.disconnect(); window.removeEventListener('resize', measure) }
  }, [text, expanded])
  useEffect(() => {
    if (copyState !== 'copied') return
    const timer = window.setTimeout(() => setCopyState('idle'), 2000)
    return () => window.clearTimeout(timer)
  }, [copyState])
  const copy = async () => {
    setCopyState('pending')
    try { await navigator.clipboard.writeText(text); setCopyState('copied') }
    catch { setCopyState('failed') }
  }
  const openLog = async () => {
    if (!open || !operationId) return
    setOpening(true)
    setError('')
    try { await open(operationId) }
    catch (cause) { setError(presentDiagnosticFailure(cause)) }
    finally { setOpening(false) }
  }
  return <div className="insight-notice-body">
    <p ref={body} id={bodyId} className="insight-notice-message" data-expanded={expanded}>{text}</p>
    {long && <button className="insight-notice-link" type="button" aria-expanded={expanded} aria-controls={bodyId}
      onClick={() => setExpanded(value => !value)}>{expanded ? '收起' : '展开全文'}</button>}
    {time && Number.isFinite(time.getTime()) && <time dateTime={time.toISOString()}>{time.toLocaleString('zh-CN', { hour12: false })}</time>}
    <div className="insight-notice-actions">
      <button type="button" className="insight-notice-link" disabled={copyState === 'pending'} aria-live="polite" onClick={() => void copy()}>
        {copyState === 'copied' ? '已复制' : '复制错误'}
      </button>
      {operationId && <button type="button" className="insight-notice-link" disabled={!open || opening} onClick={() => void openLog()}>打开本次操作日志</button>}
    </div>
    {copyState === 'failed' && <span role="alert">复制失败，可选中正文手动复制。</span>}
    {error && <span role="alert">{error}</span>}
  </div>
}

export function InsightFailureNotice({ task, actionFailure, className }: {
  task: AnalysisTask; actionFailure?: { detail: string; operation?: OperationFailure; attempt?: number }; className?: string
}) {
  const error = actionFailure?.detail ?? task.error
  const failureAtMs = actionFailure ? actionFailure.operation?.failureAtMs : task.failureAtMs
  const failureOperationId = actionFailure ? actionFailure.operation?.operationId : task.failureOperationId
  const noticeKey = actionFailure ? `insight-action:${task.id}:${failureOperationId ?? ''}:${failureAtMs ?? actionFailure.attempt}` : insightTaskFailureKey(task)
  const body = useMemo(() => <InsightFailureBody key={noticeKey + ':' + error} text={error?.trim() ? error : UNKNOWN_ERROR_MESSAGE}
    failedAt={failureAtMs} operationId={failureOperationId} />, [noticeKey, error, failureAtMs, failureOperationId])
  return <ExceptionNotice title={`洞察 ${insightTaskNumber(task)} ${actionFailure ? '操作失败' : '生成失败'}`} body={body}
    noticeKey={noticeKey} className={className} />
}

export function formatInsightDate(value: number, timezone?: string) {
  return new Intl.DateTimeFormat('sv-SE', { year: 'numeric', month: '2-digit', day: '2-digit', timeZone: timezone }).format(value).replaceAll('-', '.')
}

export function formatInsightRange(start?: number | null, end?: number | null, timezone?: string) {
  return start == null || end == null ? '时间未记录' : formatInsightDate(start, timezone) + '—' + formatInsightDate(end, timezone)
}

export function insightReportRange(task: AnalysisTask) {
  const timezone = task.timezone ?? (task.scope?.kind === 'dates' ? task.scope.timezone : undefined)
  return formatInsightRange(task.sourceStartTimeMs, task.sourceEndTimeMs, timezone)
}

export function insightRange(task: AnalysisTask) {
  if (task.scope?.kind === 'dates') return task.scope.startDate.replaceAll('-', '.') + '—' + task.scope.endDate.replaceAll('-', '.')
  return insightReportRange(task)
}

export function insightCompletedAt(value?: number | null) {
  const time = value == null ? '' : new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false }).format(value)
  return value == null ? '时间未记录' : formatInsightDate(value) + ' ' + time
}

export function insightTaskTitle(task: AnalysisTask) {
  return task.title ?? defaultInsightTitle
}

export function insightTaskNumber(task: AnalysisTask) {
  return '#' + task.id
}

export const known = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0

export function useInsightRunDuration(task?: AnalysisTask) {
  const sampledAt = task?.state === 'running' && task.valid ? task.elapsedSampledAtMs : undefined
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    if (sampledAt === undefined) return
    setNow(Date.now())
    const interval = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(interval)
  }, [sampledAt])
  const elapsed = task?.elapsedMs
  return sampledAt === undefined || elapsed === undefined ? elapsed : elapsed + Math.max(0, now - sampledAt)
}

export function insightElapsed(milliseconds?: number) {
  if (!known(milliseconds)) return '—'
  const elapsed = Math.floor(milliseconds / 1000)
  const minutes = Math.floor(elapsed / 60)
  return String(minutes).padStart(2, '0') + ':' + String(elapsed % 60).padStart(2, '0')
}

export function insightSpeed(count: number | undefined, milliseconds?: number) {
  return known(milliseconds) && milliseconds > 0 && known(count) && count > 0
    ? formatInsightNumber(count * 1000 / milliseconds) + ' 消息数/s' : '—'
}

export function insightPercentage(count?: number, total?: number) {
  return known(count) && known(total) && total > 0 ? Math.min(100, count / total * 100) : undefined
}

export function InsightRing({ percentage }: { percentage?: number }) {
  return <svg className="memory-coverage-ring" viewBox="0 0 24 24" aria-hidden="true">
    <circle className="memory-ring-track" cx="12" cy="12" r="9" />
    <circle className="memory-ring-value" cx="12" cy="12" r="9" pathLength="100" strokeDasharray={`${percentage ?? 0} 100`} transform="rotate(-90 12 12)" />
  </svg>
}

export function InsightStatus({ status }: { status: '排队中' | '生成中' | '已暂停' | '生成失败' | '已完成' | '正在暂停' | '正在重试' | '正在继续' | '已停止' }) {
  return <span className="insight-status" data-status={status} role="status">
    {status === '已暂停' ? <Pause aria-hidden="true" /> : status === '生成失败' ? <CircleAlert aria-hidden="true" />
      : status === '已完成' ? <Check aria-hidden="true" /> : <span className="insight-status-dot" aria-hidden="true" />}
    {status}
  </span>
}

export function InsightTaskDetails({ usage, range, outputSpeed }: { usage?: AnalysisUsage; range?: string; outputSpeed?: number }) {
  const [open, setOpen] = useState(false)
  const id = useId()
  const cacheRead = usage?.cacheReadTokens
  const cacheWrite = usage?.cacheWriteTokens
  const input = usage?.totalInputTokens ?? (known(usage?.inputTokens) ? usage.inputTokens + (cacheRead ?? 0) + (cacheWrite ?? 0) : undefined)
  const computed = known(usage?.outputTokens) && known(usage.durationMs) && usage.durationMs > 0
    ? usage.outputTokens * 1000 / usage.durationMs : outputSpeed ?? usage?.outputTokensPerSecond
  return <div className="insight-task-details">
    <button type="button" className="insight-details-toggle" aria-expanded={open} aria-controls={id} onClick={() => setOpen(value => !value)}>
      详情<ChevronDown aria-hidden="true" />
    </button>
    <div id={id} hidden={!open}>
      <dl className="insight-usage" role="group" aria-label="分析用量">
        {range && <div className="insight-detail-wide"><dt>分析范围</dt><dd>{range}</dd></div>}
        <div><dt>输入 token</dt><dd>{known(input) ? formatInsightNumber(input) : '—'}</dd></div>
        <div><dt>输出 token</dt><dd>{known(usage?.outputTokens) ? formatInsightNumber(usage.outputTokens) : '—'}</dd></div>
        <div className="insight-detail-wide"><dt>平均输出速度</dt><dd>{known(computed) ? formatInsightNumber(computed) + ' token/秒' : '—'}</dd></div>
        <div><dt>缓存读取</dt><dd>{known(cacheRead) ? formatInsightNumber(cacheRead) + ' token' : '—'}</dd></div>
        <div><dt>缓存写入</dt><dd>{known(cacheWrite) ? formatInsightNumber(cacheWrite) + ' token' : '—'}</dd></div>
      </dl>
    </div>
  </div>
}

export function InsightTaskModel({ task, model }: { task?: AnalysisTask; model?: string }) {
  return <dl className="insight-task-model">
    <div><dt>分析模型</dt><dd>{task?.modelIdentity?.label || task?.modelId || model || '—'}</dd></div>
    <div><dt>思考强度</dt><dd>{task ? thinkingLevelLabel(task.thinkingLevel) : '—'}</dd></div>
  </dl>
}
