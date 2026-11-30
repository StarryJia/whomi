import { captureFailure, attachFailure, type LogSink } from '../../src/shared/log-emitter'
import { BoundaryError } from '../../src/shared/desktop-validation'
import type { ThinkingLevel } from '../../src/shared/thinking'
import { validatePrompt } from '../../src/shared/system-prompts'
import type { AccountUsage, SettingsApi, CatalogModel, Provider, ProviderInput, SettingsSnapshot } from '../../src/shared/settings-contract'
import { failSettings, settingsId, validateProcessing, validateProvider, validateSettingsModel } from '../data/settings/validation'
import { defaultModelProtocol } from '../../src/shared/model-protocol'
import { getSubscriptionId, isSubscriptionId, type SubscriptionProviderId, type ChatgptStatus } from '../../src/shared/chatgpt-plan'
import { fetchModelCatalog } from './model-catalog'
import type { createCodexQuota } from './codex-quota'

export type SettingsServiceOptions = {
  log?: LogSink
  codexQuota?: ReturnType<typeof createCodexQuota>
  storage(method: string, args: unknown[]): Promise<unknown>
  secrets: { encrypt(value: string): string; decrypt(value: string): string }
  testModel(id: string): Promise<void>
  beforeModelChange(ids: string[]): Promise<void>
  accounts?: Partial<Record<SubscriptionProviderId, {
    getStatus(): Promise<ChatgptStatus>
    signIn(newAccount?: boolean): Promise<ChatgptStatus>
    cancel(): void
    signOut(): Promise<void>
    listModels(accountId: string): Promise<(CatalogModel & { name: string; thinkingLevels?: ThinkingLevel[] })[]>
  }>>
  fetch?: typeof globalThis.fetch
}
export type SettingsService = Pick<SettingsApi, 'getPrompts' | 'savePrompt' | 'getCodexQuota' | 'getAccountUsage' | 'getAccountStatus' | 'signInAccount' | 'cancelAccountSignIn' | 'signOutAccount' | 'setAccountEnabled' | 'get' | 'saveProvider' | 'removeProvider' | 'saveModel' | 'removeModel' | 'syncModels' | 'testModel' | 'saveProcessing' | 'selectModel' | 'setDebug'>

