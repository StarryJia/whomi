import type { DialogueInsightProfile } from '../data/ai/turn-profile'
import { estimateFrozenInstructionTokens } from '../agent/instruction-budget'
import { assembleDialoguePrompt, type MethodologySnapshot } from '../data/ai/methodology'

export function fitDialogueInstructions(snapshot: MethodologySnapshot, editable: string, profile: DialogueInsightProfile | null, skill: string | undefined, budget: number) {
  const frozen = [snapshot.methodology.body, snapshot.hostAdapter.instructions]
  const frozenDiscount = frozen.reduce((total, text) => total + Buffer.byteLength(text) - estimateFrozenInstructionTokens(text), 0)
  function withReport(report: unknown) {
    const text = assembleDialoguePrompt(snapshot, editable, report, skill)
    // 只在已生成报告中按常见汉字和中文标点估算，用户提问、引用和数字串保留字节上界。
    const chineseCharacters = JSON.stringify(report).match(/[\u4e00-\u9fff，。；：！？、「」『』（）]/g)?.length ?? 0
    const tokens = Buffer.byteLength(text) - frozenDiscount - Math.floor(chineseCharacters * 1.5)
    return { text, tokens }
  }
  const full = withReport(profile)
  if (!profile || full.tokens <= budget) return full
  const narrative = {
    riskNotice: profile.riskNotice,
    personal: profile.personal.slice(0, 1), relationship: profile.relationship.slice(0, 1),
  }
  const observations = withReport({ ...narrative, dimensions: profile.dimensions.map(item => item.label) })
  if (observations.tokens <= budget) return observations
  const minimal = withReport(narrative)
  return minimal.tokens <= budget ? minimal : withReport(null)
}
