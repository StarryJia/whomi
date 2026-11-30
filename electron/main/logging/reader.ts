import { readSync } from 'node:fs'
import { validateLogRecord, type LogRecord } from '../../../src/shared/logging-contract'

type JournalLine = { offset: number; bytes: number; terminated: boolean; record?: LogRecord; missingBytes?: number }
const maxLine = 16 * 1024
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

// An interrupted append or damaged archive must not hide valid records later in the file.
export function* readJournalLines(fd: number, end: number): Generator<JournalLine> {
  const chunk = Buffer.allocUnsafe(64 * 1024), line = Buffer.allocUnsafe(maxLine)
  let position = 0, offset = 0, length = 0
  function decode(terminated: boolean): JournalLine {
    const result: JournalLine = { offset, bytes: length, terminated }
    if (length > maxLine) return result
    try {
      const value: unknown = JSON.parse(utf8.decode(line.subarray(0, length)))
      if (validateLogRecord(value)) {
        if (terminated) result.record = value
        else result.missingBytes = 1
      }
    } catch { /* Never expose parser excerpts from corrupt files. */ }
    return result
  }
  while (position < end) {
    const count = readSync(fd, chunk, 0, Math.min(end - position, chunk.length), position)
    if (!count) throw new Error('Journal segment shortened during read')
    position += count
    let start = 0
    while (start < count) {
      const lf = chunk.subarray(start, count).indexOf(10)
      const next = lf < 0 ? count : start + lf + 1
      if (length + next - start <= maxLine) chunk.copy(line, length, start, next)
      length += next - start
      if (lf >= 0) {
        yield decode(true)
        offset += length
        length = 0
      }
      start = next
    }
  }
  if (length) yield decode(false)
}
