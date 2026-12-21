import Checkbox from 'antd/es/checkbox'
import AntSwitch from 'antd/es/switch'
import Button from '../ui/button'
import { useEffect, useId, useRef, type ReactNode } from 'react'
import { X } from 'lucide-react'
import { ExceptionNotice, useExceptionNoticeLayer } from '../ui/exception-notices'
import { SettingHelp } from './setting-help'

export { presentDiagnosticFailure as errorText } from '../../shared/failure-presentation'

export type LeaveGuard = (action: () => void) => void
export type RegisterGuard = (guard: LeaveGuard | null) => void

export function isModelBusy(error: unknown) {
  return !!error && typeof error === 'object' && 'code' in error && error.code === 'MODEL_BUSY'
}

export function Modal({ title, help, children, onClose, busy = false, className = '' }: { title: string; help?: string; children: ReactNode; onClose: () => void; busy?: boolean; className?: string }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const titleId = useId()
  useExceptionNoticeLayer(dialog)
  useEffect(() => {
    const element = dialog.current
    const opener = document.activeElement
    element?.showModal()
    const initial = element?.querySelector<HTMLElement>('[data-initial-focus]') ?? element?.querySelector<HTMLElement>('input:not([type=file]),select,textarea,h2')
    initial?.focus()
    return () => { element?.close(); if (opener instanceof HTMLElement && opener.isConnected) opener.focus({ preventScroll: true }) }
  }, [])
  return <dialog ref={dialog} aria-labelledby={titleId} className={`ms-dialog w-sheet ${className}`} onCancel={event => { event.preventDefault(); if (!busy) onClose() }} onKeyDown={event => {
    if (event.key !== 'Tab') return
    const controls = Array.from(event.currentTarget.querySelectorAll<HTMLElement>('button:not(:disabled),input:not(:disabled),select:not(:disabled),textarea:not(:disabled),a[href],summary,[tabindex="0"]')).filter(element => {
      if (element.closest('[hidden]')) return false
      const closedDetails = element.closest('details:not([open])')
      return !closedDetails || element === closedDetails.querySelector(':scope > summary')
    })
    const first = controls[0], last = controls.at(-1)
    if (!first) { event.preventDefault(); return }
    if (event.shiftKey && (document.activeElement === first || !controls.includes(document.activeElement as HTMLElement))) { event.preventDefault(); last?.focus() }
    else if (!event.shiftKey && (document.activeElement === last || !controls.includes(document.activeElement as HTMLElement))) { event.preventDefault(); first.focus() }
  }}>
    <header className="ms-modal-header"><div className="setting-name"><h2 id={titleId} tabIndex={-1}>{title}</h2>{help && <SettingHelp name={title}>{help}</SettingHelp>}</div><Button type="text" className="ms-icon" aria-label={`关闭${title}`} disabled={busy} onClick={onClose}><X size={19} aria-hidden="true" /></Button></header>
    {children}
  </dialog>
}

export function CheckBox({ checked, mixed = false, children, onChange, disabled = false }: { checked: boolean; mixed?: boolean; children: ReactNode; onChange: () => void; disabled?: boolean }) {
  return <Checkbox className="ms-check" indeterminate={mixed} checked={checked} disabled={disabled} onChange={onChange}>{children}</Checkbox>
}

export function Switch({ label, checked, onChange, disabled = false }: { label: string; checked: boolean; onChange: () => void; disabled?: boolean }) {
  // 自动保存只响应点击、空格和回车，避免方向键意外修改隐私设置。
  return <AntSwitch aria-label={label} checked={checked} disabled={disabled} onClick={onChange} />
}

export function LeaveDialog({ onSave, onDiscard, onContinue, busy, error }: { onSave: () => void; onDiscard: () => void; onContinue: () => void; busy: boolean; error?: string }) {
  return <Modal title="保存修改？" onClose={onContinue} busy={busy}>
    <div className="ms-modal-body"><p>有尚未保存的修改。</p>{error && <ExceptionNotice title="无法保存修改" detail={error} className="ms-error" />}</div>
    <footer className="ms-modal-footer"><Button className="ms-button" disabled={busy} onClick={onContinue}>继续编辑</Button><Button className="ms-button" disabled={busy} onClick={onDiscard}>放弃修改</Button><Button type="primary" className="ms-button" disabled={busy} onClick={onSave}>{busy ? '保存中…' : '保存并离开'}</Button></footer>
  </Modal>
}
