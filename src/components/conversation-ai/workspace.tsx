import Button from '../ui/button'
import Alert from 'antd/es/alert'
import Card from 'antd/es/card'
import Flex from 'antd/es/flex'
import { IconButton, Toolbar, Tooltip } from '../../../packages/whomi-ui'
import Progress from 'antd/es/progress'
import { BoundaryError } from '../../shared/boundary-error'
import { presentDiagnosticFailure as errorText, UNKNOWN_ERROR_MESSAGE } from '../../shared/failure-presentation'
import { useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode, type RefObject } from 'react'
import { createPortal, flushSync } from 'react-dom'
import { ArrowRight, Pause, Play, Box, Check, ChevronDown, FileText, ListX, MessageCircle, PanelLeft, RotateCw, Square, SquarePen, X } from 'lucide-react'
import * as Select from '@radix-ui/react-select'
import type { ReferenceRange } from './selection'
import type { ConversationAiAdapter, ConversationRequest, RestoredConversationTurn } from './types'
import type { AnalysisPreparation, AiThreadSummary } from '../../shared/ai-contract'
import './workspace.css'
import './analysis-panel.css'
import { useAnalysisTask } from './use-analysis-task'
import { ConversationPopoverOwner, ModelSelector, ThinkingSelector, type ThinkingLevel } from './model-selector'
import { usePaneDivider } from '../ui/pane-divider'
import { ManagedRow } from '../ui/managed-row'
import { ExceptionNotice, ExceptionNoticeScope, useExceptionNotice } from '../ui/exception-notices'
import { isInsightScope, MAX_INSIGHT_MESSAGES, type InsightScope, type InsightScopePreview } from '../../shared/conversation-insights'
import { InsightResumeModel } from '../insights/insight-resume-model'
import { InsightScopeFields } from '../insights/insight-scope-fields'
import { formatInsightNumber, insightElapsed, insightPercentage, insightRange, insightSpeed, InsightFailureNotice, InsightRing, InsightStatus, InsightTaskDetails, InsightTaskModel, useInsightRunDuration } from '../insights/insight-task'
import { CherryComposer, clearComposerDraft, clearComposerInputHistory, moveComposerInputHistory, readComposerDraft, useComposerDraft, writeComposerDraft, type CherryComposerHandle } from './cherry/composer'
import { CherryMessages, type CherryMessagesHandle, type CherryMessageTurn } from './cherry/messages'
import { MessageTokensActive } from '../../vendor/cherry-chat/messages/frame/MessageTokens'
import { forgetScrollPosition } from '../../vendor/cherry-chat/messages/list/useScrollPositionMemory'
import { ConversationAcceptancePendingError, ConversationTurnError, isConversationNotSubmitted, matchesConversationRequest } from '../../data/conversation-ai-client'
import '../../vendor/cherry-chat/shared/theme.css'


function discardPreparation(adapter: ConversationAiAdapter | undefined, token: string) {
  // 后台过期清理会补偿离页时的释放失败。
  void adapter?.discardAnalysisPreparation?.(token).catch(() => {})
}

function Popover({ anchor, label, children, onClose, above = false, alignStart = false, onMouseEnter, onMouseLeave, id, focusOnOpen, hint }: {
  anchor: RefObject<HTMLElement | null>; label: string; children: ReactNode; onClose: () => void; above?: boolean; alignStart?: boolean
  onMouseEnter?: () => void; onMouseLeave?: () => void
  id?: string; focusOnOpen?: boolean; hint?: string
}) {
  const body = useRef<HTMLDivElement>(null)
  useEffect(() => { if (focusOnOpen) body.current?.focus({ preventScroll: true }) }, [focusOnOpen])
  const ownerId = useId()
  const [position, setPosition] = useState({ top: 0, left: 0 })
  const close = useRef(onClose)
  close.current = onClose
  useLayoutEffect(() => {
    const place = () => {
      const target = anchor.current?.getBoundingClientRect()
      const rect = body.current?.getBoundingClientRect()
      if (!target || !rect) return
      const titleBarHeight = body.current ? parseFloat(getComputedStyle(body.current).getPropertyValue('--desktop-titlebar-height')) : 0
      const minimumTop = 8 + (Number.isFinite(titleBarHeight) ? titleBarHeight : 0)
      const fitsAbove = target.top - rect.height - 8 >= minimumTop
      const top = (above && fitsAbove) || target.bottom + rect.height + 8 > window.innerHeight
        ? target.top - rect.height - 8 : target.bottom + 8
      setPosition({ top: Math.max(minimumTop, Math.min(top, window.innerHeight - rect.height - 8)),
        left: Math.max(8, Math.min(alignStart ? target.left : target.right - rect.width, window.innerWidth - rect.width - 8)) })
    }
    place()
    window.addEventListener('resize', place)
    window.addEventListener('scroll', place, true)
    const resize = new ResizeObserver(place)
    if (body.current) resize.observe(body.current)
    const insideOverlay = (event: Event) => event.composedPath().some(node => node instanceof HTMLElement &&
      (node.matches('dialog[open], [data-exception-notices]') || node.dataset.conversationPopoverOwner === ownerId))
    const outside = (event: PointerEvent) => {
      if (insideOverlay(event)) return
      if (!body.current?.contains(event.target as Node) && !anchor.current?.contains(event.target as Node)) close.current()
    }
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      if (insideOverlay(event)) return
      event.preventDefault()
      event.stopPropagation()
      close.current()
      anchor.current?.focus()
    }
    document.addEventListener('pointerdown', outside)
    document.addEventListener('keydown', escape, true)
    return () => {
      resize.disconnect()
      window.removeEventListener('resize', place)
      window.removeEventListener('scroll', place, true)
      document.removeEventListener('pointerdown', outside)
      document.removeEventListener('keydown', escape, true)
    }
  }, [anchor, above, alignStart, ownerId])
  const sheet = <div id={id} ref={body} tabIndex={focusOnOpen ? -1 : undefined} className="conversation-popover w-sheet" role="region" aria-label={label}
    style={position} onMouseEnter={onMouseEnter} onMouseLeave={onMouseLeave}>{children}</div>
  return createPortal(<ConversationPopoverOwner.Provider value={ownerId}>
    {hint === undefined ? sheet : <Tooltip title={hint} placement="topRight" open={!!hint} trigger={[]} arrow={false}
      styles={{ root: { pointerEvents: 'none' } }}>{sheet}</Tooltip>}
  </ConversationPopoverOwner.Provider>, document.body)
}

