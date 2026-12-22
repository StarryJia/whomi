import type { InsightReport, InsightSnapshot } from '../src/shared/conversation-insights'
import { BoundaryError } from '../src/shared/desktop-validation'
import type { InsightCoverage } from '../src/shared/insight-reader'
import { parsePrivateJson } from '../src/shared/log-sanitization'
import type { ProcessingSettings } from '../src/shared/settings-contract'
import { validateProcessing } from './data/settings/validation'
import type { InsightCapacity, InsightProtection } from './main/pi-insight-capacity'

export const INSIGHT_CHECKPOINT_VERSION = 'pi-insight-v1'
export type PiInsightCheckpoint = {
  modelSessionKey?: string
  version: typeof INSIGHT_CHECKPOINT_VERSION
  taskId: string
  checkpoint: string | null
  coverage: InsightCoverage
  processing: ProcessingSettings
  requests: number
  stalled: number
  lastReviewWindow?: string
  reviewCoverage?: InsightCoverage
  capacityMisses?: Record<number, number>
  input: number
  output: number
  workload?: { capacity: InsightCapacity; protection: InsightProtection }
  report?: InsightReport
}

type SourceIds = { has(id: string): boolean }
const count = (value: number) => Number.isSafeInteger(value) && value >= 0

function validCoverage(coverage: InsightCoverage, sources?: SourceIds) {
  if (!Array.isArray(coverage?.coveredMessageIds) || !coverage.partial || typeof coverage.partial !== 'object' || Array.isArray(coverage.partial)) return false
  const covered = new Set(coverage.coveredMessageIds)
  return covered.size === coverage.coveredMessageIds.length &&
    coverage.coveredMessageIds.every(id => typeof id === 'string' && (!sources || sources.has(id))) &&
    Object.entries(coverage.partial).every(([id, ranges]) => !covered.has(id) && (!sources || sources.has(id)) &&
      Array.isArray(ranges) && ranges.every(range => Array.isArray(range) && range.length === 2 && range.every(count) && range[0] <= range[1]))
}

export function validInsightProgress(state: PiInsightCheckpoint, taskId: string, sources?: SourceIds) {
  return state?.version === INSIGHT_CHECKPOINT_VERSION && state.taskId === taskId &&
    (state.checkpoint === null || typeof state.checkpoint === 'string') &&
    [state.requests, state.input, state.output, state.stalled].every(count) &&
    validCoverage(state.coverage, sources) && (!state.reviewCoverage || validCoverage(state.reviewCoverage, sources))
}

// 缺少断点可以从头开始，损坏的断点必须在替换模型和排队前拦下。
export function parseInsightCheckpoint(stored: string, taskId: string, sources?: SourceIds) {
  let state: PiInsightCheckpoint
  try {
    state = parsePrivateJson(stored) as PiInsightCheckpoint
    validateProcessing(state.processing)
  } catch { return }
  if (validInsightProgress(state, taskId, sources)) return state
}

export function readInsightCheckpoint(stored: string | null, snapshot: InsightSnapshot) {
  if (stored === null) return null
  const state = parseInsightCheckpoint(stored, snapshot.taskId, new Set(snapshot.sources.map(source => source.messageId)))
  if (!state) throw new BoundaryError('INVALID_INSIGHT_CHECKPOINT', '请在原会话中选择「再次洞察」。')
  return state
}
