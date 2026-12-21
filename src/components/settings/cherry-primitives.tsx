import Drawer from 'antd/es/drawer'
import Button from '../ui/button'
import { useEffect, useLayoutEffect, useRef, type ReactNode } from 'react'
import { X } from 'lucide-react'
import { useExceptionNoticeLayer } from '../ui/exception-notices'

function DrawerContent({ children }: { children: ReactNode }) {
  const body = useRef<HTMLDivElement>(null)
  useExceptionNoticeLayer(body)
  useLayoutEffect(() => {
    const siblings = Array.from(document.body.children).filter((element): element is HTMLElement =>
      element instanceof HTMLElement && !element.inert && !element.contains(body.current))
    siblings.forEach(element => { element.inert = true })
    return () => { siblings.forEach(element => { element.inert = false }) }
  }, [])
  return <div ref={body}>{children}</div>
}

export function ProviderSettingsDrawer({ title, children, onClose, footer, wide = false, busy = false }: { title: string; children: ReactNode; onClose: () => void; footer?: ReactNode; wide?: boolean; busy?: boolean }) {
  useEffect(() => {
    const opener = document.activeElement
    return () => { if (opener instanceof HTMLElement && opener.isConnected) opener.focus({ preventScroll: true }) }
  }, [])
  return <Drawer open title={title} rootClassName="cherry-panel" size={wide ? 620 : 440}
    keyboard={!busy} mask={{ closable: !busy }} onClose={onClose} closable={false}
    extra={<Button type="text" className="ms-icon" aria-label={`关闭${title}`} disabled={busy} onClick={onClose}><X size={18} /></Button>}
    footer={footer && <footer className="cherry-panel-footer">{footer}</footer>}>
    <DrawerContent>{children}</DrawerContent>
  </Drawer>
}
