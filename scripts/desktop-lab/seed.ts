import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import type { AiRepository } from '../../electron/data/ai/repository'
import type { DataHost } from '../../electron/main/data-host'
import { sampleInsight, stories } from '../../src/dev/style-lab/stories'
import type { ConversationSummary, Page } from '../../src/shared/desktop-api'
import { terminalImportStates, type ImportSnapshot } from '../../src/shared/import-contract'
import { fixtureInsightReport } from '../../tests/backend/insight-report-fixture'

const ownerId = 'whomi-lab-self'

async function sampleFile(directory: string, { name, lines }: typeof stories[number], index: number) {
  const groupId = 'whomi-lab-' + (index + 1)
  const members = [{ platformId: groupId + '-peer', accountName: name }, { platformId: ownerId, accountName: '我' }]
  const messages = lines.map((content, i) => {
    const { platformId, accountName } = members[i % 2]
    return { sender: platformId, accountName, content, type: 0, platformMessageId: groupId + '-' + i,
      timestamp: Date.UTC(2026, 10, 13 - index, 10, 30 + 2 * i) / 1000 }
  })
  const rootPath = join(directory, name + '.json')
  const meta = { name, platform: 'telegram', type: 'private', groupId, ownerId }
  await writeFile(rootPath, JSON.stringify({ chatlab: { version: '0.0.2' }, meta, members, messages }, null, 2), { flag: 'wx' })
  return { rootPath }
}

async function importSamples(request: DataHost['request'], directory: string) {
  await mkdir(directory, { recursive: true })
  const files = await Promise.all(stories.map((story, index) => sampleFile(directory, story, index)))
  // 最新导入的会话排在最前面，保持林夏、周屿、许棠的展示顺序。
  const jobId = await request<string>('prepareImport', [files.reverse()])
  async function waitFor(status: ImportSnapshot['status']) {
    const deadline = Date.now() + 30_000
    while (true) {
      const snapshot = await request<ImportSnapshot>('getImport', [jobId])
      if (snapshot.status === status) return snapshot
      if (terminalImportStates.has(snapshot.status) || Date.now() >= deadline) {
        throw new Error(`示例导入未达到 ${status}，当前状态为 ${snapshot.status}。`)
      }
      await delay(30)
    }
  }
  const { discovery } = await waitFor('awaiting_confirmation')
  const entryIds = discovery!.entries.map(entry => entry.entryId)
  await request('startImport', [{ kind: 'stage', jobId, entryIds }])
  const { candidates } = await waitFor('awaiting_commit')
  const decisions = candidates.map(({ candidateId }) => ({ candidateId, target: { kind: 'new' }, confirmedAliases: [], selfMemberKey: ownerId }))
  await request('startImport', [{ kind: 'commit', plan: { jobId, decisions } }])
  await waitFor('completed')
}

// 由实验启动器在全新资料库完成本机模型配置后调用一次。
export async function seed(request: DataHost['request'], sampleDirectory: string, modelId: string) {
  const list = () => request<Page<ConversationSummary>>('listConversations', [{}])
  if ((await list()).items.length) throw new Error('只可在空白实验资料库中初始化示例。')
  await importSamples(request, sampleDirectory)
  const { items } = await list()
  const ai = <M extends keyof AiRepository>(method: M, ...args: Parameters<AiRepository[M]>) =>
    request<Awaited<ReturnType<AiRepository[M]>>>('aiStorage', [method, args])
  for (const story of stories) {
    const conversation = items.find(item => item.title === story.name)
    if (conversation?.messageCount !== story.lines.length) throw new Error('示例会话导入不完整。')
    const conversationId = conversation.id
    const { token } = await ai('prepareAnalysis', { conversationId, modelId })
    const { id: taskId } = await ai('confirmAnalysis', { token, requestId: 'lab-report-' + conversationId })
    const { snapshot: { sources } } = await ai('analysisContext', taskId)
    const ids = sources.map(source => source.messageId)
    const report = fixtureInsightReport(sampleInsight(story, ids), sources, conversationId)
    await ai('saveInsightCheckpoint', taskId, 'complete', ids)
    await ai('completeAnalysis', taskId, report)
    await ai('renameAnalysis', { taskId, title: story.title })
    if (story.question && story.answer) {
      const { id: threadId } = await ai('openThread', conversationId)
      const turn = await ai('createTurn', { threadId, modelId, requestId: 'lab-turn-' + conversationId,
        prompt: story.question, referenceIds: ids.slice(2, 6) })
      await ai('saveTurn', turn.id, { state: 'completed', text: story.answer })
    }
  }
}
