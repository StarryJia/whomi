import Input from 'antd/es/input'
import Radio from 'antd/es/radio'
import { useId } from 'react'
import { insightScopeTooLargeMessage, isInsightScope, MAX_INSIGHT_MESSAGES, type InsightScope } from '../../shared/conversation-insights'
import { formatInsightDate, formatInsightRange } from './insight-task'

const localTimezone = () => Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'

export function dateScope(start?: number | null, end?: number | null): Extract<InsightScope, { kind: 'dates' }> {
  const timezone = localTimezone()
  return {
    kind: 'dates', timezone,
    startDate: start == null ? '' : formatInsightDate(start, timezone).replaceAll('.', '-'),
    endDate: end == null ? '' : formatInsightDate(end, timezone).replaceAll('.', '-'),
  }
}

export function InsightScopeFields({ value, onChange, count, start, end, loading, available }: {
  value: InsightScope
  onChange: (scope: InsightScope) => void
  count?: number
  start?: number | null
  end?: number | null
  loading?: boolean
  available: boolean
}) {
  const id = useId()
  const reversed = value.kind === 'dates' && !!value.startDate && !!value.endDate && value.startDate > value.endDate
  return <fieldset className="insight-scope">
    <legend>范围</legend>
    <Radio.Group block name={id} value={value.kind} onChange={event => onChange(event.target.value === 'all' ? { kind: 'all' } : dateScope(start, end))}>
      <Radio value="all">全部记录</Radio>
      <Radio value="dates">日期范围</Radio>
    </Radio.Group>
    {value.kind === 'dates' ? <div className="insight-date-inputs">
      <label>开始日期<Input type="date" status={reversed ? 'error' : undefined} value={value.startDate} onChange={event => onChange({ ...value, startDate: event.currentTarget.value })}
        aria-invalid={reversed || undefined} aria-describedby={reversed ? id + '-dates' : undefined} /></label>
      <label>结束日期<Input type="date" status={reversed ? 'error' : undefined} value={value.endDate} onChange={event => onChange({ ...value, endDate: event.currentTarget.value })}
        aria-invalid={reversed || undefined} aria-describedby={reversed ? id + '-dates' : undefined} /></label>
    </div> : start != null && end != null && <p className="analysis-description">{formatInsightRange(start, end)}</p>}
    {reversed && <p role="alert" id={id + '-dates'} className="conversation-error">开始日期不能晚于结束日期，请调整。</p>}
    {!reversed && isInsightScope(value) && <div aria-busy={loading}>
      {count !== undefined && <p className="analysis-description">{count.toLocaleString('zh-CN')} 条消息</p>}
      {count !== undefined && count > MAX_INSIGHT_MESSAGES && <p role="alert" className="conversation-error">{insightScopeTooLargeMessage}</p>}
      {count === 0 && available && <p className="analysis-description">此范围没有消息，请调整日期。</p>}
    </div>}
  </fieldset>
}
