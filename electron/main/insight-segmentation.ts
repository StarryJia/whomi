import type { InsightSnapshot, InsightSourceMessage } from '../../src/shared/conversation-insights'
import { estimateTranscriptTokens, measuredTranscriptBytes, measureInsightMessage, type MeasuredInsightMessage } from './insight-transcript'

const defaultSegmentTokenCap = 24_000
const maxAdaptiveSegmentTokenCap = 36_000
export const adaptiveSegmentThreshold = 12
const sixHours = 6 * 60 * 60 * 1000

export type InsightSegmentPlan = {
  index: number
  startIndex: number
  endIndex: number
  startMessageId: string
  endMessageId: string
  startTimeMs: number | null
  endTimeMs: number | null
  messageCount: number
  estimatedTokens: number
}

export function segmentTokenCap(estimatedTotalTokens?: number) {
  if (estimatedTotalTokens !== undefined && estimatedTotalTokens > defaultSegmentTokenCap * adaptiveSegmentThreshold) {
    return Math.min(maxAdaptiveSegmentTokenCap, Math.ceil(estimatedTotalTokens / adaptiveSegmentThreshold))
  }
  return defaultSegmentTokenCap
}

export function insightSegmentTokenBudget(maxInputTokens: number, instructionTokens: number, estimatedTotalTokens?: number) {
  const priorCardReserve = Math.ceil(maxInputTokens / 4)
  const available = Math.floor(maxInputTokens - instructionTokens - priorCardReserve)
  return Math.max(1, Math.min(segmentTokenCap(estimatedTotalTokens), available))
}

function firstTrue(low: number, high: number, test: (n: number) => boolean) {
  while (low < high) {
    const mid = Math.floor((low + high) / 2)
    if (test(mid)) high = mid
    else low = mid + 1
  }
  return low
}

export function planInsightSegments(
  messages: readonly InsightSourceMessage[], timezone: string, segmentTokenBudget: number, estimatedTotalTokens?: number,
): InsightSegmentPlan[] {
  return planMeasuredSegments(messages.map(message => measureInsightMessage(message)), timezone, segmentTokenBudget, estimatedTotalTokens)
}

export async function planSnapshotSegments(snapshot: InsightSnapshot, read: (ids: string[]) => Promise<InsightSourceMessage[]>,
  tokenBudget: (total: number) => number, signal: AbortSignal) {
  const messages: MeasuredInsightMessage[] = []
  // 从快照的原文体积估计每批条数；长消息测完立即释放，计划仅保留排版所需的字段。
  const averageBytes = (snapshot.sourceTextBytes ?? 0) / Math.max(1, snapshot.sources.length)
  const batchSize = Math.max(1, Math.min(1024, Math.floor(1024 * 1024 / Math.max(1, averageBytes))))
  for (let start = 0; start < snapshot.sources.length; start += batchSize) {
    signal.throwIfAborted()
    const sources = await read(snapshot.sources.slice(start, start + batchSize).map(source => source.messageId))
    for (const source of sources) messages.push(measureInsightMessage(source))
  }
  signal.throwIfAborted()
  const total = estimateTranscriptTokens(measuredTranscriptBytes(messages, snapshot.timezone))
  return planMeasuredSegments(messages, snapshot.timezone, tokenBudget(total), total)
}

export function planMeasuredSegments(
  messages: readonly MeasuredInsightMessage[], timezone: string, segmentTokenBudget: number, estimatedTotalTokens?: number, serialized = false,
): InsightSegmentPlan[] {
  if (!Number.isFinite(segmentTokenBudget) || segmentTokenBudget < 1) throw new RangeError('分段词元预算必须为正数。')
  let date: Intl.DateTimeFormat
  try {
    date = new Intl.DateTimeFormat('en-CA', { timeZone: timezone })
  } catch (error) {
    if (!(error instanceof RangeError)) throw error
    date = new Intl.DateTimeFormat('en-CA', { timeZone: 'UTC' })
  }
  const dates = messages.map(({ sentAtMs }) => sentAtMs !== null && Number.isFinite(new Date(sentAtMs).getTime()) ? date.format(sentAtMs) : null)
  // 原话与编号不会随发言人图例缩短，用它们的词元下界限制精确排版的搜索范围。
  const minimum = [0]
  for (const { id, bodyBytes } of messages) minimum.push(minimum.at(-1)! + estimateTranscriptTokens(Buffer.byteLength(id) + 1 + bodyBytes) - 1)
  const budget = Math.min(segmentTokenCap(estimatedTotalTokens ?? minimum.at(-1)!), Math.floor(segmentTokenBudget))
  const plans: InsightSegmentPlan[] = []
  for (let start = 0; start < messages.length;) {
    const remaining = messages.length - start
    const high = firstTrue(1, remaining + 1, n => minimum[start + n] - minimum[start] > budget) - 1
    const sizes = new Map<number, number>()
    function tokens(n: number) {
      const cached = sizes.get(n)
      if (cached !== undefined) return cached
      const size = estimateTranscriptTokens(measuredTranscriptBytes(messages.slice(start, start + n), timezone, serialized))
      sizes.set(n, size)
      return size
    }
    let count = 1
    if (high === remaining && tokens(remaining) <= budget) count = remaining
    else if (high > 1) {
      const candidates = messages.slice(start, start + high)
      // 第二位对方出现时 ta 可能变成更短的名字。分别计算两种图例下的可选切点。
      const firstPeer = candidates.find(m => !m.isSelf)?.senderName
      const groupStart = candidates.findIndex(m => !m.isSelf && m.senderName !== firstPeer) + 1
      const ranges = groupStart ? [[1, groupStart - 1], [groupStart, high]] : [[1, high]]
      const windows = ranges.map(([from, to]) => {
        const last = firstTrue(from, to + 1, n => tokens(n) > budget) - 1
        count = Math.max(count, last >= from ? last : 1)
        return [firstTrue(from, last + 1, n => tokens(n) >= 0.6 * budget), last]
      })
      // 同等质量的切点优先均分剩余消息，避免把零散尾段单独交给模型。
      const target = remaining / Math.ceil(remaining / count)
      let bestRank = 0, bestGap = 0
      for (const [first, last] of windows) {
        for (let n = first; n <= last; n++) {
          const right = start + n, left = right - 1
          if (!dates[left] || !dates[right]) continue
          const gap = messages[right].sentAtMs! - messages[left].sentAtMs!
          const rank = dates[left] !== dates[right] || gap >= sixHours ? 2 : gap > 0 ? 1 : 0
          if (!rank) continue
          if (rank > bestRank || (rank === bestRank && (gap > bestGap ||
              (gap === bestGap && Math.abs(n - target) < Math.abs(count - target))))) {
            bestRank = rank
            bestGap = gap
            count = n
          }
        }
      }
    }
    const end = start + count - 1
    plans.push({ index: plans.length, startIndex: start, endIndex: end, startMessageId: messages[start].id,
      endMessageId: messages[end].id, startTimeMs: messages[start].sentAtMs, endTimeMs: messages[end].sentAtMs,
      messageCount: count, estimatedTokens: tokens(count) })
    start = end + 1
  }
  return plans
}
