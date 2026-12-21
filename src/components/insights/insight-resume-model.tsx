import Alert from 'antd/es/alert'
import Flex from 'antd/es/flex'
import Button from '../ui/button'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { AnalysisTask, ResumeAnalysisModel } from '../../shared/ai-contract'
import { ModelSelector, ThinkingSelector, type ModelOption, type ThinkingLevel } from '../conversation-ai/model-selector'
import './insight-resume-model.css'

export function InsightResumeModel({ task, models, reloadModels, busy, onCancel, onContinue }: {
  task: AnalysisTask
  models: readonly ModelOption[]
  reloadModels?: () => Promise<readonly ModelOption[]>
  busy: boolean
  onCancel: () => void
  onContinue: (replacement: ResumeAnalysisModel) => void
}) {
  const [choice, setChoice] = useState<ModelOption | undefined>(() => models.find(model => model.id === task.modelId) ?? models[0])
  const [openCount, setOpenCount] = useState(0)
  const [catalog, setCatalog] = useState<{ base: typeof models; options: typeof models; failed?: boolean }>()
  useEffect(() => {
    if (!openCount || !reloadModels) return
    let active = true
    void reloadModels().then(options => { if (active) setCatalog({ base: models, options }) })
      .catch(() => { if (active) setCatalog({ base: models, options: [], failed: true }) })
    return () => { active = false }
  }, [openCount, models, reloadModels])
  const options = catalog?.base === models ? catalog.options : models
  const [thinkingLevel, setThinkingLevel] = useState<ThinkingLevel | undefined>(task.thinkingLevel)
  const form = useRef<HTMLFormElement>(null)
  const selected = choice?.version !== undefined ? options.find(model => model.id === choice.id && model.version === choice.version) : undefined
  const levels = selected?.insightThinkingLevels ?? selected?.thinkingLevels
  const thinking = thinkingLevel && levels?.includes(thinkingLevel) ? thinkingLevel : undefined
  useLayoutEffect(() => { form.current?.querySelector<HTMLButtonElement>('[role=combobox]')?.focus() }, [])
  return <form ref={form} className="insight-resume-model" aria-label="更换模型并继续" aria-busy={busy}
    onSubmit={event => { event.preventDefault(); if (selected?.version !== undefined && !busy) onContinue({ modelId: selected.id, version: selected.version, ...(thinking && { thinkingLevel: thinking }) }) }}
    onKeyDown={event => { if (event.key === 'Escape') { event.stopPropagation(); if (!busy) onCancel() } }}>
    <Flex className="insight-resume-options" wrap align="center" gap={8}>
      <span className="insight-resume-label">接续模型</span>
      <ModelSelector label="接续模型" models={options} value={selected?.id ?? ''} disabled={busy || (!reloadModels && !options.length)}
        onOpen={() => setOpenCount(count => count + 1)}
        onSelect={id => { setChoice(options.find(model => model.id === id)); setThinkingLevel(undefined) }} />
      {levels?.length ? <ThinkingSelector levels={levels} value={thinking} onSelect={setThinkingLevel} disabled={busy} /> : null}
      {selected?.providerName && <span className="insight-resume-provider">{selected.providerName}</span>}
    </Flex>
    <Alert className="analysis-notice" type="info" showIcon role="note" title="继续分析所需的聊天内容将发送至所选模型服务。" />
    {catalog?.base === models && catalog.failed ? <p role="status">无法读取模型，请重新打开模型列表。</p>
      : !options.length ? <p>请先在设置中添加可用模型。</p>
        : choice && !selected && <p role="status">模型配置已更新，请重新选择接续模型。</p>}
    <Flex className="insight-resume-actions" wrap justify="end" gap={8}>
      <Button disabled={busy} onClick={onCancel}>取消</Button>
      <Button type="primary" htmlType="submit" disabled={busy || !selected}>{busy ? '正在继续…' : '确认并继续'}</Button>
    </Flex>
  </form>
}
