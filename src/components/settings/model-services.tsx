// Adapted from Cherry Studio ProviderSettings, fixed revision f19aa72 (AGPL-3.0).
import { ReadingCard } from '../../../packages/whomi-ui'
import Empty from 'antd/es/empty'
import Form from 'antd/es/form'
import Button from '../ui/button'
import Input, { type InputRef } from 'antd/es/input'
import { useCallback, useEffect, useId, useMemo, useRef, useState, type Dispatch, type SetStateAction } from 'react'
import { usePaneDivider } from '../ui/pane-divider'
import { useRevealSelection } from '../ui/use-reveal-selection'
import { ExceptionNotice } from '../ui/exception-notices'
import * as ContextMenu from '@radix-ui/react-context-menu'
import * as DropdownMenu from '@radix-ui/react-dropdown-menu'
import { ArrowLeft, Check, Eye, EyeOff, Filter, Inbox, MoreVertical, Pencil, Plus, RefreshCw, Search, Trash2, UserPen, X } from 'lucide-react'
import type { Provider, ProviderInput, SettingsApi, SettingsModel, SettingsSnapshot } from '../../shared/settings-contract'
import { presetAccountId } from '../../shared/settings-contract'
import { listedCherryProviderPresets, type CherryProviderPreset } from '../../vendor/cherry-providers'
import { changePresetProtocol, PresetDetail, PresetLinks, ProviderAvatar, presetAccounts } from './provider-presets'
import { defaultModelProtocol, modelProtocols } from '../../shared/model-protocol'
import { errorText, isModelBusy, LeaveDialog, Modal, Switch, type LeaveGuard, type RegisterGuard } from './common'
import { ProtocolSelect, ProviderForm, providerErrors } from './provider-form'
import { ModelEditor, modelChanges, modelInput } from './model-editor'
import { ProviderAccount, unconfiguredAccount } from './chatgpt-account'
import { getSubscriptionId } from '../../shared/chatgpt-plan'
import { ModelPicker } from './model-picker'
import { SettingHelp } from './setting-help'
import { ProviderSettingsDrawer } from './cherry-primitives'
import { useAutoSave } from './use-auto-save'

const providerFilters = [
  { id: 'all', label: '全部' }, { id: 'enabled', label: '已启用' },
  { id: 'disabled', label: '已停用' }, { id: 'unconfigured', label: '未配置' },
]

export const providerInput = (provider: Provider): ProviderInput => ({ id: provider.id, name: provider.name, baseUrl: provider.baseUrl, protocol: provider.protocol ?? defaultModelProtocol, enabled: provider.enabled, ...(provider.image ? { image: provider.image } : {}), ...(provider.avatarId ? { avatarId: provider.avatarId } : {}), ...(provider.endpointUrls ? { endpointUrls: provider.endpointUrls } : {}), ...(provider.notes === undefined ? {} : { notes: provider.notes }) })
type Props = { api: SettingsApi; snapshot: SettingsSnapshot; setSnapshot: Dispatch<SetStateAction<SettingsSnapshot | null>>; onChanged: () => void; registerGuard: RegisterGuard; onBusy: (busy: boolean) => void }
const listedPresetAccounts = new Map(listedCherryProviderPresets.map(preset => [presetAccountId(preset.id), preset]))
const firstListedAccount = presetAccountId(listedCherryProviderPresets[0].id)

