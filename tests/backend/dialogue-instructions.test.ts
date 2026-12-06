import { expect, test } from 'vitest'
import { createMethodologySnapshot } from '../../electron/data/ai/methodology'
import { fitDialogueInstructions } from '../../electron/main/dialogue-instructions'
import type { DialogueInsightProfile } from '../../electron/data/ai/turn-profile'

test('每档画像都由可见文字裁剪，完整保留入选段落和倾向强度', () => {
  const snapshot = createMethodologySnapshot('dialogue')
  const profile: DialogueInsightProfile = {
    riskNotice: '记录中多次出现了威胁。', introduction: ['这次讨论涉及改期。'],
    personal: ['你提议换个地方。', '对方问你想几点出发。'],
    relationship: ['你们商量了时间。'],
    dimensions: [{ label: '统筹习惯 · P · 温和倾向', paragraphs: ['你愿意调整计划。'] }],
  }
  const fit = (budget: number) => fitDialogueInstructions(snapshot, '', profile, undefined, budget)
  const prior = (text: string) => JSON.parse(text.split('<prior_insight_observations>\n')[1].split('\n</prior_insight_observations>')[0])
  const full = fit(Infinity)
  expect(prior(full.text)).toEqual(profile)
  const compact = fit(full.tokens - 1)
  expect(prior(compact.text)).toEqual({ riskNotice: profile.riskNotice, personal: [profile.personal[0]],
    relationship: profile.relationship, dimensions: ['统筹习惯 · P · 温和倾向'] })
  const narrative = fit(compact.tokens - 1)
  expect(prior(narrative.text)).toEqual({ riskNotice: profile.riskNotice, personal: [profile.personal[0]], relationship: profile.relationship })
  expect(prior(fit(narrative.tokens - 1).text)).toBeNull()
})
