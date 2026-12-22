import { serializableError } from '../shared/desktop-validation'
import { UNKNOWN_ERROR_MESSAGE } from '../shared/failure-presentation'
import { useCallback, useEffect, useRef, useState } from 'react'
import type { DesktopApi, DesktopError, ImportPreview, SourceHandle } from '../shared/desktop-api'
import { isOperationId } from '../shared/operation-diagnostics'
import { currentImportIssue } from '../shared/import-diagnostics'
import { importSnapshotStates, terminalImportStates, type ImportCandidateResult, type ImportFailurePhase, type ImportPlan, type ImportSnapshot } from '../shared/import-contract'

const storageKey = 'whomi:import-job'
export const isImportActive = (value: ImportSnapshot) => !terminalImportStates.has(value.status)
export const isPersistedResult = (value: ImportCandidateResult) =>
  (value.status === 'saved' || value.status === 'duplicate') &&
  typeof value.conversationId === 'string' && value.conversationId.length > 0 &&
  typeof value.committedAt === 'number' && Number.isFinite(value.committedAt)

export const hasConfirmedImport = (snapshot: ImportSnapshot) => snapshot.status === 'completed' &&
  snapshot.results.length > 0 && snapshot.results.every(result => isPersistedResult(result) && !result.summaryFailed)

type ImportFailure = DesktopError & { phase: ImportFailurePhase }

export function importFailureNotice(failure: ImportFailure | null, jobId?: string, logError = '') {
  if (!failure) return null
  return {
    key: `import:${jobId ?? 'source'}:${failure.phase}:${failure.code}`,
    title: logError ? '错误日志不可用' : '导入遇到问题',
    detail: [failure.action, logError].filter(Boolean).join('\n'),
  }
}

const importRules = {
  scan: { code: 'NO_IMPORTABLE_CONVERSATIONS', action: '请核对聊天记录的导出格式。' },
  parse: { code: 'STAGING_FAILED', action: '无法读取聊天记录。请核对导出的聊天文件。' },
  confirm: { code: 'SAVE_CONFIRMATION_MISSING', action: '无法确认聊天记录已保存。' },
  statistics: { code: 'STATISTICS_FAILED', action: '消息数、成员数和起止时间未能保存。请查看错误日志。' },
  cancel: { code: 'CANCEL_FAILED', action: '无法撤回本次导入。请再次点击取消导入。' },
} satisfies Partial<Record<ImportFailurePhase, DesktopError>>

export function getSnapshotFailure(snapshot: ImportSnapshot | null): ImportFailure | null {
  if (!snapshot || snapshot.status === 'cancelled') return null
  const statisticsFailed = snapshot.results.some(result => result.summaryFailed)
  if (snapshot.status === 'completed' && !hasConfirmedImport(snapshot)) {
    const phase = statisticsFailed ? 'statistics' : 'confirm'
    return { phase, ...importRules[phase] }
  }
  if (snapshot.status === 'awaiting_confirmation' && !snapshot.discovery?.entries.length) {
    const issue = currentImportIssue('scan', snapshot.issues) ?? currentImportIssue('scan', snapshot.discovery?.issues ?? [])
    if (issue && issue.code !== importRules.scan.code) return { phase: 'scan', ...importError({ code: issue.code, action: issue.action }) }
    return { phase: 'scan', ...importRules.scan }
  }
  if (snapshot.status === 'awaiting_commit' && !snapshot.candidates.some(candidate => candidate.status === 'staged')) {
    return { phase: 'parse', ...importRules.parse }
  }
  if (snapshot.status !== 'failed' && snapshot.status !== 'partially_completed') return null

  const phase = snapshot.failurePhase ?? (statisticsFailed ? 'statistics'
    : snapshot.results.some(result => result.status === 'blocked') ? 'parse' : 'save')
  const issue = currentImportIssue(phase, snapshot.issues) ?? (phase === 'scan'
    ? currentImportIssue(phase, snapshot.discovery?.issues ?? [])
    : phase === 'parse' || !snapshot.failurePhase ? currentImportIssue(phase, snapshot.results.flatMap(result => result.issues)) : undefined)
  if ((phase === 'scan' || phase === 'statistics') && issue?.code === importRules[phase].code) return { phase, ...importRules[phase] }
  if (issue) return { phase, ...importError({ code: issue.code, action: issue.action }) }
  return { phase, ...(statisticsFailed ? importRules.statistics : importError(undefined)) }
}

export function importError(value: unknown): DesktopError {
  return serializableError(value)
}