function ProviderListItem({ provider, selected, onSelect, onEdit, onNotes, onDelete }: { provider: Provider; selected: boolean; onSelect: () => void; onEdit: () => void; onNotes: () => void; onDelete: () => void }) {
  const openingPointerUp = useRef(false), openingTimer = useRef<number | null>(null), openingListener = useRef<(() => void) | null>(null)
  function clearOpeningPointerUp() { openingPointerUp.current = false; openingListener.current?.(); openingListener.current = null; if (openingTimer.current !== null) window.clearTimeout(openingTimer.current); openingTimer.current = null }
  useEffect(() => clearOpeningPointerUp, [])
  const items = [{ id: 'edit', label: '编辑', Icon: Pencil, action: onEdit }, { id: 'notes', label: '备注', Icon: UserPen, action: onNotes }, { id: 'delete', label: '删除', Icon: Trash2, action: onDelete }]
  if (getSubscriptionId(provider.id)) return <button type="button" className={`ms-provider ${selected ? 'is-selected' : ''}`} aria-label={provider.name} aria-pressed={selected} onClick={onSelect}>
    <ProviderAvatar name={provider.name} preset={presetAccounts.get(provider.id)} /><span className="ms-provider-copy"><strong>{provider.name}</strong></span>
    {provider.enabled && <span className="cherry-enabled-dot" aria-label="已启用" />}
  </button>
  return <ContextMenu.Root onOpenChange={open => { if (!open) clearOpeningPointerUp() }}><ContextMenu.Trigger asChild onContextMenu={() => {
    clearOpeningPointerUp(); openingPointerUp.current = true
    window.addEventListener('pointerup', clearOpeningPointerUp, { once: true }); openingListener.current = () => window.removeEventListener('pointerup', clearOpeningPointerUp)
    openingTimer.current = window.setTimeout(clearOpeningPointerUp, 1000)
  }}><div role="button" tabIndex={0} title={provider.notes || provider.name} aria-label={provider.name} aria-pressed={selected} className={`ms-provider ${selected ? 'is-selected' : ''}`} onClick={onSelect} onKeyDown={event => { if (event.target !== event.currentTarget) return; if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); onSelect() } }}>
    <ProviderAvatar name={provider.name} image={provider.image} avatarId={provider.avatarId} preset={presetAccounts.get(provider.id)} />
    <span className="ms-provider-copy"><strong>{provider.name}</strong></span>{provider.enabled && <span className="cherry-enabled-dot" aria-label="已启用" />}
    <DropdownMenu.Root><DropdownMenu.Trigger asChild><Button type="text" className="ms-icon cherry-provider-more" aria-label={`${provider.name}更多操作`} onClick={event => event.stopPropagation()}><MoreVertical size={14} /></Button></DropdownMenu.Trigger><DropdownMenu.Portal><DropdownMenu.Content className="cherry-context-menu" sideOffset={4} align="end">{items.map(({ id, label, Icon, action }) => <DropdownMenu.Item key={id} className="cherry-menu-item" data-destructive={id === 'delete'} onSelect={action}><Icon size={14} />{label}</DropdownMenu.Item>)}</DropdownMenu.Content></DropdownMenu.Portal></DropdownMenu.Root>
  </div></ContextMenu.Trigger><ContextMenu.Portal><ContextMenu.Content className="cherry-context-menu" onPointerUpCapture={event => {
    const opening = openingPointerUp.current; clearOpeningPointerUp()
    if (event.button === 2 || opening) { event.preventDefault(); event.stopPropagation() }
  }}>{items.map(({ id, label, Icon, action }) => <ContextMenu.Item key={id} className="cherry-menu-item" data-destructive={id === 'delete'} onSelect={action}><Icon size={14} />{label}</ContextMenu.Item>)}</ContextMenu.Content></ContextMenu.Portal></ContextMenu.Root>
}

function ProviderEditor({ api, provider, preset, onClose, onSaved }: { api: SettingsApi; provider?: Provider; preset?: CherryProviderPreset; onClose: () => void; onSaved: (value: Provider) => void }) {
  const [draft, setDraft] = useState<ProviderInput>(() => provider ? providerInput(provider) : {
    name: preset?.name ?? '', baseUrl: preset?.baseUrl ?? '', protocol: preset?.protocol ?? defaultModelProtocol,
    enabled: true, ...(preset && { presetId: preset.id }),
  })
  const [errors, setErrors] = useState<Record<string, string>>({}), [error, setError] = useState(''), [busy, setBusy] = useState(false)
  const id = useId()
  async function submit() { const validation = providerErrors(draft); setErrors(validation); if (Object.keys(validation).length) return; setBusy(true); setError(''); try { onSaved(await api.saveProvider(draft)); onClose() } catch (cause) { setError(errorText(cause)) } finally { setBusy(false) } }
  function changeDraft(next: ProviderInput) {
    setDraft(next)
    if (Object.keys(errors).length) setErrors(providerErrors(next))
  }
  const title = provider ? '编辑服务商' : preset ? '配置服务商' : '添加自定义服务商'
  const footer = <><Button className="ms-button" disabled={busy} onClick={onClose}>取消</Button>
    <Button type="primary" className="ms-button" disabled={busy} htmlType="submit" form={id}>{busy ? '保存中…' : '保存'}</Button></>
  const form = <form id={id} className="ms-form" noValidate onSubmit={event => { event.preventDefault(); void submit() }}>
    <ProviderForm draft={draft} provider={provider} preset={preset ?? (provider && presetAccounts.get(provider.id))} errors={errors} busy={busy} onChange={changeDraft} />
    {error && <ExceptionNotice title="无法保存服务商" detail={error} className="ms-error" />}</form>
  if (!provider && !preset) return <Modal title={title} onClose={onClose} busy={busy} className="custom-provider-dialog">
    <div className="ms-modal-body">{form}</div><footer className="ms-modal-footer">{footer}</footer></Modal>
  return <ProviderSettingsDrawer title={title} busy={busy} onClose={onClose} footer={footer}>{form}</ProviderSettingsDrawer>
}

