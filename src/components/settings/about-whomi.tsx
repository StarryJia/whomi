import { ActionRow, Button, IconButton, ReadingCard, Tooltip } from '../../../packages/whomi-ui'
import { useEffect, useState } from 'react'
import { ArrowUpRight, Copy, RefreshCw } from 'lucide-react'
import symbol from '../../../assets/branding/whomi-symbol.png'
import wordmark from '../../../assets/branding/whomi-wordmark.png'
import type { Diagnostics, SettingsApi } from '../../shared/settings-contract'
import { ExceptionNotice } from '../ui/exception-notices'
import { errorText, Switch } from './common'

export function AboutWhomi({ api, debug, onDebug, onBusy }: { api: SettingsApi; debug?: boolean; onDebug: (next: boolean) => void; onBusy: (busy: boolean) => void }) {
  const [diagnostics, setDiagnostics] = useState<Diagnostics | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [debugError, setDebugError] = useState('')
  const [failedDebug, setFailedDebug] = useState<boolean | null>(null)
  const [copied, setCopied] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const [loading, setLoading] = useState(false)
  useEffect(() => {
    if (!debug) return
    let active = true
    setLoading(true); setError(''); setCopied(false)
    api.getDiagnostics().then(result => { if (active) setDiagnostics(result) }).catch(cause => { if (active) setError(errorText(cause)) }).finally(() => { if (active) setLoading(false) })
    return () => { active = false }
  }, [api, debug, attempt])
  async function changeDebug(next: boolean) {
    setBusy(true); onBusy(true); setDebugError(''); setFailedDebug(null)
    try { await api.setDebug(next); onDebug(next) }
    catch (cause) { setDebugError(errorText(cause)); setFailedDebug(next) }
    finally { setBusy(false); onBusy(false) }
  }
  async function copy() {
    if (!diagnostics) return
    setCopied(false)
    try { await navigator.clipboard.writeText(JSON.stringify(diagnostics, null, 2)); setCopied(true); setError('') }
    catch { setError('复制失败，请选中诊断信息后手动复制。') }
  }
  return <div className="aw-page"><header className="aw-page-heading"><h1 tabIndex={-1}>关于 Whomi</h1></header>
    <ReadingCard className="aw-about">
    <section className="aw-identity" aria-label="Whomi 项目信息"><img className="aw-symbol" src={symbol} alt="Whomi 图形标识" /><span className="aw-wordmark"><img src={wordmark} alt="Whomi" /></span><p className="aw-version">版本 {window.whomi ? window.whomi.appVersion : import.meta.env.VITE_WHOMI_PREVIEW_VERSION}</p><p className="aw-introduction">言为心声　见微知著</p></section>
    <section className="aw-information" aria-label="项目信息"><a className="aw-information-row" href="https://github.com/StarryJia/whomi" target="_blank" rel="noopener noreferrer"><span>项目仓库</span><span className="aw-link-value">StarryJia/whomi <ArrowUpRight size={16} /></span></a>
    </section>
    </ReadingCard>
    {debug !== undefined && <ReadingCard role="region" className="aw-debug" aria-labelledby="settings-debug-title"><h2 id="settings-debug-title">调试面板</h2><div className="aw-debug-control"><span>调试模式</span><Switch label="调试模式" checked={debug} disabled={busy} onChange={() => void changeDebug(!debug)} /></div>
      {debugError && <div><ExceptionNotice className="ms-error" title={debugError} noticeKey="debug-setting" />{failedDebug !== null && <Button className="ms-button" disabled={busy} onClick={() => void changeDebug(failedDebug)}>重试保存</Button>}</div>}
      {debug && <div className="aw-debug-content">
        {diagnostics && <>
          <dl><div><dt>运行环境</dt><dd>{diagnostics.platform}</dd></div><div><dt>版本</dt><dd>{diagnostics.version}</dd></div></dl>
          {diagnostics.entries.length ? <ul className="settings-diagnostics">{diagnostics.entries.map((entry, index) => <li key={index}><strong>{entry.code}</strong><p>{entry.action}</p></li>)}</ul> : <p>暂无错误记录。</p>}
        </>}
        <ActionRow role="group" aria-label="诊断操作">
          {diagnostics && <Button icon={<Copy size={16} aria-hidden="true" />} disabled={loading} onClick={() => void copy()}>复制诊断信息</Button>}
          <Tooltip title="重新读取诊断信息" trigger={['hover', 'focus']}>
            <IconButton type="default" aria-label="重新读取诊断信息" icon={<RefreshCw size={16} aria-hidden="true" />}
              loading={loading} aria-busy={loading} aria-disabled={loading} onClick={() => setAttempt(value => value + 1)} />
          </Tooltip>
          <span role="status">{loading ? '正在读取诊断信息…' : copied ? '已复制。' : ''}</span>
        </ActionRow>
        {error && <ExceptionNotice className="ms-error" title={error} noticeKey="debug-diagnostics" />}
      </div>}
    </ReadingCard>}
  </div>
}
