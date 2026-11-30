import { readFile } from 'node:fs/promises'
import { expect } from 'vitest'
import { createLogJournal } from '../../electron/main/logging/journal'
import { createJournalOperations } from '../../electron/main/logging/operations'
import { validateLogRecord, type ExportManifest, type LogRecord } from '../../src/shared/logging-contract'

function recordsFromLines(lines: string[]): LogRecord[] {
  return lines.map((line): LogRecord => {
    const row: unknown = JSON.parse(line)
    if (!validateLogRecord(row)) throw Error('Invalid journal record')
    return row
  })
}

export async function readJournalRecords(path: string): Promise<LogRecord[]> {
  const text = await readFile(path, 'utf8')
  expect(text.endsWith('\n')).toBe(true)
  const lines = text.trimEnd().split('\n')
  if (JSON.parse(lines[0]).event === 'export.manifest') lines.shift()
  return recordsFromLines(lines)
}

export async function readExport(path: string) {
  const text = await readFile(path, 'utf8')
  expect(text.endsWith('\n')).toBe(true)
  const [header, ...lines] = text.trimEnd().split('\n')
  const manifest: ExportManifest = JSON.parse(header)
  expect(manifest.event).toBe('export.manifest')
  return { manifest, records: recordsFromLines(lines), text }
}

export function journalFixture(installDirectory: string, options: Partial<Parameters<typeof createLogJournal>[0]> = {}) {
  const journal = createLogJournal({ installDirectory, appVersion: 'test', buildId: 'test', ...options })
  return { journal, operations: createJournalOperations(journal),
    operation: async (id: string) => readExport(await journal.exportOperation(id)),
    boot: async () => readExport(await journal.exportBoot(journal.bootId)) }
}
