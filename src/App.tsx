import Layout from 'antd/es/layout'
import Menu from 'antd/es/menu'
import Divider from 'antd/es/divider'
import { WhomiProvider } from '../packages/whomi-ui'
import Button from './components/ui/button'
import { presentDiagnosticFailure } from './shared/failure-presentation'
import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState, type MouseEvent, type ReactElement } from 'react'
import {
  PanelLeftClose,
  PanelLeftOpen,
  Settings,
} from 'lucide-react'
import clsx from 'clsx'
import { usePaneDivider } from './components/ui/pane-divider'
import { SidebarProvider, useSidebar } from './components/ui/sidebar'
import { AskIcon, HeartRoomIcon, InsightsIcon, OverviewIcon } from './components/ui/sidebar-icons'
import { Tooltip, TooltipProvider } from './components/ui/tooltip'
import { ExceptionNotice, ExceptionNoticeProvider, ExceptionNoticeScope, useExceptionNotice, useExceptionNoticeLayer } from './components/ui/exception-notices'
import { StartupIntro } from './components/startup-intro'
import { HelloCover } from './components/hello-cover'
import { pickEpigraph } from './components/cover-epigraphs'
import { ConversationNavigation, ConversationReader, type Conversation } from './components/conversations'
import { ImportWorkspace } from './components/file-import'
import { SettingsPage } from './components/settings/settings-page'
import type { LeaveGuard } from './components/settings/common'
import { getDesktopClient } from './data/desktop-client'
import { createPreviewClient } from './data/preview-client'
import { createConversationAiClient } from './data/conversation-ai-client'
import { useConversations, type ConversationClient } from './data/use-conversations'
import { useImportWorkflow } from './data/use-import'
import { traceConversation } from './data/conversation-diagnostics'
import type { DesktopApi } from './shared/desktop-api'
import type { ImportSnapshot } from './shared/import-contract'
import type { ConversationAiAdapter } from './components/conversation-ai/types'
import type { AnalysisTask, ResumeAnalysisModel } from './shared/ai-contract'
import { requiresInsightRestart } from './shared/conversation-insights'
import { currentOverviewContributions } from './shared/insight-overview'
import { RelationshipObservations, relationshipPreferences } from './components/overview/relationship-observations'
import { InsightsLibrary } from './components/insights/insights-library'
import { useInsightTaskFailureNotices } from './components/insights/insight-task'
import { InsightSourceDialog } from './components/insights/insight-source-dialog'
import { PersonalOverview } from './components/overview/personal-overview'
import { useOverviewFeedback } from './components/overview/use-overview-feedback'
import type { FeedbackSaver, OverviewData, SourceReference } from './components/overview/types'
import { ClarificationPage } from './components/clarification/clarification-page'
import { useClarification } from './components/clarification/use-clarification'
import type { ClarificationAdapter, ClarificationModel, ClarificationQuestion } from './components/clarification/types'
import symbol from '../assets/branding/whomi-symbol.png'
import wordmark from '../assets/branding/whomi-wordmark.png'
import './styles.css'
import './components/conversations.css'

function UnavailableDestination({ label, icon }: { label: string; icon: ReactElement }) {
  return (
    <Tooltip
      content={
        <>
          {label}<span className="tooltip-divider" aria-hidden="true"> · </span>未开放
        </>
      }
    >
      <Button className="nav-control" type="text" aria-label={label} aria-disabled="true">
        <span className="control-icon">{icon}</span>
        <span className="control-label" aria-hidden="true">{label}</span>
      </Button>
    </Tooltip>
  )
}

export interface AppProps {
  client?: ConversationClient
  importApi?: DesktopApi
  conversations?: readonly Conversation[]
  overview?: OverviewData
  saveFeedback?: FeedbackSaver
  clarificationQuestion?: ClarificationQuestion
  clarificationModels?: readonly ClarificationModel[]
  clarificationAdapter?: ClarificationAdapter
  preview?: boolean
  conversationAiAdapter?: ConversationAiAdapter
  previewConversationId?: string
}

