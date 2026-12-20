import { createPreviewClient } from '../../data/preview-client'
import type { DesktopApi, ListArrangement } from '../../shared/desktop-api'
import type { AiApi, AiEvent, AiThread, AiTurn, AnalysisPreparation, AnalysisTask } from '../../shared/ai-contract'
import { defaultProcessing, type SettingsApi, type SettingsSnapshot } from '../../shared/settings-contract'
import { opening, records, reports, sampleRange, tasks } from './fixtures'

let sequence = 400
let fault = false
export function failNext(enabled: boolean) { fault = enabled }
const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
const offline = async (): Promise<never> => { throw new Error('仅供离线体验，此操作未连接系统服务。') }

export async function simulate() {
  const fail = fault
  if (fail) {
    fault = false
    parent.postMessage({ fault: false }, '*')
  }
  await delay(260)
  if (fail) throw new Error('模拟连接失败，请重试。')
}

export async function feedback() {
  await simulate()
  return { persistence: 'preview', analysis: 'not-requested' } as const
}

const providers: SettingsSnapshot['providers'] = [
  { id: 'studio', name: '云汀工作室', avatarId: 'openai', baseUrl: 'https://studio.example.invalid/v1', protocol: 'openai-completions', enabled: true, hasCredential: true },
  { id: 'shore', name: '南岸笔记', avatarId: 'anthropic', baseUrl: 'https://shore.example.invalid', protocol: 'anthropic-messages', enabled: true, hasCredential: true },
  { id: 'local', name: '本地试验室', avatarId: 'ollama', baseUrl: 'https://local.example.invalid/v1', protocol: 'openai-completions', enabled: false, hasCredential: false },
]
const snapshot: SettingsSnapshot = {
  providers, processing: defaultProcessing, debug: false, selectedModels: { conversation: 'm1', analysis: 'm2' },
  models: [['cove-3', 'Cove 3', 0], ['cove-3-mini', 'Cove 3 Mini', 0], ['tide-2', 'Tide 2', 0], ['reed-pro', 'Reed Pro', 1]].map(([model, label, i], index) => ({
    id: 'm' + (index + 1), label: String(label), model: String(model), group: String(label).split(' ')[0],
    providerId: providers[Number(i)].id, baseUrl: providers[Number(i)].baseUrl, enabled: index !== 2,
    hasCredential: true, version: 1, contextWindow: 128000, maxTokens: 8192, thinkingLevels: ['low', 'medium', 'high'],
  })),
}
const prompts = { dialogue: '请根据所选聊天回答。', insight: '' }
const settings: SettingsApi = {
  async get() { return structuredClone(snapshot) },
  async saveProvider({ apiKey, presetId, ...input }) {
    await simulate()
    const id = input.id ?? (presetId ? 'cherry:' + presetId : String(++sequence))
    const saved = { ...input, id, hasCredential: apiKey === undefined
      ? !!snapshot.providers.find(item => item.id === id)?.hasCredential : Boolean(apiKey) }
    const i = snapshot.providers.findIndex(item => item.id === id)
    snapshot.providers[i < 0 ? snapshot.providers.length : i] = saved
    return saved
  },
  async removeProvider(id) {
    await simulate()
    snapshot.providers = snapshot.providers.filter(item => item.id !== id)
    snapshot.models = snapshot.models.filter(item => item.providerId !== id)
  },
  async saveModel(input) {
    await simulate()
    const i = snapshot.models.findIndex(item => item.id === input.id)
    const previous = i < 0 ? undefined : snapshot.models[i]
    const provider = snapshot.providers.find(item => item.id === input.providerId)!
    const saved = { contextWindow: null, maxTokens: null, ...previous, ...input, id: input.id ?? 'm' + ++sequence,
      version: (previous?.version ?? 0) + 1, baseUrl: provider.baseUrl, hasCredential: provider.hasCredential }
    snapshot.models[i < 0 ? snapshot.models.length : i] = saved
    return saved
  },
  async removeModel(id) { await simulate(); snapshot.models = snapshot.models.filter(item => item.id !== id) },
  async syncModels(providerId) {
    await simulate()
    return [...snapshot.models.filter(item => item.providerId === providerId).map(item => ({ id: item.model, label: item.label, group: item.group })),
      { id: 'cove-4', label: 'Cove 4', group: 'Cove' }, { id: 'tide-mini', label: 'Tide Mini', group: 'Tide' }]
      .filter((item, i, all) => i === all.findIndex(other => other.id === item.id))
  },
  testModel: simulate,
  async selectModel(feature, id) { snapshot.selectedModels[feature] = id ?? undefined },
  async saveProcessing(value) { return snapshot.processing = value },
  async getPrompts() { return { ...prompts } },
  async savePrompt(id, text) { prompts[id] = text; return { ...prompts } },
  async getAccountStatus() { return { state: 'disconnected' } },
  async getAccountUsage() { return { requests: 0, inputTokens: 0, outputTokens: 0, partial: false } },
  async getStorage() { return { path: '内存', defaultPath: '内存', restartRequired: false } },
  async getDiagnostics() { return { version: '0.1.12', platform: 'Windows', entries: [] } },
  async setDebug(enabled) { snapshot.debug = enabled },
  getCodexQuota: offline, signInAccount: offline, signOutAccount: offline, cancelAccountSignIn: offline, setAccountEnabled: offline,
  openErrorLogDirectory: offline, openStorageDirectory: offline, chooseStorage: offline, relocateStorage: offline, restart: offline, stopModelTasks: offline,
}