function ProviderNotes({ api, provider, onSaved, onClose }: { api: SettingsApi; provider: Provider; onSaved: (value: Provider) => void; onClose: () => void }) {
  const [notes, setNotes] = useState(provider.notes ?? ''), [busy, setBusy] = useState(false), [error, setError] = useState('')
  return <Modal title="备注" onClose={onClose} busy={busy}><div className="ms-modal-body"><Input.TextArea className="cherry-notes" aria-label="服务商备注" maxLength={10000} value={notes} onChange={event => setNotes(event.target.value)} />{error && <ExceptionNotice title="无法保存服务商备注" detail={error} className="ms-error" />}</div><footer className="ms-modal-footer"><Button className="ms-button" disabled={busy} onClick={onClose}>取消</Button><Button type="primary" className="ms-button" disabled={busy} onClick={() => { setBusy(true); setError(''); void api.saveProvider({ ...providerInput(provider), notes }).then(value => { onSaved(value); onClose() }).catch(cause => setError(errorText(cause))).finally(() => setBusy(false)) }}>保存</Button></footer></Modal>
}

export function ModelServices({ api, snapshot, setSnapshot, onChanged, registerGuard, onBusy }: Props) {
  const listPane = usePaneDivider('providers')
  const configuredAccounts = [...snapshot.providers].sort((a, b) => Number(presetAccounts.has(a.id)) - Number(presetAccounts.has(b.id)))
  const [selectedId, setSelectedId] = useState(configuredAccounts[0]?.id ?? firstListedAccount), [showDetail, setShowDetail] = useState(false), [query, setQuery] = useState(''), [filter, setFilter] = useState('all')
  const [editor, setEditor] = useState<Provider | 'new' | 'preset' | null>(null), [notes, setNotes] = useState<Provider | null>(null), [removal, setRemoval] = useState<Provider | null>(null), [busy, setBusy] = useState(false), [error, setError] = useState(''), [stopRequired, setStopRequired] = useState(false)
  const detailGuard = useRef<LeaveGuard | null>(null), filterId = useId()
  const selectedPreset = listedPresetAccounts.get(selectedId)
  const selectedAccount = getSubscriptionId(selectedId)
  const provider = snapshot.providers.find(item => item.id === selectedId) ?? (selectedAccount && selectedPreset ? unconfiguredAccount(selectedAccount) : undefined)
  async function refreshCatalog(source: Provider) {
    const next = await api.get()
    const matchesSource = (item: Provider | undefined) => item?.id === source.id && item.baseUrl === source.baseUrl && item.protocol === source.protocol && item.planAccount === source.planAccount
    if (!matchesSource(next.providers.find(item => item.id === source.id))) return
    const refreshed = new Map(next.models.filter(model => model.providerId === source.id && model.planAccount === source.planAccount).map(model => [model.id, model]))
    setSnapshot(current => {
      if (!current || !matchesSource(current.providers.find(item => item.id === source.id))) return current
      return { ...current, models: current.models.map(model => {
        const saved = refreshed.get(model.id)
        return saved && model.providerId === source.id && model.planAccount === source.planAccount && saved.version >= model.version ? saved : model
      }) }
    })
    onChanged()
  }
  async function refreshAccount(isCurrent: () => boolean) {
    const next = await api.get()
    if (!isCurrent()) return
    setSnapshot(current => current && {
      ...current,
      providers: [...current.providers.filter(item => item.id !== selectedId), ...next.providers.filter(item => item.id === selectedId)],
      models: [...current.models.filter(item => item.providerId !== selectedId), ...next.models.filter(item => item.providerId === selectedId)],
    })
    onChanged()
  }
  function navigate(action: () => void) { if (busy) return; if (detailGuard.current) detailGuard.current(action); else action() }
  useEffect(() => { registerGuard(navigate); return () => registerGuard(null) })
  useEffect(() => { onBusy(busy); return () => onBusy(false) }, [busy, onBusy])
  function savedProvider(saved: Provider) { setSnapshot(current => current && { ...current, providers: current.providers.some(item => item.id === saved.id) ? current.providers.map(item => item.id === saved.id ? saved : item) : [...current.providers, saved] }); onChanged() }
  function savedModels(saved: SettingsModel[]) {
    setSnapshot(current => {
      if (!current) return current
      const models = new Map(current.models.map(model => [model.id, model]))
      for (const model of saved) {
        if (model.version >= (models.get(model.id)?.version ?? 0)) models.set(model.id, model)
      }
      return { ...current, models: [...models.values()] }
    })
    onChanged()
  }
  const configuredIds = new Set(snapshot.providers.map(item => item.id))
  const keywords = query.toLowerCase().split(/\s+/).filter(Boolean)
  const visiblePresets = (filter === 'all' || filter === 'unconfigured' ? listedCherryProviderPresets : []).filter(preset => {
    if (configuredIds.has(presetAccountId(preset.id))) return false
    const searchable = [preset.id, preset.name, preset.sourceName].join(' ').toLowerCase()
    return keywords.every(word => searchable.includes(word))
  })
  const filtered = configuredAccounts.filter(item => {
    if (filter !== 'all' && (filter === 'unconfigured' || item.enabled !== (filter === 'enabled'))) return false
    if (!keywords.length) return true
    const preset = presetAccounts.get(item.id)
    const names = snapshot.models.filter(model => model.providerId === item.id).map(model => model.label + ' ' + model.model)
    const searchable = [item.id, item.name, item.notes, preset?.name, preset?.sourceName, ...names].join(' ').toLowerCase()
    return keywords.every(word => searchable.includes(word))
  })
  const providerResults = useRevealSelection('.ms-provider.is-selected', `${filter}:${query}:${selectedId}`)
  async function remove() {
    if (!removal) return
    setBusy(true); setError('')
    try {
      if (stopRequired) await api.stopModelTasks(snapshot.models.filter(model => model.providerId === removal.id).map(model => model.id))
      await api.removeProvider(removal.id)
      setSnapshot(current => current && { ...current, providers: current.providers.filter(item => item.id !== removal.id), models: current.models.filter(model => model.providerId !== removal.id) })
      if (selectedId === removal.id) setSelectedId(listedPresetAccounts.has(removal.id) ? removal.id : snapshot.providers.find(item => item.id !== removal.id)?.id ?? firstListedAccount)
      setRemoval(null); onChanged()
    } catch (cause) { setError(errorText(cause)); setStopRequired(isModelBusy(cause)) } finally { setBusy(false) }
  }
  return <div style={listPane.style} className={`ms-workspace cherry-settings ${listPane.dragging ? 'pane-resizing' : ''} ${showDetail ? 'ms-show-detail' : ''}`}>
    <aside className="ms-provider-list w-glass" aria-label="服务商列表">
      <div className="ms-list-heading">
        <h2>服务商</h2>
        <DropdownMenu.Root>
          <DropdownMenu.Trigger asChild>
            <Button type="text" className={filter === 'all' ? 'ms-icon' : 'ms-icon has-filter'} aria-label="筛选服务商"
              aria-description={providerFilters.find(item => item.id === filter)?.label}>
              <Filter size={14} aria-hidden="true" />
            </Button>
          </DropdownMenu.Trigger>
          <DropdownMenu.Portal>
            <DropdownMenu.Content className="cherry-context-menu" sideOffset={4}>
              <DropdownMenu.RadioGroup value={filter} onValueChange={setFilter}>
                {providerFilters.map(item => <DropdownMenu.RadioItem className="cherry-menu-item" key={item.id} value={item.id}>
                  {item.label}<DropdownMenu.ItemIndicator><Check size={15} aria-hidden="true" /></DropdownMenu.ItemIndicator>
                </DropdownMenu.RadioItem>)}
              </DropdownMenu.RadioGroup>
            </DropdownMenu.Content>
          </DropdownMenu.Portal>
        </DropdownMenu.Root>
      </div>
      <Input className="ms-search" prefix={<Search size={14} />} aria-label="搜索服务商" placeholder="搜索服务商或模型" value={query} onChange={event => setQuery(event.target.value)} suffix={query && <Button type="text" className="ms-icon" aria-label="清空服务商搜索" onClick={() => setQuery('')}><X size={14} /></Button>} />
      <div ref={providerResults} className="ms-provider-results" id={filterId}>{filtered.map(item => <ProviderListItem key={item.id} provider={item} selected={item.id === selectedId} onSelect={() => navigate(() => { setSelectedId(item.id); setShowDetail(true) })} onEdit={() => navigate(() => setEditor(item))} onNotes={() => navigate(() => setNotes(item))} onDelete={() => navigate(() => { setRemoval(item); setError(''); setStopRequired(false) })} />)}{visiblePresets.map(preset => {
        const id = presetAccountId(preset.id)
        return <button type="button" key={id} aria-pressed={id === selectedId} className={`ms-provider ${id === selectedId ? 'is-selected' : ''}`}
          onClick={() => navigate(() => { setSelectedId(id); setShowDetail(true) })}>
          <ProviderAvatar name={preset.name} preset={preset} /><span className="ms-provider-copy"><strong>{preset.name}</strong></span>
        </button>
      })}{!filtered.length && !visiblePresets.length && <Empty className="ms-list-empty" image={Empty.PRESENTED_IMAGE_SIMPLE} description="未找到服务商" />}</div>
      <Button className="ms-button ms-add-provider" disabled={busy} onClick={() => navigate(() => setEditor('new'))}><Plus size={14} />添加服务商</Button>
      {listPane.divider}
    </aside>
    {provider ? <ProviderDetail key={`${provider.id}:${editor ? 'editing' : 'detail'}`} api={api} provider={provider} refreshAccount={refreshAccount} refreshCatalog={refreshCatalog} models={snapshot.models.filter(model => model.providerId === provider.id)} savedProvider={savedProvider} savedModels={savedModels} removedModels={ids => { setSnapshot(current => current && { ...current, models: current.models.filter(model => !ids.includes(model.id)) }); onChanged() }} onBusy={onBusy} registerGuard={guard => { detailGuard.current = guard }} onBack={() => setShowDetail(false)} onContinueEditing={() => setShowDetail(true)} /> : selectedPreset ? <PresetDetail preset={selectedPreset} onConfigure={() => setEditor('preset')} onBack={() => setShowDetail(false)} /> : <section className="ms-detail ms-empty ms-empty-detail"><p className="ms-hint">添加服务商以配置模型。</p></section>}
    {editor && <ProviderEditor api={api} provider={typeof editor === 'object' ? editor : undefined} preset={editor === 'preset' ? selectedPreset : undefined} onClose={() => setEditor(null)} onSaved={value => { savedProvider(value); setSelectedId(value.id); setShowDetail(true) }} />}
    {notes && <ProviderNotes api={api} provider={notes} onSaved={savedProvider} onClose={() => setNotes(null)} />}
    {removal && <Modal title="删除服务商" help="已有分析报告和对话记录会保留。" busy={busy} onClose={() => setRemoval(null)}><div className="ms-modal-body"><p>删除 {removal.name} 及其模型配置？</p>{error && <ExceptionNotice title="无法删除服务商" detail={error} className="ms-error" />}</div><footer className="ms-modal-footer"><Button className="ms-button" disabled={busy} onClick={() => setRemoval(null)}>取消</Button><Button type="primary" danger className="ms-button" disabled={busy} onClick={() => void remove()}>{stopRequired ? '停止任务并重试' : '确认删除'}</Button></footer></Modal>}
  </div>
}

