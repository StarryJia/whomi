import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import App from './App'
import { getDesktopClient } from './data/desktop-client'

import { captureFailure } from './shared/log-emitter'
import type { RendererErrorEvent } from './shared/renderer-logging'

function report(event: RendererErrorEvent, error: unknown) {
  const evidence = captureFailure(error instanceof Error ? error : { name: 'Error' }, { origin: 'runtime' })
  window.whomi?.reportRendererError?.(event, evidence)
}
window.addEventListener('error', event => report('ui.error', event.error))
window.addEventListener('unhandledrejection', event => report('ui.unhandled_rejection', event.reason))

const client = window.whomi ? getDesktopClient() : undefined
createRoot(document.getElementById('root')!).render(<StrictMode><App client={client} importApi={client} /></StrictMode>)
