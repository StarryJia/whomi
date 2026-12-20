import Alert from 'antd/es/alert'
import { ReadingCard } from '../../../packages/whomi-ui'
import Button from '../ui/button'
import Input from 'antd/es/input'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { ChevronDown, Minus, Plus } from 'lucide-react'
import { defaultProcessing, redactionRules, type ProcessingSettings, type RedactionRule, type SettingsApi } from '../../shared/settings-contract'
import { CheckBox, errorText, Modal, Switch } from './common'
import { SettingHelp } from './setting-help'

const ruleGroups = [
  { id: 'credentials', label: '密码与访问凭据', rules: [{ id: 'password', label: '普通密码' }, { id: 'key', label: '已知前缀的接口密钥' }, { id: 'token', label: 'Bearer 授权令牌' }] },
  { id: 'contact', label: '通用联系方式', rules: [{ id: 'email', label: '电子邮箱' }] },
  { id: 'finance', label: '通用金融信息', rules: [{ id: 'credit-card', label: '信用卡号' }] },
  { id: 'network', label: '通用网络信息', rules: [{ id: 'ipv4', label: 'IPv4 地址' }, { id: 'url', label: '网址' }] },
  { id: 'china', label: '中国大陆', rules: [{ id: 'mobile', label: '手机号' }, { id: 'identity', label: '身份证号' }, { id: 'bank-card', label: '银行卡号' }, { id: 'landline', label: '座机号' }] },
] as const

type SwitchKey = 'clean' | 'merge' | 'denoise' | 'anonymize' | 'redact'

function Setting({ title, description, checked, busy, onChange, children, feedback }: {
  title: string; description: string; checked: boolean; busy: boolean
  onChange: () => void; children?: ReactNode; feedback?: ReactNode
}) {
  return <section className="mp-setting" aria-label={title}>
    <div className="mp-setting-top">
      <div className="setting-name"><h4>{title}</h4><SettingHelp name={title}>{description}</SettingHelp></div>
      <Switch label={title} checked={checked} disabled={busy} onChange={onChange} />
    </div>
    {feedback}
    {checked && children && <div className="mp-setting-detail">{children}</div>}
  </section>
}