function phaseError(phase: ImportFailurePhase, value: unknown): ImportFailure {
  return { phase, ...importError(value) }
}

function remember(id: string | null) {
  try { if (id) localStorage.setItem(storageKey, id); else localStorage.removeItem(storageKey) } catch { /* 存储不可用时仍允许当前导入。 */ }
}

type ImportCallbacks = {
  onSaved?: (conversationIds: string[]) => void
  onCancelled?: () => void
  onRefresh?: (snapshot: ImportSnapshot) => void
}

export function useImport(api?: DesktopApi, { onSaved, onCancelled, onRefresh }: ImportCallbacks = {}) {
  const [snapshot, setSnapshot] = useState<ImportSnapshot | null>(null)
  const [error, setError] = useState<DesktopError | null>(null)
  const [operationFailure, setOperationFailure] = useState<ImportFailure | null>(null)
  const [backgroundFailure, setBackgroundFailure] = useState<{ jobId: string; failure: ImportFailure } | null>(null)
  const [busy, setBusy] = useState(false)
  const [pickerOpen, setPickerOpen] = useState(false)
  const [cancelling, setCancelling] = useState(false)
  const [openingLog, setOpeningLog] = useState(false)
  const [logError, setLogError] = useState('')
  const picker = useRef(false)
  const restoring = useRef<Promise<void> | null>(null)
  const opening = useRef(false)
  const rejectedOperation = useRef<string | undefined>(undefined)
  const lastResult = useRef<{ saved?: string; cancelled?: string }>({})
  const report = useRef<{ key: string; done: Promise<string | undefined> } | null>(null)
  const session = useRef({
    alive: false, generation: 0, jobId: null as string | null, snapshot: null as ImportSnapshot | null,
    busy: false, cancelling: false, preparing: false, operation: 0, events: new Map<string, ImportSnapshot>(), eventVersion: 0,
  })
  const failure = operationFailure ?? getSnapshotFailure(snapshot)
  const failurePhase = failure?.phase
  const failureCode = failure?.code
  const failedJobId = snapshot?.jobId ?? session.current.jobId ?? undefined
  const failureKey = failure && JSON.stringify([failedJobId, failurePhase, failureCode])
  const notice = importFailureNotice(failure, failedJobId, logError) ?? (backgroundFailure && backgroundFailure.jobId !== failedJobId
    ? importFailureNotice(backgroundFailure.failure, backgroundFailure.jobId) : null)

  useEffect(() => {
    if (!snapshot || failure || cancelling) return
    if ((onSaved || onRefresh) && hasConfirmedImport(snapshot) && lastResult.current.saved !== snapshot.jobId) {
      lastResult.current.saved = snapshot.jobId
      onSaved?.([...new Set(snapshot.results.map(result => result.conversationId!))])
      onRefresh?.(snapshot)
    } else if ((onCancelled || onRefresh) && snapshot.status === 'cancelled' && !snapshot.results.some(isPersistedResult) &&
      lastResult.current.cancelled !== snapshot.jobId) {
      lastResult.current.cancelled = snapshot.jobId
      onCancelled?.()
      onRefresh?.(snapshot)
    }
  }, [snapshot, failure, cancelling, onSaved, onCancelled, onRefresh])

  const reset = useCallback(() => {
    rejectedOperation.current = undefined
    const current = session.current
    current.generation++
    current.jobId = null
    current.snapshot = null
    current.busy = false
    current.cancelling = false
    current.preparing = false
    current.events.clear()
    report.current = null
    opening.current = false
    setSnapshot(null)
    setError(null)
    setOperationFailure(null)
    setBackgroundFailure(null)
    setLogError('')
    setOpeningLog(false)
    setBusy(false)
    setCancelling(false)
    remember(null)
  }, [])

  const accept = useCallback((value: ImportSnapshot) => {
    const current = session.current
    if (!current.alive || current.jobId !== value.jobId) return
    if (value.status === 'removed') { reset(); return }
    if (current.snapshot?.status === 'cancelled' && value.status !== 'cancelled') return
    // 查询和节流通知可能交错，活动任务不能退回较早阶段。
    if (current.snapshot?.jobId === value.jobId && isImportActive(value) &&
      importSnapshotStates.indexOf(value.status) < importSnapshotStates.indexOf(current.snapshot.status)) return
    // 来源名仅用于本窗口区分同名结果，不保留完整候选或已删除、未选项。
    const previous = current.snapshot
    if (value.status === 'completed' && previous?.jobId === value.jobId && !value.candidates.length) {
      const entries = new Map(previous.discovery?.entries.map(entry => [entry.entryId, entry.displayName]))
      const sources = new Map(previous.results.map(result => [result.candidateId, result.sourceName]))
      for (const candidate of previous.candidates) sources.set(candidate.candidateId, entries.get(candidate.entryId))
      value = { ...value, results: value.results.map(result => ({ ...result, sourceName: sources.get(result.candidateId) })) }
    }
    current.snapshot = value
    setSnapshot(value)
    if (value.status === 'cancelled' || hasConfirmedImport(value)) {
      setOperationFailure(null)
      setLogError('')
    }
    if (value.status === 'cancelled') remember(null)
  }, [reset])

  useEffect(() => {
    const current = session.current
    current.alive = true
    function dispose() {
      current.alive = false
      current.generation++
      current.busy = false
      current.cancelling = false
      current.preparing = false
      current.events.clear()
    }
    if (!api?.onImport) return dispose
    const stop = api.onImport(value => {
      if (!current.alive) return
      if (current.jobId === value.jobId) { current.eventVersion++; accept(value) }
      else if (current.preparing) current.events.set(value.jobId, value)
      else {
        const failure = getSnapshotFailure(value)
        setBackgroundFailure(previous => failure ? { jobId: value.jobId, failure } : previous?.jobId === value.jobId ? null : previous)
      }
    })
    let stored: string | null = null
    try { stored = localStorage.getItem(storageKey) } catch { /* 仍可从数据库恢复中断的任务。 */ }
    if (stored || api.getInterruptedImport) {
      const generation = ++current.generation
      current.jobId = stored
      current.busy = !!stored
      setBusy(!!stored)
      const valid = () => current.alive && generation === current.generation
      let version = current.eventVersion
      const restore = async () => {
        // 扫描可能已写库，但窗口退出前还没收到任务编号。
        const interrupted = await api.getInterruptedImport?.().catch(() => undefined)
        if (!valid()) return
        const jobId = interrupted ?? stored
        if (!jobId) return
        if (jobId !== stored) {
          version = current.eventVersion
          current.jobId = jobId
          remember(jobId)
        }
        const value = await api.getImport(jobId)
        if (!valid() || version !== current.eventVersion) return
        if (interrupted === null && getSnapshotFailure(value)?.code === 'INTERRUPTED') {
          reset()
          return
        }
        accept(value)
      }
      const pending = restore().catch(value => {
        if (!valid() || version !== current.eventVersion) return
        const error = phaseError('confirm', value)
        if (['UNKNOWN_JOB', 'INVALID_JOB', 'IMPORT_NOT_FOUND', 'IMPORT_RESULT_REMOVED', 'INVALID_ARGUMENT'].includes(error.code)) {
          remember(null)
          current.jobId = null
        }
        if (error.code !== 'IMPORT_RESULT_REMOVED') setOperationFailure(error)
      }).finally(() => {
        if (restoring.current === pending) restoring.current = null
        if (valid()) { current.busy = false; setBusy(false) }
      })
      restoring.current = pending
    }
    return () => { dispose(); stop() }
  }, [api, accept, reset])

  const reportFailure = useCallback(() => {
    if (!api?.importDiagnostics || !failureKey || !failurePhase || !failureCode) return
    if (report.current?.key !== failureKey) {
      const attempt = api.importDiagnostics.report({ phase: failurePhase, code: failureCode, ...(failedJobId && { jobId: failedJobId }) })
        .then(() => undefined, cause => {
          if (report.current?.done === attempt) report.current = null
          const error = importError(cause)
          return error.action === UNKNOWN_ERROR_MESSAGE ? '无法写入错误日志。' : error.action
        })
      report.current = { key: failureKey, done: attempt }
    }
    return report.current.done
  }, [api, failedJobId, failureCode, failureKey, failurePhase])

  useEffect(() => {
    let live = true
    void reportFailure()?.then(action => {
      if (live && action) setLogError(action)
    })
    return () => { live = false }
  }, [reportFailure])

  async function refresh(jobId: string, valid: () => boolean) {
    const current = session.current, version = current.eventVersion
    try {
      const value = await api!.getImport(jobId)
      if (valid() && version === current.eventVersion) accept(value)
    } catch (cause) {
      if (importError(cause).code !== 'IMPORT_RESULT_REMOVED') throw cause
      if (valid() && current.jobId === jobId) reset()
    }
    return current.snapshot
  }

  function canSelect() {
    const current = session.current
    return !!api && current.alive && !current.busy && !failure &&
      (!current.jobId || current.snapshot?.status === 'cancelled')
  }

  async function startNew() {
    if (restoring.current) await restoring.current
    const current = session.current
    const { jobId, generation, operation } = current
    if (picker.current || current.preparing || current.cancelling) return false
    if (!jobId) return !current.busy && !failure
    if (current.busy && current.snapshot) return false
    const valid = () => current.alive && current.jobId === jobId && current.generation === generation && current.operation === operation
    try {
      const latest = await refresh(jobId, valid)
      if (!valid() || !latest || !(hasConfirmedImport(latest) || latest.status === 'cancelled' || latest.status === 'partially_completed')) return false
      reset()
      return true
    } catch {
      return false
    }
  }

  async function conversationDeleted(id: string) {
    const current = session.current
    if (!current.snapshot?.results.some(result => result.conversationId === id)) return
    const { jobId, generation } = current
    if (!jobId) return
    const version = ++current.eventVersion
    const valid = () => current.alive && current.generation === generation && current.eventVersion === version
    try { await refresh(jobId, valid) }
    catch (cause) { if (valid()) setOperationFailure(phaseError('confirm', cause)) }
  }

  function beginSourceSelection() {
    rejectedOperation.current = undefined
    const current = session.current
    current.jobId = null
    current.snapshot = null
    current.events.clear()
    setSnapshot(null)
    setError(null)
    setOperationFailure(null)
    setLogError('')
    report.current = null
    opening.current = false
    setOpeningLog(false)
    return ++current.generation
  }

  async function select(obtain: () => Promise<SourceHandle[]>, pickerGeneration?: number) {
    if (restoring.current) await restoring.current
    if (!api || !canSelect()) return
    const current = session.current, generation = pickerGeneration ?? beginSourceSelection()
    const valid = () => current.alive && generation === current.generation
    current.busy = true
    setBusy(true)
    try {
      const handles = await obtain()
      if (!valid() || !handles.length) return
      current.preparing = true
      const jobId = await api.prepareImport(handles)
      if (!valid()) { await api.cancelImport(jobId); return }
      current.jobId = jobId
      current.preparing = false
      remember(jobId)
      const early = current.events.get(jobId)
      current.events.clear()
      if (early) accept(early)
      await refresh(jobId, valid)
    } catch (cause) {
      if (valid()) {
        if (cause && typeof cause === 'object' && 'operationId' in cause && isOperationId(cause.operationId)) rejectedOperation.current = cause.operationId
        setOperationFailure(phaseError(current.jobId ? 'scan' : 'source', cause))
      }
    } finally {
      if (valid()) { current.preparing = false; current.busy = false; setBusy(false) }
    }
  }

  async function choose(kind: 'files' | 'directory') {
    if (restoring.current) await restoring.current
    if (!api || picker.current || !canSelect()) return
    const current = session.current, generation = beginSourceSelection()
    const valid = () => current.alive && generation === current.generation
    picker.current = true
    setPickerOpen(true)
    let handles: SourceHandle[]
    try { handles = await api.chooseSources(kind) }
    catch (cause) {
      if (valid()) {
        const error = importError(cause)
        setOperationFailure(error.code === 'OPERATION_FAILED'
          ? { phase: 'source', code: 'PICKER_FAILED', action: error.action }
          : { phase: 'source', ...error })
      }
      return
    } finally {
      picker.current = false
      if (current.alive) setPickerOpen(false)
    }
    if (valid() && handles.length) await select(async () => handles, generation)
  }

  async function run(phase: 'parse' | 'save', operation: (jobId: string) => Promise<unknown>) {
    const current = session.current, jobId = current.jobId
    if (!api || !jobId || current.busy || failure) return
    const generation = current.generation, sequence = ++current.operation
    const valid = () => current.alive && generation === current.generation && sequence === current.operation
    current.busy = true
    setBusy(true)
    try {
      await operation(jobId)
      if (valid()) await refresh(jobId, valid)
    } catch (cause) {
      if (valid() && !getSnapshotFailure(current.snapshot) &&
        (!current.snapshot || !hasConfirmedImport(current.snapshot))) setOperationFailure(phaseError(phase, cause))
    } finally {
      if (valid()) { current.busy = false; setBusy(false) }
    }
  }

  async function preview(candidateId: string, afterOrdinal?: number): Promise<ImportPreview | null> {
    const current = session.current, generation = current.generation, jobId = current.jobId
    if (!api || !jobId) return null
    setError(null)
    try {
      const page = await api.previewImport(jobId, candidateId, { ...(afterOrdinal === undefined ? {} : { afterOrdinal }), limit: 50 })
      return current.alive && generation === current.generation ? page : null
    } catch (cause) {
      if (current.alive && generation === current.generation) setError(importError(cause))
      return null
    }
  }

  async function cancel() {
    const current = session.current, jobId = current.jobId
    if (!api || current.cancelling) return
    if (!jobId) {
      if (failure) reset()
      return
    }
    const generation = current.generation, sequence = ++current.operation
    const valid = () => current.alive && generation === current.generation && sequence === current.operation
    const settled = () => !!current.snapshot && (current.snapshot.status === 'cancelled' || hasConfirmedImport(current.snapshot))
    current.busy = true
    current.cancelling = true
    setBusy(true)
    setCancelling(true)
    let requestFailure: ImportFailure | undefined
    try {
      try { await api.cancelImport(jobId) }
      catch (cause) { requestFailure = phaseError('cancel', cause) }
      if (!valid() || settled()) return
      const value = await refresh(jobId, valid)
      if (!valid() || settled()) return
      // 旧版部分完成没有整批事务，已提交的历史数据仍可继续使用。
      if (!requestFailure && value?.status === 'partially_completed' && !value.failurePhase) {
        reset()
        return
      }
      setOperationFailure(requestFailure ?? { phase: 'cancel', ...importRules.cancel })
    } catch (cause) {
      if (valid() && !settled()) setOperationFailure(requestFailure ?? phaseError('cancel', cause))
    } finally {
      if (valid()) {
        current.busy = false
        current.cancelling = false
        setBusy(false)
        setCancelling(false)
      }
    }
  }

  async function openErrorLog() {
    if (!failureKey || opening.current) return
    const diagnostics = api?.importDiagnostics
    if (!diagnostics) { setLogError('无法定位本次操作日志。'); return }
    const current = session.current, generation = current.generation
    const valid = () => current.alive && current.generation === generation
    opening.current = true
    setOpeningLog(true)
    setLogError('')
    let writeError: string | undefined
    try {
      writeError = await reportFailure()
      if (!valid() || (current.snapshot && (current.snapshot.status === 'cancelled' || hasConfirmedImport(current.snapshot)))) return
      const operationId = current.snapshot?.operationId ?? rejectedOperation.current
      if (writeError && !failedJobId && !operationId) {
        setLogError(writeError)
        return
      }
      if (operationId) await diagnostics.open(failedJobId ?? null, operationId)
      else await diagnostics.open(failedJobId ?? null)
      if (valid()) setLogError('')
    } catch (cause) {
      if (valid()) {
        const error = importError(cause)
        if (writeError && error.code === 'IMPORT_LOG_MISSING') setLogError(writeError)
        else setLogError(error.code === 'OPERATION_FAILED' ? '无法定位本次操作日志。' : error.action)
      }
    } finally {
      if (valid()) {
        opening.current = false
        setOpeningLog(false)
      }
    }
  }

  return {
    snapshot, error: operationFailure ?? error, failure, failedJobId, notice, busy, pickerOpen, cancelling, openingLog, logError,
    startNew, conversationDeleted,
    choose, drop: (files: File[]) => select(() => api!.acceptDroppedFiles(files)), cancel, preview, reset, openErrorLog,
    stage: (entryIds: string[]) => run('parse', jobId => api!.startImport({ kind: 'stage', jobId, entryIds })),
    commit: (decisions: ImportPlan['decisions'], candidateIds?: string[]) => run('save', jobId => api!.startImport({
      kind: 'commit', plan: { jobId, decisions, ...(candidateIds && { candidateIds }) },
    })),
  }
}

export function useImportWorkflow(api?: DesktopApi, callbacks?: ImportCallbacks) {
  const controller = useImport(api, callbacks)
  const started = useRef<string | null>(null)
  const { snapshot, busy, failure } = controller
  useEffect(() => {
    if (!snapshot) { started.current = null; return }
    if (!api || busy || failure) return
    const key = `${snapshot.jobId}:${snapshot.status}`
    if (started.current === key) return
    if (snapshot.status === 'awaiting_confirmation' && snapshot.discovery?.entries.length) {
      started.current = key
      void controller.stage(snapshot.discovery.entries.map(entry => entry.entryId))
    } else if (snapshot.status === 'awaiting_commit' && snapshot.candidates.filter(candidate => candidate.status === 'staged').length === 1) {
      started.current = key
      void controller.commit([])
    }
  }, [api, snapshot, busy, failure, controller])
  return controller
}