function HomeShell({ conversations, overview, saveFeedback,
  clarificationQuestion, clarificationModels, clarificationAdapter, conversationAiAdapter, previewConversationId, preview = false, importApi, client }: AppProps) {
  const api = importApi ?? (window.whomi ? getDesktopClient() : undefined)
  const readInsightCitation = api?.ai?.readInsightCitation
  const [desktopAi, setDesktopAi] = useState<ConversationAiAdapter>()
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [settingsRevision, setSettingsRevision] = useState(0)
  const settingsEntry = useRef<HTMLButtonElement>(null)
  const settingsLeave = useRef<LeaveGuard>(null)
  const [settingsLocked, setSettingsLocked] = useState(false)
  const settingsReturn = useRef<(() => void) | null>(null)
  const settingsChanged = useRef(false)
  useEffect(() => {
    let active = true
    if (api?.ai && !preview && !conversationAiAdapter) void createConversationAiClient(api.ai, api.settings).then(value => { if (active) setDesktopAi(value) }).catch(() => { if (active) setDesktopAi(undefined) })
    return () => { active = false }
  }, [api?.ai, api?.settings, preview, conversationAiAdapter, settingsRevision])
  const queryClient = useMemo(() => client ?? (conversations ? createPreviewClient(conversations) : api), [client, conversations, api])
  const reader = useConversations(queryClient)
  const deletionTraces = useRef(new Map<string, { operation: ReturnType<typeof traceConversation>; written: boolean; refreshed: boolean }>())
  const previewing = preview || !!conversations
  const [fromImport, setFromImport] = useState(false)
  const { open, isMobile, toggle, closeMobile } = useSidebar()
  const sidebarRef = useRef<HTMLDivElement>(null)
  const navPane = usePaneDivider('navigation', open && !isMobile, sidebarRef)
  const toggleRef = useRef<HTMLButtonElement>(null)
  const restoreToggleFocus = useRef(false)
  const mainRef = useRef<HTMLElement>(null)
  const brandImageRef = useRef<HTMLImageElement>(null)
  const greetingRef = useRef<HTMLButtonElement>(null)
  const overviewTitleRef = useRef<HTMLHeadingElement>(null)
  const overviewPosition = useRef<{ triggerId: string; scrollTop: number } | null>(null)
  const clarificationTitleRef = useRef<HTMLHeadingElement>(null)
  const [view, setView] = useState<'cover' | 'overview' | 'import' | 'conversation' | 'clarification' | 'library'>(preview && previewConversationId ? 'conversation' : 'cover')
  const [selectedReportId, setSelectedReportId] = useState<string>()
  const reportOrigin = useRef<'library' | 'overview' | 'conversation'>('library')
  const renameBusy = useRef(false)
  const removedReports = useRef(new Set<string>())
  const removedConversations = useRef(new Set<string>())
  const [conversationNavigationRequest, setConversationNavigationRequest] = useState(0)
  const [tasks, setTasks] = useState<AnalysisTask[]>([])
  const observeInsightFailure = useInsightTaskFailureNotices(tasks)
  const validReports = useMemo(() => tasks.filter(task => task.valid && task.state === 'completed' && !!task.reportSummary), [tasks])
  const [insightEntry, setInsightEntry] = useState<{ taskId?:string; origin:'overview'|'library' }>()
  const [reportsError, setReportsError] = useState('')
  const [reportsLoading, setReportsLoading] = useState(Boolean(api?.ai))
  const [reportsLoaded, setReportsLoaded] = useState(false)
  const [reportsRevision, setReportsRevision] = useState(0)
  const refreshReports = useCallback(() => setReportsRevision(revision => revision + 1), [])
  useEffect(() => {
    if (!api?.ai) return
    let active = true
    const changes = new Map<string, AnalysisTask | null>()
    setReportsError('')
    setReportsLoading(true)
    const unsubscribe = api.ai.onEvent(event => {
      if (!active || event.kind === 'turn') return
      if (event.kind === 'analysis-deleted') {
        removedReports.current.add(event.taskId)
        changes.set(event.taskId, null)
        setTasks(items => items.filter(task => task.id !== event.taskId))
        setSelectedReportId(id => id === event.taskId ? undefined : id)
      } else {
        const task = event.snapshot
        if (removedReports.current.has(task.id) || removedConversations.current.has(task.conversationId)) return
        const last = changes.get(task.id)
        if (last === null || (last && last.eventSequence > task.eventSequence)) return
        changes.set(task.id, task)
        observeInsightFailure(task)
        setTasks(items => {
          const stored = items.find(item => item.id === task.id)
          if (stored && stored.eventSequence > task.eventSequence) return items
          return stored ? items.map(item => item.id === task.id ? task : item) : [task, ...items]
        })
        if (task.state === 'completed') refreshReports()
      }
    })
    void api.ai.listAnalyses().then(snapshot => {
      if (!active) return
      // 初读期间也可能收到进度或删除事件，以较新的记录为准。
      const current = new Map(snapshot.map(task => [task.id, task]))
      for (const [id, task] of changes) {
        if (!task) current.delete(id)
        else if (task.eventSequence >= (current.get(id)?.eventSequence ?? -1)) current.set(id, task)
      }
      setTasks(items => {
        const known = new Map(items.map(task => [task.id, task]))
        return [...current.values()].filter(task => !removedReports.current.has(task.id) && !removedConversations.current.has(task.conversationId))
          .map(task => {
            const newer = known.get(task.id)
            return newer && newer.eventSequence > task.eventSequence ? newer : task
          })
      })
      setReportsLoaded(true)
    }).catch(cause => {
      if (active) setReportsError(presentDiagnosticFailure(cause))
    }).finally(() => { if (active) setReportsLoading(false) })
    return () => { active = false; unsubscribe() }
  }, [api?.ai, reportsRevision, refreshReports])
  const contributions = useMemo(() => {
    const sources = new Map(validReports.map(task => [task.id, task]))
    return currentOverviewContributions(validReports)
      .map(item => {
        const source = sources.get(item.taskId)
        return { ...item, title: source?.conversationTitle ?? '会话 ' + item.conversationId, counterpartName: source?.counterpartName,
          sourceReports: item.sourceTaskIds.map(id => ({ id, title: sources.get(id)?.title ?? '会话洞察' })) }
      })
  }, [validReports])
  const preferences = useMemo(() => relationshipPreferences(contributions), [contributions])
  const [epigraph, setEpigraph] = useState(() => pickEpigraph())
  const [importKey, setImportKey] = useState(0)
  const refreshAfterImport = useCallback(async (snapshot: ImportSnapshot) => {
    const result = await reader.refresh({ preserveReader: true })
    await api?.operationDiagnostics?.importRefresh(snapshot.jobId, snapshot.jobCreatedAt, result).catch(() => {})
  }, [api, reader.refresh])
  const importSession = useImportWorkflow(api, { onRefresh: refreshAfterImport })
  const [activeId, setActiveId] = useState<string | undefined>(preview ? previewConversationId : undefined)
  const [source, setSource] = useState<SourceReference>()
  const [sourceOrigin, setSourceOrigin] = useState<'overview' | 'clarification'>('overview')
  const feedback = useOverviewFeedback(saveFeedback)
  const clarification = useClarification(clarificationAdapter)
  const activeSummary = reader.conversations.find(conversation => conversation.id === activeId)
  const [windowError, setWindowError] = useState<{ title: string; detail: string; count: number } | null>(null)
  useEffect(() => api?.onAppException?.(notice => setWindowError(previous => ({ ...notice, count: (previous?.count ?? 0) + 1 }))), [api])
  useExceptionNotice(windowError && { key: `desktop-window-${windowError.count}`, title: windowError.title, detail: windowError.detail })
  useExceptionNotice(reader.listError ? { key: 'conversation-list', title: '无法读取会话列表', detail: reader.listError } : null)
  const sourceAvailable = (reference: SourceReference) => !!queryClient && !reference.unavailable
  const [introActive, setIntroActive] = useState(
    () => !(preview && previewConversationId) && !window.matchMedia('(prefers-reduced-motion: reduce)').matches,
  )
  useEffect(() => {
    if (preview && previewConversationId) void reader.open(previewConversationId)
  }, [preview, previewConversationId, reader.open])
  const mobileDialog = isMobile && open
  useExceptionNoticeLayer(sidebarRef, mobileDialog)
  useExceptionNotice(importSession.notice)

  const finishIntro = useCallback(() => {
    setIntroActive(false)
    requestAnimationFrame(() => greetingRef.current?.focus())
  }, [])

  useLayoutEffect(() => {
    if (restoreToggleFocus.current) {
      toggleRef.current?.focus()
      restoreToggleFocus.current = false
    }
  }, [open])

  function toggleSidebar() {
    restoreToggleFocus.current = true
    toggle()
  }

  function dismissMobile() {
    restoreToggleFocus.current = true
    closeMobile()
  }

  const handleNavigationKey = useEffectEvent((event: KeyboardEvent) => {
    const sidebar = sidebarRef.current
    if (!sidebar || !mobileDialog) return
    if (event.key === 'Escape') {
      event.preventDefault()
      dismissMobile()
    }
    if (event.key !== 'Tab') return
    const controls = Array.from(sidebar.querySelectorAll<HTMLElement>('a[href], button, [tabindex="0"]'))
      .filter(control => control.tabIndex >= 0 && !control.matches(':disabled') && !control.closest('[inert], [hidden], [aria-hidden="true"]'))
    const first = controls[0]
    const last = controls[controls.length - 1]
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault()
      last?.focus()
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault()
      first?.focus()
    }
  })

  useLayoutEffect(() => {
    const sidebar = sidebarRef.current
    if (!mobileDialog || !sidebar) return
    // 提醒通过 portal 移入面板，须按实际 DOM 层级捕获键盘事件。
    sidebar.addEventListener('keydown', handleNavigationKey, true)
    return () => sidebar.removeEventListener('keydown', handleNavigationKey, true)
  }, [mobileDialog])

  function closeSettings(destination?: () => void) {
    setSettingsOpen(false)
    setSettingsLocked(false)
    if (settingsChanged.current) {
      setSettingsRevision(value => value + 1)
      settingsChanged.current = false
    }
    const restore = settingsReturn.current
    settingsReturn.current = null
    if (destination) destination()
    else {
      if (view === 'cover') showCover()
      requestAnimationFrame(restore ?? (() => settingsEntry.current?.focus()))
    }
  }

  function navigateFromSidebar(destination: () => void) {
    if (renameBusy.current) return
    if (!settingsOpen) { destination(); return }
    closeMobile()
    settingsLeave.current?.(() => closeSettings(destination))
  }

  function showCover() {
    setEpigraph(pickEpigraph(epigraph))
    setView('cover')
  }

  function goHome(event: MouseEvent<HTMLAnchorElement>) {
    if (settingsOpen || renameBusy.current) event.preventDefault()
    const link = event.currentTarget
    navigateFromSidebar(() => {
      showCover()
      requestAnimationFrame(() => (mobileDialog && !settingsOpen ? link : greetingRef.current)?.focus())
    })
  }

  function rememberOverview(triggerId: string) {
    overviewPosition.current = { triggerId, scrollTop: document.documentElement.scrollTop }
  }

  function enterOverview() {
    overviewPosition.current = null
    returnToOverview()
  }

  function returnToOverview() {
    const position = overviewPosition.current
    overviewPosition.current = null
    setView('overview')
    closeMobile()
    requestAnimationFrame(() => {
      const trigger = position && document.getElementById(position.triggerId)
      if (!position || !trigger) return overviewTitleRef.current?.focus()
      document.documentElement.scrollTop = position.scrollTop
      trigger.focus({ preventScroll: true })
      trigger.scrollIntoView({ block: 'nearest' })
    })
  }

  function returnToCover() {
    showCover()
    requestAnimationFrame(() => greetingRef.current?.focus())
  }

  async function startNewImport() {
    openImport()
    if (await importSession.startNew()) setImportKey(key => key + 1)
  }

  function openImport() {
    setView('import')
    closeMobile()
    requestAnimationFrame(() => mainRef.current?.querySelector<HTMLButtonElement>('.import-dropzone, [data-import-result]')?.focus())
  }

  async function handleDeleteConversation(id: string) {
    if (!api) return
    const operation = traceConversation('delete')
    const trace = { operation, written: false, refreshed: false }
    deletionTraces.current.set(id, trace)
    operation.step('write')
    try {
      await api.deleteConversation(id)
      trace.written = true
      if (!api.onConversationDeleted) forgetConversation(id)
      else if (trace.refreshed) {
        operation.end('success')
        deletionTraces.current.delete(id)
      }
    } catch (error) {
      operation.end('failed', error)
      deletionTraces.current.delete(id)
      throw error
    }
  }

  const onConversationDeleted = useEffectEvent((id: string) => forgetConversation(id))
  useEffect(() => api?.onConversationDeleted?.(id => onConversationDeleted(id)), [api])

  function forgetConversation(id: string) {
    void importSession.conversationDeleted(id)
    removedConversations.current.add(id)
    if (tasks.some(task => task.id === selectedReportId && task.conversationId === id)) setSelectedReportId(undefined)
    setTasks(entries => entries.filter(task => task.conversationId !== id))
    refreshReports()
    if (activeId === id) {
      settingsReturn.current = null
      setActiveId(undefined)
      setSource(undefined)
      if (view === 'conversation') enterOverview()
    }
    reader.forgetConversation(id)
    const trace = deletionTraces.current.get(id)
    if (trace) {
      trace.refreshed = true
      trace.operation.step('refresh')
      if (trace.written) {
        trace.operation.end('success')
        deletionTraces.current.delete(id)
      }
    }
  }

  function openConversation(id: string, entry?: { origin:'overview'|'library'; taskId?:string }) {
    setInsightEntry(entry)
    setSource(undefined)
    setFromImport(view === 'import')
    setActiveId(id)
    void reader.open(id)
    setView('conversation')
    closeMobile()
    requestAnimationFrame(() => mainRef.current?.querySelector<HTMLHeadingElement>('#conversation-title')?.focus())
  }

  function openSource(reference: SourceReference, origin: 'overview' | 'clarification' = 'overview') {
    setInsightEntry(undefined)
    setSource(reference)
    setFromImport(false)
    setSourceOrigin(origin)
    setActiveId(reference.conversationId)
    setView('conversation')
    closeMobile()
    void reader.locate({ conversationId: reference.conversationId, messageId: reference.messageId,
      ...(reference.endMessageId ? { endMessageId: reference.endMessageId } : {}) })
  }

  function openClarification() {
    setView('clarification')
    closeMobile()
    requestAnimationFrame(() => clarificationTitleRef.current?.focus())
  }

  function openLibrary(id?: string, triggerId?: string) {
    if (triggerId) rememberOverview(triggerId)
    reportOrigin.current = id && (view === 'overview' || view === 'conversation') ? view : 'library'
    setSelectedReportId(id)
    setView('library')
    closeMobile()
  }

  function returnFromReport() {
    if (renameBusy.current) return
    setSelectedReportId(undefined)
    if (reportOrigin.current === 'overview') returnToOverview()
    if (reportOrigin.current === 'conversation') {
      setView('conversation')
      requestAnimationFrame(() => mainRef.current?.querySelector<HTMLButtonElement>('.conversation-analysis-trigger')?.focus({ preventScroll: true }))
    }
  }

  function revealConversations() {
    if (!open) toggle()
    setConversationNavigationRequest(value => value + 1)
  }

  function publishTask(task: AnalysisTask) {
    if (removedReports.current.has(task.id) || removedConversations.current.has(task.conversationId)) return
    setTasks(items => {
      const previous = items.find(item => item.id === task.id)
      if (previous && previous.eventSequence > task.eventSequence) return items
      return previous ? items.map(item => item.id === task.id ? task : item) : [task, ...items]
    })
  }

  async function continueInsight(id: string, replacement?: ResumeAnalysisModel) {
    const ai = api!.ai!
    try {
      publishTask(await (replacement ? ai.continueAnalysis(id, replacement) : ai.continueAnalysis(id)))
    } catch (cause) {
      if (requiresInsightRestart(cause)) {
        const original = tasks.find(task => task.id === id)
        setTasks(items => items.map(task => task.id === id && task.eventSequence === original?.eventSequence
          ? { ...task, restartRequired: true } : task))
      }
      throw cause
    }
  }

  const overviewContent = (concealed = false) => <>
    {!concealed && previewing && <p className="overview-preview-label">开发预览 · 全部内容为虚构示例 · 未写入真实存储</p>}
    {!concealed && !queryClient && <p className="reader-availability">请在桌面应用中查看已保存的会话。</p>}
    <PersonalOverview concealed={concealed} status={!overview && !reportsLoaded && (reportsLoading || reportsError) ? (reportsLoading ? 'loading' : 'error')
      : !overview && !validReports.length && !reader.conversations.length && (reader.listLoading || reader.listError) ? (reader.listLoading ? 'loading' : 'error') : 'ready'}
      readingError={!reportsLoaded && reportsError ? { title: '报告列表读取失败', detail: reportsError, noticeKey: 'reports-list' } : null}
      retry={() => { refreshReports(); if (reader.listError) void reader.refresh() }} data={overview ?? { materialStatus: validReports.length ? 'ready' : reader.conversations.length ? 'unanalysed' : 'none', discoveries: [], preferences }}
      conversationTitle={(activeSummary ?? reader.conversations[0])?.title}
      onOpenConversation={reader.conversations[0] ? () => openConversation(activeSummary?.id ?? reader.conversations[0].id, {origin:'overview'}) : undefined}
      onOpenReport={validReports[0] ? trigger => openLibrary(validReports[0].id, trigger) : undefined}
      hasRelationshipObservations={contributions.length > 0}
      headingRef={overviewTitleRef} onReturnToCover={returnToCover} onImport={openImport}
      onOpenSource={(reference, trigger) => { rememberOverview(trigger); openSource(reference) }} isSourceAvailable={sourceAvailable}
      feedback={feedback}>
      <RelationshipObservations observations={contributions} onRead={openLibrary} />
    </PersonalOverview>
    {!concealed && reportsLoaded && reportsError && <p><ExceptionNotice title="报告列表读取失败" detail={reportsError} noticeKey="reports-list" /> <Button type="link" onClick={refreshReports}>重试</Button></p>}
  </>

  return (
    <Layout hasSider style={navPane.style} className={clsx('app-shell w-canvas', navPane.dragging && 'pane-resizing', open && 'sidebar-open', introActive && 'startup-running', window.whomi && !preview && 'desktop-shell')}>
      {window.whomi && !preview && (settingsOpen || view !== 'conversation') && <div className="desktop-drag-strip" aria-hidden="true" />}
      <a className="skip-link" href="#main-content" inert={mobileDialog || introActive}>跳到主要内容</a>
      {mobileDialog && (
        <button
          className="sidebar-backdrop"
          type="button"
          aria-label="关闭导航面板"
          tabIndex={-1}
          onClick={dismissMobile}
        />
      )}
      <Layout.Sider
        theme="light"
        width="var(--sidebar-width)"
        ref={sidebarRef}
        id="app-sidebar"
        className="sidebar"
        aria-label={mobileDialog ? '导航面板' : '应用导航'}
        role={mobileDialog ? 'dialog' : undefined}
        aria-modal={mobileDialog || undefined}
        inert={introActive}
      >
        {open && !isMobile && navPane.divider}
        <header className="sidebar-header">
          {open ? <>
            <Tooltip content="返回首页" trailingWidth={48 + 4}>
            <a className="brand-link" href="#main-content" aria-label="Whomi 首页" aria-disabled={settingsLocked || undefined} onClick={goHome}>
              <span className="brand-symbol" aria-hidden="true"><img ref={brandImageRef} src={symbol} alt="" width="1254" height="1254" /></span>
              <span className="brand-wordmark" aria-hidden="true"><img src={wordmark} alt="" width="1774" height="887" /></span>
            </a>
            </Tooltip>
            <Tooltip content="收起侧栏">
              <Button
                ref={toggleRef}
                className="header-toggle"
                type="text"
                aria-label="收起侧栏"
                aria-expanded="true"
                aria-controls="app-sidebar"
                onClick={toggleSidebar}
              >
                <PanelLeftClose aria-hidden="true" />
              </Button>
            </Tooltip>
          </> : (
            <Tooltip content="展开侧栏">
              <button
                ref={toggleRef}
                className="brand-link brand-expand"
                type="button"
                aria-label="展开侧栏"
                aria-expanded="false"
                aria-controls="app-sidebar"
                onClick={toggleSidebar}
              >
                <span className="brand-symbol" aria-hidden="true"><img ref={brandImageRef} src={symbol} alt="" width="1254" height="1254" /></span>
                <span className="brand-expand-icon" aria-hidden="true"><PanelLeftOpen /></span>
              </button>
            </Tooltip>
          )}
        </header>
        <nav className="sidebar-navigation" aria-label="主导航" inert={settingsLocked}>
          <Menu className="primary-menu" role="list" tabIndex={-1} selectedKeys={settingsOpen ? [] : [view]}
            onFocus={event => {
              // 菜单用方向键聚焦列表项，实际操作和提示由其中的按钮承接。
              if (event.target instanceof HTMLLIElement) event.target.querySelector('button')?.focus()
            }}
            items={[
              { key: 'overview', label: '个人总览', Icon: OverviewIcon, action: enterOverview },
              { key: 'library', label: '会话洞察', Icon: InsightsIcon, action: () => openLibrary() },
              { key: 'clarification', label: '问一问', Icon: AskIcon, action: openClarification },
              { key: 'heart', label: '心事屋', Icon: HeartRoomIcon, action: undefined },
            ].map(({ key, label, Icon, action }) => ({
              key, role: 'none', title: '',
              label: action ? <Tooltip content={label}>
                <Button className="nav-control w-nav-item" type="text" aria-label={key === 'library' ? '会话洞察列表' : label}
                  aria-current={!settingsOpen && view === key ? 'page' : undefined} onClick={() => navigateFromSidebar(action)}>
                  <span className="control-icon"><Icon className="sidebar-icon" aria-hidden="true" /></span>
                  <span className="control-label" aria-hidden="true">{label}</span>
                </Button>
              </Tooltip> : <UnavailableDestination label={label} icon={<Icon className="sidebar-icon" aria-hidden="true" />} />,
            }))} />
          <Divider className="navigation-divider" />
          <ConversationNavigation wide={open} conversations={reader.conversations} activeId={!settingsOpen && view === 'conversation' ? activeId : undefined}
            openRequest={conversationNavigationRequest}
            arrange={api?.arrangeConversation && (async change => {
              const operation = traceConversation('arrange')
              operation.step('write')
              try {
                await api.arrangeConversation(change)
                operation.step('refresh')
                const result = await reader.refresh({ preserveReader: true })
                operation.end(result === 'success' ? 'success' : result === 'failed' ? 'failed' : 'unknown')
              } catch (error) { operation.end('failed', error); throw error }
            })}
            remove={api?.deleteConversation && handleDeleteConversation}
            onImport={() => navigateFromSidebar(startNewImport)} onSelect={id => navigateFromSidebar(() => openConversation(id))} hasMore={!!reader.listCursor} loading={reader.listLoading}
            error={reader.listError} onLoadMore={() => { void reader.loadMore() }} onRefresh={() => { void reader.refresh() }} />
        </nav>
        <footer className="sidebar-footer">
          {api?.settings ? <Button ref={settingsEntry} className="nav-control w-nav-item" type="text" aria-label="设置" aria-current={settingsOpen ? 'page' : undefined} onClick={() => {
            if (renameBusy.current) return
            closeMobile()
            setSettingsOpen(true)
          }}>
            <span className="control-icon"><Settings aria-hidden="true" /></span><span className="control-label" aria-hidden="true">设置</span>
          </Button> : <UnavailableDestination label="设置" icon={<Settings aria-hidden="true" />} />}
        </footer>
      </Layout.Sider>
      {/* 设置返回时复用原阅读器的草稿、引用和滚动位置。 */}
      <Layout.Content id={settingsOpen ? undefined : 'main-content'} hidden={settingsOpen} ref={mainRef} className={clsx('home', view === 'cover' && 'cover-home', (view === 'overview' || view === 'clarification' || view === 'library') && 'overview-home', view === 'library' && 'insights-home', view === 'conversation' && 'reading-home')} tabIndex={-1} inert={settingsOpen || mobileDialog || introActive}>
        <ExceptionNoticeScope active={!settingsOpen && !mobileDialog && !introActive}>
        {view === 'cover' ? <HelloCover key={epigraph.zh} epigraph={epigraph} buttonRef={greetingRef} onEnter={enterOverview}>{revealing => overviewContent(!revealing)}</HelloCover>
          : view === 'library' ? <InsightsLibrary tasks={tasks} selectedId={selectedReportId} onSelect={id => { reportOrigin.current = 'library'; setSelectedReportId(id) }}
            conversations={reader.conversations} onReturn={returnFromReport} onTask={(id, taskId) => openConversation(id, { origin: 'library', taskId })}
            getReport={api?.ai?.getReport} exportReport={api?.ai?.exportReport} models={(conversationAiAdapter ?? desktopAi)?.models ?? []}
            reloadModels={(conversationAiAdapter ?? desktopAi)?.reloadModels}
            onConversations={revealConversations}
            arrange={api?.ai?.arrangeAnalysis && (async change => { await api.ai!.arrangeAnalysis(change); refreshReports() })}
            rename={api?.ai?.renameAnalysis && (async (taskId, title) => {
              const operation = traceConversation('rename')
              operation.step('write')
              try {
                const task = await api.ai!.renameAnalysis({ taskId, title })
                operation.step('refresh')
                publishTask(task)
                operation.end('success')
              } catch (error) { operation.end('failed', error); throw error }
            })}
            onRenameBusy={busy => { renameBusy.current = busy }}
            remove={api?.ai?.deleteAnalysis && (async id => {
              await api.ai!.deleteAnalysis(id)
              removedReports.current.add(id)
              setTasks(items => items.filter(task => task.id !== id))
            })}
            onStop={api?.ai?.stopAnalysis && (async id => publishTask(await api.ai!.stopAnalysis(id)))}
            onContinue={api?.ai?.continueAnalysis && continueInsight}
            loading={reportsLoading} error={reportsError} retry={refreshReports}
            renderSource={queryClient && readInsightCitation && (target => <InsightSourceDialog {...target}
              client={queryClient} readCitation={readInsightCitation} />)} />
          : view === 'import' ? <ImportWorkspace key={importKey} api={api} controller={importSession} onOpenConversation={openConversation} />
          : view === 'clarification' ? <ClarificationPage question={clarificationQuestion} models={clarificationModels ?? (conversationAiAdapter ?? desktopAi)?.models.map(model => ({ ...model, available: true })) ?? []} controller={clarification}
            headingRef={clarificationTitleRef} preview={previewing}
            onOpenSource={reference => openSource(reference, 'clarification')}
            isSourceAvailable={sourceAvailable} /> : view === 'conversation' ? null : overviewContent()}
        {(view === 'conversation' || view === 'library' && selectedReportId && reportOrigin.current === 'conversation') && activeId && reader.current &&
          <div className="app-conversation-frame" hidden={view !== 'conversation'}><ExceptionNoticeScope active={view === 'conversation'}><ConversationReader
          key={`${activeId}-${source?.id ?? ''}-${insightEntry?.taskId ?? insightEntry?.origin ?? ''}`} conversation={{ id: activeId, title: activeSummary?.title ?? '会话', messages: reader.current.messages }}
          openAnalysisOnEntry={!!insightEntry?.taskId} initialAnalysisTaskId={insightEntry?.taskId}
          initialAnalysisRestartRequired={tasks.find(task => task.id === insightEntry?.taskId)?.restartRequired}
          range={reader.current.range} sourceStatus={reader.current.sourceStatus} loading={reader.loading} error={reader.error} preview={previewing}
          beforeCursor={reader.current.beforeCursor} afterCursor={reader.current.afterCursor}
          messageCount={activeSummary?.messageCount} aiAdapter={conversationAiAdapter ?? desktopAi}
          sourceStartTimeMs={activeSummary?.firstSentAtMs} sourceEndTimeMs={activeSummary?.lastSentAtMs}
          onLocateMessageId={id => reader.locate({ conversationId: activeId, messageId: id }, { preserveOnFailure: true })}
          onBefore={reader.loadBefore} onAfter={reader.loadAfter} onRetry={() => { void reader.open(activeId) }}
          onReturn={source ? (sourceOrigin === 'clarification' ? openClarification : returnToOverview) : insightEntry ? (insightEntry.origin === 'library' ? () => openLibrary() : enterOverview) : fromImport ? openImport : undefined}
          returnLabel={insightEntry?.origin === 'library' ? '返回会话洞察' : fromImport ? '返回导入结果' : sourceOrigin === 'clarification' ? '返回问一问' : '返回个人总览'}
          api={api} onConfigureModels={api?.settings ? onReturn => { settingsReturn.current = onReturn; closeMobile(); setSettingsOpen(true) } : undefined} onOpenReport={openLibrary} onSelfChanged={() => {
            setTasks(entries => entries.map(entry => entry.conversationId === activeId ? { ...entry, valid: false } : entry))
            refreshReports()
            void reader.open(activeId)
          }} /></ExceptionNoticeScope></div>}
        </ExceptionNoticeScope>
      </Layout.Content>
      {settingsOpen && api?.settings && <Layout.Content id="main-content" className="settings-home" tabIndex={-1} inert={mobileDialog}>
        <SettingsPage api={api.settings} leaveRef={settingsLeave} onLockChange={setSettingsLocked}
          onChanged={() => { settingsChanged.current = true }} onClose={() => closeSettings()} />
      </Layout.Content>}
      {introActive && <StartupIntro targetRef={brandImageRef} onComplete={finishIntro} />}
    </Layout>
  )
}

export default function App(props: AppProps) {
  return (
    <WhomiProvider>
      <TooltipProvider delayDuration={350} skipDelayDuration={120}>
        <ExceptionNoticeProvider><SidebarProvider><HomeShell {...props} /></SidebarProvider></ExceptionNoticeProvider>
      </TooltipProvider>
    </WhomiProvider>
  )
}
