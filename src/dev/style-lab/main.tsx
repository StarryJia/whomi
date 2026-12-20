// 008 · 同一份 Whomi 页面、三个任务、五套控件。专用离线构建，不加载桌面桥。
import { createRoot } from 'react-dom/client'
import { flushSync } from 'react-dom'
import App from '../../App'
import { Controls } from './controls'
import { api, failNext, feedback } from './mock'
import { overview } from './fixtures'
import './controls.css'
import './apple.css'
import './systems.css'

window.whomi = { ...api, appVersion: '0.1.12' }
const root = createRoot(document.getElementById('root')!)
const app = <App client={api} importApi={api} overview={overview} saveFeedback={feedback} />
const find = (selector: string) => document.querySelector<HTMLElement>(selector)
const click = (selector: string) => find(selector)?.click()
function paint(key: string) {
  const focus = document.activeElement
  const id = focus?.id
  const selection = focus instanceof HTMLInputElement ? [focus.selectionStart, focus.selectionEnd] : null
  document.documentElement.dataset.variant = key
  flushSync(() => root.render(<Controls value={key}>{app}</Controls>))
  if (id && !focus?.isConnected) {
    const next = document.getElementById(id)
    next?.focus({ preventScroll: true })
    if (next instanceof HTMLInputElement && selection?.[0] != null) next.setSelectionRange(selection[0], selection[1])
  }
}

function go(page: string) {
  if (find('dialog[open],.ant-drawer-open')) return
  if (page === 'models') {
    if (find('.settings-page')) click('.sp-navigation .ant-tabs-tab:first-child .ant-tabs-tab-btn')
    else click('.sidebar-footer button')
  } else if (page === 'overview') click('.primary-menu button[aria-label="个人总览"]')
  else {
    if (find('.reading-home') && find('.settings-page')) click('.sp-return')
    else if (!find('.reading-home')) {
      const active = find('#conversation-title')?.textContent
      const rows = Array.from(document.querySelectorAll<HTMLButtonElement>('.conversation-item'))
      const row = rows.find(el => el.title === active) ?? rows[0]
      row?.click()
    }
    requestAnimationFrame(() => click('.conversation-chat-trigger[aria-expanded=false]'))
  }
}
let previous = ''
const observe = new MutationObserver(() => {
  const current = find('.settings-page') ? 'models' : find('.reading-home') ? 'chat' : find('.overview-home .personal-overview') ? 'overview' : ''
  if (current && current !== previous) parent.postMessage({ current }, '*')
  previous = current
})
window.addEventListener('message', e => {
  if (e.source !== parent) return
  const { key, page, fault } = e.data
  if (key) paint(key)
  if (page) go(page)
  if (typeof fault === 'boolean') failNext(fault)
})
document.addEventListener('keydown', e => {
  if (e.defaultPrevented || e.altKey || e.ctrlKey || e.shiftKey || e.metaKey) return
  if ((e.target as Element).closest('input,textarea,select,[contenteditable],[role=tab],[role=menu],[role=listbox],[role=separator],[role=switch]')) return
  if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') parent.postMessage({ cycle: e.key === 'ArrowLeft' ? -1 : 1 }, '*')
})
document.addEventListener('click', e => {
  if ((e.target as Element).closest('a[href]:not([href^="#"]), input[type=file]')) e.preventDefault()
}, true)
document.addEventListener('drop', e => e.preventDefault(), true)
paint('A')
window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
click('.conversation-toggle')
function ready() {
  if (!find('.conversation-item') || find('.startup-intro')) return requestAnimationFrame(ready)
  observe.observe(document.body, { childList: true, subtree: true })
  parent.postMessage({ ready: true }, '*')
}
requestAnimationFrame(ready)
