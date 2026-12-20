import { ReadingCard } from '../../../packages/whomi-ui'
import Empty from 'antd/es/empty'
import TextArea, { type TextAreaRef } from 'antd/es/input/TextArea'
import Button from '../ui/button'
import { useLayoutEffect, useRef, type KeyboardEvent, type Ref } from 'react'
import { ArrowUp, Check, ChevronRight, History, Undo2 } from 'lucide-react'
import clsx from 'clsx'
import type { SourceReference } from '../overview/types'
import type { ClarificationController, ClarificationModel, ClarificationQuestion } from './types'
import { ModelSelector, ThinkingSelector } from '../conversation-ai/model-selector'
import { ExceptionNotice, useExceptionNoticeLayer } from '../ui/exception-notices'
import '../conversation-ai/workspace.css'
import './clarification-page.css'

const ownPrompt = '我有自己的想法…'

interface ClarificationPageProps {
  question?: ClarificationQuestion
  models: readonly ClarificationModel[]
  controller: ClarificationController
  headingRef: Ref<HTMLHeadingElement>
  onOpenSource: (source: SourceReference) => void
  isSourceAvailable: (source: SourceReference) => boolean
  preview?: boolean
}

export function ClarificationPage({ question, models, controller, headingRef,
  onOpenSource, isSourceAvailable, preview = false }: ClarificationPageProps) {
  return <section className={clsx('clarification-page', !question && 'is-empty')} aria-labelledby="clarification-title">
    <h1 id="clarification-title" ref={headingRef} tabIndex={-1}>问一问</h1>
    <ClarificationQuestionView key={question?.id ?? 'empty'} question={question} models={models}
      controller={controller} onOpenSource={onOpenSource} isSourceAvailable={isSourceAvailable} preview={preview} />
  </section>
}

