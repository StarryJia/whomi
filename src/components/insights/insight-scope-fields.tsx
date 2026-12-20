import Alert from 'antd/es/alert'
import Form from 'antd/es/form'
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
    {value.kind === 'dates' ? <Form component={false} layout="vertical">
      <div className="insight-date-inputs">
        {(['startDate', 'endDate'] as const).map(field => <Form.Item key={field} htmlFor={id + field}
          label={field === 'startDate' ? '开始日期' : '结束日期'} style={{ marginBottom: 0 }}>
          <Input type="date" id={id + field} status={reversed ? 'error' : undefined} value={value[field]}
            onChange={event => onChange({ ...value, [field]: event.currentTarget.value })}
            aria-invalid={reversed || undefined} aria-describedby={reversed ? id + '-dates' : undefined} />
        </Form.Item>)}
      </div>
    </Form> : start != null && end != null && <p className="analysis-description">{formatInsightRange(start, end)}</p>}
    {reversed && <Alert type="error" showIcon id={id + '-dates'} title="开始日期不能晚于结束日期，请调整。" />}
    {!reversed && isInsightScope(value) && <div aria-busy={loading}>
      {count !== undefined && <p className="analysis-description">{count.toLocaleString('zh-CN')} 条消息</p>}
      {count !== undefined && count > MAX_INSIGHT_MESSAGES && <Alert type="warning" showIcon title={insightScopeTooLargeMessage} />}
      {count === 0 && available && <p className="analysis-description">此范围没有消息，请调整日期。</p>}
    </div>}
  </fieldset>
}
