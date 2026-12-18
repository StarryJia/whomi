import { useEffect, useId, useRef, useState, type ReactNode, type RefObject } from 'react'
import clsx from 'clsx'
import type { CoverEpigraph } from './cover-epigraphs'
import './hello-cover.css'

interface HelloCoverProps {
  epigraph: CoverEpigraph
  buttonRef: RefObject<HTMLButtonElement | null>
  onEnter: () => void
  children: ReactNode | ((revealing: boolean) => ReactNode)
}

export function HelloCover({ epigraph, buttonRef, onEnter, children }: HelloCoverProps) {
  const copyId = useId()
  const [peeking, setPeeking] = useState(false)
  const [revealing, setRevealing] = useState(false)
  const [previewMounted, setPreviewMounted] = useState(false)
  const completed = useRef(false)
  const [keyboardFocus, setKeyboardFocus] = useState(false)

  useEffect(() => {
    const key = (event: KeyboardEvent) => { if (event.key === 'Tab') setKeyboardFocus(true) }
    const pointer = () => setKeyboardFocus(false)
    document.addEventListener('keydown', key, true)
    document.addEventListener('pointerdown', pointer, true)
    return () => {
      document.removeEventListener('keydown', key, true)
      document.removeEventListener('pointerdown', pointer, true)
    }
  }, [])

  function complete() {
    if (completed.current) return
    completed.current = true
    onEnter()
  }

  useEffect(() => {
    if (!revealing) return
    const media = window.matchMedia('(prefers-reduced-motion: reduce)')
    // 后台页面可能不派发过渡结束事件，仍需完成已确认的进入操作。
    const timer = window.setTimeout(complete, 700)
    const handleMotion = () => { if (media.matches) complete() }
    media.addEventListener('change', handleMotion)
    return () => {
      window.clearTimeout(timer)
      media.removeEventListener('change', handleMotion)
    }
  }, [revealing, onEnter])

  function enter() {
    if (revealing || completed.current) return
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      complete()
    } else {
      setPreviewMounted(true)
      setRevealing(true)
    }
  }

  return <div className={clsx('hello-cover', peeking && 'is-peeking', revealing && 'is-revealing')} data-keyboard-focus={keyboardFocus}>
    <div className="hello-cover-preview" inert aria-hidden="true">
      {previewMounted && (typeof children === 'function' ? children(revealing) : children)}
    </div>
    <div className="hello-cover-veil" aria-hidden="true" onTransitionEnd={event => {
      if (revealing && event.target === event.currentTarget && event.propertyName === 'opacity') complete()
    }} />
    <div className="hello-cover-copy">
      <div className="greeting" id={copyId}>
        <h1>{epigraph.zh}</h1>
        <p lang="en">{epigraph.en}</p>
        <p className="epigraph-source">{epigraph.source}</p>
      </div>
    </div>
    <button ref={buttonRef} className="greeting-action" type="button"
      aria-label="进入个人总览" aria-describedby={copyId} aria-disabled={revealing || undefined}
      onPointerEnter={event => {
        if (event.pointerType !== 'mouse' && event.pointerType !== 'pen') return
        setPreviewMounted(true)
        setPeeking(true)
      }}
      onPointerLeave={() => setPeeking(false)} onClick={enter} />
  </div>
}
