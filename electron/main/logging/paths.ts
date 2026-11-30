import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, realpathSync, type Stats } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

export const JOURNAL_MAX_BYTES = 128 * 1024 * 1024
export const PENDING_MAX_BYTES = 8 * 1024 * 1024

export function canonicalInstallDirectory(directory: string) {
  const resolved = resolve(directory)
  try {
    const stat = lstatSync(resolved)
    if (!stat.isSymbolicLink() && stat.isDirectory()) return realpathSync.native(resolved)
  } catch { /* Unavailable log storage must not interrupt app startup. */ }
  return resolved
}

export function logPaths(directory: string) {
  const installDirectory = canonicalInstallDirectory(directory)
  const root = join(installDirectory, 'logs')
  return { installDirectory, root, active: join(root, 'whomi.jsonl'), pending: join(root, '.pending'), exports: join(root, 'exports') }
}
export type LogPaths = ReturnType<typeof logPaths>

function canonical(path: string) {
  const resolved = realpathSync.native(path)
  return process.platform === 'win32' ? resolved.toLowerCase() === path.toLowerCase() : resolved === path
}

export function checkDirectory(path: string) {
  if (!lstatSync(path).isDirectory() || !canonical(path)) throw Error('Invalid log directory')
}

export function ensureLogDirectory(path: string) {
  checkDirectory(dirname(path))
  try { mkdirSync(path, { mode: 0o700 }) }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error }
  checkDirectory(path)
  return path
}

export function checkedLogFile(path: string): Stats {
  const stat = lstatSync(path)
  if (!stat.isFile() || stat.nlink !== 1 || !canonical(path)) throw Error('Invalid log file')
  return stat
}

export function openLogFile(path: string, mode: 'r' | 'a' | 'wx'): number {
  checkDirectory(dirname(path))
  const flags = mode === 'r' ? constants.O_RDONLY : mode === 'a' ? constants.O_WRONLY | constants.O_APPEND
    : constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL
  if (mode !== 'wx') {
    try { checkedLogFile(path) }
    catch (error) {
      if (mode === 'a' && (error as NodeJS.ErrnoException).code === 'ENOENT') return openLogFile(path, 'wx')
      throw error
    }
  }
  const fd = openSync(path, flags | (constants.O_NOFOLLOW ?? 0), 0o600)
  try {
    // Check the opened inode too: the name could have been replaced between lstat and open.
    const actual = fstatSync(fd), named = checkedLogFile(path)
    if (!actual.isFile() || actual.nlink !== 1 || actual.dev !== named.dev || actual.ino !== named.ino) throw Error('Invalid log file')
    return fd
  } catch (error) { closeSync(fd); throw error }
}

export function isSealedName(name: string) {
  return /^whomi\.\d{4}-\d{2}-\d{2}T\d{6}Z\.\d{3}\.jsonl$/.test(name)
}

export function isExportName(name: string) {
  return /^(?:operation|boot)-[A-Za-z0-9_-]{1,96}\.jsonl$/.test(name)
}

export function listSegments(paths: LogPaths) {
  checkDirectory(paths.root)
  const names = readdirSync(paths.root)
  const sealed = names.filter(isSealedName).sort()
  if (names.includes('whomi.jsonl')) sealed.push('whomi.jsonl')
  return sealed.map(name => join(paths.root, name))
}
