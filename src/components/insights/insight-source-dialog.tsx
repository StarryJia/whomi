import { presentDiagnosticFailure } from '../../shared/failure-presentation'
import { useCallback, useId, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { ChevronDown, ChevronUp, X } from 'lucide-react'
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
type PendingRead = { kind: 'fragment'; index: number } | { kind: 'context' } | { kind: 'reply'; id: string }
type MessageAnchor = { kind: 'target'; id: string } | { kind: 'reply' | 'context'; id: string; offset: number }
type ReplyOrigin = { id: string; offset: number; page: MessagePage }
export type InsightSourceDialogProps = {
  taskId: string; citationId: string; phrase: string; conversationTitle: string; fragmentCount: number
  initialFragmentIndex?: number; quote?: string; quoteMessageId?: string
  onClose: () => void; returnFocus: RefObject<HTMLElement | null>
  client: Pick<DesktopApi, 'readMessages' | 'locateSource'>; readCitation: AiApi['readInsightCitation']
}

function citationElements(viewport: HTMLElement) {
  const quote = viewport.querySelector<HTMLElement>('[data-citation=true] mark')
  return quote ? [quote] : Array.from(viewport.querySelectorAll<HTMLElement>('[data-citation=true]'))
}

function awayFromCitation(viewport: HTMLElement) {
  const bounds = viewport.getBoundingClientRect()
  return !citationElements(viewport).some(item => {
    const rect = item.getBoundingClientRect()
    return rect.bottom > bounds.top && rect.top < bounds.bottom
  })
}

export function InsightSourceDialog({ taskId, citationId, phrase, conversationTitle, fragmentCount, initialFragmentIndex = 0, quote, quoteMessageId, onClose, returnFocus, client, readCitation }: InsightSourceDialogProps) {
  const heading = useId()
  const [current, setCurrent] = useState<AvailableSource>()
  const [fragment, setFragment] = useState(initialFragmentIndex)
  const [pending, setPending] = useState<PendingRead | null>(null)
  const [error, setError] = useState('')
  const [away, setAway] = useState(false)
  const [replyOrigin, setReplyOrigin] = useState<ReplyOrigin>()
  const [replyTarget, setReplyTarget] = useMessageJump()
  const scroll = useRef<HTMLDivElement>(null)
  const active = useRef<PendingRead | null>(null)
  const locating = useRef<ReturnType<typeof traceConversation> | null>(null)
  const source = useRef<AvailableSource>(undefined)
  const retry = useRef<() => void>(() => {})
  const restore = useRef<MessageAnchor | 'citation' | null>(null)

  const track = useCallback((request: PendingRead | null) => {
    active.current = request
    setPending(request)
  }, [])

  const jump = useCallback(async (target: number) => {
    if (active.current?.kind === 'fragment' && active.current.index === target) return
    const request: PendingRead = { kind: 'fragment', index: target }
    locating.current?.end('unknown')
    const operation = traceConversation('locate')
    locating.current = operation
    operation.step('read')
    track(request)
    setError('')
    retry.current = () => { void jump(target) }
    try {
      const next = await readCitation({ taskId, citationId, fragmentIndex: target,
        ...(target === initialFragmentIndex && quoteMessageId ? { messageId: quoteMessageId } : {}) })
      if (active.current !== request) return
      if (next.status !== 'available') {
        operation.step('locate', { found: false }); operation.end('failed')
        setError('引用原文无法定位，请重试。'); return
      }
      operation.step('read', { count: next.page.items.length })
      source.current = next
      restore.current = 'citation'
      setReplyOrigin(undefined); setReplyTarget(undefined)
      setCurrent(next); setFragment(target); setAway(false)
    } catch (failure) {
      operation.end('failed', failure)
      if (active.current === request) setError(presentDiagnosticFailure(failure))
    } finally {
      if (active.current === request) track(null)
    }
  }, [taskId, citationId, initialFragmentIndex, quoteMessageId, readCitation, track])

  useLayoutEffect(() => {
    source.current = undefined
    restore.current = null
    setCurrent(undefined)
    setReplyOrigin(undefined); setReplyTarget(undefined)
    setAway(false)
    setFragment(initialFragmentIndex)
    void jump(initialFragmentIndex)
    return () => { active.current = null; locating.current?.end('unknown'); locating.current = null }
  }, [jump, initialFragmentIndex])

  function returnToCitation() {
    const element = scroll.current && citationElements(scroll.current)[0]
    element?.scrollIntoView({ block: 'center', behavior: 'instant' })
    setAway(false)
    return !!element
  }

  useLayoutEffect(() => {
    const anchor = restore.current, viewport = scroll.current
    if (!anchor || !viewport) return
    restore.current = null
    if (anchor === 'citation') {
      const found = returnToCitation()
      locating.current?.step('display', { found })
      locating.current?.end(found ? 'success' : 'failed')
      locating.current = null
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
    setAway(awayFromCitation(viewport))
  }, [current])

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
      if (active.current === request) track(null)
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
      if (active.current === request) track(null)
    }
  }

  function onScroll() {
    const viewport = scroll.current
    if (!viewport || !source.current) return
    if (viewport.clientHeight > 0) setAway(awayFromCitation(viewport))
    if (error || active.current) return
    if (viewport.scrollTop < 120 && source.current.page.beforeCursor) void load('before')
    else if (viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight < 120 && source.current.page.afterCursor) void load('after')
  }

  function navigate(target: number) {
    scroll.current?.focus({ preventScroll: true })
    void jump(target)
  }
  const requestedFragment = pending?.kind === 'fragment' ? pending.index : undefined
  const selectedMessageId = fragment === initialFragmentIndex ? quoteMessageId : undefined

  return <ReaderDialog busy={false} onDismiss={onClose} returnFocus={returnFocus} labelledBy={heading}>
    <div className="reader-modal-overlay" onClick={event => { if (event.target === event.currentTarget) onClose() }}>
      <section className="insight-source-card">
        <header className="insight-source-heading"><div><h2 id={heading} title={conversationTitle}>原文 · {conversationTitle}</h2><p>引用：{phrase}</p></div>
          <button type="button" autoFocus className="insight-source-close" aria-label="关闭原文" onClick={onClose}><X aria-hidden="true" /></button>
        </header>
        <div className="insight-source-top">
          {pending && <span className="insight-source-loading" role="status">正在读取原文…</span>}
          <button type="button" disabled={!current || fragment === 0 || requestedFragment === fragment - 1} onClick={() => navigate(fragment - 1)}><ChevronUp aria-hidden="true" />上一段</button>
        </div>
        <div ref={scroll} className="insight-source-scroll" role="region" aria-label="引用聊天记录" tabIndex={0} aria-busy={!!pending} onScroll={onScroll}>
          {current && <ReadOnlyMessages messages={current.page.items}
            highlightIds={selectedMessageId ? current.highlightIds.filter(id => id === selectedMessageId) : current.highlightIds}
            replyTargetId={replyTarget?.targetId} onOpenReply={followReply} replyBusy={pending?.kind === 'reply'}
            quote={fragment === initialFragmentIndex ? quote : undefined} />}
        </div>
        {error && <div className="insight-source-error">
          <ExceptionNotice title={error} />
          <button type="button" onClick={() => {
            scroll.current?.focus({ preventScroll: true })
            retry.current()
          }}>重试</button>
        </div>}
        <footer className="insight-source-footer">
          {replyOrigin && <button type="button" className="insight-source-return" onClick={returnToReply}>返回引用位置</button>}
          {away && <button type="button" className="insight-source-return" onClick={() => {
            track(null); setError('')
            scroll.current?.focus({ preventScroll: true })
            if (returnToCitation()) { setReplyOrigin(undefined); setReplyTarget(undefined) }
            else void jump(fragment)
          }}>回到引用</button>}
          {current && <span>{fragment + 1} / {fragmentCount}</span>}
          <button type="button" disabled={!current || fragment >= fragmentCount - 1 || requestedFragment === fragment + 1} onClick={() => navigate(fragment + 1)}><ChevronDown aria-hidden="true" />下一段</button>
        </footer>
      </section>
    </div>
  </ReaderDialog>
}
