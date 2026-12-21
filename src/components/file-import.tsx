import { ReadingCard } from '../../packages/whomi-ui'
import Flex from 'antd/es/flex'
import Result from 'antd/es/result'
import Button from './ui/button'
import { useEffect, useLayoutEffect, useRef, useState, type DragEvent } from 'react'
import { BookOpen, Download, FolderOpen } from 'lucide-react'
import clsx from 'clsx'
import type { DesktopApi } from '../shared/desktop-api'
import type { ImportFailurePhase } from '../shared/import-contract'
import { useImportWorkflow } from '../data/use-import'
import { ConversationChoices } from './import/import-candidates'
import { ImportProgress } from './import/import-progress'
import { ImportPending } from './import/import-artwork'
import { useExceptionNotice, useExceptionNoticeDismissed } from './ui/exception-notices'
import './import/import.css'

const failureTitles: Record<ImportFailurePhase, string> = {
  source: '无法读取来源',
  scan: '未能找到聊天记录',
  parse: '解析失败',
  save: '保存失败',
  confirm: '无法确认保存结果',
  statistics: '会话统计更新失败',
  cancel: '取消导入失败',
}

function failureTitle(phase: ImportFailurePhase, code: string) {
  if (code === 'PICKER_FAILED') return '无法打开选择窗口'
  if (code === 'NO_IMPORTABLE_CONVERSATIONS') return '没有可导入的会话'
  return failureTitles[phase]
}

type ImportProps = {
  api?: DesktopApi
  onSaved?: (conversationIds: string[]) => void
  onCancelled?: () => void
  onOpenConversation?: (conversationId: string) => void
}

export function FileImport(props: ImportProps) {
  const controller = useImportWorkflow(props.api, props)
  useExceptionNotice(controller.notice)
  return <ImportWorkspace {...props} controller={controller} />
}

