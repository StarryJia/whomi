// The interactive desktop preview runs the same renderer with no native bridge.
import { createRoot } from 'react-dom/client'
import App from '../../App'
import { api, feedback, failNext, simulate } from '../style-lab/mock'
import { conversation, overview, prepareStory, records, sampleRange } from '../style-lab/fixtures'
import type { DesktopApi } from '../../shared/desktop-api'
import type { ImportSnapshot } from '../../shared/import-contract'
import '../../desktop-ui.css'

const samples = [
  { name: '沈遥', title: '一起去看木刻展', topic: '先挑最想看的展厅',
    lines: ['周日想看木刻展，又怕排队。', '我看了平面图，可以先去二楼。', '我最想看的是套色木刻。', '就在二楼，到时从东边的楼梯上去。'],
    observation: '你把展览的平面图变成了一条可以一起走的路线。', focus: '你听到对方最想看的作品后，才定下第一站。' },
  { name: '陈思', title: '雨天的午饭', topic: '把见面地点移到地铁站旁',
    lines: ['外面雨好大，我没带伞。', '要不要改在地铁口那家面馆？', '好，出站不用淋雨。', '那我在一号口等你。'],
    observation: '听到朋友没带伞，你先想到了她出站的那段路。', focus: '你提议在地铁口吃饭，让她不必淋雨。' },
]
let job: ImportSnapshot
let counter = 0
const listeners = new Set<(value: ImportSnapshot) => void>()
const emptyJob = (jobId: string): ImportSnapshot => ({
  jobId, status: 'removed', discovery: null, candidates: [], results: [], issues: [],
  counts: { seen: 0, validRecords: 0, invalidRecords: 0 }, inserted: 0, duplicates: 0,
})
const sampleFiles = async () => [{ token: 'sample', displayName: '周末的约定.json', kind: 'file' as const }]
const client: DesktopApi = {
  ...api,
  async listConversations(input) {
    const page = await api.listConversations(input)
    for (const row of page.items) {
      const range = sampleRange(row.id, row.messageCount)
      row.firstSentAtMs = range.sourceStartTimeMs
      row.lastSentAtMs = range.sourceEndTimeMs
    }
    return page
  },
  chooseSources: sampleFiles, acceptDroppedFiles: sampleFiles,
  async confirmSelf(id, owner) { await simulate(); await api.confirmSelf(id, owner) },
  onImport(fn) { listeners.add(fn); return () => listeners.delete(fn) },
  async prepareImport() {
    job = {
      ...emptyJob(String(++counter)), status: 'awaiting_confirmation',
      discovery: { entries: [{ entryId: 'sample', displayName: '周末的约定.json', formatId: 'chatlab' }], unrecognized: [], issues: [] },
    }
    return job.jobId
  },
  async getImport(id) {
    if (job?.jobId !== id || job.results.some(row => row.conversationId && !records.some(item => item.id === row.conversationId))) return emptyJob(id)
    return structuredClone(job)
  },
  async cancelImport(id) { job = { ...emptyJob(id), status: 'cancelled' } },
  async startImport(request) {
    const active = job
    if (request.kind === 'commit') {
      const results = (request.plan.candidateIds ?? []).map(candidateId => ({ candidateId, status: 'committing' as const,
        conversationId: null, inserted: 0, duplicates: 0, committedAt: null, issues: [], summaryFailed: false }))
      listeners.forEach(fn => fn(structuredClone({ ...job, status: 'committing', results })))
    }
    await simulate()
    await new Promise(resolve => setTimeout(resolve, request.kind === 'stage' ? 420 : 1000))
    if (job !== active) return active.jobId
    if (request.kind === 'stage') {
      job.status = 'awaiting_commit'
      job.candidates = samples.map(({ name, lines }, i) => ({
        candidateId: String(i + 4), title: name, entryId: 'sample', sourceKey: name, formatId: 'chatlab', parserVersion: 'example',
        identity: { platform: 'example', conversationKey: name, namespace: 'example', ownerKey: 'me' },
        members: [], kind: 'direct', fingerprint: null, issues: [], status: 'staged',
        counts: { seen: lines.length, validRecords: lines.length, invalidRecords: 0 },
      }))
    } else {
      for (const id of request.plan.candidateIds ?? []) {
        const story = samples[Number(id) - 4]
        const exists = records.some(item => item.id === id)
        if (!exists) {
          records.push(conversation(story, Number(id) - 1))
          prepareStory({ ...story, dimensions: { EI: 'I', SN: 'S', TF: 'F', JP: 'J' } }, Number(id) - 1)
          await api.confirmSelf(id, null)
        }
        const count = story.lines.length
        const inserted = exists ? 0 : count, duplicates = count - inserted
        job.results.push({ candidateId: id, conversationId: id, status: exists ? 'duplicate' : 'saved',
          inserted, duplicates, committedAt: Date.now(), summaryFailed: false, issues: [] })
        job.inserted += inserted
        job.duplicates += duplicates
      }
      job.status = 'completed'
    }
    return job.jobId
  },
}

// External sites, file selection and paid requests are unavailable in this local example.
for (const type of ['click', 'auxclick']) document.addEventListener(type, event => {
  if (event.target instanceof Element && event.target.closest('a[href^="http"], input[type=file]')) event.preventDefault()
}, true)
for (const type of ['dragover', 'drop']) window.addEventListener(type, event => event.preventDefault())
window.addEventListener('keydown', event => {
  if (event.altKey && event.shiftKey && event.code === 'KeyF') failNext(true)
})
window.whomi = { ...client, appVersion: import.meta.env.VITE_WHOMI_PREVIEW_VERSION }
const question = {
  id: 'rehearsal', title: '许棠担心明天的排练时，你更想怎么帮她？',
  context: '她担心越讲越快。你提议先听一遍开头，帮她计时。',
  source: overview.discoveries[0].sources[1],
  options: [
    { id: 'listen', title: '先听她讲', description: '让她有机会试一次' },
    { id: 'time', title: '帮她把握时间', description: '一起找到合适的语速' },
    { id: 'stay', title: '陪她一会儿', description: '让她知道有人在听' },
  ],
}
createRoot(document.getElementById('root')!).render(
  <App client={client} importApi={client} overview={overview} saveFeedback={feedback}
    clarificationQuestion={question} clarificationAdapter={{
      async submit() { await feedback(); return { answerId: 'demo', persistence: 'preview' } },
      async withdraw() { await feedback(); return { persistence: 'preview' } },
    }} />
)
