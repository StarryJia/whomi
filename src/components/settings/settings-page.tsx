import { Tabs } from '../../../packages/whomi-ui'
import Button from '../ui/button'
import { useCallback, useEffect, useImperativeHandle, useLayoutEffect, useRef, useState, type Ref } from 'react'
import { ArrowLeft, ChevronDown, Database, Info, MessageSquareText, Server, TextQuote } from 'lucide-react'
import { ExceptionNotice, useExceptionNoticeLayer } from '../ui/exception-notices'
import type { SettingsApi, SettingsSnapshot } from '../../shared/settings-contract'
import { ModelServices } from './model-services'
import { SettingHelp } from './setting-help'
import { MessageProcessing } from './message-processing'
import { AboutWhomi } from './about-whomi'
import { StorageSettings } from './storage-settings'
import { SystemPrompts } from './system-prompts'
import { errorText, type LeaveGuard } from './common'
import './settings.css'
import './model-services.css'
import './message-processing.css'
import './about-whomi.css'
import './cherry-settings.css'

const categories = [
  { id: 'models', label: '模型服务', icon: Server },
  { id: 'messages', label: '消息处理', icon: MessageSquareText },
  { id: 'prompts', label: '系统提示词', icon: TextQuote },
  { id: 'storage', label: '数据存储', icon: Database },
  { id: 'about', label: '关于 Whomi', icon: Info },
] as const
type Category = typeof categories[number]['id']

export function SettingsPage({ api, onClose, onChanged, leaveRef, onLockChange }: {
  api: SettingsApi
  onClose: () => void
  onChanged?: () => void
  leaveRef?: Ref<LeaveGuard>
  onLockChange?: (locked: boolean) => void
}) {
  const [snapshot, setSnapshot] = useState<SettingsSnapshot | null>(null)
  const [error, setError] = useState('')
  const [category, setCategory] = useState<Category>('models')
  const [menuOpen, setMenuOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [restartRequired, setRestartRequired] = useState(false)
  const guard = useRef<LeaveGuard | null>(null)
  const main = useRef<HTMLDivElement>(null)
  const heading = useRef<HTMLHeadingElement>(null)
  const header = useRef<HTMLElement>(null)
  useExceptionNoticeLayer(header)
  const registerGuard = useCallback((next: LeaveGuard | null) => { guard.current = next }, [])
  const load = useCallback(async () => {
    setError('')
    try { setSnapshot(await api.get()) } catch (cause) { setError(errorText(cause)) }
  }, [api])
  useEffect(() => { void load() }, [load])
  const locked = busy || restartRequired
  const navigate = useCallback((action: () => void) => {
    if (locked) return
    if (guard.current) guard.current(action)
    else action()
  }, [locked])
  useImperativeHandle(leaveRef, () => navigate, [navigate])
  useLayoutEffect(() => { onLockChange?.(locked) }, [locked, onLockChange])
  useEffect(() => { heading.current?.focus({ preventScroll: true }) }, [])
  function changeCategory(next: Category) {
    if (next === category) { setMenuOpen(false); return }
    navigate(() => { setCategory(next); setMenuOpen(false); requestAnimationFrame(() => main.current?.focus({ preventScroll: true })) })
  }
  const changed = () => onChanged?.()
  const categoryLabel = categories.find(item => item.id === category)!.label
  const panel = <div ref={main} role="region" aria-label={categoryLabel} tabIndex={-1} className="sp-main">
      {category === 'about' && <AboutWhomi api={api} debug={snapshot?.debug} onDebug={debug => setSnapshot(current => current && { ...current, debug })} onBusy={setBusy} />}
      {category === 'storage' && <StorageSettings api={api} canManageData={!!snapshot} onBusy={setBusy} onRestartRequired={setRestartRequired} />}
      {!snapshot ? <div className="settings-load">{error ? <><ExceptionNotice title="无法读取设置" detail={error} /><Button className="ms-button" onClick={() => void load()}>重新读取设置</Button></> : <p role="status">正在读取设置…</p>}</div> : <>
      {category === 'models' && <ModelServices api={api} snapshot={snapshot} setSnapshot={setSnapshot} onChanged={changed} registerGuard={registerGuard} onBusy={setBusy} />}
      {category === 'messages' && <MessageProcessing api={api} value={snapshot.processing} onSaved={processing => { setSnapshot(current => current && { ...current, processing }); changed() }} onBusy={setBusy} />}
      {category === 'prompts' && <SystemPrompts api={api} registerGuard={registerGuard} onBusy={setBusy} />}
    </>}</div>
  return <div className="settings-page">
    <header ref={header} className="sp-header sp-sidebar" data-inline-notices>
      <div className="sp-heading-row">
        <Button className="sp-return" disabled={locked} onClick={() => navigate(onClose)}><ArrowLeft size={16} aria-hidden="true" />返回</Button>
        <h1 ref={heading} tabIndex={-1}>设置</h1>
        {category === 'messages' && <SettingHelp name={categoryLabel}>在发送给模型前整理聊天内容、处理隐私信息，聊天原文不变。</SettingHelp>}
        {category === 'storage' && <SettingHelp name={categoryLabel}>选择会话记录和分析数据的保存位置。</SettingHelp>}
        <Button className="sp-category-toggle" aria-description={categoryLabel} aria-expanded={menuOpen} aria-controls="settings-navigation" onClick={() => setMenuOpen(value => !value)}>分类<ChevronDown size={16} aria-hidden="true" /></Button>
      </div>
    </header>
    <Tabs id="settings-navigation" className={menuOpen ? 'sp-navigation is-open' : 'sp-navigation'}
      activeKey={category} onTabClick={key => changeCategory(key as Category)} animated={false} destroyOnHidden
      tabBarGutter={24} items={categories.map(({ id, label, icon: Icon }) => ({
        key: id, label, icon: <Icon aria-hidden="true" size={16} />, disabled: locked, children: category === id ? panel : null,
      }))} />
  </div>
}