export function createSettingsService(options: SettingsServiceOptions): SettingsService {
  const storage = <T>(method: string, ...args: unknown[]) => options.storage(method, args) as Promise<T>
  const get = () => storage<SettingsSnapshot>('get')
  const affected = async (id: string) => (await get()).models.filter(model => model.providerId === id).map(model => model.id)
  const accountCatalog = new Map<string, Map<string, ThinkingLevel[]>>()
  const closingAccounts = new Set<SubscriptionProviderId>()
  let mutations: Promise<unknown> = Promise.resolve()
  function mutate<T>(operation: () => Promise<T>): Promise<T> { const result = mutations.then(operation); mutations = result.catch(() => {}); return result }
  function account(id: SubscriptionProviderId) {
    if (!isSubscriptionId(id)) failSettings('INVALID_PROVIDER')
    const service = options.accounts?.[id]
    if (!service) failSettings('ACCOUNT_UNAVAILABLE', '请重新打开此服务商的账户设置。')
    return service
  }
  async function reconcile(id: SubscriptionProviderId, enabled?: boolean) {
    const status = await account(id).getStatus()
    if (status.state !== 'pending') await storage('setAccountConnection', id, status.state === 'connected' ? status.accountId : null, enabled)
    return status
  }
  async function fillCatalogLimits(provider: Provider, catalog: CatalogModel[]) {
    await mutate(async () => {
      const settings = await get()
      const current = settings.providers.find(item => item.id === provider.id)
      if (!current || current.protocol !== provider.protocol || current.baseUrl !== provider.baseUrl || current.planAccount !== provider.planAccount) return
      for (const existing of settings.models.filter(model => model.providerId === provider.id)) {
        const entry = catalog.find(item => item.id === existing.model)
        if (!entry) continue
        const levels = accountCatalog.get(provider.id)?.get(existing.model) ?? existing.thinkingLevels
        const context = existing.contextWindow ?? entry.contextWindow ?? null
        const output = existing.maxTokens ?? entry.maxTokens ?? null
        const input = existing.maxInputTokens ?? entry.maxInputTokens
        // 用户手填的上限可能与服务返回的另一项上限冲突。
        const contextWindow = context != null && ((existing.maxTokens ?? 0) >= context || (existing.maxInputTokens ?? 0) > context) ? existing.contextWindow : context
        const maxTokens = contextWindow != null && output != null && output >= contextWindow ? existing.maxTokens : output
        const maxInputTokens = contextWindow != null && input != null && input > contextWindow ? existing.maxInputTokens : input
        if (contextWindow == existing.contextWindow && maxTokens == existing.maxTokens && maxInputTokens == existing.maxInputTokens &&
            JSON.stringify(levels) === JSON.stringify(existing.thinkingLevels)) continue
        try {
          await storage('saveModel', { id: existing.id, providerId: provider.id, model: existing.model, label: existing.label, group: existing.group,
            enabled: existing.enabled, contextWindow, maxTokens, maxInputTokens, thinkingLevels: levels }, 'catalog')
        } catch (error) { if ((error as { code?: string }).code !== 'MODEL_BUSY') throw error }
      }
    })
    return catalog
  }
  return {
    getPrompts: () => storage('getPrompts'),
    async savePrompt(id, text) { validatePrompt(id, text); return mutate(() => storage('savePrompt', id, text)) },
    get,
    async getCodexQuota(expected, action) {
      settingsId(expected)
      if (!['read', 'connect', 'disconnect'].includes(action)) failSettings('INVALID_ARGUMENT')
      const service = account('openai-codex'), status = await service.getStatus()
      if (closingAccounts.has('openai-codex')) failSettings('ACCOUNT_BUSY', '账户正在退出，请稍后重试。')
      if (status.state !== 'connected' || status.accountId !== expected) failSettings('ACCOUNT_CHANGED', '账户已变化，请重新打开此账户。')
      if (!options.codexQuota) failSettings('ACCOUNT_UNAVAILABLE', '请重新打开账户设置。')
      const result = await options.codexQuota.read(expected, action)
      const current = await service.getStatus()
      if (closingAccounts.has('openai-codex') || current.state !== 'connected' || current.accountId !== expected) return { state: 'disconnected' }
      return result
    },
    getAccountStatus: id => mutate(() => reconcile(id)),
    getAccountUsage: id => mutate(async () => {
      const service = account(id)
      const status = await service.getStatus()
      if (status.state !== 'connected' || !status.accountId) failSettings('ACCOUNT_LOGIN', '请先登录此账户。')
      const usage = await storage<AccountUsage>('accountUsage', id, status.accountId)
      const current = await service.getStatus()
      if (current.state !== 'connected' || current.accountId !== status.accountId) failSettings('ACCOUNT_CHANGED', '账户已变化，请重新读取用量。')
      return usage
    }),
    async signInAccount(id, newAccount) {
      if (typeof newAccount !== 'boolean') failSettings('INVALID_ARGUMENT')
      const status = await account(id).signIn(newAccount)
      if (status.state !== 'connected') return status
      return mutate(() => reconcile(id, true))
    },
    async cancelAccountSignIn(id) { account(id).cancel() },
    setAccountEnabled(id, enabled) {
      if (typeof enabled !== 'boolean') failSettings('INVALID_ARGUMENT')
      return mutate(async () => {
        const status = await account(id).getStatus()
        if (status.state !== 'connected' || !status.accountId) failSettings('CHATGPT_LOGIN', '请登录此服务商的账户。')
        await options.beforeModelChange(await affected('cherry:' + id))
        await storage('setAccountConnection', id, status.accountId, enabled)
      })
    },
    signOutAccount(id) {
      return mutate(async () => {
        const service = account(id)
        closingAccounts.add(id)
        try {
          await options.beforeModelChange(await affected('cherry:' + id))
          const status = await service.getStatus()
          if (id === 'openai-codex' && status.accountId) await options.codexQuota?.read(status.accountId, 'disconnect')
          await storage('setAccountConnection', id, null)
          await service.signOut()
        } finally { closingAccounts.delete(id) }
      })
    },
    async saveProvider(input: ProviderInput) {
      validateProvider(input)
      const { apiKey, ...provider } = input
      const encryptedKey = apiKey === undefined ? undefined : apiKey ? options.secrets.encrypt(apiKey) : null
      return mutate(async () => {
        if (provider.id) {
          const previous = (await get()).providers.find(item => item.id === provider.id)
          if (!previous || previous.baseUrl !== provider.baseUrl.trim().replace(/\/+$/, '') || (provider.protocol !== undefined && (previous.protocol ?? defaultModelProtocol) !== provider.protocol) || previous.enabled !== provider.enabled || apiKey !== undefined) await options.beforeModelChange(await affected(provider.id))
        }
        return storage<Provider>('saveProvider', provider, encryptedKey)
      })
    },
    async removeProvider(id) { settingsId(id); await mutate(async () => { await options.beforeModelChange(await affected(id)); await storage('removeProvider', id) }) },
    async saveModel(input) { validateSettingsModel(input); return mutate(async () => { if (input.id) await options.beforeModelChange([input.id]); const previous = input.id ? (await get()).models.find(model => model.id === input.id) : undefined; const levels = accountCatalog.get(input.providerId)?.get(input.model) ?? (previous?.model === input.model ? previous.thinkingLevels : undefined); const { thinkingLevels: _ignored, ...safeInput } = input; return storage('saveModel', { ...safeInput, ...(levels ? { thinkingLevels: levels } : {}) }) }) },
    async removeModel(id) { settingsId(id); await mutate(async () => { await options.beforeModelChange([id]); await storage('removeModel', id) }) },
    async syncModels(providerId) {
      settingsId(providerId)
      const { provider, encryptedKey } = await storage<{ provider: Provider; encryptedKey: string | null }>('providerSecret', providerId)
      validateProvider({ name: provider.name, baseUrl: provider.baseUrl, protocol: provider.protocol, enabled: provider.enabled })
      const serviceId = getSubscriptionId(providerId)
      if (serviceId) {
        if (!provider.planAccount || !provider.enabled) failSettings('CHATGPT_LOGIN', '请登录并启用此服务商。')
        const items = await account(serviceId).listModels(provider.planAccount)
        if (serviceId === 'openai-codex') {
          accountCatalog.set(providerId, new Map(items.flatMap(item => item.thinkingLevels ? [[item.id, item.thinkingLevels] as const] : [])))
        }
        return fillCatalogLimits(provider, items.map(({ id, name, contextWindow, maxTokens, maxInputTokens }) => ({
          id, label: name, ...(contextWindow == null ? {} : { contextWindow }), ...(maxTokens == null ? {} : { maxTokens }), ...(maxInputTokens == null ? {} : { maxInputTokens }),
        })))
      }
      const key = encryptedKey === null ? null : options.secrets.decrypt(encryptedKey)
      const controller = new AbortController(), timeout = setTimeout(() => controller.abort(), 10000)
      try {
        return await fillCatalogLimits(provider, await fetchModelCatalog(provider, key, options.fetch ?? globalThis.fetch, controller.signal))
      } catch (error) {
        const evidence = captureFailure(error, { secrets: key ? [key] : [], decisionCode: 'MODEL_SYNC_FAILED' })
        options.log?.({ sub: 'model', event: 'model.catalog_failed', lvl: 'ERROR', ...evidence })
        const failure = error instanceof BoundaryError ? error : new BoundaryError('MODEL_SYNC_FAILED',
          controller.signal.aborted ? '获取模型列表超时，请重试。' : undefined)
        throw attachFailure(failure, evidence)
      }
      finally { clearTimeout(timeout) }
    },
    async testModel(id) { settingsId(id); if (!(await get()).models.some(model => model.id === id)) failSettings('INVALID_MODEL', '请保存模型后再测试连接。'); await options.testModel(id) },
    async saveProcessing(input) { validateProcessing(input); return mutate(() => storage('saveProcessing', input)) },
    async selectModel(feature, id) { if (!['analysis', 'conversation'].includes(feature)) failSettings('INVALID_ARGUMENT'); if (id !== null) settingsId(id); await mutate(() => storage('selectModel', feature, id)) },
    async setDebug(enabled) { if (typeof enabled !== 'boolean') failSettings('INVALID_ARGUMENT'); await mutate(() => storage('setDebug', enabled)) },
  }
}
