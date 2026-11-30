import { attachFailure, captureFailure } from '../../src/shared/log-emitter'
import { BoundaryError } from '../../src/shared/desktop-validation'
import { parsePrivateJson } from '../../src/shared/log-sanitization'
import { authResponseError } from './auth-diagnostics'
import type { CatalogModel, Provider } from '../../src/shared/settings-contract'
import { defaultModelProtocol, modelProtocolBaseUrl } from '../../src/shared/model-protocol'

const maximumCatalogBytes = 1024 * 1024
const invalidCatalog = (reason: string) => new BoundaryError('MODEL_SYNC_FAILED', reason)
function object(value: unknown): value is Record<string, unknown> { return !!value && typeof value === 'object' && !Array.isArray(value) }

export function catalogLimits(entry: Record<string, unknown>): Pick<CatalogModel, 'contextWindow' | 'maxTokens' | 'maxInputTokens'> {
  const model: Record<string, number> = {}
  for (const [field, aliases] of Object.entries({ contextWindow: ['context_length', 'contextWindow', 'context_window', 'max_context_window_tokens'], maxTokens: ['max_output_tokens', 'maxTokens', 'maxOutputTokens', 'outputTokenLimit', 'max_output_length'], maxInputTokens: ['max_input_tokens', 'maxInputTokens', 'inputTokenLimit', 'max_prompt_tokens'] })) {
    const value = aliases.map(alias => entry[alias]).find(value => Number.isSafeInteger(value) && (value as number) > 0 && (value as number) <= 2000000)
    if (value !== undefined) model[field] = Number(value)
  }
  return model
}

export async function fetchModelCatalog(provider: Provider, key: string | null, fetcher: typeof fetch, signal: AbortSignal): Promise<CatalogModel[]> {
  const protocol = provider.protocol ?? defaultModelProtocol
  const base = modelProtocolBaseUrl(provider.baseUrl, protocol)
  const endpoint = `${base}${protocol === 'anthropic-messages' ? '/v1' : ''}/models`
  const headers: Record<string, string> = { Accept: 'application/json' }
  if (protocol === 'anthropic-messages') { headers['anthropic-version'] = '2023-06-01'; if (key) headers['x-api-key'] = key }
  else if (protocol === 'google-generative-ai') { if (key) headers['x-goog-api-key'] = key }
  else if (key) headers.Authorization = `Bearer ${key}`
  const entries = new Map<string, CatalogModel>(), tokens = new Set<string>()
  let next: string | undefined, bytes = 0, count = 0
  do {
    const url = new URL(endpoint)
    if (next) url.searchParams.set(protocol === 'google-generative-ai' ? 'pageToken' : 'after_id', next)
    const response = await fetcher(url.toString(), { method: 'GET', redirect: 'error', signal, headers })
    if (!response.ok) throw await authResponseError(new BoundaryError('MODEL_SYNC_FAILED'), response, key ? [key] : [])
    const tooLarge = Number(response.headers.get('content-length') ?? 0) + bytes > maximumCatalogBytes
    if (response.redirected || tooLarge || !response.body) {
      await response.body?.cancel().catch(() => {})
      if (tooLarge) throw invalidCatalog('模型列表超过 1 MiB。')
      throw invalidCatalog(response.redirected ? '模型列表地址发生了重定向。' : '模型服务返回了空列表响应。')
    }
    const reader = response.body.getReader(), chunks: Uint8Array[] = []
    try {
      while (true) { const chunk = await reader.read(); if (chunk.done) break; bytes += chunk.value.byteLength; if (bytes > maximumCatalogBytes) throw invalidCatalog('模型列表超过 1 MiB。'); chunks.push(chunk.value) }
    } finally { await reader.cancel().catch(() => {}); reader.releaseLock() }
    let catalog: unknown
    try { catalog = parsePrivateJson(Buffer.concat(chunks).toString('utf8')) }
    catch (error) { throw attachFailure(invalidCatalog('模型服务返回的列表不是有效的 JSON。'), captureFailure(error)) }
    if (!object(catalog)) throw invalidCatalog('模型列表格式无效。')
    const values = catalog[protocol === 'google-generative-ai' ? 'models' : 'data']
    if (!Array.isArray(values)) throw invalidCatalog('模型列表格式无效。')
    if ((count += values.length) > 1000) throw invalidCatalog('模型列表超过 1000 项。')
    for (const entry of values) {
      if (!object(entry)) throw invalidCatalog('模型列表中有无效的模型条目。')
      if (protocol === 'google-generative-ai' && Array.isArray(entry.supportedGenerationMethods) && !entry.supportedGenerationMethods.includes('generateContent')) continue
      const id = protocol === 'google-generative-ai' && typeof entry.name === 'string' ? entry.name.replace(/^models\//, '') : entry.id
      if (typeof id !== 'string' || !id.trim() || id.length > 128) throw invalidCatalog('模型列表中有无效的模型条目。')
      const model: CatalogModel = { id: id.trim() }
      const label = protocol === 'google-generative-ai' ? entry.displayName : entry.display_name ?? entry.name ?? entry.label
      if (typeof label === 'string' && label.trim() && label.length <= 256) model.label = label.trim()
      if (typeof entry.group === 'string' && entry.group.length <= 256) model.group = entry.group
      Object.assign(model, catalogLimits(entry))
      entries.set(model.id, { ...model, ...entries.get(model.id) })
    }
    const cursor = protocol === 'google-generative-ai' ? catalog.nextPageToken : protocol === 'anthropic-messages' && catalog.has_more === true ? catalog.last_id : undefined
    next = undefined
    if (cursor !== undefined && cursor !== null && cursor !== '') {
      if (typeof cursor !== 'string' || cursor.length > 2048 || tokens.has(cursor) || tokens.size >= 20) throw invalidCatalog('模型列表的分页信息无效。')
      tokens.add(cursor); next = cursor
    } else if (protocol === 'anthropic-messages' && catalog.has_more === true) throw invalidCatalog('模型列表缺少下一页的位置。')
  } while (next)
  return [...entries.values()]
}
