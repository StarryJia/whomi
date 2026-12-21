import Button from './ui/button'
import Avatar from 'antd/es/avatar'
import Card from 'antd/es/card'
import Empty from 'antd/es/empty'
import Flex from 'antd/es/flex'
import { IconButton, Toolbar } from '../../packages/whomi-ui'
import Spin from 'antd/es/spin'
import Tag from 'antd/es/tag'
import Radio from 'antd/es/radio'
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { actionError, ManagedRow, ReaderDialog } from './ui/managed-row'
import { ExceptionNotice } from './ui/exception-notices'
import { ChatMessageContent, conversationInitial } from './chat-message-content'
import { useMessageJump } from './use-message-jump'
import { ArrowLeft, ChevronDown, ChevronRight, MousePointer2, Plus, RotateCw, UserRound } from 'lucide-react'
import clsx from 'clsx'
import { Tooltip } from './ui/tooltip'
import { useRevealSelection } from './ui/use-reveal-selection'
import type { SourceReference } from './overview/types'
import type { MessagePosition, MessageView, DesktopApi, MemberView, ListArrangement } from '../shared/desktop-api'
import { useMessageSelection } from './conversation-ai/selection'
import { ConversationWorkspace } from './conversation-ai/workspace'
import type { ConversationAiAdapter } from './conversation-ai/types'

export interface ChatMessage {
  id: string
  sender: string
  text: string
  isSelf?: boolean
  time?: string
}

export interface Conversation {
  id: string
  title: string
  messages: readonly ChatMessage[]
}

export function resolveSourceRange(conversations: readonly Conversation[], source: SourceReference) {
  if (source.unavailable) return null
  const conversation = conversations.find(item => item.id === source.conversationId)
  if (!conversation) return null
  const startIndex = conversation.messages.findIndex(message => message.id === source.messageId)
  const endIndex = source.endMessageId
    ? conversation.messages.findIndex(message => message.id === source.endMessageId)
    : startIndex
  if (startIndex < 0 || endIndex < startIndex) return null
  return { conversation, startIndex, endIndex }
}

export function ConversationNavigation({ wide, conversations, activeId, onSelect, onImport, hasMore, loading, error, onLoadMore, onRefresh, arrange, remove, openRequest = 0 }: {
  wide: boolean
  conversations: readonly { id: string; title: string; pinned?: boolean }[]
  arrange?: (change: ListArrangement) => Promise<void>
  remove?: (id: string) => Promise<void>
  activeId?: string
  onSelect: (id: string) => void
  onImport: () => void
  hasMore?: boolean
  loading?: boolean
  error?: string
  onLoadMore?: () => void
  onRefresh?: () => void
  openRequest?: number
}) {
  const [expanded, setExpanded] = useState(false)
  const toggle = useRef<HTMLButtonElement>(null)
  const previousRequest = useRef(openRequest)
  const selectedId = conversations.find(item => item.id === activeId)?.id
  const viewport = useRevealSelection('[aria-current=true]', expanded ? selectedId : undefined)
  useEffect(() => {
    if (previousRequest.current === openRequest) return
    previousRequest.current = openRequest
    setExpanded(true)
    toggle.current?.focus()
  }, [openRequest])
  const toggleLabel = expanded ? '收起会话列表' : '展开会话列表'
  return (
    <section className="conversation-navigation" aria-label="会话">
      <div className={clsx('conversation-toolbar', wide && 'conversation-menu-wide')} role="group" aria-label="会话菜单">
        <Tooltip content={toggleLabel} trailingWidth={wide ? 8 + 36 + 4 : 0}>
          <Button ref={toggle} className="nav-control conversation-toggle" type="text" aria-label={toggleLabel}
            aria-expanded={expanded} aria-controls="conversation-list" onClick={() => setExpanded(!expanded)}>
            <span className="control-icon"><ChevronRight className={clsx('drawer-chevron', expanded && 'is-expanded')} aria-hidden="true" /></span>
            <span className="control-label" aria-hidden="true">会话</span>
          </Button>
        </Tooltip>
        {wide && <>
          <Tooltip content="导入会话">
            <Button className="conversation-tool" type="text" aria-label="导入会话" onClick={onImport}><Plus aria-hidden="true" /></Button>
          </Tooltip>
        </>}
      </div>
      <div id="conversation-list" className={clsx('conversation-drawer', expanded && 'is-expanded')}
        aria-label="会话列表" aria-hidden={!expanded} inert={!expanded}>
        <div className="conversation-drawer-inner" ref={viewport}>
          {conversations.length > 0 && <ul className="conversation-list">
            {conversations.map(conversation => <li key={conversation.id}>
              <ManagedRow item={conversation} scope="conversations" className="conversation-item w-list-item" active={activeId === conversation.id}
                onSelect={() => onSelect(conversation.id)} arrange={arrange} remove={remove && (() => remove(conversation.id))}>
                <Avatar size={36} className="conversation-avatar" aria-hidden="true">{conversationInitial(conversation.title)}</Avatar>
                {wide && <span className="conversation-name">{conversation.title}</span>}
              </ManagedRow>
            </li>)}
          </ul>}
          {hasMore && (wide
            ? <Button className="conversation-load" size="small" disabled={loading} onClick={onLoadMore}>加载更多会话</Button>
            : <Tooltip content="加载更多会话">
              <IconButton aria-label="加载更多会话" icon={<ChevronDown size={18} />} disabled={loading} onClick={onLoadMore} />
            </Tooltip>)}
          {error && <div className="conversation-list-error">
            {wide ? <Button type="link" size="small" onClick={onRefresh}>重试会话列表</Button>
              : <Tooltip content="重试会话列表">
                <IconButton aria-label="重试会话列表" icon={<RotateCw size={16} />} onClick={onRefresh} />
              </Tooltip>}
          </div>}
        </div>
      </div>
    </section>
  )
}

