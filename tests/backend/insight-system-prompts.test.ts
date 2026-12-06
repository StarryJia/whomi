import { afterEach, expect, test } from 'vitest'
import { openStore } from '../../electron/data/db/open'
import { createSettingsRepository } from '../../electron/data/settings/repository'
import { temporaryStore } from './helpers'
import { defaultPrompts, maxPromptLength } from '../../src/shared/system-prompts'

const cleanup: (() => void)[] = []
afterEach(() => cleanup.splice(0).reverse().forEach(close => close()))

test('上限内的多字节洞察偏好在资料库重开后仍能逐字读取和修改', async () => {
  const temp = temporaryStore(), store = openStore(temp.path)
  cleanup.push(() => { store.close(); temp.cleanup() })
  const write = async <T,>(operation: () => T | Promise<T>): Promise<T> => operation()
  const settings = createSettingsRepository(store, write)
  await settings.initialize()
  const preference = '字'.repeat(maxPromptLength - 2) + '🙂'
  await settings.savePrompt('insight', preference)
  store.close()
  const reopened = openStore(temp.path)
  cleanup.push(() => reopened.close())
  const restored = createSettingsRepository(reopened, write)
  await restored.initialize()
  expect(restored.getPrompts().insight).toBe(preference)
  await expect(restored.savePrompt('insight', '按日期梳理。')).resolves.toEqual({ ...defaultPrompts, insight: '按日期梳理。' })
})
