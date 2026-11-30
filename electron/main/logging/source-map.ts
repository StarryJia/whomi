import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readSync, realpathSync } from 'node:fs'
import { relative, resolve } from 'node:path'
import type { DiagnosticError, DiagnosticStackFrame } from '../../../src/shared/logging-contract'
import { bundleStackPath, safeStackPath } from '../../../src/shared/log-sanitization'

const maxMapBytes = 8 * 1024 * 1024
const maxCacheBytes = 24 * 1024 * 1024
const stride = 5
const digit = new Int8Array(128).fill(-1)
Array.from('ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/').forEach((char, i) => { digit[char.charCodeAt(0)] = i })
type DecodedMap = { positions: Int32Array; sources: string[]; bytes: number }

function originalPath(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 512 && /^(?:electron|src|node_modules|build)\//.test(value)
    && value.split('/').every(part => part && part !== '.' && part !== '..' && /^[\w@.+~-]+$/.test(part))
}

function readMap(root: string, bundle: string) {
  const path = resolve(root, bundle + '.map')
  const stat = lstatSync(path)
  if (!stat.isFile() || stat.size === 0 || stat.size > maxMapBytes || relative(path, realpathSync(path)) !== '') return
  // ASAR entries are immutable and have synthetic inode numbers. Read through Electron's virtual filesystem.
  if (process.versions.electron && root.endsWith('.asar')) return readFileSync(path, 'utf8')
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  try {
    const opened = fstatSync(fd)
    if (!opened.isFile() || opened.nlink !== 1 || opened.ino !== stat.ino || opened.dev !== stat.dev || opened.size !== stat.size
      || relative(path, realpathSync(path)) !== '') return
    const buffer = Buffer.allocUnsafe(stat.size)
    for (let offset = 0; offset < buffer.length;) {
      const read = readSync(fd, buffer, offset, buffer.length - offset, offset)
      if (!read) return
      offset += read
    }
    return buffer.toString('utf8')
  } finally { closeSync(fd) }
}

function decode(text: string): DecodedMap | undefined {
  const map: unknown = JSON.parse(text)
  if (!map || typeof map !== 'object' || !('version' in map) || map.version !== 3 || 'sections' in map || 'sourcesContent' in map
    || ('sourceRoot' in map && map.sourceRoot) || !('mappings' in map) || typeof map.mappings !== 'string'
    || !('sources' in map) || !Array.isArray(map.sources) || map.sources.length > 32_768
    || !('names' in map) || !Array.isArray(map.names)) return
  const mappings = map.mappings, sources = map.sources.map(source => originalPath(source) ? source : '')
  const names = map.names.length
  let segments = 0
  for (let i = 0; i < mappings.length; i++) {
    if (mappings[i] !== ',' && mappings[i] !== ';' && (i === 0 || mappings[i - 1] === ',' || mappings[i - 1] === ';')) segments++
  }
  if (!segments || segments > 500_000) return
  const positions = new Int32Array(segments * stride)
  let at = 0, slot = 0, line = 0, column = 0, source = 0, originalLine = 0, originalColumn = 0, name = 0
  function delta() {
    let value = 0
    for (let shift = 0; shift <= 30 && at < mappings.length; shift += 5) {
      const char = mappings.charCodeAt(at++)
      const bits = char < digit.length ? digit[char] : -1
      if (bits < 0) break
      value += (bits & 31) * 2 ** shift
      if (bits < 32 && value <= 0xffff_ffff) {
        if (value === 1) return -0x8000_0000
        return value % 2 ? -Math.floor(value / 2) : value / 2
      }
    }
    throw Error('Invalid source map delta')
  }
  const coordinate = (value: number) => value >= 0 && value < 0x7fff_ffff
  const end = () => at === mappings.length || mappings[at] === ',' || mappings[at] === ';'
  while (at < mappings.length) {
    if (mappings[at] === ';') { at++; line++; column = 0; continue }
    const advance = delta()
    column += advance
    if (advance < 0 || !coordinate(column)) return
    positions[slot] = line
    positions[slot + 1] = column
    positions[slot + 2] = -1
    if (!end()) {
      source += delta()
      originalLine += delta()
      originalColumn += delta()
      if (source < 0 || source >= sources.length || !coordinate(originalLine) || !coordinate(originalColumn)) return
      positions[slot + 2] = source
      positions[slot + 3] = originalLine
      positions[slot + 4] = originalColumn
      if (!end()) { name += delta(); if (name < 0 || name >= names || !end()) return }
    }
    slot += stride
    if (mappings[at] === ',') {
      at++
      if (end()) return
    }
  }
  return { sources, positions, bytes: positions.byteLength + sources.reduce((sum, value) => sum + value.length * 2 + 16, 0) }
}

function lookup(map: DecodedMap, line: number, column: number) {
  const positions = map.positions
  let left = 0, right = positions.length / stride
  while (left < right) {
    const middle = Math.floor((left + right) / 2), slot = middle * stride
    if (positions[slot] < line || (positions[slot] === line && positions[slot + 1] <= column)) left = middle + 1
    else right = middle
  }
  const slot = (left - 1) * stride
  const file = slot >= 0 && positions[slot] === line && map.sources[positions[slot + 2]]
  if (file) return { file, line: positions[slot + 3] + 1, column: positions[slot + 4] + 1 }
}

export function createStackResolver(appRoot?: string) {
  let root: string | undefined
  try { if (appRoot && !lstatSync(appRoot).isSymbolicLink()) root = realpathSync(resolve(appRoot)) }
  catch { /* An unavailable application root still permits unmapped stack records. */ }
  const cache = new Map<string, DecodedMap | undefined>()
  let bytes = 0
  function load(bundle: string) {
    if (!root) return
    let map = cache.get(bundle)
    if (cache.has(bundle)) cache.delete(bundle)
    else {
      try { const text = readMap(root, bundle); if (text) map = decode(text) } catch { /* Mapping must never break journal writes. */ }
      bytes += map?.bytes ?? 0
    }
    cache.set(bundle, map)
    while (cache.size > 16 || bytes > maxCacheBytes) {
      const oldest = cache.keys().next().value!
      bytes -= cache.get(oldest)?.bytes ?? 0
      cache.delete(oldest)
    }
    return map
  }
  function resolveFrame(frame: DiagnosticStackFrame, sameBuild = true): DiagnosticStackFrame {
    const bundle = frame.file && bundleStackPath(frame.file)
    if (sameBuild && bundle && frame.line && frame.column) {
      const map = load(bundle)
      const found = map && lookup(map, frame.line - 1, frame.column - 1)
      if (found) return { ...frame, ...found, mapState: 'mapped' }
    }
    return { ...frame, ...(frame.file && { file: safeStackPath(frame.file) }), mapState: 'unavailable' }
  }
  return {
    resolveFrame,
    resolveError(error: DiagnosticError, sameBuild: boolean) {
      for (let current: DiagnosticError | undefined = error; current; current = current.cause) {
        if (current.stack) current.stack = current.stack.map(frame => resolveFrame(frame, sameBuild))
      }
      return error
    },
  }
}
