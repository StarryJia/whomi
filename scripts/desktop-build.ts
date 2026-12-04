import { execFileSync } from 'node:child_process'
import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, posix, resolve } from 'node:path'
import type { Plugin } from 'vite'

export function desktopBuildId(root: string): string {
  try {
    const git = (args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
    const commit = git(['rev-parse', 'HEAD'])
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit)) return 'unknown'
    const dirty = git(['status', '--porcelain']) ? '-dirty' : ''
    const label = [process.env.WHOMI_BUILD_ID, process.env.WHOMI_BUILD_NUMBER]
      .find(value => value && /^[a-zA-Z0-9][a-zA-Z0-9._+-]{0,55}$/.test(value))
    return commit + dirty + (label ? '-' + label : '')
  } catch { return 'unknown' }
}

function portablePath(value: unknown) {
  if (typeof value !== 'string' || /[\x00-\x1f\x7f]/.test(value)) return
  let path = value.split(/[?#]/, 1)[0].replaceAll('\\', '/')
  if (path.startsWith('file:')) {
    try {
      const url = new URL(path)
      if (url.hostname && url.hostname !== 'localhost') return
      path = decodeURIComponent(url.pathname).replace(/^\/([A-Za-z]:\/)/, '$1')
    } catch { return }
  }
  if (path.startsWith('//') || (/^[\w+.-]+:/.test(path) && !/^[a-z]:\//i.test(path)) || /[\x00-\x1f\x7f\\]/.test(path)) return
  return path
}

const absolute = (path: string) => /^(?:[a-z]:\/|\/)/i.test(path)
function relativeSource(path: string) {
  return !!path && !absolute(path) && !/[:\\%?#\x00-\x1f\x7f]/.test(path) && path.split('/').every(part => part && part !== '.' && part !== '..')
}

function sourceName(root: string, directory: string, prefix: unknown, source: unknown) {
  const path = portablePath(source), sourceRoot = portablePath(prefix)
  if (!path || sourceRoot === undefined) return 'virtual/module'
  // With no sourceRoot, a bare project-relative identifier is already portable.
  // Rollup emits explicit ../ paths for sources outside its output directory.
  if (!sourceRoot && relativeSource(path)) return path
  const base = !sourceRoot ? directory : absolute(sourceRoot) ? sourceRoot : directory + '/' + sourceRoot
  const full = posix.normalize(absolute(path) ? path : base + '/' + path)
  const windows = /^[a-z]:\//i.test(root)
  const prefixPath = root.endsWith('/') ? root : root + '/'
  const within = windows ? full.toLowerCase().startsWith(prefixPath.toLowerCase()) : full.startsWith(prefixPath)
  if (within) {
    const local = full.slice(prefixPath.length)
    if (relativeSource(local)) return local
  }
  // Dependencies can live in a shared checkout outside the source tree.
  const dependency = full.lastIndexOf('/node_modules/')
  const local = dependency >= 0 && full.slice(dependency + 1)
  return local && relativeSource(local) ? local : 'virtual/module'
}

export function stripDesktopMaps(root: string, directory: string) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) { stripDesktopMaps(root, path); continue }
    if (!entry.isFile() || !entry.name.endsWith('.map')) continue
    const map: unknown = JSON.parse(readFileSync(path, 'utf8'))
    if (!map || typeof map !== 'object' || !('version' in map) || map.version !== 3
      || !('sources' in map) || !Array.isArray(map.sources) || !('names' in map) || !Array.isArray(map.names)
      || !('mappings' in map) || typeof map.mappings !== 'string' || /[^A-Za-z0-9+,/;]/.test(map.mappings)) {
      throw new Error('Invalid generated source map: ' + entry.name)
    }
    // Preserve the source array indices referenced by VLQ segments.
    const sourceRoot = 'sourceRoot' in map ? map.sourceRoot : ''
    const sources = map.sources.map((source: unknown) => sourceName(root.replaceAll('\\', '/'), dirname(path).replaceAll('\\', '/'), sourceRoot, source))
    // Keep name indices stable. Rolldown's temporary asset references vary between builds.
    const names = map.names.map((name: unknown) => {
      if (typeof name !== 'string' || name.startsWith('import.meta.ROLLDOWN_FILE_URL_')) return ''
      return /^[#$\p{ID_Start}][$\p{ID_Continue}.]*$/u.test(name) ? name : ''
    })
    writeFileSync(path, JSON.stringify({ version: 3, file: basename(path, '.map'), sources, names, mappings: map.mappings }))
  }
}

export function strippedSourceMaps(root: string): Plugin {
  return { name: 'whomi-stripped-source-maps', apply: 'build', enforce: 'post',
    writeBundle(output) {
      if (output.dir) stripDesktopMaps(root, resolve(root, output.dir))
    } }
}
