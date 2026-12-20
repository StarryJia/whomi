// Real Whomi routes with the same in-memory data as the approved C reference.
import { createRoot } from 'react-dom/client'
import { flushSync } from 'react-dom'
import App from '../../App'
import { api, failNext, feedback } from '../style-lab/mock'
import { overview } from '../style-lab/fixtures'
import '../../../packages/whomi-ui/theme.css'
import '../../whomi-desktop.css'

window.whomi = { ...api, appVersion: '0.1.12' }
const root = createRoot(document.getElementById('root')!)
flushSync(() => root.render(<App client={api} importApi={api} overview={overview} saveFeedback={feedback} />))
const find = (selector: string) => document.querySelector<HTMLElement>(selector)
const click = (selector: string) => find(selector)?.click()
function go(page: string) {
  if (find('dialog[open],.ant-drawer-open')) {
    parent.postMessage({ blocked: true, current: previous }, '*')
    return
  }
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
  if (current !== previous) parent.postMessage({ current }, '*')
  previous = current
})
window.addEventListener('message', e => {
  if (e.source !== parent || !e.data) return
  const { page, fault } = e.data
  if (page) go(page)
  if (typeof fault === 'boolean') failNext(fault)
})
document.addEventListener('click', e => {
  if ((e.target as Element).closest('a[href]:not([href^="#"]), input[type=file]')) e.preventDefault()
}, true)
document.addEventListener('drop', e => e.preventDefault(), true)
window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
click('.conversation-toggle')
function ready() {
  if (!find('.conversation-item') || find('.startup-intro')) return requestAnimationFrame(ready)
  observe.observe(document.body, { childList: true, subtree: true })
  parent.postMessage({ ready: true }, '*')
}
requestAnimationFrame(ready)