function References({ references, savedIds, onJump, onClear, onRemove, locked = false }: {
  references: readonly ReferenceRange[]; savedIds?: readonly string[]
  onJump: (ids: readonly string[], targetId?: string) => void; onClear?: () => void; onRemove?: (id: string) => void
  locked?: boolean
}) {
  const [open, setOpen] = useState<'hover' | 'pinned' | false>(false)
  // 预览占满窄窗时，把提示放在整个浮层上方，避免反向定位后覆盖原文和相邻按钮。
  const [hint, setHint] = useState<'clear' | ReferenceRange>()
  const hintIndex = hint && hint !== 'clear' ? references.findIndex(item => item.id === hint.id) : -1
  const removeLabel = (index: number) => `移除第 ${index + 1} 组引用`
  const hintText = hint === 'clear' ? '清空全部引用' : hintIndex >= 0 ? removeLabel(hintIndex) : ''
  const hintEvents = (target: 'clear' | ReferenceRange) => ({
    onMouseEnter: () => setHint(target), onMouseLeave: () => setHint(undefined),
    onFocus: () => setHint(target), onBlur: () => setHint(undefined),
  })
  const anchor = useRef<HTMLButtonElement>(null)
  const clearButton = useRef<HTMLButtonElement>(null)
  const list = useRef<HTMLDivElement>(null)
  const popoverId = useId()
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const keep = () => { clearTimeout(timer.current); setOpen(current => current || 'hover') }
  const leave = () => { timer.current = setTimeout(() => setOpen(current => current === 'hover' ? false : current), 180) }
  useEffect(() => () => clearTimeout(timer.current), [])
  const ids = savedIds?.length ? savedIds : references.flatMap(range => range.messages.map(message => message.id))
  const count = onClear ? references.length : ids.length
  if (!count) return null
  if (!references.length) return <Button size="small" className="conversation-reference-chip" onClick={() => onJump(ids)}>
    <FileText aria-hidden="true" />{count} 条引用</Button>
  return <div className="conversation-references" onMouseEnter={keep} onMouseLeave={leave}>
    <Button ref={anchor} size="small" className="conversation-reference-chip" aria-expanded={!!open}
      aria-controls={open ? popoverId : undefined} onKeyDown={event => {
        if (event.key === 'ArrowDown' || (event.key === 'Tab' && !event.shiftKey && open)) {
          event.preventDefault()
          setOpen('pinned')
          requestAnimationFrame(() => list.current?.querySelector('button')?.focus())
        }
      }} onClick={() => {
        if (onClear) setOpen(current => current === 'pinned' ? false : 'pinned')
        else { setOpen(false); onJump(ids) }
      }}>
      <FileText aria-hidden="true" />{count} {onClear ? '组引用' : '条引用'}<ChevronDown aria-hidden="true" />
    </Button>
    {onClear && <Tooltip title="清空全部引用" placement="top" open={!open && hint === 'clear'} trigger={[]} styles={{ root: { pointerEvents: 'none' } }}>
      <Button ref={clearButton} type="text" size="small" disabled={locked} className="conversation-reference-clear"
        aria-label="清空全部引用" {...hintEvents('clear')} icon={<ListX size={16} aria-hidden="true" />} onClick={onClear}>
        <span className="conversation-reference-clear-label">清空全部</span>
      </Button>
    </Tooltip>}
    {open && <Popover id={popoverId} anchor={anchor} above alignStart={!!onClear} label="引用预览" hint={onClear ? hintText : undefined}
      onClose={() => { setHint(undefined); setOpen(false) }} onMouseEnter={keep} onMouseLeave={leave}>
      <div ref={list} className="conversation-reference-list" onKeyDown={event => {
        if (event.key !== 'Tab') return
        const buttons = event.currentTarget.querySelectorAll('button')
        if (event.target !== (event.shiftKey ? buttons[0] : buttons[buttons.length - 1])) return
        event.preventDefault()
        setOpen(false)
        const next = event.shiftKey ? anchor.current : clearButton.current ?? anchor.current
        next?.focus()
      }}>{references.map((reference, index) => {
        const first = reference.messages[0]
        return <div key={reference.id} className="conversation-reference-row">
          <Button type="text" className="conversation-reference-jump" onClick={() => { setOpen(false); onJump(ids, first?.id) }}>
            <FileText aria-hidden="true" /><span><strong>引用 {index + 1} · {first?.senderName ?? '消息'}</strong>
            <span className="conversation-reference-summary"><span>{first?.text || '查看原文'}</span><small>· 共 {reference.messages.length} 条消息</small></span></span>
          </Button>
          {onRemove && <IconButton disabled={locked} className="conversation-icon-button conversation-reference-remove"
              aria-label={removeLabel(index)} {...hintEvents(reference)}
              icon={<X size={16} aria-hidden="true" />} onClick={() => {
                const buttons = list.current?.querySelectorAll<HTMLButtonElement>('.conversation-reference-remove')
                const neighbor = buttons?.[index + 1] ?? buttons?.[index - 1]
                neighbor?.focus({ preventScroll: true })
                setOpen(neighbor ? 'pinned' : false)
                onRemove(reference.id)
              }} />}
        </div>
      })}</div>
    </Popover>}
  </div>
}

