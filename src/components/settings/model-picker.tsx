// Adapted from Cherry Studio ModelListSyncDrawer / ModelListSyncContent (AGPL-3.0).
import { ActionRow, Button } from '../../../packages/whomi-ui'
import Input, { type InputRef } from 'antd/es/input'
import { useEffect, useEffectEvent, useRef, useState } from 'react'
import { Minus, Search, X } from 'lucide-react'
import type { CatalogModel, Provider, SettingsApi, SettingsModel } from '../../shared/settings-contract'
import { errorText, isModelBusy } from './common'
import { ProviderSettingsDrawer } from './cherry-primitives'
import { RefreshButton } from './refresh-button'
import { ExceptionNotice } from '../ui/exception-notices'
import { getDefaultGroupName } from './cherry-model-naming'

export function ModelPicker({ api, provider, models, onSynced, onClose, onAdded, onRemoved, onBusy }: { api: SettingsApi; provider: Provider; models: SettingsModel[]; onSynced: () => Promise<void>; onClose: () => void; onAdded: (models: SettingsModel[]) => void; onRemoved: (ids: string[]) => void; onBusy: (busy: boolean) => void }) {
  const search = useRef<InputRef>(null)
  const [catalog, setCatalog] = useState<CatalogModel[]>([]), [query, setQuery] = useState(''), [filter, setFilter] = useState<'all' | 'added' | 'stale'>('all')
  const [loading, setLoading] = useState(true), [busy, setBusy] = useState(false), [error, setError] = useState(''), [attempt, setAttempt] = useState(0), [loaded, setLoaded] = useState(false)
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set())
  const [retry, setRetry] = useState<{ entries: CatalogModel[]; remove: boolean; stop: boolean } | null>(null)
  useEffect(() => { onBusy(busy); return () => onBusy(false) }, [busy, onBusy])
  const sync = useEffectEvent(async () => {
    const catalog = await api.syncModels(provider.id)
    await onSynced()
    return catalog
  })
  useEffect(() => {
    let alive = true
    setLoading(true); setError('')
    sync().then(value => { if (alive) { setCatalog(value); setLoaded(true); setSelectedIds(current => new Set([...current].filter(id => value.some(model => model.id === id)))) } }).catch(cause => { if (alive) setError(errorText(cause)) }).finally(() => { if (alive) setLoading(false) })
    return () => { alive = false }
  }, [api, provider.id, attempt])
  const local = models.filter(model => model.providerId === provider.id), localIds = new Map(local.map(model => [model.model, model]))
  const catalogIds = new Set(catalog.map(model => model.id))
  const stale = loaded ? local.filter(model => !catalogIds.has(model.model)) : []
  const all: CatalogModel[] = [...catalog, ...stale.map(model => ({ id: model.model, label: model.label, group: model.group }))]
  const filtered = all.filter(model => `${model.id} ${model.label ?? ''} ${model.group ?? ''}`.toLowerCase().includes(query.toLowerCase()) && (filter === 'all' || filter === 'added' && localIds.has(model.id) || filter === 'stale' && !catalogIds.has(model.id)))
  const selectable = filtered.filter(model => !localIds.has(model.id))
  const allSelected = selectable.length > 0 && selectable.every(model => selectedIds.has(model.id))
  const selected = catalog.filter(model => selectedIds.has(model.id) && !localIds.has(model.id))
  const groupOf = (model: CatalogModel) => model.group || getDefaultGroupName(model.id, provider.id)
  const groups = [...new Set(filtered.map(groupOf))]
  function select(entries: CatalogModel[], checked: boolean) {
    setSelectedIds(current => {
      const next = new Set(current)
      entries.forEach(model => { if (checked) next.add(model.id); else next.delete(model.id) })
      return next
    })
  }
  async function apply(entries: CatalogModel[], remove: boolean, stop = false) {
    setBusy(true); setError(''); setRetry(null)
    let completed = 0
    try {
      if (stop) await api.stopModelTasks(entries.map(model => localIds.get(model.id)?.id).filter((id): id is string => !!id))
      for (const model of entries) {
        if (remove) { const existing = localIds.get(model.id); if (existing) { await api.removeModel(existing.id); onRemoved([existing.id]) } }
        else if (!localIds.has(model.id)) {
          const value = await api.saveModel({ providerId: provider.id, model: model.id, label: model.label || model.id, group: groupOf(model), contextWindow: model.contextWindow ?? null, maxTokens: model.maxTokens ?? null, maxInputTokens: model.maxInputTokens ?? null, enabled: true })
          select([model], false); onAdded([value])
        }
        completed++
      }
      if (!remove) { onBusy(false); onClose() }
    } catch (cause) {
      setError(`${completed ? `已${remove ? '移除' : '添加'} ${completed} 项。` : ''}${errorText(cause)}`)
      setRetry({ entries: entries.slice(completed), remove, stop: isModelBusy(cause) })
    } finally { setBusy(false) }
  }
  return <ProviderSettingsDrawer title={`${provider.name} 模型`} onClose={onClose} busy={busy} wide footer={<><Button className="ms-button" disabled={busy} onClick={onClose}>取消</Button><Button type="primary" className="ms-button" disabled={busy || loading || !selected.length} onClick={() => void apply(selected, false)}>{busy ? '处理中…' : selected.length ? `添加 ${selected.length} 项` : '添加'}</Button></>}>
    <section className="cherry-model-sync" aria-label="同步模型列表">
      <div className="cherry-sync-toolbar">
        <Input className="ms-search" prefix={<Search size={14} />} ref={search} aria-label="搜索模型" placeholder="搜索模型" disabled={busy || loading} value={query} onChange={event => setQuery(event.target.value)} suffix={query && <Button type="text" className="ms-icon" aria-label="清空模型搜索" disabled={busy || loading} onClick={() => { setQuery(''); search.current?.focus() }}><X size={14} /></Button>} />
        <RefreshButton label="刷新模型列表" loading={loading} disabled={busy || loading} onClick={() => { setRetry(null); setAttempt(value => value + 1) }} />
      </div>
      <ActionRow role="group" className="cherry-sync-filters" aria-label="模型筛选">{([{ id: 'all', label: '全部', count: all.length }, { id: 'added', label: '已添加', count: local.length }, { id: 'stale', label: '已失效', count: stale.length }] as const).filter(item => item.id !== 'stale' || item.count > 0).map(item => <Button type="text" key={item.id} className="ms-text-button w-nav-item" disabled={busy} aria-pressed={filter === item.id} onClick={() => setFilter(item.id)}>{item.label + ' ' + item.count}</Button>)}<Button type="link" className="ms-text-button" disabled={busy || loading || !selectable.length} onClick={() => select(selectable, !allSelected)}>{allSelected ? '取消全选' : '全选'}</Button></ActionRow>
      {loading && <p role="status" className="ms-hint">正在读取模型…</p>}
      {error && <div><ExceptionNotice title={retry?.remove ? '无法移除模型' : '同步模型失败'} detail={error} className="ms-error" /><Button className="ms-button" disabled={busy || loading || !!retry && !retry.remove && !selected.length} onClick={() => { if (retry) void apply(retry.remove ? retry.entries : selected, retry.remove, retry.stop); else setAttempt(value => value + 1) }}>{retry?.stop ? '停止任务并重试' : retry ? '重试剩余模型' : '重试同步'}</Button></div>}
      {!loading && !error && !filtered.length && <div className="ms-filter-empty"><Search size={22} aria-hidden="true" />
        {query ? <><p>未找到匹配的模型</p><Button type="link" className="ms-text-button" onClick={() => { setQuery(''); search.current?.focus() }}>清除搜索条件</Button></>
          : filter !== 'all' ? <><p>{filter === 'added' ? '还没有已添加的模型' : '没有已失效的模型'}</p><Button type="link" className="ms-text-button" onClick={() => { setFilter('all'); search.current?.focus() }}>查看全部模型</Button></>
          : <p>服务商未返回模型，可返回详情手动添加。</p>}
      </div>}
      {!loading && groups.map(group => <div key={group} className="cherry-model-group"><h4>{group}</h4>{filtered.filter(model => groupOf(model) === group).map(model => {
        const added = localIds.has(model.id), label = model.label || model.id
        const identity = <><div className="ms-model-description"><strong title={label}>{label}</strong>{label !== model.id && <span title={model.id}>{model.id}</span>}</div>{!catalogIds.has(model.id) && <span className="ms-hint">已失效</span>}{model.contextWindow && <span className="cherry-catalog-capacity">上下文 {model.contextWindow.toLocaleString()} token</span>}</>
        return added
          ? <div key={model.id} className="cherry-sync-row" data-added>{identity}<Button type="text" className="ms-icon" disabled={busy} aria-label={`移除${label}`} onClick={() => void apply([model], true)}><Minus size={15} /></Button></div>
          : <label key={model.id} className="cherry-sync-row cherry-sync-choice" data-selected={selectedIds.has(model.id)}>{identity}<input type="checkbox" className="cherry-sync-checkbox" aria-label={`选择${label}`} disabled={busy} checked={selectedIds.has(model.id)} onChange={event => select([model], event.target.checked)} /></label>
      })}</div>)}
    </section>
  </ProviderSettingsDrawer>
}
