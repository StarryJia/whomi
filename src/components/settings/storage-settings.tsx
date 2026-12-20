import { ReadingCard } from '../../../packages/whomi-ui'
import Flex from 'antd/es/flex'
import Button from '../ui/button'
import { useEffect, useState } from 'react'
import { ExternalLink, FileText, FolderOpen } from 'lucide-react'
import type { SettingsApi, StorageChoice, StorageLocation } from '../../shared/settings-contract'
import { SettingHelp } from './setting-help'
import { Modal } from './common'
import { presentDiagnosticFailure } from '../../shared/failure-presentation'
import { ExceptionNotice } from '../ui/exception-notices'

export function StorageSettings({ api, canManageData, onBusy, onRestartRequired }: { api: SettingsApi; canManageData: boolean; onBusy: (busy: boolean) => void; onRestartRequired: (required: boolean) => void }) {
  const [location, setLocation] = useState<StorageLocation | null>(null)
  const [choice, setChoice] = useState<StorageChoice | null>(null)
  const [pending, setPending] = useState<'open' | 'logs' | 'runLog' | 'choose' | 'relocate' | 'restart' | null>(null)
  const openBootLog = window.whomi?.operationDiagnostics?.openBootLog
  const busy = pending !== null
  const [error, setError] = useState('')
  const [logError, setLogError] = useState('')
  const [missedRecords, setMissedRecords] = useState(0)
  const [moveFailed, setMoveFailed] = useState(false)
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    if (!canManageData) return
    let active = true
    setError('')
    api.getStorage().then(value => { if (active) { setLocation(value); onRestartRequired(value.restartRequired) } }).catch(cause => { if (active) setError(presentDiagnosticFailure(cause)) })
    return () => { active = false }
  }, [api, canManageData, attempt, onRestartRequired])
  useEffect(() => { onBusy(busy); return () => onBusy(false) }, [busy, onBusy])
  async function openDirectory() {
    if (busy) return
    setPending('open'); setError('')
    try { await api.openStorageDirectory() }
    catch (cause) { setError(presentDiagnosticFailure(cause)) }
    finally { setPending(null) }
  }
  async function openLogs(run = false) {
    if (busy) return
    setPending(run ? 'runLog' : 'logs'); setLogError('')
    try {
      if (run) await openBootLog?.()
      else setMissedRecords((await api.openErrorLogDirectory()).missedRecords ?? 0)
    }
    catch (cause) { setLogError(presentDiagnosticFailure(cause)) }
    finally { setPending(null) }
  }
  async function choose() {
    setPending('choose'); setError('')
    try { const result = await api.chooseStorage(); if (result) { setChoice(result); setMoveFailed(false) } }
    catch (cause) { setError(presentDiagnosticFailure(cause)) }
    finally { setPending(null) }
  }
  async function relocate() {
    if (!choice) return
    setPending('relocate'); setError('')
    try { const result = await api.relocateStorage(choice.token); setLocation(result); onRestartRequired(result.restartRequired); setChoice(null); setMoveFailed(false) }
    catch (cause) {
      setError(presentDiagnosticFailure(cause)); setMoveFailed(true)
      try {
        const current = await api.getStorage()
        setLocation(current); onRestartRequired(current.restartRequired)
        if (current.restartRequired) setChoice(null)
      } catch { setChoice(null); setLocation(null) }
    }
    finally { setPending(null) }
  }
  async function restart() { setPending('restart'); setError(''); try { await api.restart() } catch (cause) { setError(presentDiagnosticFailure(cause)); setPending(null) } }
  return <div className="settings-storage mp-page"><header className="mp-page-heading"><div className="setting-name"><h1 tabIndex={-1}>数据存储</h1><SettingHelp name="数据存储">选择会话记录和分析数据的保存位置。</SettingHelp></div></header>
    {canManageData && (!location ? <div className="mp-content-section">{error ? <><ExceptionNotice title="无法读取保存目录" detail={error} className="ms-error" /><Button className="ms-button" onClick={() => setAttempt(value => value + 1)}>重新读取目录</Button></> : <p role="status">正在读取保存目录…</p>}</div> : <ReadingCard className="mp-content-section">
      <div className="setting-name"><h2>{location.restartRequired && !moveFailed ? '新的保存目录' : '当前保存目录'}</h2>{!location.restartRequired && <SettingHelp name="当前保存目录">迁移到空目录后，原目录会保留为备份。</SettingHelp>}</div>
      <p className="settings-path"><button type="button" className="settings-directory-link" aria-label={`打开保存目录 ${location.path}`}
        title="打开保存目录" aria-disabled={busy} onClick={() => void openDirectory()}>{location.path}</button></p>
      {location.restartRequired ? <><p role="status">{moveFailed ? '请重启 Whomi 继续使用。' : '数据已迁移，请重启 Whomi 继续使用。'}</p><Button type="primary" className="ms-button" disabled={busy} onClick={() => void restart()}>{pending === 'restart' ? '正在重启…' : '立即重启'}</Button></> : <><Button className="ms-button" disabled={busy} onClick={() => void choose()}><FolderOpen size={17} />选择保存目录</Button></>}
      {error && !choice && <ExceptionNotice title="保存目录操作失败" detail={error} className="ms-error" />}
    </ReadingCard>)}
    <ReadingCard className="mp-content-section settings-log-action" role="group" aria-labelledby="storage-logs-title">
      <div className="setting-name"><h2 id="storage-logs-title">运行日志</h2></div>
      <Flex wrap gap="small" className="settings-log-links">
        <Button disabled={busy} onClick={() => void openLogs()}><FolderOpen size={16} aria-hidden="true" />打开错误日志目录</Button>
        {openBootLog && <Button disabled={busy} onClick={() => void openLogs(true)}><FileText size={16} aria-hidden="true" />打开本次运行日志</Button>}
      </Flex>
      {logError && <ExceptionNotice title={logError} noticeKey="error-log-open" className="ms-error" />}
      {missedRecords > 0 && <p role="status" className="ms-hint">本次运行有 {missedRecords} 条错误日志未保存。</p>}
    </ReadingCard>
    <span className="setting-name settings-issue-link">
      <Button type="link" className="ms-text-button" href="https://github.com/StarryJia/whomi/issues/new?template=bug_report.md" target="_blank" rel="noopener noreferrer"><ExternalLink size={16} aria-hidden="true" />创建问题工单</Button>
      <SettingHelp name="创建问题工单">日志保存在 logs/whomi.jsonl。点击「打开本次操作日志」或「打开本次运行日志」，将导出的 .jsonl 文件附到工单。</SettingHelp>
    </span>
    {choice && <Modal title="迁移数据" help="原目录会保留为备份。完成后需要重启 Whomi。" onClose={() => { if (!busy) { setChoice(null); setError(''); setMoveFailed(false) } }} busy={busy}><div className="ms-modal-body"><p>将已有会话和分析数据迁移到：</p><p className="settings-path">{choice.path}</p>{busy && <p role="status">正在迁移，请保持应用打开…</p>}{error && <ExceptionNotice title="数据迁移失败" detail={error} className="ms-error" />}</div><footer className="ms-modal-footer"><Button className="ms-button" disabled={busy} onClick={() => { setChoice(null); setError(''); setMoveFailed(false) }}>取消</Button>{moveFailed && <Button className="ms-button" disabled={busy} onClick={() => void choose()}>重新选择</Button>}<Button type="primary" className="ms-button" disabled={busy} onClick={() => void relocate()}>{busy ? '正在迁移…' : moveFailed ? '重试迁移' : '确认迁移'}</Button></footer></Modal>}
  </div>
}