type Turn = CherryMessageTurn & { eventSequence?: number; attempt?: number }
type Slots = { analysisControl: ReactNode; chatControl: ReactNode; composer: ReactNode; panelOpen: boolean; referencesLocked: boolean }
const draftScope = (conversationId: string, threadId?: string) => `${conversationId}:${threadId ?? 'initial'}`
type UnconfirmedSubmission = { request: ConversationRequest; draftScope: string; stopRequested: boolean; retry?: Turn; retryBaseline?: { eventSequence: number; attempt: number } }
// 页面卸载只断开观察；在确认受理前继续保留原请求编号。
const unconfirmedSubmissions = new Map<string, UnconfirmedSubmission>()
const submissionListeners = new Set<() => void>()
let submissionRevision = 0
const readSubmissionRevision = () => submissionRevision
function subscribeSubmissions(listener: () => void) {
  submissionListeners.add(listener)
  return () => { submissionListeners.delete(listener) }
}
function notifySubmissions() {
  ++submissionRevision
  for (const listener of submissionListeners) listener()
}
function writeSubmission(id: string, value?: UnconfirmedSubmission) {
  if (value) unconfirmedSubmissions.set(id, value)
  else unconfirmedSubmissions.delete(id)
  notifySubmissions()
}
function retryAdvanced(turn: RestoredConversationTurn, pending: UnconfirmedSubmission) {
  const baseline = pending.retryBaseline ?? pending.retry
  return !!baseline && (turn.eventSequence ?? -1) > (baseline.eventSequence ?? -1) &&
    (baseline.attempt === undefined || (turn.attempt ?? -1) > baseline.attempt)
}
export function ConversationWorkspace({ conversationId, initialAnalysisTaskId, initialAnalysisRestartRequired, openAnalysisOnEntry = false, identityRevision = 0, title, messageCount, sourceStartTimeMs, sourceEndTimeMs, approveAnalysisEntry, references, onClearReferences, onRestoreReferences, onJumpReference, onEndReferenceView, onOpenAnalysisResult, onConfigureModels, adapter, children }: {
  conversationId: string; identityRevision?: number; title: string; messageCount?: number; references: readonly ReferenceRange[]
  onClearReferences: () => void; onJumpReference: (ids: readonly string[], targetId?: string, pending?: boolean) => void
  onRestoreReferences?: (references: readonly ReferenceRange[]) => void
  onEndReferenceView?: () => void
  onConfigureModels?: (onReturn: () => void) => void
  openAnalysisOnEntry?: boolean; initialAnalysisTaskId?: string; initialAnalysisRestartRequired?: boolean
  sourceStartTimeMs?: number | null; sourceEndTimeMs?: number | null
  approveAnalysisEntry?: (trigger: HTMLButtonElement) => boolean
  onOpenAnalysisResult?: (taskId: string) => void
  adapter?: ConversationAiAdapter; children: (slots: Slots) => ReactNode
}) {
  useSyncExternalStore(subscribeSubmissions, readSubmissionRevision, readSubmissionRevision)
  const [panelOpen, setPanelOpen] = useState(false)
  const [composerScope, setComposerScope] = useState(() => draftScope(conversationId))
  const [draft, setDraft] = useComposerDraft(composerScope)
  const [submitting, setSubmitting] = useState(false)
  const submittingRef = useRef(false)
  const scopeTransfer = useRef<{ from: string; to: string } | undefined>(undefined)
  const [sendError, setSendError] = useState('')
  const [replyFailure, setReplyFailure] = useState<{ key: string; requestId: string; attempt?: number }>()
  const [pendingAcceptance, setPendingAcceptance] = useState<{ request: ConversationRequest; stopRequested: boolean; accept: (turn?: RestoredConversationTurn) => void; confirm?: () => Promise<void>; reject: () => void }>()
  const [confirmingAcceptance, setConfirmingAcceptance] = useState(false)
  const submissionReceiver = useRef<{ requestId?: string; accept: (turn: RestoredConversationTurn) => void } | undefined>(undefined)
  const stoppingTurns = useRef(new Map<string, Promise<void>>())
  const [threadId, setThreadId] = useState<string>()
  const heldSubmission = [...unconfirmedSubmissions.values()].find(value => value.request.conversationId === conversationId && value.request.threadId === threadId)
  const submissionLocked = submitting || !!heldSubmission
  const [threads, setThreads] = useState<AiThreadSummary[]>([])
  const [threadListOpen, setThreadListOpen] = useState(false)
  const [threadListLoading, setThreadListLoading] = useState(false)
  const [threadListError, setThreadListError] = useState('')
  const [threadCreating, setThreadCreating] = useState(false)
  const creatingThread = useRef(false)
  const [threadListAttempt, setThreadListAttempt] = useState(0)
  const activeThread = useRef<string | undefined>(undefined)
  const threadGeneration = useRef(0)
  const threadTurns = useRef(new Map<string, Turn[]>())
  const threadReferences = useRef(new Map<string, readonly ReferenceRange[]>())
  const initialModel = (feature: 'analysis' | 'conversation') => adapter?.selectedModels ? adapter.selectedModels[feature] ?? '' : adapter?.models[0]?.id ?? ''
  const [modelId, setModelId] = useState(initialModel('conversation'))
  const [analysisModelId, setAnalysisModelId] = useState(initialModel('analysis'))
  const [thinkingLevel, setThinkingLevel] = useState<ThinkingLevel>()
  const [analysisThinkingLevel, setAnalysisThinkingLevel] = useState<ThinkingLevel>()
  const [modelErrors, setModelErrors] = useState<Partial<Record<'analysis' | 'conversation', string>>>({})
  const [modelSaving, setModelSaving] = useState<Partial<Record<'analysis' | 'conversation', boolean>>>({})
  const [skillId, setSkillId] = useState('')
  const [turns, setTurns] = useState<Turn[]>([])
  const failedReply = replyFailure && turns.find(turn => turn.status === 'failed' && turn.request.requestId === replyFailure.requestId && turn.attempt === replyFailure.attempt)
  useExceptionNotice(failedReply && replyFailure ? { key: replyFailure.key, title: '回答生成失败', detail: failedReply.error || UNKNOWN_ERROR_MESSAGE } : null)
  const latestTurns = useRef(turns)
  const latestReferences = useRef(references)
  latestTurns.current = turns
  latestReferences.current = references
  const [responding, setBusy] = useState(false)
  const busy = responding || turns.some(turn => turn.status === 'running')
  const [analysisOpen, setAnalysisOpen] = useState(openAnalysisOnEntry)
  const analysis = useAnalysisTask(adapter, conversationId, identityRevision, {
    initialTaskId: initialAnalysisTaskId, restartRequired: initialAnalysisRestartRequired, fromMemory: openAnalysisOnEntry,
  })
  const { confirming: analysisConfirming, setConfirming: setAnalysisConfirming, phase: analysisState,
    error: analysisError, setError: setAnalysisError, progress, result: analysisResult, creationFailure } = analysis
  const [preparation, setPreparation] = useState<AnalysisPreparation>()
  const submittedPreparations = useRef(new Set<string>())
  const [analysisScope, setAnalysisScope] = useState<InsightScope>({ kind: 'all' })
  const [scopePreview, setScopePreview] = useState<{ scope: InsightScope; preview: InsightScopePreview }>()
  const [scopeError, setScopeError] = useState('')
  const [scopeAttempt, setScopeAttempt] = useState(0)
  const validScope = isInsightScope(analysisScope)
  const currentScope = scopePreview?.scope === analysisScope ? scopePreview.preview : undefined
  const scopeCount = adapter?.previewInsightScope ? currentScope?.analyzableMessages : analysisScope.kind === 'all' ? messageCount : undefined
  const scopeTooLarge = scopeCount !== undefined && scopeCount > MAX_INSIGHT_MESSAGES
  const [preparing, setPreparing] = useState(false)
  const [prepareAttempt, setPrepareAttempt] = useState(0)
  const [restoring, setRestoring] = useState(false)
  const [restoreError, setRestoreError] = useState('')
  const [narrow, setNarrow] = useState(() => window.matchMedia('(max-width: 1000px)').matches)
  const chatPane = usePaneDivider('assistant', panelOpen && !narrow)
  const source = useRef<HTMLDivElement>(null)
  const aside = useRef<HTMLElement>(null)
  const composer = useRef<CherryComposerHandle>(null)
  const messages = useRef<CherryMessagesHandle>(null)
  const analysisAnchor = useRef<HTMLButtonElement>(null)
  const chatAnchor = useRef<HTMLButtonElement>(null)
  const historyAnchor = useRef<HTMLButtonElement>(null)
  const chatRun = useRef<AbortController | undefined>(undefined)
  const sequence = useRef(0)
  function reportReplyFailure(turn: RestoredConversationTurn) {
    if (turn.state !== 'failed' && turn.state !== 'interrupted') return
    const key = `chat-reply:${turn.requestId}:${turn.attempt ?? sequence.current}`
    setReplyFailure(current => current?.key === key ? current : { key, requestId: turn.requestId, attempt: turn.attempt })
  }
  const alive = useRef(true)
  const selectionGeneration = useRef({ analysis: 0, conversation: 0 })
  const panelId = useId()
  const selectedModel = adapter?.models.find(model => model.id === modelId)
  const selectedAnalysisModel = adapter?.models.find(model => model.id === analysisModelId)
  const insightLevels = selectedAnalysisModel?.insightThinkingLevels ?? selectedAnalysisModel?.thinkingLevels
  const effectiveThinkingLevel = thinkingLevel && selectedModel?.thinkingLevels?.includes(thinkingLevel) ? thinkingLevel : undefined
  const effectiveAnalysisThinkingLevel = analysisThinkingLevel && insightLevels?.includes(analysisThinkingLevel) ? analysisThinkingLevel : undefined
  async function chooseModel(feature: 'analysis' | 'conversation', id: string) {
    const generation = ++selectionGeneration.current[feature]
    setModelErrors(current => ({ ...current, [feature]: '' }))
    setModelSaving(current => ({ ...current, [feature]: true }))
    try {
      await adapter?.selectModel?.(feature, id || null)
      if (selectionGeneration.current[feature] !== generation) return
      if (feature === 'analysis') { setAnalysisModelId(id); setAnalysisThinkingLevel(undefined) } else { setModelId(id); setThinkingLevel(undefined) }
    } catch (error) { if (selectionGeneration.current[feature] === generation) setModelErrors(current => ({ ...current, [feature]: errorText(error) })) }
    finally { if (selectionGeneration.current[feature] === generation) setModelSaving(current => ({ ...current, [feature]: false })) }
  }
  const canSend = !!adapter && !!selectedModel && !!draft.trim() && !busy && !submissionLocked && !pendingAcceptance && !restoring && !threadCreating && !threadListLoading && !threadListError && !modelSaving.conversation

  function finishSubmitting(locked: boolean) {
    submittingRef.current = locked
    setSubmitting(locked)
    if (!locked && scopeTransfer.current) {
      const { from, to } = scopeTransfer.current
      writeComposerDraft(to, readComposerDraft(from))
      clearComposerDraft(from)
      moveComposerInputHistory(from, to)
      scopeTransfer.current = undefined
      setComposerScope(to)
    }
  }

  function activateThread(id: string | undefined, keepDraft = false, keepReferences = keepDraft) {
    ++threadGeneration.current
    setConfirmingAcceptance(false)
    onEndReferenceView?.()
    threadTurns.current.set(activeThread.current ?? 'initial', latestTurns.current)
    threadReferences.current.set(activeThread.current ?? 'initial', latestReferences.current)
    chatRun.current?.abort('detach')
    chatRun.current = undefined
    activeThread.current = id
    setThreadId(id)
    setReplyFailure(undefined)
    const nextScope = draftScope(conversationId, id)
    if (keepDraft && submittingRef.current) scopeTransfer.current = { from: composerScope, to: nextScope }
    else {
      if (keepDraft && nextScope !== composerScope) {
        writeComposerDraft(nextScope, readComposerDraft(composerScope))
        clearComposerDraft(composerScope)
        moveComposerInputHistory(composerScope, nextScope)
      }
      setComposerScope(nextScope)
    }
    if (!keepDraft) {
      setTurns(threadTurns.current.get(id ?? '') ?? [])
    }
    setBusy(false)
    setRestoring(false)
    setRestoreError('')
    setSendError('')
    if (!keepReferences) {
      if (onRestoreReferences) onRestoreReferences(threadReferences.current.get(id ?? '') ?? [])
      else onClearReferences()
    }
    const pending = [...unconfirmedSubmissions.values()].find(value => value.request.conversationId === conversationId && value.request.threadId === id)
    if (pending && !pending.retry) onRestoreReferences?.(pending.request.references)
  }
  function focusThreadEditor() {
    setThreadListOpen(false)
    requestAnimationFrame(() => composer.current?.focus())
  }
  async function newThread(keepDraft = false) {
    if (!adapter?.createThread || creatingThread.current || restoring || threadListLoading) return
    const origin = activeThread.current
    if (origin && latestTurns.current.length === 0 && !restoreError) {
      onEndReferenceView?.()
      focusThreadEditor()
      return origin
    }
    creatingThread.current = true
    setThreadCreating(true)
    setThreadListError('')
    try {
      const created = await adapter.createThread(conversationId)
      if (!alive.current) return
      setThreads(items => [...items.filter(item => item.pinned), created, ...items.filter(item => !item.pinned && item.id !== created.id)])
      if (activeThread.current !== origin) return
      activateThread(created.id, keepDraft || (!origin && latestTurns.current.length === 0))
      focusThreadEditor()
      return created.id
    } catch (error) { if (keepDraft) throw error; if (alive.current) setThreadListError(errorText(error)) }
    finally { creatingThread.current = false; if (alive.current) setThreadCreating(false) }
  }

  useEffect(() => {
    if (!panelOpen || !adapter?.listThreads) return
    let current = true
    setThreadListLoading(true)
    setThreadListError('')
    void adapter.listThreads(conversationId).then(items => {
      if (!current) return
      setThreads(items)
      if (!activeThread.current && items[0]) {
        const targetScope = draftScope(conversationId, items[0].id)
        activateThread(items[0].id, !!readComposerDraft(composerScope) && !readComposerDraft(targetScope), !!latestReferences.current.length)
      }
    }, error => { if (current) setThreadListError(errorText(error)) }).finally(() => { if (current) setThreadListLoading(false) })
    return () => { current = false }
  }, [adapter, conversationId, panelOpen, threadListAttempt])

  useEffect(() => {
    alive.current = true
    setReplyFailure(undefined)
    setModelId(initialModel('conversation'))
    setAnalysisModelId(initialModel('analysis'))
    setModelErrors({})
    setModelSaving({})
    setBusy(false)
    setTurns(items => items.map(turn => turn.status === 'running' ? { ...turn, status: 'stopped' } : turn))
    return () => {
      alive.current = false
      ++threadGeneration.current
      selectionGeneration.current.analysis++
      selectionGeneration.current.conversation++
      chatRun.current?.abort('detach')
      chatRun.current = undefined
    }
  }, [conversationId, adapter])
  useEffect(() => {
    if (!adapter?.watchThread && !adapter?.restoreThread) return
    if (adapter.listThreads && !threadId) return
    const controller = new AbortController()
    const stoppingReadbacks = new Set<string>()
    const runningTurns = new Map<string, RestoredConversationTurn>()
    setRestoring(true)
    setRestoreError('')
    const receive: Parameters<NonNullable<ConversationAiAdapter['watchThread']>>[1] = values => {
      if (controller.signal.aborted || (threadId && activeThread.current !== threadId)) return
      setRestoring(false)
      for (const value of values) {
        // 首次读到的终态属于历史；只有观察到进行中的轮次才报告随后的失败。
        const running = runningTurns.get(value.id)
        if (running && (value.eventSequence ?? 0) < (running.eventSequence ?? 0)) continue
        if (['queued', 'running'].includes(value.state)) runningTurns.set(value.id, value)
        else if (runningTurns.delete(value.id)) reportReplyFailure(value)
        const pending = unconfirmedSubmissions.get(value.requestId)
        if (!pending || !matchesConversationRequest(value, pending.request) ||
          (pending.retry && !retryAdvanced(value, pending))) continue
        if (pending.stopRequested && ['queued', 'running'].includes(value.state)) {
          if (adapter.stopTurn && !stoppingReadbacks.has(value.id)) {
            stoppingReadbacks.add(value.id)
            void stopPersistedTurn(value.id).then(async () => {
              if (!controller.signal.aborted && adapter.restoreThread) receive(await adapter.restoreThread(conversationId, threadId))
            }).catch(error => {
              if (!controller.signal.aborted && unconfirmedSubmissions.get(value.requestId) === pending) setSendError(errorText(error))
            }).finally(() => stoppingReadbacks.delete(value.id))
          }
          continue
        }
        if (submissionReceiver.current?.requestId === value.requestId) submissionReceiver.current.accept(value)
        else {
          reportReplyFailure(value)
          writeSubmission(value.requestId)
          if (!pending.retry) { clearComposerDraft(pending.draftScope); clearComposerDraft(draftScope(conversationId, threadId)); onClearReferences() }
          setSendError('')
        }
      }
      setTurns(previous => {
        const restored: Turn[] = values.map(value => {
          const existing = previous.find(turn => turn.request.requestId === value.requestId)
          if (existing && (existing.eventSequence ?? -1) > (value.eventSequence ?? -1)) return existing
          return { id: value.id, remote: true, eventSequence: value.eventSequence, attempt: value.attempt, request: { conversationId, threadId, turnId: value.id, referenceIds: value.referenceIds, requestId: value.requestId, prompt: value.prompt,
            modelId: value.modelId, thinkingLevel: value.thinkingLevel, skillId: value.skillId, references: existing?.request.references ?? [] },
            modelIdentity: value.modelIdentity, referenceIds: value.referenceIds, text: value.text, usage: value.usage,
            error: value.error || (value.state === 'interrupted' || value.state === 'failed' ? UNKNOWN_ERROR_MESSAGE : undefined),
            status: ['queued', 'running'].includes(value.state) ? 'running' : value.state === 'completed' ? 'done' : value.state === 'stopped' ? 'stopped' : 'failed' }
        })
        return [...restored, ...previous.filter(turn => !turn.remote && !values.some(value => value.requestId === turn.request.requestId))]
      })
      setBusy(values.some(turn => ['queued', 'running'].includes(turn.state)) || !!chatRun.current)
    }
    const work = adapter.watchThread ? adapter.watchThread(conversationId, receive, controller.signal, threadId)
      : adapter.restoreThread!(conversationId, threadId).then(receive)
    void work.catch(error => { if (!controller.signal.aborted) { setRestoring(false); setRestoreError(errorText(error)) } })
    return () => controller.abort('detach')
  }, [adapter, conversationId, threadId])
  useEffect(() => {
    if (!analysisOpen || !analysisConfirming || !validScope || !adapter?.previewInsightScope) return
    let current = true
    setScopeError('')
    setScopePreview(undefined)
    void adapter.previewInsightScope({ conversationId, scope: analysisScope }).then(preview => {
      if (current) setScopePreview({ scope: analysisScope, preview })
    }, error => { if (current) setScopeError(errorText(error)) })
    return () => { current = false }
  }, [analysisOpen, analysisConfirming, validScope, adapter, conversationId, analysisScope, scopeAttempt])
  useEffect(() => {
    if (!analysisOpen || !analysisConfirming || !adapter?.prepareAnalysis || !selectedAnalysisModel || !validScope ||
      (adapter.previewInsightScope && !currentScope?.analyzableMessages) || scopeTooLarge) {
      setPreparing(false)
      setPreparation(undefined)
      if (analysisOpen && analysisConfirming && scopeTooLarge) setAnalysisError('')
      return
    }
    let current = true
    let preparedToken: string | undefined
    setPreparing(true)
    setPreparation(undefined)
    setAnalysisError('')
    void adapter.prepareAnalysis({ conversationId, modelId: analysisModelId, scope: analysisScope,
      ...(effectiveAnalysisThinkingLevel ? { thinkingLevel: effectiveAnalysisThinkingLevel } : {}) }).then(value => {
      preparedToken = value.token
      if (current) setPreparation(value)
      else discardPreparation(adapter, value.token)
    }, error => { if (current) setAnalysisError(errorText(error)) }).finally(() => { if (current) setPreparing(false) })
    return () => {
      current = false
      if (preparedToken && !submittedPreparations.current.has(preparedToken)) discardPreparation(adapter, preparedToken)
    }
  }, [analysisOpen, analysisConfirming, adapter, conversationId, identityRevision, analysisModelId, effectiveAnalysisThinkingLevel,
    selectedAnalysisModel, prepareAttempt, analysisScope, validScope, currentScope, scopeTooLarge])
  useEffect(() => {
    const query = window.matchMedia('(max-width: 1000px)')
    const update = () => { setNarrow(query.matches); if (query.matches) setThreadListOpen(false) }
    query.addEventListener('change', update)
    return () => query.removeEventListener('change', update)
  }, [])
  useLayoutEffect(() => {
    if (panelOpen) composer.current?.focus()
  }, [panelOpen])
  function closePanel() {
    setPanelOpen(false)
    requestAnimationFrame(() => {
      chatAnchor.current?.focus()
    })
  }
  function jump(ids: readonly string[], targetId?: string, pending = false) {
    if (narrow) setPanelOpen(false)
    onJumpReference(ids, targetId, pending)
  }
  function restoredTurn(value: RestoredConversationTurn, request: ConversationRequest): Turn {
    return { id: value.id, remote: true, eventSequence: value.eventSequence, attempt: value.attempt,
      request: { ...request, turnId: value.id, requestId: value.requestId, modelId: value.modelId,
        thinkingLevel: value.thinkingLevel, skillId: value.skillId, referenceIds: value.referenceIds },
      modelIdentity: value.modelIdentity, referenceIds: value.referenceIds, text: value.text, usage: value.usage,
      error: value.error || (value.state === 'interrupted' || value.state === 'failed' ? UNKNOWN_ERROR_MESSAGE : undefined),
      status: ['queued', 'running'].includes(value.state) ? 'running' : value.state === 'completed' ? 'done' : value.state === 'stopped' ? 'stopped' : 'failed' }
  }
  function replaceTurn(next: Turn) {
    setTurns(items => {
      const index = items.findIndex(item => item.request.requestId === next.request.requestId)
      if (index < 0) return [...items, next]
      const previous = items[index]
      if ((previous.eventSequence ?? -1) > (next.eventSequence ?? -1)) return items
      return items.map((item, i) => i === index ? { ...next, modelIdentity: next.modelIdentity ?? item.modelIdentity } : item)
    })
  }
  function stopPersistedTurn(id: string) {
    const existing = stoppingTurns.current.get(id)
    if (existing) return existing
    const work = (async () => {
      if (!adapter?.stopTurn) throw new BoundaryError('STOP_UNAVAILABLE', '请重新打开当前对话，停止回答。')
      await adapter.stopTurn(id)
    })().finally(() => stoppingTurns.current.delete(id))
    stoppingTurns.current.set(id, work)
    return work
  }
  async function stopChat() {
    const running = latestTurns.current.find(turn => turn.status === 'running')
    const pending = running?.request.requestId ? unconfirmedSubmissions.get(running.request.requestId) : undefined
    if (pending) { pending.stopRequested = true; notifySubmissions() }
    const generation = threadGeneration.current
    const controller = chatRun.current
    if (running?.remote && adapter?.stopTurn) {
      controller?.abort('detach')
      chatRun.current = undefined
      try {
        await stopPersistedTurn(String(running.id))
        if (!alive.current || generation !== threadGeneration.current) return
        setBusy(false)
        setTurns(items => items.map(turn => turn.id === running.id && turn.status === 'running' ? { ...turn, status: 'stopped' } : turn))
      } catch (error) {
        if (alive.current && generation === threadGeneration.current) setRestoreError(errorText(error))
      }
    } else {
      controller?.abort()
      chatRun.current = undefined
      setBusy(false)
      setTurns(items => items.map(turn => turn.status === 'running' ? { ...turn, status: 'stopped' } : turn))
    }
  }
  async function send(text: string, retry?: Turn, recovery?: UnconfirmedSubmission): Promise<boolean> {
    if (!adapter || chatRun.current || (!recovery && (busy || heldSubmission || pendingAcceptance || (!retry && !canSend)))) return false
    setSendError('')
    setReplyFailure(undefined)
    retry ??= recovery?.retry
    const request: ConversationRequest = recovery?.request ?? (retry ? { ...retry.request, turnId: String(retry.id) } : {
      requestId: crypto.randomUUID(), conversationId, threadId, prompt: text,
      references: references.map(reference => ({ ...reference, messages: [...reference.messages] })), modelId,
      ...(effectiveThinkingLevel ? { thinkingLevel: effectiveThinkingLevel } : {}),
      history: turns.filter(turn => turn.status === 'done').flatMap(turn => [
        { role: 'user' as const, text: turn.request.prompt, references: turn.request.references },
        { role: 'assistant' as const, text: turn.text },
      ]),
      ...(references.length && adapter.skills.some(skill => skill.id === skillId) ? { skillId } : {}),
    })
    const submission: UnconfirmedSubmission = recovery ?? { request, draftScope: composerScope, stopRequested: false, retry }
    writeSubmission(request.requestId!, submission)
    const currentAttempt = ++sequence.current
    const id = retry?.id ?? currentAttempt
    const modelIdentity = retry ? retry.modelIdentity : (selectedModel ? { id: selectedModel.id, label: selectedModel.label, model: selectedModel.model, version: selectedModel.version } : undefined)
    try {
      request.threadId ??= adapter.createThread ? await newThread(true) : undefined
      if (!alive.current || (adapter.createThread && !request.threadId)) { writeSubmission(request.requestId!); return false }
    } catch (error) {
      writeSubmission(request.requestId!)
      if (alive.current) setSendError(errorText(error))
      return false
    }
    const next: Turn = { id, request, modelIdentity, text: '', status: 'running' }
    setTurns(items => items.some(item => item.request.requestId === request.requestId)
      ? items.map(item => item.request.requestId === request.requestId ? next : item) : [...items, next])
    setBusy(true)
    const generation = threadGeneration.current
    let accepted = false
    let settledAcceptance = false
    return new Promise<boolean>(resolve => {
      const settle = (value: boolean) => {
        if (settledAcceptance) return
        settledAcceptance = true
        resolve(value)
      }
      const current = () => alive.current && generation === threadGeneration.current
      const receiveTurn = (value: RestoredConversationTurn) => {
        replaceTurn(restoredTurn(value, request))
        reportReplyFailure(value)
      }
      const onAccepted = (value?: RestoredConversationTurn) => {
        if (!current()) { settle(false); return }
        if (value) receiveTurn(value)
        if (accepted) return
        accepted = true
        messages.current?.scrollToBottom()
        writeSubmission(request.requestId!)
        submissionReceiver.current = undefined
        if (!retry) {
          if (recovery) { clearComposerDraft(recovery.draftScope); clearComposerDraft(composerScope) }
          onClearReferences()
          if (request.threadId) setThreads(items => items.map(item => item.id === request.threadId && item.title === '新对话'
            ? { ...item, title: Array.from(request.prompt.replace(/\s+/g, ' ')).slice(0, 40).join('') } : item))
        }
        setPendingAcceptance(undefined)
        setSendError('')
        settle(true)
      }
      submissionReceiver.current = { requestId: request.requestId, accept: onAccepted }
      let observationCount = 0
      const observe = async () => {
        const firstSubmission = !recovery && observationCount++ === 0
        const controller = new AbortController()
        chatRun.current = controller
        setBusy(true)
        const active = () => current() && chatRun.current === controller
        try {
          const result = await adapter.respond(request, { signal: controller.signal, onAccepted,
            onSnapshot: value => { if (active()) receiveTurn(value) }, onText: value => {
            if (active()) setTurns(items => items.map(item => item.request.requestId === request.requestId && item.eventSequence === undefined ? { ...item, text: value } : item))
          } })
          if (!active()) { settle(false); return }
          if (!accepted) onAccepted(result.turn)
          else if (result.turn) receiveTurn(result.turn)
          if (!result.turn) setTurns(items => items.map(item => item.request.requestId === request.requestId
            ? { ...item, modelIdentity: result.modelIdentity ?? item.modelIdentity, text: result.text, usage: result.usage, status: 'done' } : item))
        } catch (error) {
          if (error instanceof ConversationAcceptancePendingError && !accepted && unconfirmedSubmissions.get(request.requestId!) === submission) {
            submission.stopRequested ||= error.stopRequested
            submission.retryBaseline = error.retryBaseline
            notifySubmissions()
          }
          if (!accepted && firstSubmission && isConversationNotSubmitted(error) && unconfirmedSubmissions.get(request.requestId!) === submission) {
            writeSubmission(request.requestId!)
            if (submissionReceiver.current?.requestId === request.requestId) submissionReceiver.current = undefined
            if (current()) {
              setPendingAcceptance(undefined)
              setBusy(false)
              setSendError(error instanceof DOMException && error.name === 'AbortError' ? '' : errorText(error))
              setTurns(items => retry ? items.map(item => item.request.requestId === request.requestId ? retry : item)
                : items.filter(item => item.request.requestId !== request.requestId))
            }
            settle(false)
            return
          }
          if (!active()) { settle(false); return }
          // 再次确认的前置失败不能证明此前请求尚未入库。
          if (!firstSubmission && !accepted && isConversationNotSubmitted(error)) {
            error = new ConversationAcceptancePendingError(request.requestId!, { stopRequested: submission.stopRequested, retryBaseline: submission.retryBaseline })
          }
          if (error instanceof ConversationAcceptancePendingError && !accepted) {
            setSendError(errorText(error))
            setPendingAcceptance({ request, stopRequested: error.stopRequested, accept: onAccepted,
              confirm: error.stopRequested || request.turnId ? undefined : observe, reject: () => {
                writeSubmission(request.requestId!)
                submissionReceiver.current = undefined
                setTurns(items => items.filter(item => item.request.requestId !== request.requestId))
                setPendingAcceptance(undefined)
                settle(false)
              } })
          } else if (accepted || error instanceof ConversationTurnError) {
            if (error instanceof ConversationTurnError) {
              if (!accepted) onAccepted(error.turn)
              else receiveTurn(error.turn)
            } else if (!(error instanceof DOMException && error.name === 'AbortError')) {
              setRestoreError(errorText(error))
            }
          } else {
            writeSubmission(request.requestId!)
            submissionReceiver.current = undefined
            setPendingAcceptance(undefined)
            setSendError(errorText(error))
            setTurns(items => retry ? items.map(item => item.request.requestId === request.requestId ? retry : item)
              : items.filter(item => item.request.requestId !== request.requestId))
            settle(false)
          }
        } finally {
          if (active()) { chatRun.current = undefined; setBusy(false) }
        }
      }
      void observe()
    })
  }
  async function confirmPendingAcceptance() {
    if ((!pendingAcceptance && !heldSubmission) || confirmingAcceptance) return
    const generation = threadGeneration.current
    const requestId = pendingAcceptance?.request.requestId ?? heldSubmission?.request.requestId
    const capturedSubmission = requestId ? unconfirmedSubmissions.get(requestId) : undefined
    const stillPending = () => alive.current && generation === threadGeneration.current &&
      !!requestId && !!capturedSubmission && unconfirmedSubmissions.get(requestId) === capturedSubmission
    setConfirmingAcceptance(true)
    try {
      if (!pendingAcceptance && heldSubmission && !heldSubmission.stopRequested && !heldSubmission.request.turnId) { await send('', undefined, heldSubmission); return }
      const pending = pendingAcceptance ?? (heldSubmission && {
        request: heldSubmission.request, confirm: undefined,
        reject: () => { writeSubmission(heldSubmission.request.requestId!); setSendError('未发送，请重新发送。') },
        accept: (value: RestoredConversationTurn) => {
          writeSubmission(heldSubmission.request.requestId!)
          if (!heldSubmission.retry) {
            clearComposerDraft(heldSubmission.draftScope)
            clearComposerDraft(composerScope)
            onClearReferences()
          }
          replaceTurn(restoredTurn(value, heldSubmission.request))
          reportReplyFailure(value)
          setSendError('')
        },
      })
      if (!pending) return
      if (pending.confirm) { await pending.confirm(); return }
      const request = pending.request
      if (!adapter?.restoreThread) throw new BoundaryError('CONFIRM_UNAVAILABLE', '请重新打开当前对话，确认发送状态。')
      const values = await adapter.restoreThread(request.conversationId, request.threadId)
      if (!stillPending()) return
      const saved = values.find(value => value.requestId === request.requestId)
      if (!saved) { pending.reject(); setSendError('未发送，请重新发送。'); return }
      if (!matchesConversationRequest(saved, request)) throw new BoundaryError('CONVERSATION_ACCEPTANCE_PENDING', '发送状态待确认，请再次确认。')
      const submission = unconfirmedSubmissions.get(request.requestId!)
      if (request.turnId && (!submission || !retryAdvanced(saved, submission))) throw new BoundaryError('CONVERSATION_ACCEPTANCE_PENDING', '重试状态待确认，请再次确认。')
      if (submission?.stopRequested && ['queued', 'running'].includes(saved.state)) {
        if (!adapter.stopTurn) throw new BoundaryError('STOP_UNAVAILABLE', '请重新打开当前对话，停止回答。')
        await stopPersistedTurn(saved.id)
        if (!stillPending()) return
      }
      const latest = (await adapter.restoreThread(request.conversationId, request.threadId)).find(value => value.id === saved.id)
      if (!stillPending()) return
      pending.accept(latest ?? saved)
    } catch (error) { if (stillPending()) setSendError(errorText(error)) }
    finally { if (alive.current && generation === threadGeneration.current) setConfirmingAcceptance(false) }
  }
  const rangeCount = scopeTooLarge ? scopeCount : preparation?.analyzableMessages ?? scopeCount
  const scopeLoading = !!adapter?.previewInsightScope && validScope && !currentScope && !scopeError
  const canStart = !!selectedAnalysisModel && validScope && !scopeLoading && !scopeError && rangeCount !== 0 &&
    (rangeCount === undefined || rangeCount <= MAX_INSIGHT_MESSAGES) &&
    !modelSaving.analysis && !preparing && (adapter?.prepareAnalysis ? !!preparation : analysisScope.kind === 'all' || rangeCount !== undefined)

  function analyze() {
    if (!canStart || !analysisAnchor.current || approveAnalysisEntry?.(analysisAnchor.current) === false) return
    const token = preparation?.token
    if (token) {
      if (submittedPreparations.current.has(token)) return
      // 确认界面先关闭，后端受理前仍需保留准备快照。
      submittedPreparations.current.add(token)
    }
    void analysis.run({ conversationId, modelId: analysisModelId,
      ...(analysisScope.kind === 'dates' ? { scope: analysisScope } : {}),
      ...(effectiveAnalysisThinkingLevel ? { thinkingLevel: effectiveAnalysisThinkingLevel } : {}),
      ...(token ? { preparationToken: token, requestId: crypto.randomUUID() } : {}) }).finally(() => {
      if (token) {
        submittedPreparations.current.delete(token)
        discardPreparation(adapter, token)
      }
    })
  }
  const completed = progress?.analyzedMessages
  const total = progress?.totalMessages
  const percentage = insightPercentage(completed, total)
  const percentText = percentage === undefined ? undefined : percentage > 0 && percentage < 1 ? '<1%'
    : percentage > 99 && percentage < 100 ? '>99%' : Math.round(percentage) + '%'
  const analysisUsage = analysisResult?.usage ?? progress?.usage
  const confirmAnalysis = () => { setPreparation(undefined); setAnalysisConfirming(true); setAnalysisError(''); setPrepareAttempt(value => value + 1) }
  const activeTask = progress?.task
  const [replacingAnalysisModel, setReplacingAnalysisModel] = useState(false)
  const replaceAnalysisTrigger = useRef<HTMLButtonElement>(null)
  useEffect(() => { setReplacingAnalysisModel(false) }, [activeTask?.id, analysisState])
  function cancelAnalysisReplacement() {
    flushSync(() => setReplacingAnalysisModel(false))
    replaceAnalysisTrigger.current?.focus()
  }
  const pauseSupported = !!adapter?.continueAnalysis
  const waitingForStart = analysisState === 'running' && pauseSupported &&
    (!activeTask || !['queued', 'running'].includes(activeTask.state))
  const previous = creationFailure?.previous
  const reportResult = analysisState === 'done' ? analysisResult : previous?.phase === 'done' ? previous.result : undefined
  const titles = { idle: '生成中', running: '生成中', done: '已完成', interrupted: '生成失败',
    stopped: pauseSupported ? '已暂停' : '已停止', failed: '生成失败' } as const
  const statusTitle = analysis.stopping ? '正在暂停' : analysis.resuming === 'continue' ? '正在继续'
    : analysis.resuming === 'retry' ? '正在重试'
    : activeTask?.restartRequired ? '需重新生成'
    : analysisState === 'running' && activeTask?.state === 'queued' ? '排队中' : titles[analysisState]
  const closeAnalysis = () => {
    setReplacingAnalysisModel(false)
    setAnalysisOpen(false)
    if (analysisState !== 'idle') setAnalysisConfirming(false)
    analysisAnchor.current?.focus()
  }
  function configureModels(fromAnalysis: boolean) {
    if (!onConfigureModels) return
    if (fromAnalysis) setAnalysisOpen(false)
    onConfigureModels(() => {
      if (!alive.current) return
      if (fromAnalysis) { confirmAnalysis(); setAnalysisOpen(true) }
      else composer.current?.focus()
    })
  }
  const coverageDescription = completed !== undefined && total !== undefined
    ? `${statusTitle}，已提交分析 ${formatInsightNumber(completed)} / ${formatInsightNumber(total)} 条`
    : analysisState === 'idle' ? undefined : statusTitle
  const runDuration = useInsightRunDuration(analysisOpen ? activeTask : undefined)
  const failure = analysisState === 'failed' || analysisState === 'interrupted'
  const retryBeforeCreation = failure && !activeTask
  const reportId = reportResult?.taskId
  const reportAvailable = reportId && onOpenAnalysisResult
  function openReport() {
    if (!reportId || !onOpenAnalysisResult) return
    closeAnalysis()
    onOpenAnalysisResult(reportId)
  }
  function openAnalysis() {
    if (!analysisAnchor.current || (analysisConfirming && approveAnalysisEntry?.(analysisAnchor.current) === false)) return
    setAnalysisOpen(true)
  }
  function again() {
    if (!analysisAnchor.current) return
    if (approveAnalysisEntry?.(analysisAnchor.current) === false) { closeAnalysis(); return }
    if (creationFailure) setAnalysisScope(creationFailure.scope ?? { kind: 'all' })
    else if (activeTask?.restartRequired && activeTask.scope) setAnalysisScope(activeTask.scope)
    else if (!retryBeforeCreation) setAnalysisScope({ kind: 'all' })
    confirmAnalysis()
  }
  const failedScope = creationFailure?.scope
  const failedRange = failedScope?.kind === 'dates'
    ? failedScope.startDate.replaceAll('-', '.') + '—' + failedScope.endDate.replaceAll('-', '.') : '全部记录'
  const analysisControl = <>
    <Button ref={analysisAnchor} className="conversation-analysis-trigger" aria-expanded={analysisOpen} aria-description={coverageDescription} title={coverageDescription}
      onClick={() => analysisOpen ? closeAnalysis() : openAnalysis()}>
      {analysisState === 'done' ? <Check aria-hidden="true" className="insight-complete-icon" /> : <InsightRing size={18} percentage={percentage} />}会话洞察
    </Button>
    {analysisOpen && <Popover anchor={analysisAnchor} focusOnOpen label="会话洞察状态" onClose={closeAnalysis}>
      <Card className="analysis-sheet" title={<h3>会话洞察</h3>} size="small"
        extra={<Button type="text" className="insight-close" aria-label="关闭会话洞察" onClick={closeAnalysis}><X aria-hidden="true" /></Button>}>
        {analysisConfirming ? <>
          <p className="analysis-conversation">当前会话：{preparation?.title ?? title}</p>
          <InsightScopeFields value={analysisScope} onChange={scope => {
            setAnalysisScope(scope); setPreparation(undefined); setScopeError(''); setAnalysisError('')
          }} count={rangeCount} start={sourceStartTimeMs ?? (analysisScope.kind === 'all' ? currentScope?.sourceStartTimeMs : undefined)}
            end={sourceEndTimeMs ?? (analysisScope.kind === 'all' ? currentScope?.sourceEndTimeMs : undefined)}
            loading={scopeLoading} available={!!adapter} />
          {scopeError && <p className="conversation-error"><ExceptionNotice title="无法读取对话范围" detail={scopeError} />{' '}
            <Button onClick={() => setScopeAttempt(value => value + 1)}>重试</Button>
          </p>}
          <div className="analysis-model-row">
            <span>分析模型</span>
            {adapter?.models.length ? <Flex wrap align="center" gap={6} className="analysis-model-options"><ModelSelector label="分析模型" models={adapter.models} value={selectedAnalysisModel?.id ?? ''}
              disabled={modelSaving.analysis}
              onSelect={id => { void chooseModel('analysis', id) }} />
            {insightLevels?.length ? <ThinkingSelector levels={insightLevels} value={analysisThinkingLevel} onSelect={setAnalysisThinkingLevel} disabled={modelSaving.analysis} /> : null}</Flex>
              : <div className="analysis-model-unavailable"><span>暂无可用模型</span>
                {onConfigureModels && <Button type="link" size="small" onClick={() => configureModels(true)}>去配置</Button>}
              </div>}
          </div>
          <Alert className="analysis-notice" role="note" showIcon type="info" title="所选内容将发送至所选模型服务。" />
          {modelErrors.analysis && <ExceptionNotice title="无法切换分析模型" detail={modelErrors.analysis} className="conversation-error" />}
          {analysisError && <ExceptionNotice title="无法开始会话洞察" detail={analysisError} className="conversation-error" />}
          <footer>
            <Button onClick={closeAnalysis}>取消</Button>
            {analysisError && selectedAnalysisModel && adapter?.prepareAnalysis && !preparing && !preparation &&
              <Button onClick={confirmAnalysis}>重新核对</Button>}
            <Button type="primary" disabled={!canStart} onClick={analyze}>开始洞察</Button>
          </footer>
        </> : creationFailure ? <>
          <div className="analysis-progress-heading"><p className="analysis-conversation">当前会话：{title}</p><InsightStatus status={statusTitle} /></div>
          <p className="analysis-description">分析范围：{failedRange}</p>
          <ExceptionNotice title="无法开始会话洞察" detail={creationFailure.error} className="conversation-error" />
          <footer>
            {reportAvailable && <Button onClick={openReport}>查看上次报告</Button>}
            {previous?.progress?.task && previous.phase !== 'done' &&
              <Button onClick={analysis.restorePrevious}>返回上次任务</Button>}
            <Button type="primary" onClick={again}>重试生成</Button>
          </footer>
        </> : <>
          <div className="analysis-progress-heading"><p className="analysis-conversation">当前会话：{title}</p><InsightStatus status={statusTitle} /></div>
          <div className="analysis-meter">
            <strong>消息处理进度</strong>
            <div className="analysis-meter-values"><span>{completed !== undefined && total !== undefined
              ? `已提交分析 ${formatInsightNumber(completed)} / ${formatInsightNumber(total)} 条` : '—'}</span>
              {percentText && <strong>{percentText}</strong>}</div>
            <Progress aria-label="消息处理进度" aria-valuenow={percentage} percent={percentage} strokeColor="var(--focus)" showInfo={false} status="normal" />
          </div>
          <dl className="insight-task-runtime">
            <div><dt>已运行时间</dt><dd>{insightElapsed(runDuration)}</dd></div>
            <div><dt>平均分析速度</dt><dd>{insightSpeed(completed, runDuration)}</dd></div>
          </dl>
          <InsightTaskModel task={activeTask} model={selectedAnalysisModel?.label} replacing={replacingAnalysisModel && analysis.replaceable} />
          <InsightTaskDetails usage={analysisUsage} range={activeTask ? insightRange(activeTask) : undefined} outputSpeed={progress?.outputTokensPerSecond} />
          {analysis.failureTask && (analysisError || failure)
            ? <InsightFailureNotice task={analysis.failureTask} className="conversation-error" actionFailure={analysis.actionFailure} />
            : analysisError && <ExceptionNotice title="会话洞察异常" detail={analysisError} className="conversation-error" />}
          {replacingAnalysisModel && activeTask && analysis.replaceable ? <InsightResumeModel task={activeTask} models={adapter?.models ?? []} reloadModels={adapter?.reloadModels}
            busy={!!analysis.resuming} onCancel={cancelAnalysisReplacement} onContinue={replacement => {
              void analysis.run(undefined, replacement).then(accepted => { if (accepted) setReplacingAnalysisModel(false) })
            }} /> : <footer>{analysisState === 'running'
            ? <Button disabled={analysis.stopping || waitingForStart} onClick={() => { void analysis.stop() }}>
                {pauseSupported ? <Pause aria-hidden="true" /> : <Square aria-hidden="true" />}{pauseSupported ? '暂停生成' : '停止生成'}</Button> : null}
            {analysisState !== 'running' && analysisState !== 'idle' &&
              <Button type={activeTask?.restartRequired ? 'primary' : 'default'}
                autoFocus={replacingAnalysisModel && activeTask?.restartRequired} disabled={!!analysis.resuming} onClick={again}>{retryBeforeCreation ? '重试生成' : '再次洞察'}</Button>}
            {analysis.replaceable && <Button ref={replaceAnalysisTrigger} disabled={analysis.stopping || !!analysis.resuming}
              onClick={() => setReplacingAnalysisModel(true)}>更换模型并继续</Button>}
            {analysis.resumable && <Button type="primary" disabled={analysis.stopping || !!analysis.resuming} onClick={() => { void analysis.run() }}>
              {failure ? <RotateCw aria-hidden="true" /> : <Play aria-hidden="true" />}{failure ? '重试' : '继续洞察'}</Button>}
            {reportAvailable &&
              <Button type="primary" onClick={openReport}>查看报告<ArrowRight aria-hidden="true" /></Button>}
          </footer>}
        </>}
      </Card>
    </Popover>}
  </>
  function clearDraftReferences() {
    if (submittingRef.current || heldSubmission) return
    onClearReferences()
    composer.current?.focus()
  }
  // 历史列表遮住当前对话时，只重置引用与统计浮层，保留消息滚动位置和输入区占位。
  const threadContentActive = panelOpen && !threadListOpen
  const referenceControl = references.length > 0 && <References key={String(threadListOpen)} references={references} locked={submissionLocked}
    onJump={(ids, targetId) => jump(ids, targetId, true)} onClear={clearDraftReferences}
    onRemove={onRestoreReferences && (id => {
      if (submittingRef.current || heldSubmission) return
      const remaining = references.filter(range => range.id !== id)
      if (remaining.length) onRestoreReferences(remaining)
      else clearDraftReferences()
    })} />
  const composerToolbar = <>
    {!adapter?.models.length && onConfigureModels ? <Button className="cherry-model-trigger" type="text" onClick={() => configureModels(false)}><Box aria-hidden="true" />配置模型</Button>
      : <ModelSelector label="对话模型" models={adapter?.models ?? []} value={selectedModel?.id ?? ''} disabled={submissionLocked || modelSaving.conversation}
        onSelect={id => { void chooseModel('conversation', id) }} />}
    {selectedModel && <ThinkingSelector levels={selectedModel.thinkingLevels} value={thinkingLevel} onSelect={setThinkingLevel} disabled={submissionLocked || modelSaving.conversation} />}
    {references.length > 0 && !!adapter?.skills.length && <Select.Root value={skillId || 'default'} onValueChange={value => setSkillId(value === 'default' ? '' : value)} disabled={submissionLocked}>
      <Select.Trigger aria-label="对话技能" className="cherry-model-trigger cherry-skill-trigger"><FileText aria-hidden="true" /><Select.Value /><Select.Icon><ChevronDown /></Select.Icon></Select.Trigger>
      <Select.Portal><Select.Content className="cherry-skill-menu" position="popper" side="top" sideOffset={8} onEscapeKeyDown={event => event.stopPropagation()}><Select.Viewport>
        {[{ id: 'default', label: '默认方式' }, ...adapter.skills].map(skill => <Select.Item className="cherry-skill-option" value={skill.id} key={skill.id}><Select.ItemText>{skill.label}</Select.ItemText><Select.ItemIndicator><Check /></Select.ItemIndicator></Select.Item>)}
      </Select.Viewport></Select.Content></Select.Portal>
    </Select.Root>}
  </>
  const editor = <CherryComposer ref={composer} scopeKey={composerScope} value={draft} onChange={setDraft}
    onSend={text => send(text)} onStop={() => { void stopChat() }} running={busy}
    sendDisabled={!canSend} disabled={restoring || threadListLoading || !!heldSubmission} onSubmittingChange={finishSubmitting}
    toolbar={composerToolbar} references={panelOpen ? referenceControl : undefined} />
  const chatControl = <Button ref={chatAnchor} className="conversation-analysis-trigger conversation-chat-trigger" aria-expanded={panelOpen} aria-controls={panelId}
    aria-label="AI 对话" title="AI 对话" onClick={() => setPanelOpen(true)}><MessageCircle aria-hidden="true" /><span>AI 对话</span></Button>
  return <div style={chatPane.style} className={`conversation-workspace${chatPane.dragging ? ' pane-resizing' : ''}${panelOpen ? ' has-ai-panel' : ''}`}>
    <div ref={source} className="conversation-source" inert={panelOpen && narrow}>{children({ analysisControl, chatControl, composer: null, panelOpen, referencesLocked: submissionLocked })}</div>
    <aside ref={aside} id={panelId} className="conversation-ai-panel" aria-label="AI 对话" role="complementary"
      inert={!panelOpen} aria-hidden={!panelOpen} onKeyDown={event => {
        if (event.key === 'Escape') {
          event.preventDefault()
          if (threadListOpen) { setThreadListOpen(false); historyAnchor.current?.focus() }
          else closePanel()
        }
      }}>
      {panelOpen && !narrow && chatPane.divider}
      {panelOpen && <div className="conversation-ai-drag-strip" aria-hidden="true" />}
      <Toolbar component="header" className="conversation-ai-header" gap={6}>
        <Button ref={historyAnchor} type="text" className="conversation-icon-button" aria-label={threadListOpen ? '收起对话列表' : '显示对话列表'}
          title={threadListOpen ? '收起对话列表' : '显示对话列表'} aria-expanded={threadListOpen} onClick={() => setThreadListOpen(value => !value)}>
          <PanelLeft aria-hidden="true" />
        </Button>
        <h2>AI 对话</h2>
        <Button color="primary" variant="filled" aria-label="新建 AI 对话" title="新建 AI 对话"
          disabled={!adapter?.createThread || threadCreating || threadListLoading || restoring || submissionLocked} onClick={() => { void newThread() }}>
          <SquarePen aria-hidden="true" />新建
        </Button>
        <Button type="text" className="conversation-icon-button" aria-label="关闭 AI 对话" onClick={closePanel}><X aria-hidden="true" /></Button>
      </Toolbar>
      <div className="conversation-ai-body">
      {threadListOpen && <button type="button" className="conversation-thread-scrim" aria-label="关闭对话列表" tabIndex={-1} onClick={() => { setThreadListOpen(false); historyAnchor.current?.focus() }} />}
      {threadListOpen && <nav className="conversation-thread-list" aria-label="AI 对话列表">
        {threads.map(thread => <ManagedRow key={thread.id} className="w-list-item" item={thread} scope={`threads-${conversationId}`} active={thread.id === threadId}
          disabled={threadCreating || submissionLocked} arrange={adapter?.arrangeThread && (async change => {
            await adapter.arrangeThread!(conversationId, change)
            const updated = await adapter.listThreads!(conversationId)
            if (alive.current) setThreads(updated)
          })} remove={adapter?.deleteThread && (async () => {
            await adapter.deleteThread!(conversationId, thread.id)
            if (!alive.current) return
            const remaining = threads.filter(item => item.id !== thread.id)
            setThreads(items => items.filter(item => item.id !== thread.id))
            if (activeThread.current === thread.id) activateThread(remaining[0]?.id)
            clearComposerDraft(draftScope(conversationId, thread.id))
            clearComposerInputHistory(draftScope(conversationId, thread.id))
            forgetScrollPosition(draftScope(conversationId, thread.id))
            for (const [requestId, pending] of unconfirmedSubmissions) if (pending.request.conversationId === conversationId && pending.request.threadId === thread.id) writeSubmission(requestId)
            threadTurns.current.delete(thread.id)
            threadReferences.current.delete(thread.id)
          })} onSelect={() => {
            if (thread.id !== threadId) activateThread(thread.id)
            setThreadListOpen(false)
            historyAnchor.current?.focus()
          }}><MessageCircle aria-hidden="true" /><span>{thread.title}</span></ManagedRow>)}
        {threadListError && <p className="conversation-error"><ExceptionNotice title="对话列表操作失败" detail={threadListError} noticeKey={`chat-list:${conversationId}`} /> <Button className="conversation-text-button" onClick={() => setThreadListAttempt(value => value + 1)}>重新加载对话</Button></p>}
        {!threads.length && !threadListLoading && adapter?.createThread && <Button className="first-conversation" block color="primary" variant="outlined" disabled={threadCreating} onClick={() => void newThread(true).catch(cause => { if (alive.current) setThreadListError(errorText(cause)) })}>
          <SquarePen aria-hidden="true" />开始新对话
        </Button>}
      </nav>}
      <div className="conversation-thread-content" data-composer-stage="" inert={threadListOpen}>
      <ExceptionNoticeScope active={threadContentActive}>
      {!threadListOpen && threadListError && <div className="conversation-thread-error"><ExceptionNotice title="对话列表操作失败" detail={threadListError} noticeKey={`chat-list:${conversationId}`} /><Button className="conversation-text-button" onClick={() => setThreadListAttempt(value => value + 1)}>重新加载对话</Button></div>}
      <MessageTokensActive value={threadContentActive}>
      <CherryMessages ref={messages} turns={turns} scopeKey={draftScope(conversationId, threadId)} running={busy || submissionLocked}
        active={panelOpen} loading={restoring || threadListLoading} error={restoreError}
        onRetry={id => {
          const turn = latestTurns.current.at(-1)
          if (turn?.id === id && ['failed', 'stopped'].includes(turn.status) && !busy && !submissionLocked) void send('', turn)
        }}
        renderReferences={turn => <References key={String(threadListOpen)} references={turn.request.references} savedIds={turn.referenceIds} onJump={jump} />} />
      </MessageTokensActive>
      <div className="conversation-panel-composer">
        {(sendError || (heldSubmission && !submitting && !chatRun.current && !restoring)) && <p className="conversation-error"><ExceptionNotice title={sendError ? '发送对话时出错' : '发送状态待确认，请再次确认。'} detail={sendError || undefined} />{(pendingAcceptance || heldSubmission) && <Button className="conversation-text-button"
          disabled={confirmingAcceptance} onClick={() => { void confirmPendingAcceptance() }}>确认发送状态</Button>}</p>}
        {modelErrors.conversation && <ExceptionNotice title="无法切换对话模型" detail={modelErrors.conversation} className="conversation-error" />}
        {editor}
      </div>
      </ExceptionNoticeScope>
      </div></div>
    </aside>
  </div>
}