function ClarificationQuestionView({ question, models, controller, onOpenSource, isSourceAvailable, preview }: Omit<ClarificationPageProps, 'headingRef'>) {
  const id = question?.id ?? ''
  const entry = controller.get(id)
  const fieldRef = useRef<TextAreaRef>(null)
  const firstCardRef = useRef<HTMLButtonElement>(null)
  const withdrawRef = useRef<HTMLButtonElement>(null)
  const retryRef = useRef<HTMLButtonElement>(null)
  const errorArea = useRef<HTMLDivElement>(null)
  useExceptionNoticeLayer(errorArea, Boolean(entry.error))
  const composing = useRef(false)
  const previous = useRef({ mode: entry.mode, submitted: Boolean(entry.receipt), error: entry.error })
  const locked = !question || Boolean(entry.pending || entry.receipt)
  const availableModels = models.filter(model => model.available)
  const selectedModel = availableModels.find(model => model.id === entry.modelId)
  const validModel = !!selectedModel && (!entry.thinkingLevel || selectedModel.thinkingLevels?.includes(entry.thinkingLevel))
  const canSend = controller.canSubmit && !locked && entry.mode === 'own' && Boolean(entry.draft.trim()) && validModel
  const sourceAvailable = Boolean(question?.source && isSourceAvailable(question.source))
  const failedAnswer = entry.failedAnswer
  const retryOption = failedAnswer?.kind === 'option' ? failedAnswer : undefined
  const canRetry = controller.canSubmit && !locked && Boolean(failedAnswer) &&
    (failedAnswer?.kind !== 'text' || availableModels.some(model => model.id === failedAnswer.modelId && (!failedAnswer.thinkingLevel || model.thinkingLevels?.includes(failedAnswer.thinkingLevel))))

  useLayoutEffect(() => {
    if (!locked && entry.thinkingLevel && !selectedModel?.thinkingLevels?.includes(entry.thinkingLevel)) controller.setThinkingLevel(id, undefined)
  }, [controller.setThinkingLevel, id, locked, selectedModel, entry.thinkingLevel])

  useLayoutEffect(() => {
    const was = previous.current
    if (entry.error && entry.error !== was.error) {
      if (entry.error === 'withdraw') withdrawRef.current?.focus()
      else retryRef.current?.focus()
    } else if (!was.submitted && entry.receipt) withdrawRef.current?.focus()
    else if (was.submitted && !entry.receipt) {
      if (entry.mode === 'own') fieldRef.current?.focus()
      else firstCardRef.current?.focus()
    } else if (was.mode === 'own' && entry.mode === 'cards') firstCardRef.current?.focus()
    previous.current = { mode: entry.mode, submitted: Boolean(entry.receipt), error: entry.error }
  }, [entry.mode, entry.receipt, entry.error])

  function handleKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key !== 'Enter' || event.shiftKey || composing.current || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return
    event.preventDefault()
    if (question && canSend) void controller.sendOwn(question, models)
  }

  return <div className="clarification-content">
    {preview && <p className="clarification-preview-label">开发预览 · 全部内容为虚构示例 · 未写入真实存储</p>}
    {question ? <ReadingCard classNames={{ body: 'clarification-question' }}>
      <h2>{question.title}</h2>
      <p>{question.context}</p>
      <Button className="clarification-source" disabled={!sourceAvailable}
        onClick={() => { if (sourceAvailable && question.source) onOpenSource(question.source) }}>
        <History aria-hidden="true" />回顾那段情景<ChevronRight aria-hidden="true" />
      </Button>
      {!sourceAvailable && <span className="clarification-source-unavailable">原文暂不可用。</span>}
    </ReadingCard> : <Empty className="clarification-empty"
      image={<div className="blank-cards" aria-hidden="true">
        {[0, 1, 2].map(i => <span key={i} className="clarification-card blank-card" />)}
      </div>}
      description={<h2>目前还没有问题哦</h2>} />}

    <div className="clarification-answer-area" aria-busy={Boolean(entry.pending)}>
      {entry.receipt ? <div className="clarification-receipt">
        <p className="clarification-receipt-status" role="status"><Check aria-hidden="true" />
          {entry.receipt.persistence === 'preview' ? '已模拟提交，未保存。' : '回答已提交。'}
        </p>
        <p className="clarification-submitted-answer">{entry.answer?.text}</p>
        <Button ref={withdrawRef} className="clarification-secondary"
          disabled={Boolean(entry.pending) || !controller.canSubmit} onClick={() => void controller.withdraw(id)}>
          <Undo2 aria-hidden="true" />{entry.pending === 'withdraw' ? '正在撤回…' : entry.error === 'withdraw' ? '重试撤回' : '撤回回答'}
        </Button>
      </div> : question && <>
        <p className="clarification-choice-hint" id="clarification-choice-hint">
          {entry.mode === 'own' ? '自己回答' : !controller.canSubmit ? '暂时无法提交回答。' : '点击卡牌即提交，可撤回。'}
        </p>
        <div className="clarification-cards" role="group" aria-label="预置回答" aria-describedby="clarification-choice-hint">
          {question.options.slice(0, 5).map((option, index) => <Button key={option.id} ref={index === 0 ? firstCardRef : undefined}
            className={clsx('clarification-card', entry.pending === 'submit' && entry.answer?.kind === 'option' && entry.answer.optionId === option.id && 'is-submitting')}
            aria-current={retryOption?.optionId === option.id || undefined}
            block aria-label={option.title} aria-describedby={option.description ? `clarification-option-${index}` : undefined}
            disabled={entry.mode === 'own' || locked || !controller.canSubmit}
            onClick={() => void controller.choose(question, option.id)}>
            <strong>{option.title}</strong>
            {option.description && <span id={`clarification-option-${index}`}>{option.description}</span>}
          </Button>)}
        </div>
      </>}
      <div className="clarification-status">
        {entry.pending === 'submit' && <p role="status">正在提交…</p>}
        {entry.withdrawn && <p role="status">{entry.withdrawn.persistence === 'preview' ? '已模拟撤回，未保存。' : '回答已撤回，可重新作答。'}</p>}
        {entry.error && <div className="clarification-error" data-inline-notices ref={errorArea}>
          <ExceptionNotice title={entry.error === 'submit' ? '提交失败' : '撤回失败'} detail={entry.errorDetail} />
          {entry.error === 'submit' && <Button ref={retryRef} className="clarification-secondary" disabled={!canRetry} aria-description={retryOption?.text}
            onClick={() => question && void controller.retry(question, models)}>重试提交</Button>}
        </div>}
      </div>
    </div>

    {!entry.receipt && <>
      <form className={clsx('clarification-composer conversation-composer', entry.mode === 'own' && !locked && 'is-active')}
        onSubmit={event => { event.preventDefault(); if (question && canSend) void controller.sendOwn(question, models) }}>
        {entry.mode === 'own' && !locked && <div className="clarification-composer-heading">
          <span>自己回答</span>
          <Button className="clarification-switch" onClick={() => controller.useCards(id)}>
            <Undo2 aria-hidden="true" />改用卡牌回答
          </Button>
        </div>}
        <TextArea ref={fieldRef} variant="borderless" autoSize={{ minRows: 2, maxRows: 7 }} aria-label={ownPrompt} placeholder={ownPrompt} value={entry.draft} readOnly={locked} disabled={!question}
          onFocus={() => controller.startOwn(id)}
          onChange={event => controller.setDraft(id, event.target.value)}
          onCompositionStart={() => { composing.current = true }} onCompositionEnd={() => { composing.current = false }}
          onKeyDown={handleKeyDown} />
        <div className="conversation-composer-tools">
          <ModelSelector label="选择模型" models={availableModels} value={entry.modelId} disabled={locked || !availableModels.length}
            onSelect={modelId => controller.setModel(id, modelId)} />
          {selectedModel && <ThinkingSelector levels={selectedModel.thinkingLevels} value={entry.thinkingLevel} disabled={locked}
            onSelect={level => controller.setThinkingLevel(id, level)} />}
          <div className="conversation-send-tools"><Button className="conversation-send" type="primary" shape="circle" htmlType="submit" aria-label="发送回答" disabled={!canSend}><ArrowUp aria-hidden="true" /></Button></div>
        </div>
      </form>
      {question && <div className="clarification-composer-notes">
        {!controller.canSubmit ? <p>暂时无法提交，草稿仅保留在本次浏览中。</p> :
          !availableModels.length ? <p>暂无可用模型。</p> : <p>Enter 发送 · Shift + Enter 换行</p>}
      </div>}
    </>}
  </div>
}
