import { dimensionKeys, type InsightDimensions } from '../shared/conversation-insights'

export const personalityDimensions = {
  EI: { id: 'energy', name: '社交倾向', left: '外向 E', right: '内向 I',
    leftContext: '更偏好外在互动', rightContext: '更偏好独处内省' },
  SN: { id: 'information', name: '感知方式', left: '实感 S', right: '直觉 N',
    leftContext: '更依赖具体经验', rightContext: '更留意事物间的关联与可能' },
  TF: { id: 'decisions', name: '处事风格', left: '思考 T', right: '情感 F',
    leftContext: '更侧重逻辑', rightContext: '更看重感受' },
  JP: { id: 'approach', name: '统筹习惯', left: '判断 J', right: '感知 P',
    leftContext: '更习惯提前安排', rightContext: '更习惯保留弹性' },
} as const

export function predictionText(dimensions: InsightDimensions) {
  return dimensionKeys.map(axis => dimensions[axis] ?? '?').join('')
}
