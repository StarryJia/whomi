import { parsePrivateJson } from '../../../src/shared/log-sanitization'
import { randomUUID } from 'node:crypto'
import { defaultPrompts, validatePrompt, type PromptId, type PromptValues } from '../../../src/shared/system-prompts'
import { readPromptValues, type StoredPromptOverrides } from '../ai/system-prompts'
import type { Store } from '../db/open'
import type { WriterQueue } from '../import/runner'
import { saveAiModelVersion } from '../ai/repository'
import type { AiModel } from '../../../src/shared/ai-contract'
import { defaultProcessing, presetAccountId, type AccountUsage, type ModelFeature, type ProcessingSettings, type Provider, type ProviderInput, type SettingsModel, type SettingsModelWrite, type SettingsSnapshot } from '../../../src/shared/settings-contract'
import { failSettings, settingsId, validateProcessing, validateProvider, validateSettingsModel } from './validation'
import { getSubscriptionId, isSubscriptionId, subscriptionProviders, type SubscriptionProviderId } from '../../../src/shared/chatgpt-plan'
import { localId } from '../../../src/shared/desktop-validation'
import { defaultModelProtocol } from '../../../src/shared/model-protocol'

type ProviderRow = { data: string; encrypted_key: string | null }
type ModelRow = { model_id: string; provider_id: string; enabled: bigint; data: string }
type StoredProvider = Omit<Provider, 'hasCredential'>
const schema = `
CREATE TABLE IF NOT EXISTS settings_providers(id TEXT PRIMARY KEY,data TEXT NOT NULL CHECK(json_valid(data)),encrypted_key TEXT) STRICT;
CREATE TABLE IF NOT EXISTS settings_models(model_id TEXT PRIMARY KEY REFERENCES ai_models(id),provider_id TEXT NOT NULL REFERENCES settings_providers(id),enabled INTEGER NOT NULL CHECK(enabled IN (0,1))) STRICT;
CREATE TABLE IF NOT EXISTS app_settings(key TEXT PRIMARY KEY,data TEXT NOT NULL CHECK(json_valid(data))) STRICT;
CREATE TABLE IF NOT EXISTS settings_analysis_processing(task_id INTEGER PRIMARY KEY REFERENCES ai_analysis_tasks(id) ON DELETE CASCADE,signature TEXT NOT NULL) STRICT;
CREATE INDEX IF NOT EXISTS settings_models_provider ON settings_models(provider_id);
`
export function createSettingsRepository(store: Store, write: WriterQueue) {
  const db = store.writer, reader = store.reader
  function setting<T>(key: string, fallback: T): T { const row = reader.prepare('SELECT data FROM app_settings WHERE key=?').get(key) as { data: string } | undefined; return row ? parsePrivateJson(row.data) as T : structuredClone(fallback) }
  function saveSetting(key: string, value: unknown) { db.prepare('INSERT INTO app_settings(key,data) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET data=excluded.data').run(key, JSON.stringify(value)) }
  function providerSecret(id: string): { provider: Provider; encryptedKey: string | null } {
    settingsId(id)
    const row = reader.prepare('SELECT data,encrypted_key FROM settings_providers WHERE id=?').get(id) as ProviderRow | undefined
    if (!row) failSettings('INVALID_PROVIDER', '请重新选择服务商。')
    return { provider: { protocol: defaultModelProtocol, ...parsePrivateJson(row.data) as StoredProvider, hasCredential: row.encrypted_key !== null }, encryptedKey: row.encrypted_key }
  }
  function modelRows(providerId?: string): ModelRow[] { return reader.prepare(`SELECT s.model_id,s.provider_id,s.enabled,m.data FROM settings_models s JOIN ai_models m ON m.id=s.model_id${providerId === undefined ? '' : ' WHERE s.provider_id=?'} ORDER BY s.model_id`).all(...(providerId === undefined ? [] : [providerId])) as ModelRow[] }
  function models(providerId?: string): SettingsModel[] { const metadata = setting<Record<string, Pick<SettingsModel, 'group' | 'maxInputTokens'>>>('modelMetadata', {}); return modelRows(providerId).map(row => ({ protocol: defaultModelProtocol, ...parsePrivateJson(row.data) as AiModel, ...metadata[row.model_id], providerId: row.provider_id, enabled: row.enabled === 1n })) }
  function model(id: string): SettingsModel { settingsId(id); const value = models().find(item => item.id === id); if (!value) failSettings('INVALID_MODEL', '请重新选择模型。'); return value }
  function idle(ids: string[]) {
    const query = db.prepare("SELECT 1 FROM ai_analysis_tasks WHERE model_id=? AND state IN ('queued','running') UNION ALL SELECT 1 FROM ai_turns WHERE model_id=? AND state IN ('queued','running') LIMIT 1")
    if (ids.some(id => query.get(id, id))) failSettings('MODEL_BUSY', '请停止使用该模型的任务后重试。')
  }
  function secret(value: unknown) { if (value !== undefined && value !== null && (typeof value !== 'string' || !value.length || value.length > 65536)) failSettings('INVALID_PROVIDER') }
  return {
    async initialize(): Promise<void> {
      await write(() => db.transaction(() => {
        db.exec(schema)
        // 只有已迁移的资料库中，失去服务商关联才表示模型已被删除。
        const migrated = db.prepare("SELECT 1 FROM app_settings WHERE key='legacyModelsMigrated'").get()
        if (migrated) db.exec(`UPDATE ai_models AS m SET encrypted_key=NULL, data=json_set(data,'$.hasCredential',json('false'))
          WHERE encrypted_key IS NOT NULL AND NOT EXISTS (SELECT 1 FROM settings_models WHERE model_id=m.id)`)
        // 目录更新后，旧任务仍可用同一密钥接续。只撤销已清除或替换的凭据。
        db.exec(`UPDATE ai_model_versions AS v SET encrypted_key=NULL, data=json_set(data,'$.hasCredential',json('false'))
          WHERE encrypted_key IS NOT NULL AND encrypted_key IS NOT (SELECT encrypted_key FROM ai_models WHERE id=v.model_id)`)
        if (migrated) return
        const groups = new Map<string, string>()
        for (const row of db.prepare('SELECT data,encrypted_key FROM ai_models ORDER BY id').all() as ProviderRow[]) {
          const value = parsePrivateJson(row.data) as AiModel, group = JSON.stringify([value.baseUrl, value.protocol ?? defaultModelProtocol, row.encrypted_key])
          let providerId = groups.get(group)
          if (!providerId) {
            providerId = randomUUID(); groups.set(group, providerId)
            const provider: StoredProvider = { id: providerId, name: `已导入 · ${new URL(value.baseUrl).host}`, baseUrl: value.baseUrl, protocol: value.protocol ?? defaultModelProtocol, enabled: true }
            db.prepare('INSERT INTO settings_providers(id,data,encrypted_key) VALUES(?,?,?)').run(providerId, JSON.stringify(provider), row.encrypted_key)
          }
          db.prepare('INSERT INTO settings_models(model_id,provider_id,enabled) VALUES(?,?,?)').run(value.id, providerId, value.enabled ? 1 : 0)
        }
        saveSetting('legacyModelsMigrated', true)
      })())
    },
    get(): SettingsSnapshot {
      const rows = reader.prepare('SELECT data,encrypted_key FROM settings_providers ORDER BY id').all() as ProviderRow[]
      return { providers: rows.map(row => ({ protocol: defaultModelProtocol, ...parsePrivateJson(row.data) as StoredProvider, hasCredential: row.encrypted_key !== null })), models: models(), processing: setting('processing', defaultProcessing), selectedModels: setting('selectedModels', {}), debug: setting('debug', false) }
    },
    accountUsage(service: SubscriptionProviderId, accountId: string): AccountUsage {
      if (!isSubscriptionId(service) || typeof accountId !== 'string' || !accountId.trim() || accountId.length > 512) failSettings('INVALID_PROVIDER')
      // 请求所属账户随模型版本固定，重新授权后当前服务商记录可能已指向另一人。
      const row = reader.prepare(`WITH owners(kind, id, model_id, model_version) AS (
        SELECT 'turn', id, model_id, model_version FROM ai_turns
        UNION ALL SELECT 'analysis', id, model_id, model_version FROM ai_analysis_tasks
      ), counters AS (
        SELECT json_extract(u.data,'$.totalInputTokens') input, json_extract(u.data,'$.outputTokens') output,
               json_extract(u.data,'$.incomplete') incomplete
        FROM ai_request_usage u JOIN owners o ON o.kind=u.owner_kind AND o.id=u.owner_id
        JOIN ai_model_versions v ON v.model_id=coalesce(u.model_id,o.model_id) AND v.version=coalesce(u.model_version,o.model_version)
        WHERE json_extract(v.data,'$.planProvider')=? AND json_extract(v.data,'$.planAccount')=?
          AND u.request_id!='snapshot' AND u.request_id NOT LIKE 'snapshot:%'
      ) SELECT count(*) requests, sum(input) input, sum(output) output,
               count(*) FILTER (WHERE input IS NULL OR output IS NULL OR incomplete=1) partial FROM counters`)
        .get(service, accountId) as {requests:bigint; input:bigint|null; output:bigint|null; partial:bigint}
      return { requests:Number(row.requests), inputTokens:row.input === null ? null : Number(row.input),
        outputTokens:row.output === null ? null : Number(row.output), partial: row.partial > 0n }
    },
    providerSecret,
    async setAccountConnection(service: SubscriptionProviderId, accountId: string | null, enabled?: boolean): Promise<void> {
      if (!isSubscriptionId(service) || (enabled !== undefined && typeof enabled !== 'boolean')) failSettings('INVALID_PROVIDER')
      const providerId = presetAccountId(service)
      const config = subscriptionProviders[service]
      if (accountId !== null && (typeof accountId !== 'string' || !accountId.trim() || accountId.length > 512)) failSettings('INVALID_PROVIDER')
      await write(() => db.transaction(() => {
        const row = db.prepare('SELECT data FROM settings_providers WHERE id=?').get(providerId) as { data: string } | undefined
        if (!row && !accountId) return
        const previous = row ? parsePrivateJson(row.data) as StoredProvider : undefined
        const active = !!accountId && (enabled ?? (previous?.planAccount === accountId ? previous.enabled : true))
        if (previous && previous.planAccount === (accountId ?? undefined) && previous.enabled === active) return
        const linked = models(providerId)
        idle(linked.map(item => item.id))
        const provider: StoredProvider = { ...config, id: providerId, enabled: active, ...(accountId ? { planAccount: accountId } : {}) }
        db.prepare('INSERT INTO settings_providers(id,data,encrypted_key) VALUES(?,?,NULL) ON CONFLICT(id) DO UPDATE SET data=excluded.data,encrypted_key=NULL')
          .run(providerId, JSON.stringify(provider))
        for (const item of linked) saveAiModelVersion(db, { ...item, enabled: active && item.enabled,
          planAccount: accountId ?? item.planAccount, baseUrl: config.baseUrl, protocol: config.protocol, planProvider: service }, null, 'account')
      })())
    },
    async claimProcessing(taskId: string, signature: string): Promise<void> {
      if (!localId(taskId)) failSettings('INVALID_TASK')
      settingsId(signature)
      await write(() => db.transaction(() => {
        if (!db.prepare('SELECT 1 FROM ai_analysis_tasks WHERE id=?').get(BigInt(taskId))) failSettings('INVALID_TASK')
        const previous = db.prepare('SELECT signature FROM settings_analysis_processing WHERE task_id=?').get(BigInt(taskId)) as { signature: string } | undefined
        if (previous && previous.signature !== signature) failSettings('PROCESSING_CHANGED', '消息处理设置已更新，请重新发起分析。')
        if (!previous && db.prepare('SELECT 1 FROM ai_analysis_coverage WHERE task_id=? LIMIT 1').get(BigInt(taskId))) failSettings('PROCESSING_CHANGED', '请重新发起分析以应用当前消息处理设置。')
        if (!previous) db.prepare('INSERT INTO settings_analysis_processing(task_id,signature) VALUES(?,?)').run(BigInt(taskId), signature)
      })())
    },
    async saveProvider(input: ProviderInput, encryptedKey?: string | null): Promise<Provider> {
      if (getSubscriptionId(input.id ?? '') || isSubscriptionId(input.presetId)) failSettings('INVALID_PROVIDER', '请在账户登录面板中管理此连接。')
      const protocol = validateProvider(input)
      secret(encryptedKey)
      if (Object.hasOwn(input, 'apiKey')) failSettings('INVALID_PROVIDER')
      return write(() => db.transaction(() => {
        const previous = input.id ? providerSecret(input.id) : null
        const providerId = input.id ?? (input.presetId ? presetAccountId(input.presetId) : randomUUID())
        const key = encryptedKey === undefined ? previous?.encryptedKey ?? null : encryptedKey
        const provider: StoredProvider = { id: providerId, name: input.name.trim(), baseUrl: input.baseUrl.trim().replace(/\/+$/, ''), protocol: protocol ?? previous?.provider.protocol ?? defaultModelProtocol, enabled: input.enabled, ...(input.image === undefined ? {} : { image: input.image }), ...(input.notes === undefined ? {} : { notes: input.notes }) }
        const urls = input.endpointUrls ?? previous?.provider.endpointUrls
        if (urls) {
          provider.endpointUrls = {
            ...Object.fromEntries(Object.entries(urls).map(([type, url]) => [type, url.trim().replace(/\/+$/, '')])),
            [provider.protocol ?? defaultModelProtocol]: provider.baseUrl,
          }
        }
        if (input.avatarId) provider.avatarId = input.avatarId
        const linked = models(providerId), changesModels = previous && (previous.provider.baseUrl !== provider.baseUrl || previous.provider.protocol !== provider.protocol || previous.provider.enabled !== provider.enabled || previous.encryptedKey !== key)
        if (changesModels) idle(linked.map(value => value.id))
        // 另一窗口先完成预设配置时，迟到的首次保存不能覆盖其地址或密钥。
        const saved = db.prepare(`INSERT INTO settings_providers(id,data,encrypted_key) VALUES(?,?,?)
          ON CONFLICT(id) DO UPDATE SET data=excluded.data,encrypted_key=excluded.encrypted_key WHERE ?`).run(providerId, JSON.stringify(provider), key, previous ? 1 : 0)
        if (!saved.changes) failSettings('DUPLICATE_PROVIDER', '该服务商已配置，请重新打开设置后编辑。')
        if (changesModels) for (const value of linked) saveAiModelVersion(db, { ...value, baseUrl: provider.baseUrl, protocol: provider.protocol, enabled: provider.enabled && value.enabled }, key)
        return { ...provider, hasCredential: key !== null }
      })())
    },
    async removeProvider(id: string): Promise<void> {
      if (getSubscriptionId(id)) failSettings('INVALID_PROVIDER', '请退出该服务商的账户。')
      settingsId(id)
      await write(() => db.transaction(() => {
        providerSecret(id); const linked = models(id); idle(linked.map(value => value.id))
        for (const value of linked) saveAiModelVersion(db, { ...value, enabled: false }, null)
        db.prepare('DELETE FROM settings_models WHERE provider_id=?').run(id)
        db.prepare('DELETE FROM settings_providers WHERE id=?').run(id)
      })())
    },
    async saveModel(update: SettingsModelWrite, source?: 'catalog'): Promise<SettingsModel> {
      validateSettingsModel(update)
      return write(() => db.transaction(() => {
        const { provider, encryptedKey } = providerSecret(update.providerId), previous = update.id ? model(update.id) : null
        if (previous && previous.providerId !== provider.id) failSettings('INVALID_MODEL')
        const sameModel = previous?.model === update.model.trim() ? previous : null
        const input = { ...update,
          contextWindow: update.contextWindow === undefined ? sameModel?.contextWindow ?? null : update.contextWindow,
          maxTokens: update.maxTokens === undefined ? sameModel?.maxTokens ?? null : update.maxTokens,
          maxInputTokens: update.maxInputTokens === undefined ? sameModel?.maxInputTokens : update.maxInputTokens,
        }
        validateSettingsModel(input)
        if (models(provider.id).some(value => value.id !== input.id && value.model === input.model.trim())) failSettings('DUPLICATE_MODEL', '该模型已添加，请修改已有模型。')
        if (previous) idle([previous.id])
        if (getSubscriptionId(provider.id) && !provider.planAccount) failSettings('ACCOUNT_LOGIN', '请先登录服务商账户。')
        const saved = saveAiModelVersion(db, { ...(provider.planAccount ? { planAccount: provider.planAccount, planProvider: getSubscriptionId(provider.id) } : {}), ...(input.thinkingLevels ? { thinkingLevels: input.thinkingLevels } : {}), id: input.id ?? randomUUID(), label: input.label.trim(), model: input.model.trim(), baseUrl: provider.baseUrl, protocol: provider.protocol, contextWindow: input.contextWindow ?? null, maxTokens: input.maxTokens ?? null, ...(input.maxInputTokens === undefined ? {} : { maxInputTokens: input.maxInputTokens }), enabled: provider.enabled && input.enabled }, encryptedKey, source)
        db.prepare('INSERT INTO settings_models(model_id,provider_id,enabled) VALUES(?,?,?) ON CONFLICT(model_id) DO UPDATE SET enabled=excluded.enabled').run(saved.id, provider.id, input.enabled ? 1 : 0)
        const metadata = setting<Record<string, Pick<SettingsModel, 'group' | 'maxInputTokens'>>>('modelMetadata', {})
        metadata[saved.id] = { ...(input.group === undefined ? {} : { group: input.group }), ...(input.maxInputTokens === undefined ? {} : { maxInputTokens: input.maxInputTokens }) }
        saveSetting('modelMetadata', metadata)
        return { ...saved, ...metadata[saved.id], providerId: provider.id, enabled: input.enabled }
      })())
    },
    async removeModel(id: string): Promise<void> {
      settingsId(id)
      await write(() => db.transaction(() => { const value = model(id); idle([id]); saveAiModelVersion(db, { ...value, enabled: false }, null); db.prepare('DELETE FROM settings_models WHERE model_id=?').run(id) })())
    },
    getPrompts(): PromptValues { return readPromptValues(reader) },
    async savePrompt(id: PromptId, text: string): Promise<PromptValues> {
      validatePrompt(id, text)
      return write(() => {
        const overrides = setting<StoredPromptOverrides>('systemPrompts', {})
        if (text === defaultPrompts[id]) delete overrides[id]
        else overrides[id] = text
        saveSetting('systemPrompts', overrides)
        return readPromptValues(db)
      })
    },
    async saveProcessing(input: ProcessingSettings): Promise<ProcessingSettings> { validateProcessing(input); return write(() => { saveSetting('processing', input); return structuredClone(input) }) },
    async selectModel(feature: ModelFeature, id: string | null): Promise<void> {
      if (!['analysis', 'conversation'].includes(feature)) failSettings('INVALID_ARGUMENT')
      if (id !== null) settingsId(id)
      await write(() => {
        if (id !== null) { const value = model(id); if (!value.enabled || !providerSecret(value.providerId).provider.enabled) failSettings('INVALID_MODEL', '请选择已启用的模型。') }
        const selected = setting<SettingsSnapshot['selectedModels']>('selectedModels', {}); if (id === null) delete selected[feature]; else selected[feature] = id
        saveSetting('selectedModels', selected)
      })
    },
    async setDebug(enabled: boolean): Promise<void> { if (typeof enabled !== 'boolean') failSettings('INVALID_ARGUMENT'); await write(() => saveSetting('debug', enabled)) },
  }
}
export type SettingsRepository = ReturnType<typeof createSettingsRepository>
