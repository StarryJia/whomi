import { expect, it } from 'vitest'
import { validateSettingsResult } from '../../electron/main/settings-ipc'
import { defaultProcessing, type SettingsApi } from '../../src/shared/settings-contract'
import { defaultPrompts } from '../../src/shared/system-prompts'

const provider = { id: 'p', name: 'service', baseUrl: 'https://example.org', enabled: true, hasCredential: true }
const model = { id: 'm', label: 'model', model: 'm', providerId: 'p', baseUrl: provider.baseUrl, enabled: true, hasCredential: true,
  contextWindow: null, maxTokens: null, version: 1 }
const snapshot = { providers: [provider], models: [model], selectedModels: { analysis: 'm' }, processing: defaultProcessing, debug: false }
const account = { state: 'connected', email: 'member@example.org', accountId: 'account' } as const
const storage = { path: '/data', defaultPath: '/app', restartRequired: true }
const quota = { state: 'ready', source: { email: 'member@example.org', workspaceId: 'workspace', authFile: '/auth/file' },
  windows: [{ seconds: 3600, remainingPercent: 67.5, resetsAt: null }], planType: null, updatedAt: 0 } as const

it('accepts a bounded reason for an unavailable quota', () => {
  const denied = { state: 'unavailable', reason: 'login-required', detail: 'Access denied' }
  expect(() => validateSettingsResult('getCodexQuota', denied)).not.toThrow()
  expect(() => validateSettingsResult('getCodexQuota', { ...denied, detail: 'x'.repeat(4097) })).toThrow()
})

it('accepts all public settings responses, including nullable capacities and void mutations', () => {
  const cases = { get: snapshot, getPrompts: defaultPrompts, savePrompt: defaultPrompts, getCodexQuota: quota,
    getAccountUsage: { requests: 2, inputTokens: null, outputTokens: 10, partial: true }, getAccountStatus: account,
    signInAccount: { state: 'pending', userCode: '123', verificationUrl: 'https://github.com/login/device' },
    cancelAccountSignIn: undefined, signOutAccount: undefined, setAccountEnabled: undefined,
    saveProvider: provider, removeProvider: undefined, saveModel: model, removeModel: undefined,
    syncModels: [{ id: 'service/model', maxInputTokens: 8192 }], testModel: undefined, stopModelTasks: undefined,
    saveProcessing: defaultProcessing, selectModel: undefined, setDebug: undefined,
    getDiagnostics: { version: '0.1.11', platform: 'win32', entries: [{ code: 'provider.code', action: '详情' }] },
    openErrorLogDirectory: { path: '/logs', missedRecords: 2 }, getStorage: storage, openStorageDirectory: undefined,
    chooseStorage: null, relocateStorage: storage, restart: undefined,
  } satisfies Record<keyof SettingsApi, unknown>
  for (const method of Object.keys(cases) as (keyof SettingsApi)[]) expect(() => validateSettingsResult(method, cases[method])).not.toThrow()
})

it.each([
  ['get', { ...snapshot, models: [{ ...model, encryptedKey: 'private' }] }],
  ['saveProvider', { ...provider, apiKey: 'private' }], ['saveProvider', { ...provider, endpointUrls: { secret: 'private' } }],
  ['getAccountStatus', { ...account, accessToken: 'private' }], ['getCodexQuota', { ...quota, source: { ...quota.source, refreshToken: 'private' } }],
  ['chooseStorage', { path: '/data', token: new Error('private') }], ['setDebug', new Error('private')],
  ['getDiagnostics', { version: '1', platform: 'test', entries: [{ code: 'error', action: 'failed', payload: 'private' }] }],
  ['getPrompts', { ...defaultPrompts, body: 'private' }], ['saveProcessing', { ...defaultProcessing, rules: Object.assign([], { payload: 'private' }) }],
  ['getAccountUsage', { requests: 1, inputTokens: -1, outputTokens: 1, partial: false }],
] as const)('rejects malformed or private %s responses without echoing their contents', (method, response) => {
  expect(() => validateSettingsResult(method, response)).toThrow(expect.objectContaining({ code: 'INVALID_RESPONSE' }))
})
