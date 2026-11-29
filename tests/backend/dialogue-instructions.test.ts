import { expect, test } from 'vitest'
import { createMethodologySnapshot } from '../../electron/data/ai/methodology'
import { fitDialogueInstructions } from '../../electron/main/dialogue-instructions'
import type { InsightReport } from '../../src/shared/conversation-insights'

test('侧窗精简报告时保留风险提示，保留判断时也保留置信度', () => {
  const snapshot = createMethodologySnapshot('dialogue')
  const report: InsightReport = {
    format: 'conversation-insights-v1',
    safetyNotice: '记录中多次出现了威胁。',
    aboutYou: [{ content: [{ text: '你提议换个地方。', citationId: 'a' }] }],
    relationship: [],
    citations: [{ id: 'a', conversationId: '1', fragments: [{ sources: [{ messageId: '42', revision: 'a'.repeat(64) }] }] }],
    judgments: [{ dimension: 'JP', direction: 'P', confidence: 'mild', text: '你愿意调整计划。',
      supportingSources: [], counterexampleSources: [], alternativeExplanations: [], limitations: [] }],
  }
  const fit = (budget: number) => fitDialogueInstructions(snapshot, '', report, undefined, budget)
  const prior = (text: string) => JSON.parse(text.split('<prior_insight_observations>\n')[1].split('\n</prior_insight_observations>')[0])
  const full = fit(Infinity)
  const compact = fit(full.tokens - 1)
  expect(prior(compact.text)).toMatchObject({ safetyNotice: report.safetyNotice, aboutYou: ['你提议换个地方。'],
    judgments: [{ direction: 'P', confidence: 'mild' }] })
  const narrative = fit(compact.tokens - 1)
  expect(prior(narrative.text)).toMatchObject({ safetyNotice: report.safetyNotice, aboutYou: ['你提议换个地方。'], partial: true })
  expect(prior(narrative.text)).not.toHaveProperty('judgments')
})
