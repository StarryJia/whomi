import Card from 'antd/es/card'
import Flex from 'antd/es/flex'
import { Button, IconButton, Toolbar } from '../../../packages/whomi-ui'
import { presentDiagnosticFailure } from '../../shared/failure-presentation'
import { useCallback, useId, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { ChevronLeft, ChevronRight, X } from 'lucide-react'
import type { AiApi } from '../../shared/ai-contract'
import type { DesktopApi, MessagePage } from '../../shared/desktop-api'
import type { InsightCitationWindow } from '../../shared/conversation-insights'
import { ReaderDialog } from '../ui/managed-row'
import { useMessageJump } from '../use-message-jump'
import { ExceptionNotice } from '../ui/exception-notices'
import { ReadOnlyMessages } from './read-only-messages'
import { traceConversation } from '../../data/conversation-diagnostics'
import './insight-source-dialog.css'

type AvailableSource = Extract<InsightCitationWindow, { status: 'available' }>
type LocateOperation = ReturnType<typeof traceConversation>
type PendingRead = { kind: 'citation'; index: number; messageId?: string; operation: LocateOperation }
  | { kind: 'context' } | { kind: 'reply'; id: string }
type MessageAnchor = { kind: 'citation'; id: string; operation?: LocateOperation }
  | { kind: 'target'; id: string } | { kind: 'reply' | 'context'; id: string; offset: number }
type ReplyOrigin = { id: string; offset: number; page: MessagePage }
export type InsightSourceDialogProps = {
  taskId: string; citationId: string; phrase: string; conversationTitle: string
  onClose: () => void; returnFocus: RefObject<HTMLElement | null>
  client: Pick<DesktopApi, 'readMessages' | 'locateSource'>; readCitation: AiApi['readInsightCitation']
}

function citationSelector(messageId?: string) {
  return messageId === undefined ? '[data-citation="true"]' : `[data-message-id="${CSS.escape(messageId)}"][data-citation="true"]`
}

function awayFromCitation(viewport: HTMLElement, activeMessageId?: string) {
  const bounds = viewport.getBoundingClientRect()
  return ![...viewport.querySelectorAll<HTMLElement>(citationSelector(activeMessageId))].some(item => {
    const rect = item.getBoundingClientRect()
    return rect.bottom > bounds.top && rect.top < bounds.bottom
  })
}

export function InsightSourceDialog({ taskId, citationId, phrase, conversationTitle, onClose, returnFocus, client, readCitation }: InsightSourceDialogProps) {
  const heading = useId()
  const [current, setCurrent] = useState<AvailableSource>()
  const [activeIndex, setActiveIndex] = useState(0)
  const [pending, setPending] = useState<PendingRead | null>(null)
  const pendingIndex = current && pending?.kind === 'citation' ? pending.index : null
  const targetIndex = pendingIndex ?? activeIndex
  const rollbackIndex = targetIndex !== activeIndex ? activeIndex : null
  const activeMessageId = current?.highlightIds[activeIndex]
  const [error, setError] = useState('')
  const [away, setAway] = useState(false)
  const [replyOrigin, setReplyOrigin] = useState<ReplyOrigin>()
  const [replyTarget, setReplyTarget] = useMessageJump()
  const scroll = useRef<HTMLDivElement>(null)
  const navigation = useRef<HTMLDivElement>(null)
  const active = useRef<PendingRead | null>(null)
  const source = useRef<AvailableSource>(undefined)
  const retry = useRef<() => void>(() => {})
  const restore = useRef<MessageAnchor | null>(null)

  const track = useCallback((request: PendingRead | null) => {
    if (active.current?.kind === 'citation') active.current.operation.end('unknown')
    active.current = request
    setPending(request)
  }, [])

  const finish = useCallback((request: PendingRead) => {
    if (active.current !== request) return
    active.current = null
    setPending(null)
  }, [])

  const locateCitation = useCallback(async (index = 0, messageId?: string) => {
    const previous = source.current
    const targetId = previous?.highlightIds[index]
    setError('')
    if (targetId !== undefined && previous?.page.items.some(message => message.id === targetId)) {
      track(null)
      restore.current = { kind: 'citation', id: targetId }
      setReplyOrigin(undefined); setReplyTarget(undefined)
      setActiveIndex(index); setAway(false)
      return
    }
    const inFlight = active.current
    if (inFlight?.kind === 'citation' && (inFlight.index === index || inFlight.messageId === messageId)) return
    const operation = traceConversation('locate')
    const request: PendingRead = { kind: 'citation', index, messageId, operation }
    operation.step('read')
    track(request)
    const input = messageId === undefined ? { taskId, citationId } : { taskId, citationId, messageId }
    retry.current = () => { void locateCitation(index, messageId) }
    function fail(message: string) {
      if (navigation.current?.querySelector('button[data-rollback]:focus')) {
        scroll.current?.focus({ preventScroll: true })
      }
      setError(message)
    }
    try {
      const next = await readCitation(input)
      if (active.current !== request) return
      if (next.status !== 'available') {
        operation.step('locate', { found: false }); operation.end('failed')
        fail('引用原文无法定位，请重试。'); return
      }
      operation.step('read', { count: next.page.items.length })
      source.current = next
      restore.current = { kind: 'citation', id: messageId ?? next.highlightIds[index], operation }
      setReplyOrigin(undefined); setReplyTarget(undefined)
      setCurrent(next); setActiveIndex(index); setAway(false)
    } catch (failure) {
      if (active.current !== request) return
      operation.end('failed', failure)
      fail(presentDiagnosticFailure(failure))
    } finally {
      finish(request)
    }
  }, [taskId, citationId, readCitation, track, finish, setReplyTarget])

  useLayoutEffect(() => {
    source.current = undefined
    restore.current = null
    setReplyOrigin(undefined); setReplyTarget(undefined)
    setCurrent(undefined); setActiveIndex(0)
    setAway(false)
    void locateCitation()
    return () => track(null)
  }, [locateCitation, track, setReplyTarget])

  // 同页定位也会改变页脚高度，等本次布局完成再对齐消息。
  useLayoutEffect(() => {
    const anchor = restore.current, viewport = scroll.current
    if (!anchor || !viewport) return
    restore.current = null
    if (anchor.kind === 'citation') {
      const element = viewport.querySelector<HTMLElement>(citationSelector(anchor.id))
      if (element) {
        const block = element.getBoundingClientRect().height > viewport.clientHeight ? 'start' : 'center'
        element.scrollIntoView({ block, behavior: 'instant' })
      }
      anchor.operation?.step('display', { found: !!element })
      anchor.operation?.end(element ? 'success' : 'failed')
      return
    }
    const message = viewport.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(anchor.id)}"]`)
    if (!message) return
    if (anchor.kind === 'target') {
      message.focus({ preventScroll: true })
      message.scrollIntoView({ block: 'center', behavior: 'instant' })
    } else if (anchor.kind === 'context') {
      viewport.scrollTop += message.getBoundingClientRect().top - viewport.getBoundingClientRect().top - anchor.offset
      return
    } else {
      const button = message.querySelector<HTMLButtonElement>('button.message-quote')
      if (!button) return
      button.focus({ preventScroll: true })
      const rect = button.getBoundingClientRect()
      const offset = Math.max(0, Math.min(anchor.offset, viewport.clientHeight - rect.height))
      viewport.scrollTop += rect.top - viewport.getBoundingClientRect().top - offset
    }
    setAway(awayFromCitation(viewport, activeMessageId))
  })

  function stepCitation(delta: -1 | 1, trigger: HTMLElement) {
    if (!current) return
    const nextIndex = targetIndex + delta
    const targetId = current.highlightIds[nextIndex]
    if (targetId === undefined) return
    const boundary = delta < 0 ? 0 : current.highlightIds.length - 1
    if (document.activeElement === trigger && nextIndex === boundary) {
      scroll.current?.focus({ preventScroll: true })
    }
    void locateCitation(nextIndex, targetId)
  }

  function displayReply(previous: AvailableSource, page: MessagePage, anchor: MessageAnchor, origin?: ReplyOrigin) {
    const next = { ...previous, page }
    restore.current = anchor
    source.current = next
    setReplyOrigin(origin); setReplyTarget({ targetId: anchor.id }); setCurrent(next)
  }

  function followReply(targetId: string, originId: string) {
    const viewport = scroll.current, previous = source.current
    const button = viewport?.querySelector<HTMLButtonElement>(`[data-message-id="${CSS.escape(originId)}"] button.message-quote`)
    if (!previous || !viewport || !button) return
    const offset = button.getBoundingClientRect().top - viewport.getBoundingClientRect().top
    void openReply(targetId, { id: originId, offset, page: previous.page })
  }

  async function openReply(targetId: string, origin: ReplyOrigin) {
    const previous = source.current
    if (!previous || (active.current?.kind === 'reply' && active.current.id === targetId)) return
    const request: PendingRead = { kind: 'reply', id: targetId }
    track(request); setError('')
    retry.current = () => { void openReply(targetId, origin) }
    try {
      let page = previous.page
      if (!page.items.some(message => message.id === targetId)) {
        const located = await client.locateSource({ conversationId: previous.conversationId, messageId: targetId })
        if (active.current !== request) return
        if (located.status !== 'available') { setError('未找到原消息，请重试。'); return }
        page = located.page
      }
      displayReply(previous, page, { kind: 'target', id: targetId }, origin)
    } catch (failure) {
      if (active.current === request) setError(presentDiagnosticFailure(failure))
    } finally {
      finish(request)
    }
  }

  function returnToReply() {
    const previous = source.current
    if (!previous || !replyOrigin) return
    track(null); setError('')
    const page = previous.page.items.some(message => message.id === replyOrigin.id) ? previous.page : replyOrigin.page
    displayReply(previous, page, { kind: 'reply', id: replyOrigin.id, offset: replyOrigin.offset })
  }

  async function load(direction: 'before' | 'after') {
    const previous = source.current, viewport = scroll.current
    const cursor = previous?.page[direction === 'before' ? 'beforeCursor' : 'afterCursor']
    if (active.current || !previous || !cursor || !viewport) return
    const request: PendingRead = { kind: 'context' }
    track(request)
    setError('')
    retry.current = () => { void load(direction) }
    try {
      const page = await client.readMessages({ conversationId: previous.conversationId, cursor, direction })
      if (active.current !== request) return
      const top = viewport.getBoundingClientRect().top
      const visible = [...viewport.querySelectorAll<HTMLElement>('[data-message-id]')].find(item => item.getBoundingClientRect().bottom > top)
      if (visible) restore.current = { kind: 'context', id: visible.dataset.messageId!, offset: visible.getBoundingClientRect().top - top }
      const items = direction === 'before' ? [...page.items, ...previous.page.items] : [...previous.page.items, ...page.items]
      const merged: MessagePage = { ...previous.page, items: [...new Map(items.map(item => [item.id, item])).values()],
        ...(direction === 'before' ? { beforeCursor: page.beforeCursor } : { afterCursor: page.afterCursor }) }
      const next = { ...previous, page: merged }
      source.current = next; setCurrent(next)
    } catch (failure) {
      if (active.current === request) setError(presentDiagnosticFailure(failure))
    } finally {
      finish(request)
    }
  }

  function onScroll() {
    const viewport = scroll.current
    if (!viewport || !source.current) return
    if (viewport.clientHeight > 0) setAway(awayFromCitation(viewport, activeMessageId))
    if (error || active.current) return
    if (viewport.scrollTop < 120 && source.current.page.beforeCursor) void load('before')
    else if (viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight < 120 && source.current.page.afterCursor) void load('after')
  }

  return <ReaderDialog busy={false} onDismiss={onClose} returnFocus={returnFocus} labelledBy={heading}>
    <div className="reader-modal-overlay" onClick={event => { if (event.target === event.currentTarget) onClose() }}>
      <Card className="insight-source-card w-sheet"
        title={<header className="insight-source-heading">
          <h2 id={heading} title={conversationTitle}>原文 · {conversationTitle}</h2><p>引用：{phrase}</p>
        </header>}
        extra={<IconButton autoFocus className="insight-source-close" aria-label="关闭原文" icon={<X aria-hidden="true" />} onClick={onClose} />}>
        {pending && pendingIndex === null && <span className={current ? 'insight-source-loading-hidden' : 'insight-source-loading'} role="status">正在读取原文…</span>}
        <div ref={scroll} className="insight-source-scroll" role="region" aria-label="引用聊天记录" tabIndex={0} aria-busy={!!pending} onScroll={onScroll}>
          {current && <ReadOnlyMessages messages={current.page.items}
            highlightIds={current.highlightIds} activeCitationId={activeMessageId}
            replyTargetId={replyTarget?.targetId} onOpenReply={followReply} replyBusy={pending?.kind === 'reply'} />}
        </div>
        {error && <div className="insight-source-error">
          <ExceptionNotice title={error} />
          <Button onClick={() => {
            scroll.current?.focus({ preventScroll: true })
            retry.current()
          }}>重试</Button>
        </div>}
        {current && <Flex component="footer" className="insight-source-footer" align="center" wrap gap={8}>
          {replyOrigin && <Button onClick={returnToReply}>返回引用位置</Button>}
          {away && <Button onClick={() => {
            scroll.current?.focus({ preventScroll: true })
            void locateCitation(activeIndex, activeIndex === 0 ? undefined : activeMessageId)
          }}>回到引用</Button>}
          <Flex className="insight-source-navigation" wrap align="center" justify="end" gap={8}>
            {pendingIndex !== null && <span role="status">正在定位第 {pendingIndex + 1} 条</span>}
            <Toolbar ref={navigation} className="insight-source-navigation-controls" wrap justify="end" gap={8}>
              <Button type="text" icon={<ChevronLeft aria-hidden="true" />} data-rollback={rollbackIndex === 0 || undefined}
                disabled={targetIndex === 0} onClick={event => stepCitation(-1, event.currentTarget)}>上一条</Button>
              <span aria-live="polite" aria-atomic="true">{activeIndex + 1} / {current.highlightIds.length}</span>
              <Button type="text" icon={<ChevronRight aria-hidden="true" />} iconPlacement="end" data-rollback={rollbackIndex === current.highlightIds.length - 1 || undefined}
                disabled={targetIndex === current.highlightIds.length - 1} onClick={event => stepCitation(1, event.currentTarget)}>下一条</Button>
            </Toolbar>
          </Flex>
        </Flex>}
      </Card>
    </div>
  </ReaderDialog>
}