function arrange<T extends { id: string; pinned?: boolean }>(items: T[], change: ListArrangement) {
  const [item] = items.splice(items.findIndex(entry => entry.id === change.id), 1)
  if ('pinned' in change) {
    item.pinned = change.pinned
    items.splice(change.pinned ? 0 : items.filter(entry => entry.pinned).length, 0, item)
  } else {
    const target = items.findIndex(entry => entry.id === change.targetId)
    item.pinned = items[target].pinned
    items.splice(target + Number(change.placement === 'after'), 0, item)
  }
}

const threads: AiThread[] = [{
  id: '31', conversationId: '1', title: '关于周六的约定', createdAtMs: 1794500000000, updatedAtMs: 1794500000000,
  turns: [{ id: '41', requestId: 'initial', threadId: '31', prompt: opening.question!, referenceIds: ['103', '104', '105', '106'],
    modelId: 'm1', modelIdentity: snapshot.models[0], text: opening.answer!, state: 'completed', eventSequence: 1, attempt: 1,
    usage: { inputTokens: 192, outputTokens: 118, durationMs: 3400, firstTokenMs: 240 } }],
}]
const listeners = new Set<(event: AiEvent) => void>()
const turnById = (id: string) => threads.flatMap(thread => thread.turns).find(turn => turn.id === id)!
function update(turn: AiTurn, patch: Partial<AiTurn>) {
  Object.assign(turn, patch)
  turn.eventSequence++
  listeners.forEach(listener => listener({ kind: 'turn', snapshot: structuredClone(turn) }))
  return structuredClone(turn)
}

async function reply(turn: AiTurn) {
  const attempt = turn.attempt
  const active = () => turn.attempt === attempt && turn.state === 'running'
  try { await simulate() } catch {
    if (active()) update(turn, { state: 'failed', error: '模拟连接失败，请重试。' })
    return
  }
  const selected = records.flatMap(record => record.messages).filter(message => turn.referenceIds.includes(message.id))
  const text = selected.length
    ? '你选中的这段话里，' + selected[0].sender + '说过「' + selected[0].text + '」\n\n可以先看对方在担心什么，再看你们约定的下一步。你想从哪一句开始？'
    : '我们可以从一个细节开始。先想想，对方说了什么，你当时又是怎么接话的？\n\n选中左边的原话，我们就可以把那几句放在一起读。'
  for (let n = 4; n < text.length && active(); n += 4) {
    update(turn, { text: text.slice(0, n) })
    await delay(100)
  }
  if (active()) update(turn, { state: 'completed', text, usage: { inputTokens: 160, outputTokens: 65, durationMs: 2400, firstTokenMs: 260 } })
}