export function ImportWorkspace({ api, onOpenConversation, controller }: Pick<ImportProps, 'api' | 'onOpenConversation'> & {
  controller: ReturnType<typeof useImportWorkflow>
}) {
  const { snapshot, busy, failure, pickerOpen, cancelling, openingLog, logError } = controller
  const input = useRef<HTMLInputElement>(null)
  const choose = useRef<HTMLButtonElement>(null)
  const failureHeading = useRef<HTMLHeadingElement>(null)
  const dragDepth = useRef(0)
  const [dragging, setDragging] = useState(false)
  const [filename, setFilename] = useState('')
  const [previewError, setPreviewError] = useState('')

  const showInitial = !failure && (!snapshot || snapshot.status === 'cancelled')
  const canDrop = showInitial && !busy
  const candidates = snapshot?.candidates.filter(candidate => candidate.status === 'staged') ?? []
  const isSelection = snapshot?.status === 'awaiting_commit' && candidates.length > 1
  const noticeKey = failure ? controller.notice?.key : undefined
  const noticeDismissed = useExceptionNoticeDismissed(noticeKey)
  useExceptionNotice(previewError ? { key: 'import:preview', title: previewError } : null)

  useLayoutEffect(() => {
    if (showInitial && !busy) choose.current?.focus()
  }, [showInitial, busy])
  useLayoutEffect(() => {
    if (noticeKey && !cancelling) failureHeading.current?.focus({ preventScroll: true })
  }, [noticeKey, cancelling])

  useEffect(() => {
    // 防止文件落在接收区外时替换整个应用页面。
    const preventFileNavigation = (event: globalThis.DragEvent) => {
      if (event.dataTransfer?.types.includes('Files')) event.preventDefault()
    }
    window.addEventListener('dragover', preventFileNavigation)
    window.addEventListener('drop', preventFileNavigation)
    return () => {
      window.removeEventListener('dragover', preventFileNavigation)
      window.removeEventListener('drop', preventFileNavigation)
    }
  }, [])

  function selectFiles(files: FileList | File[]) {
    if (!files.length) return
    if (files.length !== 1) { setPreviewError('请一次选择一个文件。'); return }
    setFilename(files[0].name)
    setPreviewError('')
  }

  function dropFile(event: DragEvent<HTMLElement>) {
    event.preventDefault()
    dragDepth.current = 0
    setDragging(false)
    if (!canDrop) return
    if (api) {
      if (event.dataTransfer.files.length) void controller.drop(Array.from(event.dataTransfer.files))
      return
    }
    const isDirectory = Array.from(event.dataTransfer.items ?? []).some(item => item.webkitGetAsEntry?.()?.isDirectory)
    if (isDirectory) { setPreviewError('请选择文件。'); return }
    selectFiles(event.dataTransfer.files)
  }

  const cancel = () => { void controller.cancel() }
  const scan = snapshot?.status === 'scanning'
  const prepare = snapshot?.status === 'preparing'
  const parse = snapshot?.status === 'awaiting_confirmation' || snapshot?.status === 'staging' || snapshot?.status === 'validating'
  const phaseTitle = scan ? '正在查找聊天记录' : prepare ? '正在准备'
    : snapshot?.status === 'validating' ? '正在校验' : '正在解析'

  return <section className={clsx('file-import import-workspace', dragging && 'is-dragging')} aria-label="文件导入"
    onDragEnter={event => {
      if (!canDrop || !event.dataTransfer.types.includes('Files')) return
      event.preventDefault()
      dragDepth.current += 1
      setDragging(true)
    }}
    onDragOver={event => {
      if (!event.dataTransfer.types.includes('Files')) return
      event.preventDefault()
      event.dataTransfer.dropEffect = canDrop ? 'copy' : 'none'
    }}
    onDragLeave={() => {
      dragDepth.current = Math.max(0, dragDepth.current - 1)
      if (!dragDepth.current) setDragging(false)
    }} onDrop={dropFile}>
    <ReadingCard className="import-panel">
      {!api && <input ref={input} className="visually-hidden" type="file" tabIndex={-1} aria-label="选择聊天记录文件"
        onChange={event => { if (event.target.files) selectFiles(event.target.files); event.target.value = '' }} />}

      {cancelling ? (
        <div className="import-step import-step-centered" role="region" aria-label="取消导入">
          <ImportPending title="正在取消导入" label="取消导入进度" />
        </div>
      ) : failure ? (
        <div className="import-step import-step-centered" role="region" aria-label="导入失败">
          <Result status="warning"
            title={<h2 ref={failureHeading} tabIndex={-1}>{failureTitle(failure.phase, failure.code)}</h2>}
            subTitle={noticeDismissed && logError && <span role="status">{logError}</span>} />
          <Flex className="import-step-actions" wrap justify="center" gap={12}>
            <Button disabled={openingLog}
              onClick={() => { void controller.openErrorLog() }}>定位本次操作日志</Button>
            <Button type="primary" onClick={cancel}>取消导入</Button>
          </Flex>
        </div>
      ) : showInitial ? (
        <Flex vertical gap={16}>
          <Button ref={choose} className="import-dropzone" type="dashed" aria-labelledby="import-picker-title" aria-describedby="import-picker-hint"
            disabled={busy} aria-disabled={pickerOpen || undefined} onClick={() => { if (api) void controller.choose('files'); else input.current?.click() }}>
            <Download className="import-art" size={38} strokeWidth={1.6} aria-hidden="true" />
            <span className="import-picker-title" id="import-picker-title">
              {dragging ? (api ? '松开以导入聊天记录' : '松开以选择文件') : filename ? '重新选择文件' : '选择文件'}
            </span>
            <span className="import-picker-hint" id="import-picker-hint">
              {api ? '可多选，也可将聊天文件或文件夹拖到这里' : '或将一份聊天文件拖到这里'}
            </span>
          </Button>
          <Flex wrap justify="center" align="center" gap={12}>
            {api && <Button className="import-folder" disabled={busy || pickerOpen}
              icon={<FolderOpen size={17} aria-hidden="true" />} onClick={() => { void controller.choose('directory') }}>
              选择文件夹
            </Button>}
            <a className="import-guide" href={busy || pickerOpen ? undefined : 'https://whomi.fun/docs/import'}
              aria-disabled={busy || pickerOpen || undefined} target="_blank" rel="noopener noreferrer">
              <BookOpen size={17} strokeWidth={1.7} aria-hidden="true" />导入指引
            </a>
          </Flex>
          {!api && <div className="import-picker-feedback">
            <p className="import-muted">请在桌面应用中导入；此处仅预览文件选择。</p>
            {filename && <p role="status"><span className="selected-filename">{filename}</span><span className="file-selection-note">已选择 · 尚未导入</span></p>}
          </div>}
        </Flex>
      ) : isSelection && snapshot ? (
        <ConversationChoices key={snapshot.jobId} candidates={candidates} entries={snapshot.discovery?.entries} busy={busy}
          onImport={ids => { void controller.commit([], ids) }} onCancel={cancel} />
      ) : (scan || prepare || parse) && snapshot ? (
        <div className="import-step import-step-centered" role="region" aria-label={parse ? '解析进度' : '导入准备'}>
          <ImportPending title={phaseTitle} label={parse ? '解析进度' : '查找聊天记录进度'}>
            {parse && snapshot.status !== 'awaiting_confirmation' &&
              <>已检查 {snapshot.counts.seen} 条记录 · 有效 {snapshot.counts.validRecords} 条 · 异常 {snapshot.counts.invalidRecords} 条</>}
          </ImportPending>
          <Flex className="import-step-actions" justify="center">
            <Button onClick={cancel}>取消导入</Button>
          </Flex>
        </div>
      ) : snapshot && (
        <ImportProgress snapshot={snapshot} onCancel={cancel} onOpen={onOpenConversation} onReset={controller.reset} />
      )}
    </ReadingCard>
  </section>
}
