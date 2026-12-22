import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createAiService } from '../../electron/main/ai-service'
import { createInsightSessionCleanup } from '../../electron/main/insight-session-cleanup'
import { createInsightTraceWriter, type InsightTrace } from '../../electron/main/insight-trace'

vi.mock('node:fs/promises', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs/promises')>()
  return { ...fs, rm: vi.fn(fs.rm) }
})

let directory: string
let root: string
const tasks = new Map<string, string>()
const folder = (id: string) => join(root, createHash('sha256').update('insight:' + id).digest('hex'))
const staged = (id: string) => join(root, '.deleting-insight-' + id)
const traceRoot = () => join(directory, 'ai-runtime', 'insight-traces')
const traceFile = (id: string) => join(traceRoot(), 'task-' + id + '.json')
const stagedTrace = (id: string) => join(traceRoot(), '.deleting-insight-trace-' + id + '.json')
const exampleTrace = (taskId: string): InsightTrace => ({ taskId, pipeline: 'pi-insight-v1', timezone: 'Asia/Shanghai', totalMessages: 1 })
const cleanup = (list = async () => [...tasks.keys()]) =>
  createInsightSessionCleanup(directory, async id => tasks.has(id), list)
async function recover() {
  const cleaner = cleanup()
  await cleaner.recover()
  await cleaner.clearLegacySessions()
}

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'whomi-insight-cleanup-'))
  root = join(directory, 'ai-runtime', 'sessions')
  tasks.clear()
  for (const [id, conversation] of [['1', '8'], ['2', '8'], ['3', '9']]) {
    tasks.set(id, conversation)
    await mkdir(folder(id), { recursive: true })
    await writeFile(join(folder(id), 'session.jsonl'), '合成的聊天与洞察 ' + id)
    await createInsightTraceWriter(directory)(exampleTrace(id))
  }
})
afterEach(async () => { vi.mocked(rm).mockReset(); await rm(directory, { recursive: true, force: true }) })

it('从删除报告和会话的正式服务入口清理对应任务，保留其他会话', async () => {
  const service = createAiService({
    runtime: { run: vi.fn() }, secrets: { encrypt: vi.fn(), decrypt: vi.fn() }, deleteInsightSessions: cleanup().remove,
    storage: async (method, [id]) => {
      if (method === 'getAnalysis') return { id, conversationId: tasks.get(String(id)), state: 'completed' }
      if (method === 'deleteAnalysis') return tasks.delete(String(id))
      if (method === 'listAnalyses') return [...tasks].filter(([, conversation]) => conversation === id).map(([id]) => ({ id }))
      throw Error(method)
    },
  })
  await service.deleteAnalysis('1')
  expect((await readdir(traceRoot())).sort()).toEqual(['task-2.json', 'task-3.json'])
  expect(await readdir(root)).toHaveLength(2)
  expect(await readFile(join(folder('2'), 'session.jsonl'), 'utf8')).toContain('洞察 2')
  await service.deleteConversation('8', async () => { tasks.delete('2') })
  expect(await readdir(traceRoot())).toEqual(['task-3.json'])
  expect(await readdir(root)).toHaveLength(1)
  expect(await readFile(join(folder('3'), 'session.jsonl'), 'utf8')).toContain('洞察 3')
})

it('数据库删除失败恢复可续读的会话文件，重试才清除', async () => {
  const cleaner = cleanup()
  await expect(cleaner.remove(['1', '2'], async () => { throw Error('database busy') })).rejects.toThrow('database busy')
  expect((await readdir(traceRoot())).sort()).toEqual(['task-1.json', 'task-2.json', 'task-3.json'])
  expect(await readFile(join(folder('1'), 'session.jsonl'), 'utf8')).toContain('洞察 1')
  expect(await readFile(join(folder('2'), 'session.jsonl'), 'utf8')).toContain('洞察 2')
  await cleaner.remove(['1', '2'], async () => { tasks.delete('1'); tasks.delete('2') })
  expect(await readdir(traceRoot())).toEqual(['task-3.json'])
  expect(await readdir(root)).toHaveLength(1)
})