function client() {
  const preview = createPreviewClient(records)
  function date(page: import('../../shared/desktop-api').MessagePage) {
    for (const message of page.items) {
      message.timeBucket = 0
      message.sentAtMs = Date.UTC(2026, 10, 14 - Number(message.conversationId), 10, 30 + message.ordinal * 2)
    }
    return page
  }
  return {
    ...preview,
    async readMessages(input: Parameters<typeof preview.readMessages>[0]) { return date(await preview.readMessages(input)) },
    async locateSource(input: Parameters<typeof preview.locateSource>[0]) {
      const result = await preview.locateSource(input)
      if (result.status === 'available') date(result.page)
      return result
    },
  }
}
// Each fixture covers one day. Replaying it reuses the corresponding synthetic report.
const pending = new Map<string, AnalysisPreparation>()
function publish(task: AnalysisTask) {
  task.eventSequence++
  const snapshot = structuredClone(task)
  listeners.forEach(fn => fn({ kind: 'analysis', snapshot }))
  return snapshot
}
function replay(task: AnalysisTask) {
  task.state = 'running'
  const started = Date.now()
  const elapsed = task.elapsedMs ?? 0
  let version = task.eventSequence + 1
  const timer = setInterval(() => {
    if (task.eventSequence !== version || task.state !== 'running' || !tasks.includes(task)) return clearInterval(timer)
    task.elapsedSampledAtMs = Date.now()
    task.elapsedMs = elapsed + task.elapsedSampledAtMs - started
    if (++task.analyzedMessages === task.totalMessages) {
      const report = reports.get(task.id)!
      task.reportSummary = { format: report.format, dimensions: report.dimensions }
      task.state = 'completed'
      task.completedAtMs = Date.now()
      clearInterval(timer)
    }
    publish(task)
    version = task.eventSequence
  }, 430)
  return publish(task)
}

const ai: AiApi = {
  onEvent(fn) { listeners.add(fn); return () => listeners.delete(fn) },
  async listModels() { return snapshot.models },
  async listSkills() { return [{ id: 'review', label: '沟通复盘', version: '1' }, { id: 'perspective', label: '换个角度', version: '1' }] },
  async listThreads(id) { return structuredClone(threads.filter(t => t.conversationId === id)) },
  async openThread(id) {
    const first = threads.find(thread => thread.conversationId === id)
    return first ? structuredClone(first) : ai.createThread(id)
  },
  async getThread(id) { return structuredClone(threads.find(t => t.id === id)!) },
  async createThread(conversationId) {
    const thread = { id: String(++sequence), conversationId, title: '新对话', createdAtMs: Date.now(), updatedAtMs: Date.now(), turns: [] }
    threads.unshift(thread)
    return structuredClone(thread)
  },
  async deleteThread(_, id) { threads.splice(threads.findIndex(t => t.id === id), 1) },
  async arrangeThread(_, change) { arrange(threads, change) },
  async sendTurn(input) {
    const thread = threads.find(item => item.id === input.threadId)!
    if (!thread.turns.length) thread.title = input.prompt.slice(0, 40)
    const turn: AiTurn = { ...input, modelIdentity: snapshot.models.find(item => item.id === input.modelId),
      id: String(++sequence), text: '', state: 'running', usage: {}, attempt: 1, eventSequence: 1 }
    thread.turns.push(turn)
    void reply(turn)
    return structuredClone(turn)
  },
  async stopTurn(id) { return update(turnById(id), { state: 'stopped' }) },
  async retryTurn(id) {
    const turn = turnById(id)
    const next = update(turn, { attempt: turn.attempt + 1, state: 'running', error: undefined, text: '' })
    void reply(turn)
    return next
  },
  async listAnalyses(id) { return structuredClone(tasks.filter(task => !id || task.conversationId === id)) },
  async getReport(id) { return reports.get(id)! },
  async getAnalysis(id) { return tasks.find(task => task.id === id)! },
  async readInsightCitation({ taskId, citationId }) {
    const citation = reports.get(taskId)!.citations.find(item => item.id === citationId)!
    const highlightIds = citation.sources.map(source => source.messageId)
    const result = await client().locateSource({ conversationId: citation.conversationId, messageId: highlightIds[0], endMessageId: highlightIds.at(-1) })
    return { ...result, highlightIds }
  },
  async renameAnalysis({ taskId, title }) {
    await simulate()
    const task = tasks.find(item => item.id === taskId)!
    task.title = title
    task.eventSequence++
    return structuredClone(task)
  },
  async arrangeAnalysis(change) { arrange(tasks, change) },
  async deleteAnalysis(id) { tasks.splice(tasks.findIndex(task => task.id === id), 1) },
  async exportReport() { return { status: 'cancelled' } },
  async previewInsightScope({ conversationId, scope }) {
    const start = Date.UTC(2026, 10, 14 - Number(conversationId), 10, 30)
    const day = new Date(start).toISOString().slice(0, 10)
    const totalMessages = scope?.kind === 'dates' && (scope.startDate > day || scope.endDate < day)
      ? 0 : records.find(record => record.id === conversationId)!.messages.length
    return { totalMessages, analyzableMessages: totalMessages, scope: scope ?? { kind: 'all' }, timezone: 'Asia/Shanghai',
      sourceStartTimeMs: start, sourceEndTimeMs: start + (totalMessages - 1) * 120000 }
  },
  async prepareAnalysis(input) {
    const conversation = records.find(item => item.id === input.conversationId)!
    const model = snapshot.models.find(item => item.id === input.modelId)!
    const prepared = { ...await ai.previewInsightScope(input), ...input, model, title: conversation.title,
      selfName: '我', token: String(++sequence), snapshotMaxId: conversation.messages.at(-1)!.id, expiresAt: Date.now() + 600000 }
    pending.set(prepared.token, prepared)
    return prepared
  },
  async discardAnalysisPreparation(token) { pending.delete(token) },
  async confirmAnalysis({ token }) {
    const { conversationId, totalMessages, scope, model, title, thinkingLevel } = pending.get(token)!
    if (owners.get(conversationId) !== '2') throw new Error('示例报告以「我」为本人，请在聊天记录中重新选择本人。')
    await simulate()
    const id = String(++sequence)
    reports.set(id, reports.get(String(10 + Number(conversationId)))!)
    const task: AnalysisTask = { id, conversationId, conversationTitle: title, counterpartName: title, scope,
      ...sampleRange(conversationId, totalMessages), thinkingLevel,
      modelId: model.id, modelIdentity: model, title: '会话洞察', state: 'running', eventSequence: 0,
      createdAtMs: Date.now(), valid: true, analyzedMessages: 0, skippedMessages: 0, totalMessages, usage: {} }
    tasks.unshift(task)
    return replay(task)
  },
  async stopAnalysis(id) {
    const task = await ai.getAnalysis(id)
    task.state = 'stopped'
    return publish(task)
  },
  async continueAnalysis(id, replacement) {
    const task = await ai.getAnalysis(id)
    if (replacement) {
      task.modelId = replacement.modelId
      task.thinkingLevel = replacement.thinkingLevel
      task.modelIdentity = snapshot.models.find(model => model.id === replacement.modelId)
    }
    return replay(task)
  },
  testModel: simulate, saveModel: offline,
}

