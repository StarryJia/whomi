import Card from 'antd/es/card'
import Collapse from 'antd/es/collapse'
import Flex from 'antd/es/flex'
import Result from 'antd/es/result'
import Tag from 'antd/es/tag'
import Button from '../ui/button'
import { useId, useRef, useState } from 'react'
import { X } from 'lucide-react'
import type { ImportCandidateResult, ImportSnapshot } from '../../shared/import-contract'
import { ReaderDialog } from '../ui/managed-row'
import { ImportPending } from './import-artwork'
import { importCandidateChoices, importTitle, labelDuplicateRows, type ImportRowLabel } from './import-candidates'

function displayTitle(title: string | undefined, result: ImportCandidateResult) {
  const matched = result.matchedConversationTitle
  return matched === undefined ? importTitle(result.conversationTitle ?? title) : `发现已有会话：${importTitle(matched)}`
}

function countText(result: ImportCandidateResult, provisional = false) {
  const { inserted, duplicates } = result
  if (!inserted) return `没有新增消息，跳过 ${duplicates} 条重复消息`
  if (duplicates || result.matchedConversationTitle !== undefined) {
    return `新增 ${inserted} 条消息，跳过 ${duplicates} 条重复消息`
  }
  return provisional ? `已处理 ${inserted} 条消息` : `已保存 ${inserted} 条消息。`
}

type ProgressProps = {
  snapshot: ImportSnapshot
  onCancel: () => void
  onOpen?: (id: string) => void
  onReset: () => void
}

function SavingSummary({ snapshot }: { snapshot: ImportSnapshot }) {
  return <ImportPending title="正在保存" label="保存进度" progress={snapshot.progress}>
    {snapshot.progress ? `已处理 ${snapshot.progress.processed}${snapshot.progress.total ? ` / ${snapshot.progress.total}` : ''} 条记录`
      : `已解析 ${snapshot.counts.validRecords} 条记录`}
  </ImportPending>
}

function processingStatus(status: ImportCandidateResult['status']) {
  switch (status) {
    case 'committing': return <Tag variant="filled" color="processing">处理中</Tag>
    case 'processed':
    case 'saved':
    case 'duplicate': return <Tag variant="filled" color="success">已处理</Tag>
    case 'blocked':
    case 'failed': return <Tag variant="filled" color="error">处理失败</Tag>
    case 'cancelled': return <Tag variant="filled">已取消</Tag>
    default: return <Tag variant="filled">待处理</Tag>
  }
}

function batchRows(snapshot: ImportSnapshot) {
  const choices = importCandidateChoices(snapshot.candidates, snapshot.discovery?.entries)
  const candidates = new Map(choices.map(choice => [choice.id, choice]))
  const grouped = new Map<string, ImportRowLabel & { result: ImportCandidateResult }>()
  for (const result of snapshot.results) {
    // 同一会话的分段导出要等整批提交后才有可靠的目标编号。
    const key = snapshot.status === 'completed' && result.conversationId
      ? 'conversation:' + result.conversationId : 'candidate:' + result.candidateId
    const existing = grouped.get(key)
    if (existing) {
      existing.result.inserted += result.inserted
      existing.result.duplicates += result.duplicates
      // 合并多段后，第一段的来源序号不能代表整行。
      existing.detail = ''
      continue
    }
    const candidate = candidates.get(result.candidateId)
    grouped.set(key, { result: { ...result }, title: displayTitle(candidate?.title, result),
      source: candidate?.source ?? result.sourceName ?? '', detail: candidate?.detail ?? '' })
  }
  const rows = [...grouped.values()]
  labelDuplicateRows(rows)
  return rows
}