it('重启后按数据库提交结果恢复仍存在的任务并清理已删除任务', async () => {
  await rename(folder('1'), staged('1'))
  await rename(folder('2'), staged('2'))
  await rename(traceFile('2'), stagedTrace('2'))
  await rename(traceFile('3'), stagedTrace('3'))
  await writeFile(join(traceRoot(), '.writing-insight-trace-1.json'), '{"partial":')
  tasks.delete('2')
  await recover()
  expect(await readFile(join(folder('1'), 'session.jsonl'), 'utf8')).toContain('洞察 1')
  expect(await readdir(root)).toHaveLength(2)
  expect((await readdir(traceRoot())).sort()).toEqual(['task-1.json', 'task-3.json'])
  expect(JSON.parse(await readFile(traceFile('3'), 'utf8'))).toMatchObject({ taskId: '3' })
})

const oldSession = '2026-12-01T01-02-03-456Z_0196be7e-4626-7e26-b195-dea20186f499.jsonl'

it('升级时清理已无记录的普通问答、重试和旧模型副本，保留洞察断点及其他文件', async () => {
  const old = join(root, 'a'.repeat(64))
  const retry = join(root, 'b'.repeat(64))
  for (const path of [old, retry, folder('1')]) {
    await mkdir(path, { recursive: true })
    await writeFile(join(path, oldSession), '合成历史消息')
  }
  await writeFile(join(old, oldSession.replace('456Z', '457Z')), '合成重试消息')
  await writeFile(join(old, 'unknown.jsonl'), '其他资料')
  await writeFile(join(root, oldSession), '非会话目录')
  await rename(folder('1'), staged('1'))
  await expect(cleanup(async () => { throw Error('database busy') }).clearLegacySessions()).rejects.toThrow()
  expect(await readFile(join(old, oldSession), 'utf8')).toBe('合成历史消息')
  await recover()
  await recover()
  expect(await readdir(old)).toEqual(['unknown.jsonl'])
  expect(await readdir(root)).not.toContain('b'.repeat(64))
  expect(await readFile(join(folder('1'), oldSession), 'utf8')).toBe('合成历史消息')
  expect(await readFile(join(root, oldSession), 'utf8')).toBe('非会话目录')
})

it('旧问答清理不跟随指向资料库外的链接', async () => {
  const outside = join(directory, 'outside')
  await mkdir(outside)
  await writeFile(join(outside, oldSession), '其他资料')
  await symlink(outside, join(root, 'a'.repeat(64)), 'junction')
  await recover()
  expect(await readFile(join(outside, oldSession), 'utf8')).toBe('其他资料')
})

it('旧副本被占用时仍清除其余副本，重试成功前不能报告对话或会话已删除', async () => {
  const folder = join(root, 'a'.repeat(64))
  await mkdir(folder)
  await writeFile(join(folder, oldSession), '合成旧问题')
  await writeFile(join(folder, oldSession.replace('456Z', '457Z')), '合成重试问题')
  const cleaner = cleanup()
  const busy = () => vi.mocked(rm).mockRejectedValueOnce(Object.assign(Error('busy'), { code: 'EBUSY' }))
  busy()
  await expect(cleaner.clearLegacySessions()).rejects.toHaveProperty('code', 'DIALOGUE_CLEANUP_FAILED')
  expect(await readdir(folder)).toHaveLength(1)
  const remove = vi.fn(async () => {})
  const service = createAiService({
    runtime: { run: vi.fn() }, secrets: { encrypt: vi.fn(), decrypt: vi.fn() },
    clearLegacySessions: cleaner.clearLegacySessions,
    storage: async method => {
      if (method === 'getThread') return { conversationId: '8', turns: [] }
      if (method === 'deleteThread') return remove()
      throw Error(method)
    },
  })
  busy()
  await expect(service.deleteThread('8', '1')).rejects.toHaveProperty('code', 'DIALOGUE_CLEANUP_FAILED')
  busy()
  await expect(service.deleteConversation('8', remove)).rejects.toHaveProperty('code', 'DIALOGUE_CLEANUP_FAILED')
  expect(remove).not.toHaveBeenCalled()
  await service.deleteThread('8', '1')
  expect(remove).toHaveBeenCalledOnce()
  expect(await readdir(root)).not.toContain('a'.repeat(64))
})

