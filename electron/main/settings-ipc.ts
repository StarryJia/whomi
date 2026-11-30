import { validateProvider, validateSettingsModel, validateProcessing } from '../data/settings/validation'
import { BoundaryError } from '../../src/shared/desktop-validation'
import { isModelProtocol, isValidModelBaseUrl } from '../../src/shared/model-protocol'
import { isSubscriptionId } from '../../src/shared/chatgpt-plan'
import { maxPromptLength } from '../../src/shared/system-prompts'
import type { ProviderInput, ProcessingSettings, SettingsApi, SettingsModelWrite } from '../../src/shared/settings-contract'

type Check = (value: unknown) => boolean
function record(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object') return false
  const prototype = Object.getPrototypeOf(value)
  return (prototype === null || prototype === Object.prototype) && Object.values(Object.getOwnPropertyDescriptors(value)).every(field => 'value' in field)
}
const shape = (fields: Record<string, Check>): Check => value => record(value)
  && Object.keys(value).every(key => Object.hasOwn(fields, key)) && Object.entries(fields).every(([key, check]) => check(value[key]))
const text = (max: number, nonempty = false): Check => value => typeof value === 'string' && value.length <= max && (!nonempty || !!value.trim())
const bool: Check = value => typeof value === 'boolean'
const count: Check = value => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
const positive: Check = value => count(value) && Number(value) > 0
const optional = (check: Check): Check => value => value === undefined || check(value)
const nullable = (check: Check): Check => value => value === null || check(value)
const list = (check: Check): Check => value => Array.isArray(value) && Object.keys(value).length === value.length &&
  Object.entries(value).every(([key, item], index) => key === String(index) && check(item))
const empty: Check = value => value === undefined
const path = text(32767, true)
const account = text(512, true)

function provider(value: unknown) {
  if (!record(value) || !text(128, true)(value.id)) return false
  const { hasCredential, planAccount, ...input } = value
  if (!bool(hasCredential) || !optional(account)(planAccount) || 'apiKey' in input || 'presetId' in input ||
    (input.endpointUrls !== undefined && !record(input.endpointUrls))) return false
  validateProvider(input as ProviderInput)
  return true
}
function model(value: unknown) {
  if (!record(value) || !text(128, true)(value.id) || !nullable(positive)(value.contextWindow) || !nullable(positive)(value.maxTokens)) return false
  const { hasCredential, version, planAccount, planProvider, baseUrl, protocol, ...input } = value
  if (!bool(hasCredential) || !positive(version) || !optional(account)(planAccount) || !optional(isSubscriptionId)(planProvider)
    || !isValidModelBaseUrl(baseUrl) || !optional(isModelProtocol)(protocol) || !optional(list(value => typeof value === 'string'))(input.thinkingLevels)) return false
  validateSettingsModel(input as SettingsModelWrite)
  return true
}
const processing: Check = value => {
  if (!record(value) || !list(value => typeof value === 'string')(value.rules)) return false
  validateProcessing(value as ProcessingSettings)
  return true
}
const prompts = shape({ dialogue: text(maxPromptLength, true), insight: text(maxPromptLength) })
const storage = shape({ path, defaultPath: path, restartRequired: bool })
const status = shape({ state: value => value === 'pending' || value === 'connected' || value === 'disconnected',
  email: optional(text(4096)), accountId: optional(account), planPermissionNeeded: optional(bool), userCode: optional(text(512)),
  verificationUrl: optional(value => {
    if (typeof value !== 'string') return false
    try { const url = new URL(value); return url.protocol === 'https:' && !url.username && !url.password } catch { return false }
  }) })
const quotaWindow = shape({ seconds: positive, resetsAt: nullable(count),
  remainingPercent: value => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 100 })
const quota = [
  shape({ state: value => value === 'disconnected' }),
  shape({ state: value => value === 'unavailable', reason: value => value === 'source-changed' || value === 'login-required' || value === 'unsupported',
    detail: optional(text(4096, true)) }),
  shape({ state: value => value === 'ready', source: shape({ email: text(4096), workspaceId: text(200, true), authFile: path }),
    windows: list(quotaWindow), planType: nullable(text(64)), updatedAt: count }),
]
const results = {
  get: shape({ providers: list(provider), models: list(model), processing, selectedModels: shape({
    analysis: optional(text(128, true)), conversation: optional(text(128, true)) }), debug: bool }),
  getPrompts: prompts, savePrompt: prompts, getAccountStatus: status, signInAccount: status,
  getAccountUsage: shape({ requests: count, inputTokens: nullable(count), outputTokens: nullable(count), partial: bool }),
  getCodexQuota: value => quota.some(check => check(value)), saveProvider: provider, saveModel: model, saveProcessing: processing,
  syncModels: list(shape({ id: text(128, true), label: optional(text(256)), group: optional(text(256)),
    contextWindow: optional(positive), maxTokens: optional(positive), maxInputTokens: optional(positive) })),
  getDiagnostics: shape({ version: text(128, true), platform: text(128, true), entries: list(shape({ code: text(128, true), action: text(4096) })) }),
  openErrorLogDirectory: shape({ path, missedRecords: optional(count) }), getStorage: storage, relocateStorage: storage,
  chooseStorage: nullable(shape({ token: text(128, true), path })),
  cancelAccountSignIn: empty, signOutAccount: empty, setAccountEnabled: empty, removeProvider: empty, removeModel: empty,
  stopModelTasks: empty, testModel: empty, selectModel: empty, setDebug: empty, openStorageDirectory: empty, restart: empty,
} satisfies Record<keyof SettingsApi, Check>

export function validateSettingsResult(method: keyof SettingsApi, value: unknown): void {
  try { if (results[method](value)) return } catch { /* Input validators use settings-specific error codes. */ }
  throw new BoundaryError('INVALID_RESPONSE', '请重新打开应用后重试。')
}
