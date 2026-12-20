import Button from '../ui/button'
import { ChevronRight } from 'lucide-react'
import { aggregateRelationships } from '../../shared/insight-overview'
import { dimensionKeys, type InsightDimensions } from '../../shared/conversation-insights'
import { personalityDimensions, predictionText } from '../personality-dimensions'
import type { OverviewData } from './types'

export type RelationshipObservation = { taskId: string; title: string; counterpartName?: string; dimensions: InsightDimensions; sourceReports?: { id: string; title: string }[] }

function relationshipContext(relations: RelationshipObservation[]) {
  const contacts = [...new Set(relations.flatMap(item => item.counterpartName ? [item.counterpartName] : []))]
  const sources = relations.filter(item => !item.counterpartName).map(item => `「${item.title}」`)
  return [
    contacts.length && `与${contacts.join('、')}相处时`,
    sources.length && `在${sources.join('、')}${sources.length === 1 ? '这段' : '这些'}聊天中`,
  ].filter(Boolean).join('，以及')
}

export function relationshipPreferences(observations: RelationshipObservation[]) {
  const result: NonNullable<OverviewData['preferences']> = {}
  const aggregate = aggregateRelationships(observations)
  for (const key of dimensionKeys) {
    const direction = aggregate[key]
    const dimension = personalityDimensions[key]
    if (direction === null) {
      const observed = observations.find(item => item.dimensions[key])
      result[dimension.id] = { status: 'unknown', ...(observed && { reason: '再有一段关系提供这一维的观察，即可汇总。' }) }
      continue
    }
    const contexts = [...key].flatMap((letter, index) => {
      const sources = observations.filter(item => item.dimensions[key] === letter)
      return sources.length ? [`${relationshipContext(sources)}，你${index === 0 ? dimension.leftContext : dimension.rightContext}。`] : []
    })
    result[dimension.id] = direction === 'tie'
      ? { status: 'split', contexts }
      : { status: 'known', leaning: direction === key[0] ? 'left' : 'right', context: contexts.join('') }
  }
  return result
}

export function RelationshipObservations({ observations, onRead }: {
  observations: RelationshipObservation[]; onRead: (id: string, triggerId: string) => void
}) {
  if (!observations.length) return null
  return <section className="relationship-observations" aria-labelledby="relationship-heading">
    <h2 id="relationship-heading">你在不同关系中的表现</h2>
    {Object.values(aggregateRelationships(observations)).every(value => value === null) && <p>各维度暂难汇总，至少需要两段关系提供同一维度的观察。</p>}
    {observations.map(item => <div key={item.taskId}><Button className="overview-memory-link" type="text"
      id={`overview-memory-${item.taskId}`} onClick={event => onRead(item.taskId, event.currentTarget.id)}>
      <span className="overview-memory-source"><strong>{relationshipContext([item])}</strong>
        {item.counterpartName && item.title !== item.counterpartName && item.title !== '我和' + item.counterpartName &&
          <small>{item.title}</small>}
      </span>
      <span className="overview-memory-type">你的倾向 <b>{predictionText(item.dimensions)}</b></span>
      <ChevronRight aria-hidden="true" />
    </Button>
      {!!item.sourceReports?.length && <div className="overview-insight-sources" aria-label="来源报告">
        {item.sourceReports.map(report => <Button type="link" key={report.id} id={`overview-report-${item.taskId}-${report.id}`}
          onClick={event => onRead(report.id, event.currentTarget.id)}>{report.title} #{report.id}</Button>)}
      </div>}
    </div>)}
  </section>
}