export function MessageProcessing({ api, value, onSaved, onBusy }: { api: SettingsApi; value: ProcessingSettings; onSaved: (next: ProcessingSettings) => void; onBusy: (busy: boolean) => void }) {
  const [current, setCurrent] = useState(value)
  const [seconds, setSeconds] = useState(String(value.mergeSeconds))
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState<{ target: string; value: ProcessingSettings; message: string } | null>(null)
  const [restore, setRestore] = useState(false)
  const [expanded, setExpanded] = useState(new Set(['contact', 'china']))
  const saved = useRef(value)
  const saving = useRef(false)
  useEffect(() => { onBusy(busy); return () => onBusy(false) }, [busy, onBusy])
  const numericSeconds = Number(seconds)
  const validSeconds = seconds.trim() !== '' && Number.isSafeInteger(numericSeconds) && numericSeconds >= 1 && numericSeconds <= 600
  async function save(next: ProcessingSettings, target: string) {
    if (saving.current) return
    saving.current = true; setBusy(true); setFailed(null); setCurrent(next)
    try { const result = await api.saveProcessing(next); saved.current = result; setCurrent(result); setSeconds(String(result.mergeSeconds)); onSaved(result) }
    catch (cause) { setCurrent(saved.current); setSeconds(String(saved.current.mergeSeconds)); setFailed({ target, value: next, message: errorText(cause) }) }
    finally { saving.current = false; setBusy(false) }
  }
  function feedback(target: string) {
    if (failed?.target !== target) return null
    return <Alert className="settings-save-error" type="error" showIcon title={failed.message}
      action={<Button className="ms-button" disabled={busy} onClick={() => void save(failed.value, target)}>重试保存</Button>} />
  }
  function switchProps(key: SwitchKey) {
    return { checked: current[key], busy, feedback: feedback(key), onChange: () => void save({ ...current, [key]: !current[key] }, key) }
  }
  const toggleRule = (rule: RedactionRule) => void save({ ...current, rules: current.rules.includes(rule) ? current.rules.filter(item => item !== rule) : [...current.rules, rule] }, rule)
  function saveSeconds() { if (validSeconds && numericSeconds !== current.mergeSeconds) void save({ ...current, mergeSeconds: numericSeconds }, 'seconds') }
  return <div className="mp-page"><header className="mp-page-heading"><div className="setting-name"><h2 tabIndex={-1}>消息处理</h2><SettingHelp name="消息处理">在发送给模型前整理聊天内容、处理隐私信息，聊天原文不变。</SettingHelp></div></header>
    <span className="mp-visually-hidden" role="status">{busy ? '正在保存…' : ''}</span>
    <ReadingCard className="mp-group" role="region" aria-labelledby="processing-material" title={<h3 id="processing-material">整理材料</h3>}>
      <Setting title="数据清洗" description="整理分享卡片中的链接、小程序等内容。" {...switchProps('clean')} />
      <Setting title="合并连续发言" description="将同一人连续发送的文字合并后交给模型，减少重复的昵称和时间。查看原始聊天时，每条消息仍单独显示。" {...switchProps('merge')}>
        <div className="setting-name mp-field-label"><label htmlFor="settings-merge-seconds">合并时间窗口</label><SettingHelp name="合并时间窗口">从每段第一条消息开始计时，可设为 1～600 秒。</SettingHelp></div>
        <div className="mp-number-row"><div className="mp-number-field">
          <Button type="text" className="mp-icon-button" aria-label="减少合并时间窗口 1 秒" disabled={busy || !validSeconds || numericSeconds <= 1} onClick={() => { const next = numericSeconds - 1; setSeconds(String(next)); void save({ ...current, mergeSeconds: next }, 'seconds') }}><Minus size={16} /></Button>
          <Input variant="borderless" id="settings-merge-seconds" type="number" inputMode="numeric" min={1} max={600} step={1} value={seconds} disabled={busy}
            aria-invalid={!validSeconds} aria-describedby={validSeconds ? 'settings-merge-unit' : 'settings-merge-unit settings-merge-error'}
            onChange={event => setSeconds(event.target.value)} onBlur={saveSeconds} onKeyDown={event => { if (event.key === 'Enter') saveSeconds() }} />
          <Button type="text" className="mp-icon-button" aria-label="增加合并时间窗口 1 秒" disabled={busy || !validSeconds || numericSeconds >= 600} onClick={() => { const next = numericSeconds + 1; setSeconds(String(next)); void save({ ...current, mergeSeconds: next }, 'seconds') }}><Plus size={16} /></Button>
        </div><span id="settings-merge-unit">秒</span></div>
        {!validSeconds && <p id="settings-merge-error" className="mp-error" role="alert">请输入 1～600 的整数秒数。</p>}
        {feedback('seconds')}
      </Setting>
      <Setting title="智能去噪" description="过滤空内容和没有正文的系统占位消息，保留语气、否定和表情。" {...switchProps('denoise')} />
    </ReadingCard>
    <ReadingCard className="mp-group" role="region" aria-labelledby="processing-privacy" title={<h3 id="processing-privacy">隐私处理</h3>}>
      <Setting title="昵称匿名化" description="仅将发送者昵称替换为人物编号。正文中的姓名会原样发给模型。" {...switchProps('anonymize')} />
      <Setting title="数据脱敏" description="按所选规则遮盖敏感信息。规则可能漏掉部分内容，使用云模型前请确认发送范围。" {...switchProps('redact')}>
        <div className="mp-rules-toolbar"><span className="mp-selected-count" aria-live="polite">已选 {current.rules.length}/{redactionRules.length} 项</span><Button type="link" disabled={busy} onClick={() => setRestore(true)}>恢复默认规则</Button></div>
        {feedback('restore')}
        <div className="mp-rule-list">{ruleGroups.map(group => {
          const count = group.rules.filter(rule => current.rules.includes(rule.id)).length
          return <fieldset className="mp-rule-group" key={group.id} disabled={busy}><legend className="mp-visually-hidden">{group.label}</legend><div className="mp-rule-group-heading"><CheckBox checked={count === group.rules.length} mixed={count > 0 && count < group.rules.length} disabled={busy} onChange={() => { const ids = new Set<RedactionRule>(group.rules.map(rule => rule.id)); void save({ ...current, rules: count === group.rules.length ? current.rules.filter(rule => !ids.has(rule)) : [...new Set([...current.rules, ...ids])] }, group.id) }}>{group.label}</CheckBox><span className="mp-group-count">已选 {count}/{group.rules.length}</span><Button type="text" className="mp-icon-button" aria-label={`${expanded.has(group.id) ? '收起' : '展开'}${group.label}`} aria-expanded={expanded.has(group.id)} aria-controls={`settings-rules-${group.id}`} onClick={() => setExpanded(previous => { const next = new Set(previous); if (next.has(group.id)) next.delete(group.id); else next.add(group.id); return next })}><ChevronDown size={18} className={expanded.has(group.id) ? 'mp-chevron-open' : undefined} /></Button></div>{feedback(group.id)}{expanded.has(group.id) && <div className="mp-rule-items" id={`settings-rules-${group.id}`}>{group.rules.map(rule => <div className="mp-rule-item" key={rule.id}><CheckBox checked={current.rules.includes(rule.id)} disabled={busy} onChange={() => toggleRule(rule.id)}>{rule.label}</CheckBox>{rule.id === 'password' && <SettingHelp name={rule.label}>可遮盖同一条消息里明确标出的密码。单独发送的密码可能原样发给模型。</SettingHelp>}{feedback(rule.id)}</div>)}</div>}</fieldset>
        })}</div>
      </Setting>
    </ReadingCard>
    {restore && <Modal title="恢复默认规则" help="默认选中除网络地址和网址以外的规则。其他设置会保留。" onClose={() => setRestore(false)} busy={busy}><div className="ms-modal-body"><p>恢复默认的 {defaultProcessing.rules.length} 项规则？</p></div><footer className="ms-modal-footer"><Button className="ms-button" onClick={() => setRestore(false)}>取消</Button><Button type="primary" className="ms-button" onClick={() => { setRestore(false); void save({ ...current, rules: [...defaultProcessing.rules] }, 'restore') }}>确认恢复</Button></footer></Modal>}
  </div>
}
