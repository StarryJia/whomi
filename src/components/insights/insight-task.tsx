import Progress from 'antd/es/progress'
import Collapse from 'antd/es/collapse'
import Descriptions from 'antd/es/descriptions'
import Tag from 'antd/es/tag'
import { Check, Copy, FolderOpen } from 'lucide-react'
import { ActionRow, Button, IconButton, Tooltip } from '../../../packages/whomi-ui'
import { useEffect, useEffectEvent, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { AnalysisTask, AnalysisUsage } from '../../shared/ai-contract'
import type { OperationFailure } from '../../shared/operation-diagnostics'
import { presentDiagnosticFailure, UNKNOWN_ERROR_MESSAGE } from '../../shared/failure-presentation'
import { insightTaskNumber } from '../../shared/conversation-insights'
export { formatInsightDate, formatInsightRange, insightReportRange, insightRange, insightCompletedAt, insightTaskTitle, insightTaskNumber } from '../../shared/conversation-insights'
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
  const copied = copyState === 'copied'
  const copyLabel = copied ? '已复制' : '复制错误'
  return <div className="insight-notice-body">
    <p ref={body} id={bodyId} className="insight-notice-message" data-expanded={expanded}>{text}</p>
    {long && <Button type="link" size="small" className="insight-notice-link" aria-expanded={expanded} aria-controls={bodyId}
      onClick={() => setExpanded(value => !value)}>{expanded ? '收起' : '展开全文'}</Button>}
    {time && Number.isFinite(time.getTime()) && <time dateTime={time.toISOString()}>{time.toLocaleString('zh-CN', { hour12: false })}</time>}
    <ActionRow className="insight-notice-actions" role="group" aria-label="错误操作">
      {operationId && <Button icon={<FolderOpen size={16} aria-hidden="true" />} disabled={!open || opening}
        onClick={() => void openLog()}>定位本次操作日志</Button>}
      <Tooltip title={copied ? null : copyLabel} placement="right" trigger={['hover', 'focus']} styles={{ root: { pointerEvents: 'none' } }}
        getPopupContainer={node => node.closest<HTMLElement>('[data-exception-notices]') ?? document.body}>
        <IconButton type="default" aria-label={copyLabel} disabled={copyState === 'pending'}
          icon={copied ? <Check size={16} aria-hidden="true" /> : <Copy size={16} aria-hidden="true" />} onClick={() => void copy()} />
      </Tooltip>
      {copied && <span role="status">已复制</span>}
    </ActionRow>
    {copyState === 'failed' && <span role="alert">复制失败，可选中正文手动复制。</span>}
    {error && <span role="alert">{error}</span>}
  </div>
}

const restartAction = '请在原会话中选择「再次洞察」。'
function restartFailureText(error: string) {
  if (error.endsWith(restartAction)) return error
  const obsoleteAction = /(?:^|[，。])请(?!求)(?=[^。]*(?:继续|重试|再试|接续模型|重新(?:开始|发起)洞察))/
  const reason = error.split(obsoleteAction, 1)[0].trim().replace(/[。，]$/, '')
  return reason ? reason + '，' + restartAction : restartAction
}

export function InsightFailureNotice({ task, actionFailure, className }: {
  task: AnalysisTask; actionFailure?: { detail: string; operation?: OperationFailure; attempt?: number; restartRequired?: boolean }; className?: string
}) {
  const restart = actionFailure ? actionFailure.restartRequired : task.restartRequired
  const error = restart && task.error && (!actionFailure || actionFailure.detail === restartAction)
    ? restartFailureText(task.error) : actionFailure?.detail ?? task.error
  const failureAtMs = actionFailure ? actionFailure.operation?.failureAtMs : task.failureAtMs
  const failureOperationId = actionFailure ? actionFailure.operation?.operationId : task.failureOperationId
  const noticeKey = actionFailure ? `insight-action:${task.id}:${failureOperationId ?? ''}:${failureAtMs ?? actionFailure.attempt}` : insightTaskFailureKey(task)
  const body = useMemo(() => <InsightFailureBody key={noticeKey + ':' + error} text={error?.trim() ? error : UNKNOWN_ERROR_MESSAGE}
    failedAt={failureAtMs} operationId={failureOperationId} />, [noticeKey, error, failureAtMs, failureOperationId])
  return <ExceptionNotice title={`洞察 ${insightTaskNumber(task)} ${actionFailure ? '操作失败' : '生成失败'}`} body={body}
    noticeKey={noticeKey} className={className} />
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

export function InsightRing({ percentage, size }: { percentage?: number; size: number }) {
  return <Progress className="memory-coverage-ring" type="circle" size={size} showInfo={false} aria-hidden="true"
    percent={percentage ?? 0} strokeColor="var(--focus)" strokeWidth={10} status="normal" />
}

export function InsightStatus({ status }: { status: '排队中' | '生成中' | '已暂停' | '生成失败' | '已完成' | '正在暂停' | '正在重试' | '正在继续' | '已停止' | '需重新生成' }) {
  const color = status === '生成失败' || status === '需重新生成' ? 'error'
    : status === '已完成' ? 'success' : status === '已暂停' || status === '已停止' ? 'warning'
      : status === '排队中' ? 'default' : 'processing'
  return <Tag className="insight-status" variant="filled" color={color} role="status">{status}</Tag>
}

export function InsightTaskDetails({ usage, range, outputSpeed }: { usage?: AnalysisUsage; range?: string; outputSpeed?: number }) {
  const cacheRead = usage?.cacheReadTokens
  const cacheWrite = usage?.cacheWriteTokens
  const input = usage?.totalInputTokens ?? (known(usage?.inputTokens) ? usage.inputTokens + (cacheRead ?? 0) + (cacheWrite ?? 0) : undefined)
  const computed = known(usage?.outputTokens) && known(usage.durationMs) && usage.durationMs > 0
    ? usage.outputTokens * 1000 / usage.durationMs : outputSpeed ?? usage?.outputTokensPerSecond
  return <Collapse className="insight-task-details" size="small" expandIconPlacement="end" items={[{
    key: 'usage',
    label: '详情',
    children: <Descriptions className="insight-usage" role="group" aria-label="分析用量" size="small" column={2} colon={false} items={[
      ...(range ? [{ key: 'range', label: '分析范围', children: range, span: 2 }] : []),
      { key: 'input', label: '输入 token', children: known(input) ? formatInsightNumber(input) : '—' },
      { key: 'output', label: '输出 token', children: known(usage?.outputTokens) ? formatInsightNumber(usage.outputTokens) : '—' },
      { key: 'speed', label: '平均输出速度', children: known(computed) ? formatInsightNumber(computed) + ' token/秒' : '—', span: 2 },
      { key: 'read', label: '缓存读取', children: known(cacheRead) ? formatInsightNumber(cacheRead) + ' token' : '—' },
      { key: 'write', label: '缓存写入', children: known(cacheWrite) ? formatInsightNumber(cacheWrite) + ' token' : '—' },
    ]} />,
  }]} />
}

export function InsightTaskModel({ task, model, replacing }: { task?: AnalysisTask; model?: string; replacing?: boolean }) {
  return <Descriptions className="insight-task-model" column={{ xs: 1, sm: 2 }} size="small" colon={false} items={[
    { key: 'model', label: replacing ? '已用模型' : '分析模型', children: task?.modelIdentity?.label || task?.modelId || model || '—' },
    { key: 'thinking', label: '思考强度', children: task ? thinkingLevelLabel(task.thinkingLevel) : '—' },
  ]} />
}
