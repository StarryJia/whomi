import { app, dialog } from 'electron'
import { randomInt } from 'node:crypto'
import { constants, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { startDataHost } from '../../electron/main/data-host'
import { verifyDatabase } from './environment.mjs'
import { startModel } from './model.mjs'
import { seed } from './seed'

// The development main entry derives userData from appData again. Set both before loading it.
const root = app.getAppPath()
const profile = join(root, 'Whomi Development')
const stateFile = join(root, 'lab.json')
const database = join(profile, 'whomi.db')
const pointer = join(profile, 'storage-location.json')

function localDirectory(name) {
  const directory = join(root, name)
  mkdirSync(directory, { recursive: true })
  if (realpathSync.native(directory).toLowerCase() !== directory.toLowerCase()) throw Error('实验目录不能使用链接。')
  return directory
}

async function prepareDatabase(model, id) {
  const staging = mkdtempSync(join(root, 'initial-'))
  const host = startDataHost(staging)
  try {
    const settings = (method, ...args) => host.request('settingsStorage', [method, args])
    const provider = await settings('saveProvider', { name: 'Whomi 本机模拟', baseUrl: model.baseUrl, enabled: true })
    const entry = await settings('saveModel', { providerId: provider.id, label: 'Whomi 本机模拟',
      model: model.model, contextWindow: 128000, maxTokens: 8192, enabled: true })
    await settings('selectModel', 'conversation', entry.id)
    await settings('selectModel', 'analysis', entry.id)
    await seed(host.request, join(staging, 'samples'), entry.id)
  } finally { await host.close() }

  // Publish a checkpointed database only after all imports and reports have succeeded.
  const source = join(staging, 'whomi.db')
  const db = new Database(source, { fileMustExist: true })
  try {
    db.pragma('application_id = ' + id)
    db.pragma('wal_checkpoint(TRUNCATE)')
    if (db.pragma('integrity_check', { simple: true }) !== 'ok') throw Error('实验资料校验失败。')
  } finally { db.close() }
  copyFileSync(source, database, constants.COPYFILE_EXCL)
}

async function launch() {
  if (app.isPackaged || process.argv.includes('--whomi-runtime-test')) throw Error('请使用独立实验入口。')
  delete process.env.ELECTRON_RENDERER_URL
  process.env.CODEX_HOME = localDirectory('codex')
  app.setPath('appData', root)
  app.setPath('userData', localDirectory('Whomi Development'))
  app.setPath('sessionData', localDirectory('session'))
  app.setPath('crashDumps', localDirectory('crashes'))
  app.setAppLogsPath(localDirectory('logs'))
  app.setAppUserModelId('Whomi.Desktop.Lab')
  if (!app.requestSingleInstanceLock()) return app.quit()
  await app.whenReady()
  const saved = existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, 'utf8')) : null
  if (saved) verifyDatabase(profile, saved.id)
  else if (existsSync(database) || existsSync(pointer)) throw Error('发现来源未知的资料，已停止初始化。')

  const model = await startModel(saved?.port)
  app.once('will-quit', () => { void model.close() })
  if (!saved) {
    const id = randomInt(1, 0x7fffffff)
    await prepareDatabase(model, id)
    writeFileSync(stateFile, JSON.stringify({ id, port: Number(new URL(model.baseUrl).port) }), { flag: 'wx' })
  }
  app.on('browser-window-created', (_event, window) => {
    window.on('page-title-updated', event => event.preventDefault())
    window.webContents.on('did-finish-load', () => window.setTitle(app.getName()))
  })
  createRequire(__filename)('./index.cjs')
}

launch().catch(error => {
  console.error(error)
  dialog.showErrorBox('Whomi 实验版无法启动', error.code === 'EADDRINUSE'
    ? '本机模拟端口已被占用，请关闭占用程序后重试。' : error.message)
  app.exit(1)
})
