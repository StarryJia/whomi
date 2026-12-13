import { extractInsightVisibleDocument, type parseModelInsightMarkdown } from '../../src/shared/insight-markdown'

const materialContext = /(?:本次|这些|这段|当前|目前|现有|所选|仅凭|仅从|根据|从|在)*(?:材料|记录|消息|聊天|对话|发言|线索|信息|样本)(?:中|里|来看|看|显示)?/.source
const qualifier = /(?:因此|所以|也|暂时|目前|仍然|尚|还|仍)*/.source
const subject = /(?:你们|你|本人|对方|双方)/.source
const topic = '(?:' + subject + '的?)?(?:这一|这种|这段|平时|日常|一贯|通常|整体|长期)?的?(?:(?:互动|相处|沟通|表达|处理|处事|决策|社交|作息|生活|行为|日常|情感)(?:方式|习惯|倾向|偏好|表现|风格|特点|特征|模式|节奏|状态|关系|态度)|方式|习惯|倾向|偏好|表现|风格|性格|特点|特征|模式|节奏|关系|态度|想法|立场)'
const questionObject = '(?:' + subject + '(?:平时|日常|通常|一般|实际|在日常中|在具体场景中|在面对分歧时|遇到分歧时)?)?(?:会|将|可能)?(?:如何|怎样|怎么|是否(?:会)?|会不会)(?:主动|通常|一般)?(?:(?:处理|应对|解决|面对|回应|协调|安排|分工)(?:分歧|冲突|矛盾|问题|压力|情绪|日常|关系|事情|安排)?|沟通|相处|互动|表达|决策)'
const judgment = /(?:不足以|无法|没法|难以|不能)(?:据此|进一步)?(?:判断|推断|确定|断定|看出|评估|展开|下结论)/.source
const limitedMaterial = new RegExp('^' + materialContext + qualifier + '(?:不足|有限|太少|较少|很少|不多)$')
const boundaryStatements = [
  /(?:只|仅)(?:有|见|包含|记录|能看到)(?:了)?(?:对方|ta)的?(?:发言|消息|回应|记录)?/.source,
  judgment + '(?:' + topic + '|' + questionObject + ')?',
  topic + qualifier + '(?:' + judgment + '|的?(?:证据|线索|材料|样本|信息)不足)',
  /(?:缺少|缺乏|没有|未见|看不到|未出现|未包含|未提供)(?:(?:足够|充分|更多|具体)的?)?(?:(?:你|本人|双方|对方)(?:在具体场景中)?的?)?(?:材料|样本|依据|线索|信息|证据|记录|发言|回应|回复|消息|选择)/.source,
  /(?:你|本人|双方)的?(?:发言|回应|回复|消息)(?:没有出现|未出现|缺失)/.source,
  /(?:你|本人|对方|双方)(?:没有留下|未留下|未提供)(?:自己的)?(?:发言|回应|回复|消息|记录)/.source,
  /(?:暂|暂且)?不(?:展开|判断|推断)/.source,
].map(predicate => new RegExp('^(?:' + materialContext + ')?' + qualifier + predicate + '$', 'i'))
const boundaryHeading = /^(?:(?:材料|样本|观察)边界|(?:材料|边界|范围|补充|局限)?说明)[：:]?$/

function isBoundaryStatement(clause: string) {
  return limitedMaterial.test(clause) || boundaryStatements.some(pattern => pattern.test(clause))
}

function hasObservation(paragraphs: readonly { text: string; heading?: true }[]) {
  // 分句识别材料边界，避免一句「材料有限」掩盖后面的行为推断。
  return paragraphs.some(({ text, heading }) => {
    if (heading && boundaryHeading.test(text.trim())) return false
    return text.split(/[，,。！？!?；;：:\n]|(?:但是|不过|然而|但|却)/u)
      .map(part => part.trim()).some(part => part && !isBoundaryStatement(part))
  })
}

export function sectionsMissingCitations(draft: ReturnType<typeof parseModelInsightMarkdown>) {
  const missing: ('个人观察' | '你们的相处')[] = []
  if (draft.aboutYouPersonalCitationIds.length && draft.relationshipCitationIds.length) return missing
  const visible = extractInsightVisibleDocument(draft)
  if (!draft.aboutYouPersonalCitationIds.length && hasObservation(visible.aboutYouPersonal)) missing.push('个人观察')
  if (!draft.relationshipCitationIds.length && hasObservation(visible.relationship)) missing.push('你们的相处')
  return missing
}
