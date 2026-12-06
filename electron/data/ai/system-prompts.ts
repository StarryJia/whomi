import type { Database } from 'better-sqlite3'
import { defaultPrompts, validatePrompt, type PromptValues } from '../../../src/shared/system-prompts'

export type StoredPromptOverrides = Partial<PromptValues>

export function readPromptValues(db: Database): PromptValues {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='app_settings'").get()) return { ...defaultPrompts }
  const row = db.prepare("SELECT data FROM app_settings WHERE key='systemPrompts'").get() as { data: string } | undefined
  const saved: StoredPromptOverrides = row ? JSON.parse(row.data) : {}
  const result = { ...defaultPrompts }
  for (const id of ['dialogue', 'insight'] as const) {
    if (saved[id] !== undefined) {
      validatePrompt(id, saved[id])
      result[id] = saved[id]
    }
  }
  return result
}
