import { access, readFile, readdir, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import Database from 'better-sqlite3'
import { createServer } from 'vite'

const project = dirname(dirname(fileURLToPath(import.meta.url)))

async function installedDatabase(profile) {
  let pointer
  try { pointer = JSON.parse(await readFile(join(profile, 'storage-location.json'), 'utf8')) }
  catch (error) { if (error.code !== 'ENOENT') throw error }
  if (pointer && (pointer.version !== 1 || typeof pointer.path !== 'string' || !isAbsolute(pointer.path))) throw new Error('请检查 Whomi 设置中的资料库位置。')
  return join(pointer?.path ?? profile, 'whomi.db')
}

function selectModel(database) {
  const selected = database.prepare("SELECT json_extract(data,'$.analysis') id FROM app_settings WHERE key='selectedModels'").get()
  const explicitId = selected?.id
  const modelRows = `SELECT a.data model, json_extract(p.data,'$.name') providerName,
      json_extract(p.data,'$.baseUrl') baseUrl, json_extract(p.data,'$.protocol') protocol, a.encrypted_key encryptedKey
      FROM ai_models a JOIN settings_models m ON m.model_id=a.id JOIN settings_providers p ON p.id=m.provider_id
      WHERE m.enabled=1 AND json_extract(p.data,'$.enabled')=1 AND json_extract(p.data,'$.planAccount') IS NULL
        AND p.encrypted_key=a.encrypted_key`
  const validRow = row => {
    const model = row && JSON.parse(row.model)
    if (!model?.enabled || model.planAccount || !row.encryptedKey || model.baseUrl !== row.baseUrl ||
        (model.protocol ?? 'openai-completions') !== (row.protocol ?? 'openai-completions')) return null
    return { model, providerName: row.providerName, encryptedKey: row.encryptedKey }
  }
  if (explicitId != null && explicitId !== '') {
    const unavailable = new Error('请在 Whomi 设置中选择已启用且配有密钥的默认分析模型。')
    try {
      const row = validRow(database.prepare(modelRows + ' AND a.id=?').get(explicitId))
      if (row) return { ...row, explicit: true }
    } catch (error) {
      unavailable.cause = error
    }
    throw Object.assign(unavailable, { code: 'EXPLICIT_ANALYSIS_MODEL_UNAVAILABLE' })
  }
  const candidates = database.prepare(modelRows).all().map(validRow).filter(Boolean)
  return candidates.length === 1 ? { ...candidates[0], explicit: false } : null
}

async function wrappedProfileKey(profile) {
  try {
    const state = JSON.parse(await readFile(join(profile, 'Local State'), 'utf8'))
    const key = state.os_crypt?.encrypted_key
    if (typeof key === 'string' && /^[A-Za-z0-9+/]+={0,2}$/.test(key)) return key
  } catch { /* 使用同一条操作提示处理缺失或损坏的封装密钥。 */ }
  throw Object.assign(new Error('请在保存该模型密钥的 Windows 用户账户下运行，并检查资料目录中的 Local State。'),
    { code: 'PROFILE_ENCRYPTION_UNAVAILABLE' })
}

export async function readInstalledAnalysisModel(profiles) {
  let profileError
  for (const profile of profiles) {
    let selected
    try {
      const path = await installedDatabase(profile)
      await access(path)
      const database = new Database(path, { readonly: true, fileMustExist: true })
      try { selected = database.transaction(() => selectModel(database))() }
      finally { database.close() }
    } catch (error) {
      if (error.code === 'EXPLICIT_ANALYSIS_MODEL_UNAVAILABLE') throw error
      if (error.code === 'ENOENT' || (error.code === 'SQLITE_ERROR' && /no such table/.test(error.message))) continue
      profileError ??= Object.assign(new Error('请检查 Whomi 资料目录和 storage-location.json，并确认资料库可读取。'), { code: 'PROFILE_READ_FAILED' })
      continue
    }
    if (selected) {
      const { explicit, ...configuration } = selected
      try { return { ...configuration, wrappedKey: await wrappedProfileKey(profile) } }
      catch (error) {
        if (explicit) throw error
        profileError ??= error
      }
    }
  }
  throw profileError ?? Object.assign(new Error('请在 Whomi 设置中启用带密钥的服务商和模型，并选为默认分析模型。'), { code: 'NO_DEFAULT_ANALYSIS_MODEL' })
}

/** Prepare a new isolated desktop profile using only the installed analysis model. */
export async function prepareRealInsightProfile(profileDirectory, profiles = [join(process.env.APPDATA ?? '', 'whomi')]) {
  if (process.platform !== 'win32' || !process.env.APPDATA) throw new Error('请使用安装了 Whomi 的 Windows 用户账户。')
  const modules = await createServer({ root: project, configFile: false, logLevel: 'silent', appType: 'custom',
    server: { middlewareMode: true, watch: null, hmr: false }, optimizeDeps: { noDiscovery: true } })
  try {
    const { validateRuntimeTestDirectory } = await modules.ssrLoadModule('/electron/runtime-test-directory.ts')
    const scratch = validateRuntimeTestDirectory(profileDirectory)
    if ((await readdir(scratch)).some(name => name !== 'probe.cjs')) throw new Error('请为本次试验建立空的桌面测试目录。')
    const { model, providerName, encryptedKey, wrappedKey } = await readInstalledAnalysisModel(profiles)
    const [{ openStore }, { createSettingsRepository }] = await Promise.all([
      modules.ssrLoadModule('/electron/data/db/open.ts'), modules.ssrLoadModule('/electron/data/settings/repository.ts'),
    ])
    const store = openStore(join(scratch, 'whomi.db'))
    try {
      const settings = createSettingsRepository(store, async operation => operation())
      await settings.initialize()
      const provider = await settings.saveProvider({ name: providerName, baseUrl: model.baseUrl, protocol: model.protocol, enabled: true }, encryptedKey)
      const selected = await settings.saveModel({ providerId: provider.id, model: model.model, label: model.label,
        contextWindow: model.contextWindow ?? null, maxTokens: model.maxTokens ?? null,
        maxInputTokens: model.maxInputTokens, thinkingLevels: model.thinkingLevels, enabled: true })
      await settings.selectModel('analysis', selected.id)
      await writeFile(join(scratch, 'Local State'), JSON.stringify({ os_crypt: { encrypted_key: wrappedKey } }), { flag: 'wx' })
      return { modelId: selected.id, modelLabel: selected.label, modelName: selected.model }
    } finally { store.close() }
  } finally { await modules.close() }
}