const owners = new Map(records.map(item => [item.id, '2' as string | null]))
export const api: DesktopApi = {
  settings, ai,
  async listConversations(input) {
    const page = await client().listConversations(input)
    // The preview summaries omit the pin set by arrange() on the in-memory record.
    const pinned = new Set(records.filter(row => 'pinned' in row && row.pinned).map(row => row.id))
    for (const row of page.items) row.pinned = pinned.has(row.id)
    return page
  },
  async readMessages(input) { return client().readMessages(input) },
  async locateSource(input) { return client().locateSource(input) },
  async listMembers(id) {
    const record = records.find(item => item.id === id)!
    return [record.title, '我'].map((displayName, i) => ({ displayName, id: String(i + 1), selfHint: null, confirmedSelf: owners.get(id) === String(i + 1) }))
  },
  async confirmSelf(id, owner) {
    owners.set(id, owner)
    const record = records.find(item => item.id === id)!
    record.messages.forEach(message => { message.isSelf = owner === (message.sender === '我' ? '2' : '1') })
    tasks.filter(task => task.conversationId === id).forEach(task => { task.valid = owner === '2' })
  },
  async arrangeConversation(change) { arrange(records, change) },
  async deleteConversation(id) {
    records.splice(records.findIndex(item => item.id === id), 1)
    for (const task of tasks.filter(item => item.conversationId === id)) await ai.deleteAnalysis(task.id)
  },
  async chooseSources() { return [] }, async acceptDroppedFiles() { return [] }, onImport: () => () => {},
  prepareImport: offline, startImport: offline, getImport: offline, getInterruptedImport: async () => null,
  cancelImport: offline, previewImport: offline, retrySummary: offline,
}