function ProviderDetail({ api, provider, refreshAccount, refreshCatalog, models, savedProvider, savedModels, removedModels, registerGuard, onBusy, onBack, onContinueEditing }: { api: SettingsApi; provider: Provider; refreshAccount: (isCurrent: () => boolean) => Promise<void>; refreshCatalog: (source: Provider) => Promise<void>; models: SettingsModel[]; savedProvider: (value: Provider) => void; savedModels: (value: SettingsModel[]) => void; removedModels: (ids: string[]) => void; registerGuard: RegisterGuard; onBusy: (value: boolean) => void; onBack: () => void; onContinueEditing: () => void }) {
  const subscriptionId = getSubscriptionId(provider.id)
  const [account, setAccount] = useState<{ state: 'disconnected' | 'pending' | 'connected' | 'unknown'; id?: string }>({ state: 'unknown' })
  const accountState = account.state
  const boundAccount = accountState === 'connected' && account.id && account.id === provider.planAccount ? account.id : undefined
  const accountUnavailable = !!subscriptionId && (!provider.enabled || !boundAccount)
  const visibleModels = subscriptionId ? boundAccount ? models.filter(model => model.planAccount === boundAccount) : [] : models
  const owner = subscriptionId ? boundAccount : provider.id
  const scope = useMemo(() => ({}), [owner])
  const currentScope = useRef(scope), mounted = useRef(true)
  currentScope.current = scope
  const isCurrent = useCallback(() => mounted.current && currentScope.current === scope, [scope])
  const [draft, setDraft] = useState(() => providerInput(provider)), latest = useRef(draft); latest.current = draft
  const saved = useRef(providerInput(provider)), [showKey, setShowKey] = useState(false), [errors, setErrors] = useState<Record<string, string>>({}), [error, setError] = useState('')
  const [picker, setPicker] = useState(false), [editor, setEditor] = useState<SettingsModel | 'new' | null>(null), [busy, setBusy] = useState(false), [stopRequired, setStopRequired] = useState(false)
  const editedModel = editor && editor !== 'new' ? visibleModels.find(model => model.id === editor.id) : undefined
  const modelSearch = useRef<InputRef>(null)
  const [detections, setDetections] = useState<Record<string, string>>({}), [modelQuery, setModelQuery] = useState('')
  useEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])
  useEffect(() => { setPicker(false); setEditor(null); setBusy(false); setError(''); setDetections({}); setModelQuery('') }, [scope])
  const modelBusy = useCallback((value: boolean) => { if (isCurrent()) setBusy(value) }, [isCurrent])
  const id = useId()
  const saver = useAutoSave<ProviderInput>(async input => {
    try {
      const result = await api.saveProvider(input); saved.current = providerInput(result); savedProvider(result); setStopRequired(false)
      if (JSON.stringify(latest.current) === JSON.stringify(input)) { latest.current = saved.current; setDraft(saved.current) }
      setDetections({})
    } catch (cause) { setStopRequired(isModelBusy(cause)); throw cause }
  })
  useEffect(() => {
    const next = providerInput(provider)
    if (JSON.stringify(latest.current) === JSON.stringify(saved.current)) { latest.current = next; setDraft(next) }
    saved.current = next
  }, [provider])
  const preset = presetAccounts.get(provider.id)
  const dirty = JSON.stringify(draft) !== JSON.stringify(saved.current)
  const [leaveAction, setLeaveAction] = useState<(() => void) | null>(null)
  function clearSaveFailure() {
    saver.clearFailure()
    setStopRequired(false)
  }
  async function commit(next = latest.current) {
    const validation = providerErrors(next); setErrors(validation); if (Object.keys(validation).length) return false
    if (JSON.stringify(next) === JSON.stringify(saved.current)) {
      await saver.flush()
      if (JSON.stringify(next) === JSON.stringify(saved.current)) {
        clearSaveFailure()
        return true
      }
    }
    setPicker(false)
    return saver.save(next)
  }
  async function navigate(action: () => void) {
    if (busy || leaveAction) return
    // 失焦可能已经触发保存，先等它完成再决定是否离开。
    const savedOk = await saver.flush()
    if ((savedOk || JSON.stringify(latest.current) === JSON.stringify(saved.current)) && await commit()) action()
    else setLeaveAction(() => action)
  }
  function discardAndLeave() {
    latest.current = saved.current
    setDraft(saved.current)
    clearSaveFailure()
    setErrors({})
    setError('')
    setLeaveAction(null)
    leaveAction?.()
  }
  useEffect(() => { registerGuard(navigate); return () => registerGuard(null) })
  useEffect(() => { onBusy(busy); return () => onBusy(false) }, [busy, onBusy])
  async function test(model: SettingsModel) { if (accountUnavailable || !await commit() || !isCurrent()) return; setBusy(true); setError(''); setDetections(current => ({ ...current, [model.id]: '检测中…' })); try { await api.testModel(model.id); if (isCurrent()) setDetections(current => ({ ...current, [model.id]: '连接成功' })) } catch (cause) { if (isCurrent()) { setDetections(current => ({ ...current, [model.id]: '检测失败' })); setError(errorText(cause)) } } finally { modelBusy(false) } }
  async function toggle(model: SettingsModel) { if (accountUnavailable) return; setBusy(true); setError(''); try { const previous = modelInput(model); const saved = await api.saveModel(modelChanges({ ...previous, enabled: !model.enabled }, previous)); if (isCurrent()) savedModels([saved]) } catch (cause) { if (isCurrent()) setError(errorText(cause)) } finally { modelBusy(false) } }
  const filtered = visibleModels.filter(model => `${model.label} ${model.model}`.toLowerCase().includes(modelQuery.toLowerCase()))
  const groups = [...new Set(filtered.map(model => model.group || '模型'))]
  return <><section className="ms-detail" aria-label="服务商配置"><div className="ms-detail-body"><Button type="link" className="ms-mobile-back ms-text-button" onClick={() => navigate(onBack)}><ArrowLeft size={14} />返回服务商</Button>
    {subscriptionId ? <ProviderAccount id={subscriptionId} api={api} provider={provider} refresh={refreshAccount} onConnection={(state, id) => setAccount({ state, id })} /> : <>
    <div className="ms-detail-header"><div className="ms-detail-title">{(provider.image || provider.avatarId || preset) && <ProviderAvatar name={provider.name} image={provider.image} avatarId={provider.avatarId} preset={preset} />}<h2>{provider.name}</h2><SettingHelp name={provider.name}>使用云模型时，数据会发送给所配置的模型服务商。</SettingHelp></div><Switch label="启用服务商" checked={draft.enabled} disabled={busy || saver.pending} onChange={() => { const next = { ...draft, enabled: !draft.enabled }; setDraft(next); void commit(next) }} /></div>
    {preset && <PresetLinks preset={preset} />}
    <ReadingCard className="ms-connection">
      <Form layout="vertical" component="div">
        <Form.Item htmlFor={`${id}-protocol`} label="连接协议"><ProtocolSelect id={`${id}-protocol`} value={draft.protocol} choices={draft.endpointUrls ? modelProtocols.filter(type => draft.endpointUrls?.[type]) : undefined} disabled={busy || saver.pending} onChange={protocol => { const next = changePresetProtocol(draft, protocol, preset); setDraft(next); void commit(next) }} /></Form.Item>
        <Form.Item htmlFor={`${id}-key`} label={provider.hasCredential ? '替换密钥' : '密钥'}><div className="settings-key"><Input variant="borderless" id={`${id}-key`} type={showKey ? 'text' : 'password'} autoComplete="off" spellCheck={false} value={draft.apiKey ?? ''} placeholder={provider.hasCredential ? '已保存密钥' : '输入密钥'} onChange={event => { setDraft(current => ({ ...current, apiKey: event.target.value || undefined })); setPicker(false) }} onBlur={() => { void commit() }} /><Button type="text" className="ms-icon" aria-label={showKey ? '隐藏输入的密钥' : '显示输入的密钥'} onClick={() => setShowKey(value => !value)}>{showKey ? <EyeOff size={14} /> : <Eye size={14} />}</Button></div>{provider.hasCredential && <Button type="link" className="ms-text-button settings-fit" disabled={saver.pending} onClick={() => { const next = { ...draft, apiKey: null }; setDraft(next); void commit(next) }}>清除密钥</Button>}</Form.Item>
        <Form.Item htmlFor={`${id}-address`} label="接口地址"><Input id={`${id}-address`} value={draft.baseUrl} type="url" status={errors.baseUrl ? 'error' : undefined} aria-invalid={!!errors.baseUrl} onChange={event => { setDraft(current => ({ ...current, baseUrl: event.target.value, ...(current.endpointUrls && { endpointUrls: { ...current.endpointUrls, [current.protocol ?? defaultModelProtocol]: event.target.value } }) })); setPicker(false) }} onBlur={() => { void commit() }} />{errors.baseUrl && <p role="alert" className="ms-error">{errors.baseUrl}</p>}</Form.Item>
      {(saver.error || error) && <>
        {!leaveAction && <ExceptionNotice title={saver.error ? '无法保存服务商设置' : '模型操作失败'} detail={saver.error || error} className="ms-error" />}
        {saver.error && <Button className="ms-button" disabled={saver.pending} onClick={() => { void (async () => { try { if (stopRequired) await api.stopModelTasks(models.map(model => model.id)); setError(''); await commit() } catch (cause) { setError(errorText(cause)) } })() }}>{stopRequired ? '停止任务并重试' : '重试保存'}</Button>}
      </>}
      </Form>
    </ReadingCard>
    </>}
    <ReadingCard className="ms-models"><div className="ms-models-heading"><h3>模型 <span>{visibleModels.length}</span></h3><div className="ms-model-actions"><Button type="link" className="ms-text-button" disabled={busy || saver.pending || dirty || accountUnavailable} onClick={() => setEditor('new')}>手动添加</Button><Button className="ms-button" disabled={busy || saver.pending || dirty || accountUnavailable} onClick={() => setPicker(true)}><RefreshCw size={14} />同步模型</Button></div></div>
      {subscriptionId && error && <ExceptionNotice title="模型操作失败" detail={error} className="ms-error" />}
      {!!visibleModels.length && <Input className="ms-search" prefix={<Search size={14} />} ref={modelSearch} aria-label="搜索已添加模型" placeholder="搜索模型" value={modelQuery} onChange={event => setModelQuery(event.target.value)} />}
      {!visibleModels.length && (subscriptionId ? <div className="account-empty-models">
        <Inbox size={26} strokeWidth={1.5} aria-hidden="true" />
        <p>{accountState === 'pending' ? '授权完成后可同步模型。' : accountState === 'disconnected' ? '登录后可同步账户模型。'
          : !boundAccount ? '请先核对账户状态。' : !provider.enabled ? '启用服务商后可同步模型。' : '点击上方的“同步模型”添加模型。'}</p>
      </div> : <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="添加模型或同步模型列表。" />)}
      {!!visibleModels.length && !filtered.length && <div className="ms-filter-empty"><Search size={22} aria-hidden="true" /><p>没有匹配的已添加模型</p><Button type="link" className="ms-text-button" onClick={() => { setModelQuery(''); modelSearch.current?.focus() }}>清除模型搜索</Button></div>}
      {groups.map(group => <div className="cherry-model-group" key={group}><h4>{group}</h4>{filtered.filter(model => (model.group || '模型') === group).map(model => <div className="ms-model-row" key={model.id}><button className="cherry-model-name" title={`${model.label} · ${model.model}`} disabled={busy || saver.pending || accountUnavailable} onClick={() => setEditor(model)}><strong>{model.label}</strong>{model.label !== model.model && <span>{model.model}</span>}</button><div className="settings-model-actions"><span className="cherry-health" role="status">{detections[model.id]}</span><Button type="text" className="ms-icon" aria-label={`检测${model.label}`} title="检测连接" disabled={busy || saver.pending || !provider.enabled || !model.enabled || accountUnavailable} onClick={() => void test(model)}><RefreshCw size={14} /></Button><Button type="text" className="ms-icon" aria-label={`编辑${model.label}`} disabled={busy || saver.pending || accountUnavailable} onClick={() => setEditor(model)}><Pencil size={14} /></Button><Switch label={`启用${model.label}`} checked={model.enabled} disabled={busy || saver.pending || accountUnavailable} onChange={() => void toggle(model)} /></div></div>)}</div>)}
    </ReadingCard>
    </div>
    {picker && !accountUnavailable && <ModelPicker api={api} provider={provider} models={visibleModels} onSynced={() => refreshCatalog(provider)} onClose={() => { if (isCurrent()) setPicker(false) }} onAdded={values => { if (isCurrent()) savedModels(values) }} onRemoved={ids => { if (isCurrent()) removedModels(ids) }} onBusy={modelBusy} />}
    {(editor === 'new' || editedModel) && !accountUnavailable && <ModelEditor api={api} provider={provider} models={visibleModels} existing={editedModel} onClose={() => { if (isCurrent()) setEditor(null) }} onSaved={value => { if (isCurrent()) savedModels([value]) }} />}
  </section>
    {leaveAction && <LeaveDialog busy={saver.pending} error={saver.error || Object.values(errors)[0]}
      onContinue={() => { setLeaveAction(null); onContinueEditing() }} onDiscard={discardAndLeave}
      onSave={async () => { if (await commit()) { setLeaveAction(null); leaveAction() } }} />}
  </>
}