function comparePosition(left: MessagePosition, right: MessagePosition) {
  if (left.timeBucket !== right.timeBucket) return left.timeBucket - right.timeBucket
  if (left.sortTime !== right.sortTime) return left.sortTime < right.sortTime ? -1 : 1
  if (left.id === right.id) return 0
  // 本地编号可能超过 JavaScript 安全整数，不能先转换为 Number。
  if (/^\d+$/.test(left.id) && /^\d+$/.test(right.id)) return BigInt(left.id) < BigInt(right.id) ? -1 : 1
  return left.id < right.id ? -1 : 1
}
const messageKinds: Record<MessageView['kind'], string> = {
  text: '文字', image: '图片', audio: '语音', video: '视频', file: '文件', sticker: '表情', link: '链接',
  location: '位置', reply: '引用', forward: '转发', contact: '名片', call: '通话', poke: '拍一拍', system: '系统', unknown: '未知类型',
}

type QuoteJump = { targetId: string; originId?: string; referenceIds?: readonly string[]; pending?: boolean }

export function ConversationReader({ conversation, initialAnalysisTaskId, initialAnalysisRestartRequired, openAnalysisOnEntry, range, sourceStatus, onReturn, returnLabel = '返回个人总览',
  beforeCursor, afterCursor, onBefore, onAfter, loading, error, onRetry, messageCount, sourceStartTimeMs, sourceEndTimeMs, aiAdapter,
  onLocateMessageId, api, onSelfChanged, onConfigureModels, onOpenReport }: {
  initialAnalysisTaskId?: string
  initialAnalysisRestartRequired?: boolean
  openAnalysisOnEntry?: boolean
  conversation: { id: string; title: string; messages: readonly MessageView[] }
  range?: { start: MessagePosition; end: MessagePosition }
  sourceStatus?: 'loading' | 'available' | 'unavailable'
  onReturn?: () => void
  returnLabel?: string
  beforeCursor?: string | null
  afterCursor?: string | null
  onBefore?: () => Promise<void>
  onAfter?: () => Promise<void>
  loading?: boolean
  error?: string
  onRetry?: () => void
  preview?: boolean
  messageCount?: number
  sourceStartTimeMs?: number | null
  sourceEndTimeMs?: number | null
  aiAdapter?: ConversationAiAdapter
  onLocateMessageId?: (messageId: string) => Promise<boolean>
  api?: Pick<DesktopApi, 'listMembers' | 'confirmSelf'>
  onConfigureModels?: (onReturn: () => void) => void
  onOpenReport?: (taskId: string) => void
  onSelfChanged?: () => Promise<void> | void
}) {
  const heading = useRef<HTMLHeadingElement>(null)
  const firstSource = useRef<HTMLLIElement>(null)
  const scroll = useRef<HTMLDivElement>(null)
  const anchors = useRef<Array<{ id: string; top: number }>>([])
  const firstMessage = conversation.messages[0]?.id
  const previousFirst = useRef(firstMessage)
  const [readerMode, setReaderMode] = useState<'reading' | 'selecting' | 'reference'>('reading')
  const selectionMode = readerMode === 'selecting'
  const selectionButton = useRef<HTMLButtonElement>(null)
  const selection = useMessageSelection(conversation.messages, selectionMode)
  const [jump, setJump] = useMessageJump<QuoteJump>()
  const [highlightedReferences, setHighlightedReferences] = useState<{ ids: ReadonlySet<string>; pending?: boolean }>()
  const [quoteReturnId, setQuoteReturnId] = useState<string>()
  const [quoteBusy, setQuoteBusy] = useState(false)
  const [quoteFailure, setQuoteFailure] = useState<QuoteJump>()
  const quoteGeneration = useRef(0)
  const activeQuote = useRef<QuoteJump | undefined>(undefined)
  const [focusedMessageId, setFocusedMessageId] = useState<string>()
  const tabStopId = conversation.messages.some(item => item.id === focusedMessageId) ? focusedMessageId : firstMessage

  const selfButton = useRef<HTMLButtonElement>(null)
  const selfReturnFocus = useRef<HTMLButtonElement>(null)
  const [selfOrigin, setSelfOrigin] = useState<'reader' | 'insight'>('reader')
  const [confirmedSelf, setConfirmedSelf] = useState<string | null>(null)

  const [selfModalOpen, setSelfModalOpen] = useState(false)
  const [members, setMembers] = useState<MemberView[]>([])
  const [selectedMemberId, setSelectedMemberId] = useState<string | null>(null)
  const [selfLoading, setSelfLoading] = useState(false)
  const [selfSaving, setSelfSaving] = useState(false)
  const [identityRevision, setIdentityRevision] = useState(0)
  const [selfError, setSelfError] = useState<string>()

  const [selfReadFailed, setSelfReadFailed] = useState(false)
  const [showSelfHint, setShowSelfHint] = useState(false)
  const selfRequest = useRef(0)
  const selfCard = useRef<HTMLDivElement>(null)
  const selfFlight = useRef<Animation | null>(null)

  async function readMembers(onEntry: boolean) {
    const sequence = ++selfRequest.current
    setSelfError(undefined)
    setSelfReadFailed(false)
    setSelfLoading(true)
    setMembers([])
    setSelectedMemberId(null)
    if (!onEntry) setSelfModalOpen(true)
    try {
      const list = api?.listMembers ? await api.listMembers(conversation.id) : [...new Set(conversation.messages.filter(m => m.senderKind === 'member').map(m => m.senderName))].map((name, index) => ({
        id: String(index + 1), displayName: name, selfHint: null,
        confirmedSelf: conversation.messages.some(m => m.senderName === name && m.isSelf),
      }))
      if (sequence !== selfRequest.current) return
      const confirmed = list.find(member => member.confirmedSelf)
      setMembers(list)
      setConfirmedSelf(confirmed?.id ?? null)
      setSelectedMemberId(confirmed?.id ?? null)
      if (onEntry && !confirmed) setSelfModalOpen(true)
    } catch (err) {
      if (sequence !== selfRequest.current) return
      setConfirmedSelf(null)
      setSelfError(actionError(err))
      setSelfReadFailed(true)
      setSelfModalOpen(true)
    } finally {
      if (sequence === selfRequest.current) setSelfLoading(false)
    }
  }

  useEffect(() => {
    setConfirmedSelf(null)
    setSelfOrigin('reader')
    selfReturnFocus.current = selfButton.current
    setSelfModalOpen(false)
    setShowSelfHint(false)
    if (api?.listMembers) void readMembers(true)
    return () => {
      selfRequest.current++
      selfFlight.current?.cancel()
      selfFlight.current = null
    }
  }, [conversation.id, api?.listMembers])

  useEffect(() => {
    if (!showSelfHint) return
    const timer = setTimeout(() => setShowSelfHint(false), 6000)
    return () => clearTimeout(timer)
  }, [showSelfHint])

  function dismissIdentity() {
    if (selfSaving || selfFlight.current) return
    ++selfRequest.current
    const guide = !members.some(member => member.confirmedSelf)
    const finish = () => { setSelfLoading(false); setSelfModalOpen(false); setShowSelfHint(guide) }
    const card = selfCard.current, target = selfReturnFocus.current?.getBoundingClientRect()
    if (!guide || !card?.animate || !target || window.matchMedia('(prefers-reduced-motion: reduce)').matches) { finish(); return }
    const start = card.getBoundingClientRect()
    const dx = target.left + target.width / 2 - start.left - start.width / 2
    const dy = target.top + target.height / 2 - start.top - start.height / 2
    const animation = card.animate([{ transform: 'none', opacity: 1 }, { transform: `translate(${dx}px, ${dy}px) scale(.08)`, opacity: 0 }],
      { duration: 230, easing: 'cubic-bezier(.4,0,.25,1)', fill: 'forwards' })
    selfFlight.current = animation
    animation.onfinish = () => { selfFlight.current = null; finish() }
  }

  async function handleConfirmSelf(memberId: string | null) {
    if (selfFlight.current || selfSaving) return
    setSelfSaving(true)
    setSelfError(undefined)
    try {
      if (api?.confirmSelf) {
        await api.confirmSelf(conversation.id, memberId)
      }
      setConfirmedSelf(memberId)
      setMembers(current => current.map(member => ({ ...member, confirmedSelf: member.id === memberId })))
      setSelfModalOpen(false)
      setIdentityRevision(revision => revision + 1)
      await onSelfChanged?.()
    } catch (err) {
      setSelfError(actionError(err))
    } finally {
      setSelfSaving(false)
    }
  }

  function approveAnalysisEntry(trigger: HTMLButtonElement) {
    if (!api?.listMembers || (confirmedSelf && !selfLoading && !selfReadFailed && !selfSaving)) return true
    selfReturnFocus.current = trigger
    setSelfOrigin('insight')
    setShowSelfHint(false)
    setSelfModalOpen(true)
    if (!selfLoading && !selfReadFailed && !members.length) void readMembers(false)
    return false
  }

  useLayoutEffect(() => {
    setReaderMode('reading')
    selection.clear()
  }, [conversation.id, selection.clear])

  useEffect(() => () => { quoteGeneration.current++ }, [conversation.id])

  const endReferenceView = useCallback(() => {
    ++quoteGeneration.current
    activeQuote.current = undefined
    setReaderMode(mode => mode === 'reference' ? 'reading' : mode)
    setJump(undefined)
    setHighlightedReferences(undefined)
    setQuoteReturnId(undefined)
    setQuoteFailure(undefined)
    setQuoteBusy(false)
  }, [])

  useLayoutEffect(() => {
    const request = activeQuote.current
    if (!request?.pending) return
    if (!selection.selectedIds.has(request.targetId)) { endReferenceView(); return }
    const ids = request.referenceIds?.filter(id => selection.selectedIds.has(id))
    if (ids?.length === request.referenceIds?.length) return
    const retained = { ...request, referenceIds: ids }
    activeQuote.current = retained
    setHighlightedReferences(current => current?.pending ? { ...current, ids: new Set(ids) } : current)
    setJump(current => current?.pending ? retained : current)
    setQuoteFailure(current => current?.pending ? retained : current)
  }, [selection.selectedIds, endReferenceView])

  function toggleSelectionMode() {
    if (!selectionMode) endReferenceView()
    setReaderMode(selectionMode ? 'reading' : 'selecting')
  }

  async function navigateQuote(request: QuoteJump) {
    endReferenceView()
    setReaderMode('reference')
    const generation = quoteGeneration.current
    activeQuote.current = request
    setQuoteBusy(true)
    setQuoteFailure(undefined)
    try {
      if (quoteBusy || !conversation.messages.some(message => message.id === request.targetId)) {
        if (!onLocateMessageId || !await onLocateMessageId(request.targetId)) throw new Error('unavailable')
      }
      const current = activeQuote.current
      if (generation !== quoteGeneration.current || !current) return
      setJump({ ...current })
      setHighlightedReferences(current.referenceIds ? { ids: new Set(current.referenceIds), pending: current.pending } : undefined)
      setQuoteReturnId(current.originId)
    } catch {
      if (generation === quoteGeneration.current) setQuoteFailure(activeQuote.current)
    } finally {
      if (generation === quoteGeneration.current) setQuoteBusy(false)
    }
  }

  useLayoutEffect(() => {
    if (!jump) return
    const element = Array.from(scroll.current?.querySelectorAll<HTMLElement>('[data-message-id]') ?? [])
      .find(item => item.dataset.messageId === jump.targetId)
    element?.focus({ preventScroll: true })
    element?.scrollIntoView?.({ block: 'center', behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' })
  }, [jump])

  function rememberPosition() {
    const container = scroll.current
    if (!container) return
    const top = container.getBoundingClientRect().top
    anchors.current = Array.from(container.querySelectorAll<HTMLElement>('[data-message-id]')).flatMap(element => {
      const rectangle = element.getBoundingClientRect()
      return rectangle.bottom > top ? [{ id: element.dataset.messageId!, top: rectangle.top - top }] : []
    })
  }

  useLayoutEffect(() => {
    const container = scroll.current
    if (container && previousFirst.current !== firstMessage) {
      const positions = new Map(Array.from(container.querySelectorAll<HTMLElement>('[data-message-id]')).map(element => [element.dataset.messageId, element]))
      const retained = anchors.current.find(anchor => positions.has(anchor.id))
      if (retained) container.scrollTop += positions.get(retained.id)!.getBoundingClientRect().top - container.getBoundingClientRect().top - retained.top
    }
    previousFirst.current = firstMessage
    rememberPosition()
  }, [firstMessage, conversation.messages])

  useLayoutEffect(() => {
    const container = scroll.current
    if (!container || typeof ResizeObserver === 'undefined') return
    let width = container.clientWidth
    const observer = new ResizeObserver(() => {
      if (container.clientWidth === width) return
      width = container.clientWidth
      const retained = anchors.current.find(anchor => Array.from(container.querySelectorAll<HTMLElement>('[data-message-id]'))
        .some(element => element.dataset.messageId === anchor.id))
      if (retained) {
        const element = Array.from(container.querySelectorAll<HTMLElement>('[data-message-id]')).find(item => item.dataset.messageId === retained.id)!
        container.scrollTop += element.getBoundingClientRect().top - container.getBoundingClientRect().top - retained.top
      }
      rememberPosition()
    })
    observer.observe(container)
    return () => observer.disconnect()
  }, [])

  useLayoutEffect(() => {
    if (quoteBusy || jump) return
    if (firstSource.current) {
      firstSource.current.focus({ preventScroll: true })
      firstSource.current.scrollIntoView?.({ block: 'center', behavior: 'auto' })
    } else heading.current?.focus()
  }, [conversation.id, sourceStatus, range?.start.id, range?.end.id])

  async function load(direction: 'before' | 'after') {
    rememberPosition()
    await (direction === 'before' ? onBefore?.() : onAfter?.())
  }

  return <ConversationWorkspace initialAnalysisTaskId={initialAnalysisTaskId} initialAnalysisRestartRequired={initialAnalysisRestartRequired}
    openAnalysisOnEntry={openAnalysisOnEntry} onConfigureModels={onConfigureModels} onOpenAnalysisResult={onOpenReport} conversationId={conversation.id} identityRevision={identityRevision} title={conversation.title} messageCount={messageCount}
    sourceStartTimeMs={sourceStartTimeMs} sourceEndTimeMs={sourceEndTimeMs} approveAnalysisEntry={approveAnalysisEntry}
    references={selection.references} onClearReferences={selection.clear} onRestoreReferences={selection.restore}
    onEndReferenceView={endReferenceView}
    onJumpReference={(ids, targetId = ids[0], pending) => { if (targetId) void navigateQuote({ targetId, referenceIds: ids, pending }) }} adapter={aiAdapter}>
    {({ analysisControl, chatControl, composer, referencesLocked }) => <section className="conversation-reader" aria-labelledby="conversation-title" onKeyDown={event => {
      if (event.key !== 'Escape' || event.defaultPrevented || !selectionMode) return
      if ((event.target as HTMLElement).closest('input, textarea, select, [contenteditable="true"]')) return
      event.preventDefault()
      setReaderMode('reading')
      selectionButton.current?.focus({ preventScroll: true })
    }}>
    <header className="reader-header">
      {onReturn && <Button className="reader-return" type="text" onClick={onReturn}>
        <ArrowLeft aria-hidden="true" />{returnLabel}
      </Button>}
      <Flex className="reader-heading-row" align="center" justify="space-between"><h1 id="conversation-title" ref={heading} tabIndex={-1}>{conversation.title}</h1>
        <Toolbar className="reader-actions">
          <Button ref={selectionButton} className="reader-selection-toggle" aria-label="选择消息" disabled={referencesLocked}
            title={selectionMode ? '退出选择' : '选择消息'} aria-pressed={selectionMode} onClick={toggleSelectionMode}>
            <MousePointer2 aria-hidden="true" />
          </Button>
          {analysisControl}
          {chatControl}
          <div className="reader-identity-entry">
            <Button ref={selfButton} className="reader-identity-toggle" aria-label="选择本人"
              title="选择本人" aria-haspopup="dialog" aria-expanded={selfModalOpen} onClick={() => {
                selfReturnFocus.current = selfButton.current
                setSelfOrigin('reader')
                setShowSelfHint(false)
                void readMembers(false)
              }}>
              <UserRound aria-hidden="true" />
            </Button>
            {showSelfHint && <span role="status" className="reader-identity-hint">可在这里选择本人</span>}
          </div>
        </Toolbar>
      </Flex>
      {quoteReturnId && <Button className="reader-return reader-quote-return" type="text" disabled={quoteBusy}
        onClick={() => { void navigateQuote({ targetId: quoteReturnId }) }}><ArrowLeft aria-hidden="true" />返回引用位置</Button>}
      {quoteFailure && (!quoteFailure.pending || selection.selectedIds.has(quoteFailure.targetId)) && <p className="reader-source-note"><ExceptionNotice title="未找到原消息，请重试。" />{' '}
        <Button type="link" onClick={() => { void navigateQuote(quoteFailure) }}>重试定位</Button></p>}
      {sourceStatus === 'unavailable' && !error ? <ExceptionNotice className="reader-source-note" title="原文不可用，请返回后重试。" /> : sourceStatus && sourceStatus !== 'unavailable' && <p className="reader-source-note" role="status">{sourceStatus === 'available'
        ? '已定位相关交流，可继续阅读前后文。' : '正在定位原文…'}</p>}
      {error && <p className="reader-source-note"><ExceptionNotice title={sourceStatus === 'unavailable' ? '无法定位原文' : '会话读取失败'} detail={error} /> <Button type="link" onClick={onRetry}>重新打开会话</Button></p>}
    </header>
    <div ref={scroll} className={clsx('reader-scroll', selectionMode && 'reader-selecting')} role="region" aria-label="聊天记录" tabIndex={0} aria-busy={loading} onScroll={rememberPosition}>
      {beforeCursor && <Button className="reader-load" disabled={loading} onClick={() => { void load('before') }}>加载前文</Button>}
      {conversation.messages.length ? <ol className="message-list" role={selectionMode ? 'listbox' : undefined}
        aria-label={selectionMode ? '选择引用消息' : '会话消息'} aria-multiselectable={selectionMode ? true : undefined}>
        {conversation.messages.map((message, index) => {
          const start = range?.start.id === message.id
          const end = range?.end.id === message.id
          const highlighted = range && comparePosition(message, range.start) >= 0 && comparePosition(message, range.end) <= 0
          const selected = selection.selectedIds.has(message.id)
          const showSelected = selected && readerMode !== 'reference'
          const referenced = highlightedReferences?.ids.has(message.id) && (!highlightedReferences.pending || selected)
          const jumpTarget = jump?.targetId === message.id && (!jump.pending || selected)
          const joinedBefore = showSelected && index > 0 && selection.selectedIds.has(conversation.messages[index - 1].id)
          const joinedAfter = showSelected && index < conversation.messages.length - 1 && selection.selectedIds.has(conversation.messages[index + 1].id)
          const replyId = message.reply?.targetMessageId
          const replyTarget = replyId ? conversation.messages.find(item => item.id === replyId) : undefined
          return <li key={message.id} data-message-id={message.id}
          ref={start ? firstSource : undefined}
          role={selectionMode ? 'option' : undefined} aria-selected={selectionMode ? selected : undefined} aria-label={`${message.kind === 'system' ? '系统消息' : message.senderName}：${message.text || messageKinds[message.kind]}`}
          tabIndex={selectionMode && !referencesLocked && tabStopId === message.id ? 0 : -1} {...(selectionMode && !referencesLocked ? selection.bindings(message) : {})} onFocus={() => setFocusedMessageId(message.id)}
          className={clsx('message', message.isSelf && 'message-self', highlighted && 'message-source', showSelected && 'message-selected',
            joinedBefore && 'selection-joined-before', joinedAfter && 'selection-joined-after',
            (referenced || jumpTarget) && 'message-reference-target')}>
          <ChatMessageContent message={message} replyTarget={replyTarget} replyBusy={quoteBusy}
            sourceLabel={start ? '引用范围起点' : end ? '引用范围终点' : undefined}
            firstUnknownTime={message.timeBucket === 1 && (index === 0 || conversation.messages[index - 1].timeBucket !== 1)}
            onOpenReply={replyTarget || onLocateMessageId ? targetId => { void navigateQuote({ targetId, originId: message.id }) } : undefined} />
        </li>})}
      </ol> : !loading && !error && !sourceStatus ? <Empty className="reader-empty" image={Empty.PRESENTED_IMAGE_SIMPLE} description="这段会话还没有聊天记录。" /> : null}
      {loading && !sourceStatus && <Flex className="reader-empty" align="center" justify="center" gap={8} role="status"><Spin size="small" />正在读取…</Flex>}
      {afterCursor && <Button className="reader-load" disabled={loading} onClick={() => { void load('after') }}>加载后文</Button>}
    </div>
    {composer}
    {selfModalOpen && (
      <ReaderDialog busy={selfSaving} onDismiss={dismissIdentity} returnFocus={selfReturnFocus} labelledBy="self-modal-title">
      <div className="reader-modal-overlay" role="presentation" onClick={e => { if (e.target === e.currentTarget) dismissIdentity() }}>
        <Card className="reader-modal-card w-sheet" variant="borderless" ref={selfCard} title={<h2 id="self-modal-title">选择本人</h2>}>
          <p className="reader-modal-description">{selfOrigin === 'insight' ? '请先选择本人，再开始会话洞察。' : '这段聊天里，哪位是你？'}</p>
          {selfError && <>
            <ExceptionNotice title={selfReadFailed ? '无法读取成员' : '无法保存本人设置'} detail={selfError} className="import-error" />
            {selfReadFailed && <Button onClick={() => void readMembers(false)}>重新读取成员</Button>}
          </>}
          <Radio.Group className="reader-modal-body" name="self-member" role="radiogroup" aria-label="成员列表"
            value={selectedMemberId} onChange={event => setSelectedMemberId(event.target.value)}>
            {selfLoading ? <p className="reader-modal-empty">正在读取成员…</p> : selfReadFailed ? null : !members.length ? <p className="reader-modal-empty">该会话暂无成员。</p> : (
              members.map(member => {
                const isSelected = selectedMemberId === member.id
                return (
                  <Radio key={member.id} className={clsx('reader-member-item', isSelected && 'is-selected')}
                    value={member.id}>
                    <span className="reader-member-info">
                      <span>{member.displayName}</span>
                      {member.confirmedSelf && <Tag color="orange" variant="filled">当前本人</Tag>}
                      {!member.confirmedSelf && member.selfHint && <Tag variant="filled">来源推测</Tag>}
                    </span>
                  </Radio>
                )
              })
            )}
          </Radio.Group>
          <Flex className="reader-modal-footer" wrap justify="end" gap={8}>
            {members.some(m => m.confirmedSelf) && (
              <Button
                disabled={selfSaving}
                onClick={() => { void handleConfirmSelf(null) }}
              >
                清除本人
              </Button>
            )}
            <Button
              disabled={selfSaving}
              onClick={dismissIdentity}
            >
              取消
            </Button>
            <Button
              type="primary"
              disabled={selfLoading || selfReadFailed || selfSaving || !selectedMemberId || selectedMemberId === members.find(m => m.confirmedSelf)?.id}
              onClick={() => { void handleConfirmSelf(selectedMemberId) }}
            >
              {selfSaving ? '正在保存…' : '设为本人'}
            </Button>
          </Flex>
        </Card>
      </div>
      </ReaderDialog>
    )}
  </section>}
  </ConversationWorkspace>
}
