import { closeSync, existsSync, lstatSync, openSync, readFileSync, readSync, realpathSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'

// SQLite stores application_id at byte 68. Check the header without opening SQLite
// on an unknown database, which could create WAL side files even for a reader.
export function verifyDatabase(profile, id) {
  const pointer = join(profile, 'storage-location.json')
  const directory = existsSync(pointer) ? JSON.parse(readFileSync(pointer, 'utf8')).path : profile
  const path = join(directory, 'whomi.db')
  if (!isAbsolute(directory) || !Number.isSafeInteger(id) || id <= 0 ||
      realpathSync.native(path).toLowerCase() !== path.toLowerCase() || lstatSync(path).nlink !== 1) {
    throw Error('实验资料路径无效。')
  }
  const file = openSync(path, 'r')
  try {
    const tag = Buffer.alloc(4)
    if (readSync(file, tag, 0, 4, 68) !== 4 || tag.readUInt32BE() !== id) throw Error('保存目录不属于本次实验，已停止打开。')
  } finally { closeSync(file) }
}

// Do not inherit developer server addresses, subscriptions, API keys or proxy settings.
export function desktopOptions(root) {
  const allowed = /^(path|systemroot|windir|temp|tmp|appdata|localappdata|userprofile|comspec|homedrive|homepath|pathext|programfiles(\(x86\))?|programdata|systemdrive|os|processor_architecture)$/i
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => allowed.test(key)))
  return {
    args: [root, '--user-data-dir=' + join(root, 'Whomi Development')],
    env: { ...env, CODEX_HOME: join(root, 'codex'), DEBUG: 'pw:browser*', ELECTRON_ENABLE_LOGGING: '1' },
  }
}
