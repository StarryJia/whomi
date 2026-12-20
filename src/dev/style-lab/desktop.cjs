// Standalone prototype host. No Whomi preload, database, account or network.
const { app, BrowserWindow, session, screen } = require('electron')
const { join, resolve } = require('node:path')
const { mkdtempSync } = require('node:fs')
const root = process.env.WHOMI_LAB_OUTPUT || app.getPath('temp')
const profile = mkdtempSync(join(root, 'whomi-lab-'))
app.setPath('userData', profile)
app.setPath('crashDumps', profile)
app.whenReady().then(() => {
  const toolbarHeight = process.argv.includes('--whomi-desktop-preview') ? 0 : 56
  const { width, height } = screen.getPrimaryDisplay().workAreaSize
  const isolated = session.fromPartition('whomi-lab')
  isolated.setPermissionRequestHandler((_, __, callback) => callback(false))
  isolated.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*'] }, ({ url }, callback) => {
    console.error('Blocked network', new URL(url).protocol)
    callback({ cancel: true })
  })
  const window = new BrowserWindow({
    width: Math.min(width, 1200), height: Math.min(height, 800 + toolbarHeight),
    minWidth: Math.min(width, 960), minHeight: Math.min(height, 640 + toolbarHeight),
    titleBarStyle: 'hidden', titleBarOverlay: { color: '#00000000', symbolColor: '#5c6674', height: 36 },
    backgroundColor: '#f5f7f9', autoHideMenuBar: true,
    webPreferences: { session: isolated, contextIsolation: true, sandbox: true, nodeIntegration: false },
  })
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  window.webContents.on('will-navigate', event => event.preventDefault())
  window.webContents.on('render-process-gone', (_, details) => console.error(details))
  window.loadFile(process.env.WHOMI_LAB_OUTPUT ? join(root,'Whomi.html') : resolve('artifacts/style-lab/compare/Whomi.html'))
})
app.on('window-all-closed', () => app.quit())