it('拒绝任务路径和指向其他目录的链接，回滚已暂存的任务', async () => {
  const remove = vi.fn(async () => {})
  await expect(cleanup().remove(['../1'], remove)).rejects.toHaveProperty('code', 'INSIGHT_CLEANUP_FAILED')
  await rename(folder('2'), join(directory, 'outside'))
  await symlink(join(directory, 'outside'), folder('2'), 'junction')
  await expect(cleanup().remove(['1', '2'], remove)).rejects.toHaveProperty('code', 'INSIGHT_CLEANUP_FAILED')
  expect(remove).not.toHaveBeenCalled()
  expect(await readFile(join(directory, 'outside', 'session.jsonl'), 'utf8')).toContain('洞察 2')
  expect(await readFile(join(folder('1'), 'session.jsonl'), 'utf8')).toContain('洞察 1')
})

it('私有跟踪文件可完整替换，写入失败时保留上次内容且日志不包含路径和正文', async () => {
  const log = vi.fn(() => { throw Error('Log unavailable') })
  const write = createInsightTraceWriter(directory, log)
  const trace = exampleTrace('3')
  trace.totalMessages = 2
  await write(trace)
  const saved = await readFile(traceFile('3'), 'utf8')
  expect(JSON.parse(saved)).toEqual({ schemaVersion: 2, ...trace, updatedAtMs: expect.any(Number) })
  expect(await readdir(directory)).toEqual(['ai-runtime'])

  await writeFile(join(traceRoot(), '.writing-insight-trace-3.json'), '模拟占用')
  await expect(write({ ...trace, totalMessages: 3 })).resolves.toBeUndefined()
  expect(log).toHaveBeenCalledWith(expect.objectContaining({ event: 'persist.failed', lvl: 'WARN',
    err: expect.objectContaining({ code: 'EEXIST' }), data: { target: 'privateTrace', operation: 'write' } }))
  expect(JSON.stringify(log.mock.calls)).not.toContain(directory.split('whomi-insight-cleanup-').pop())
  expect(await readFile(traceFile('3'), 'utf8')).toBe(saved)
  await expect(write(exampleTrace('../logs/非法路径'))).resolves.toBeUndefined()
  expect(log).toHaveBeenCalledTimes(2)
  expect(JSON.stringify(log.mock.calls)).not.toMatch(/非法路径|模拟占用/)
})

it('跟踪目录指向可分享日志时停止写入和删除，并恢复已暂存的会话', async () => {
  const logs = join(directory, 'logs')
  await rename(traceRoot(), join(directory, 'saved-traces'))
  await mkdir(logs)
  await writeFile(join(logs, 'task-1.json'), '原有日志')
  await symlink(logs, traceRoot(), 'junction')
  const log = vi.fn()
  await createInsightTraceWriter(directory, log)(exampleTrace('5'))
  expect(log).toHaveBeenCalledWith(expect.objectContaining({ err: expect.objectContaining({ decisionCode: 'INSIGHT_TRACE_WRITE_FAILED' }) }))
  const remove = vi.fn(async () => {})
  await expect(cleanup().remove(['1'], remove)).rejects.toHaveProperty('code', 'INSIGHT_CLEANUP_FAILED')
  expect(remove).not.toHaveBeenCalled()
  expect(await readFile(join(folder('1'), 'session.jsonl'), 'utf8')).toContain('洞察 1')
  expect(await readdir(logs)).toEqual(['task-1.json'])
  expect(await readFile(join(logs, 'task-1.json'), 'utf8')).toBe('原有日志')
})