function BatchProgress({ snapshot, onCancel, onOpen, onReset }: ProgressProps) {
  const [showDetails, setShowDetails] = useState(false)
  const trigger = useRef<HTMLButtonElement>(null)
  const heading = useId()
  const completed = snapshot.status === 'completed'
  const rows = batchRows(snapshot)
  const count = completed ? `${rows.length} 个会话` : `${rows.length} 个导入项`
  return <section className="import-step import-step-centered" aria-label="导入进度与结果">
    {completed ? <Result status="success" title={<h2 role="status">导入完成</h2>}
      subTitle={<><strong>{count}</strong><div>新增 {snapshot.inserted} 条 · 跳过重复 {snapshot.duplicates} 条</div></>} />
      : <SavingSummary snapshot={snapshot} />}
    <Flex className="import-step-actions" wrap justify="center" gap={12}>
      <Button ref={trigger} type="primary" data-import-result={completed || undefined} aria-haspopup="dialog" onClick={() => setShowDetails(true)}>
        {completed ? '查看导入结果' : '查看导入状态'}
      </Button>
      <Button onClick={completed ? onReset : onCancel}>
        {completed ? '继续导入' : '取消导入'}
      </Button>
    </Flex>
    {showDetails && <ReaderDialog busy={false} onDismiss={() => setShowDetails(false)} returnFocus={trigger} labelledBy={heading}>
      <div className="reader-modal-overlay" onClick={event => { if (event.target === event.currentTarget) setShowDetails(false) }}>
        <Card className="import-details w-sheet" title={<Flex align="center" gap={12} wrap>
          <h2 id={heading}>{completed ? '导入结果' : '会话状态'}</h2>
          <span className="import-muted">{count}</span>
        </Flex>} extra={<Button type="text" autoFocus aria-label="关闭" onClick={() => setShowDetails(false)} icon={<X size={19} />} />}>
          <ul className="import-detail-list" tabIndex={0} aria-label="会话明细">
            {rows.map(({ result, title, detail }) => <li key={result.candidateId}>
              <div className="import-detail-name"><h3>{title}</h3>{detail && <small className="import-muted">{detail}</small>}</div>
              {completed ? <>
                <span>新增 {result.inserted} 条 · 跳过重复 {result.duplicates} 条</span>
                {onOpen && result.conversationId && <Button size="small"
                  onClick={() => { setShowDetails(false); onOpen(result.conversationId!) }}>打开会话</Button>}
              </> : processingStatus(result.status)}
            </li>)}
          </ul>
        </Card>
      </div>
    </ReaderDialog>}
  </section>
}

export function ImportProgress({ snapshot, onCancel, onOpen, onReset }: ProgressProps) {
  if (snapshot.results.length > 1) return <BatchProgress key={snapshot.jobId} snapshot={snapshot}
    onCancel={onCancel} onOpen={onOpen} onReset={onReset} />
  const [result] = snapshot.results
  const title = result && displayTitle(snapshot.candidates.find(candidate => candidate.candidateId === result.candidateId)?.title, result)
  if (snapshot.status !== 'completed') {
    const processed = result && ['processed', 'saved', 'duplicate'].includes(result.status)
    return <section className="import-step import-step-centered" aria-label="导入进度与结果">
      <SavingSummary snapshot={snapshot} />
      <Flex className="import-step-actions" justify="center">
        <Button onClick={onCancel}>取消导入</Button>
      </Flex>
      {processed && <ul className="import-processed" aria-label="已处理的会话">
        <li><Collapse ghost items={[{ key: result.candidateId, label: title, children: countText(result, true) }]} /></li>
      </ul>}
    </section>
  }

  const conversationId = result?.conversationId
  return <section className="import-step import-step-centered" aria-label="导入进度与结果">
    <Result status="success" title={<h2 role="status">导入完成</h2>} subTitle={result &&
      <ul className="import-results">
        <li>
          <h3>{title}</h3>
          <p>{countText(result)}</p>
        </li>
      </ul>} />
    <Flex className="import-step-actions" wrap justify="center" gap={12}>
      {conversationId && onOpen && <Button type="primary" data-import-result
        onClick={() => onOpen(conversationId)}>打开会话</Button>}
      <Button type={conversationId && onOpen ? 'default' : 'primary'} onClick={onReset}>
        继续导入
      </Button>
    </Flex>
  </section>
}
