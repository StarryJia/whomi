import type { ThinkingLevel } from './thinking'
import type { SubscriptionProviderId } from './chatgpt-plan'
import type { ModelProtocol } from './model-protocol'
import type { InsightCitationInput, InsightCitationWindow, InsightExportResult, InsightReport, InsightReportSummary, InsightScope, InsightScopeInput, InsightScopePreview } from './conversation-insights'

export type AiUsage = { inputTokens?: number; totalInputTokens?: number; outputTokens?: number; cacheReadTokens?: number; cacheWriteTokens?: number; outputTokensPerSecond?: number; firstTokenMs?: number; durationMs?: number; startedAt?: number; completedAt?: number; incomplete?: boolean }
export type AnalysisUsage = AiUsage & { cacheReadTokensIncomplete?: boolean; cacheWriteTokensIncomplete?: boolean }
export type AiModel = { thinkingLevels?: ThinkingLevel[]; planProvider?: SubscriptionProviderId; planAccount?: string; id: string; label: string; model: string; baseUrl: string; protocol?: ModelProtocol; contextWindow: number | null; maxTokens: number | null; maxInputTokens?: number | null; version: number; enabled: boolean; hasCredential: boolean }
export type SaveAiModel = Omit<AiModel, 'version' | 'hasCredential' | 'planAccount' | 'planProvider'> & { apiKey?: string }
export type AiSkill = { id: string; label: string; version: string }
export type AiState = 'queued' | 'running' | 'completed' | 'stopped' | 'failed' | 'interrupted'
export type ResumeAnalysisModel = { modelId: string; version: number; thinkingLevel?: ThinkingLevel }
export type PrepareAnalysisInput = InsightScopeInput & { modelId: string; thinkingLevel?: ThinkingLevel }
export type AnalysisPreparation = { thinkingLevel?: ThinkingLevel; token: string; conversationId: string; title: string; selfName: string; scope?: InsightScope; timezone?: string; totalMessages: number; analyzableMessages: number; snapshotMaxId: string; expiresAt: number; model: AiModel }
export type AnalysisTask = { thinkingLevel?: ThinkingLevel; id: string; conversationId: string; conversationTitle?: string; counterpartName?: string; title?: string; scope?: InsightScope; timezone?: string; insightContentRevision?: string; insightSelfFingerprint?: string; elapsedMs?: number; elapsedSampledAtMs?: number; modelId: string; modelIdentity?: AiModelIdentity; createdAtMs?: number | null; completedAtMs?: number | null; sourceStartTimeMs?: number | null; sourceEndTimeMs?: number | null; pinned?: boolean; state: AiState; analyzedMessages: number; totalMessages: number; skippedMessages: number; usage: AnalysisUsage; error?: string; failureOperationId?: string; failureAtMs?: number; reportSummary?: InsightReportSummary; valid: boolean; restartRequired?: boolean; eventSequence: number }
export type AiModelIdentity = Pick<AiModel, 'id' | 'version' | 'label' | 'model'>
export type AiTurn = { thinkingLevel?: ThinkingLevel; id: string; threadId: string; requestId: string; prompt: string; referenceIds: string[]; modelId: string; modelIdentity?: AiModelIdentity; skillId?: string; text: string; state: AiState; attempt: number; usage: AiUsage; error?: string; eventSequence: number }
export type AiThreadSummary = { pinned?: boolean; id: string; conversationId: string; title: string; createdAtMs: number; updatedAtMs: number }
export type AiThread = AiThreadSummary & { turns: AiTurn[] }
export type AiEvent = { kind: 'analysis'; snapshot: AnalysisTask } | { kind: 'analysis-deleted'; taskId: string; conversationId: string } | { kind: 'turn'; snapshot: AiTurn }
export type AiMethods = {
  listModels(): Promise<(AiModel & { insightThinkingLevels?: ThinkingLevel[] })[]>
  saveModel(input: SaveAiModel): Promise<AiModel>
  testModel(modelId: string): Promise<void>
  listSkills(): Promise<AiSkill[]>
  previewInsightScope(input: InsightScopeInput): Promise<InsightScopePreview>
  prepareAnalysis(input: PrepareAnalysisInput): Promise<AnalysisPreparation>
  discardAnalysisPreparation(token: string): Promise<void>
  confirmAnalysis(input: { token: string; requestId: string }): Promise<AnalysisTask>
  getAnalysis(taskId: string): Promise<AnalysisTask>
  listAnalyses(conversationId?: string): Promise<AnalysisTask[]>
  arrangeAnalysis(change: import('./desktop-api').ListArrangement): Promise<void>
  renameAnalysis(input: { taskId: string; title: string }): Promise<AnalysisTask>
  deleteAnalysis(taskId: string): Promise<void>
  stopAnalysis(taskId: string): Promise<AnalysisTask>
  continueAnalysis(taskId: string, replacement?: ResumeAnalysisModel): Promise<AnalysisTask>
  exportReport(taskId: string): Promise<InsightExportResult>
  getReport(taskId: string): Promise<InsightReport>
  readInsightCitation(input: InsightCitationInput): Promise<InsightCitationWindow>
  openThread(conversationId: string): Promise<AiThread>
  listThreads(conversationId: string): Promise<AiThreadSummary[]>
  createThread(conversationId: string): Promise<AiThread>
  arrangeThread(conversationId: string, change: import('./desktop-api').ListArrangement): Promise<void>
  deleteThread(conversationId: string, threadId: string): Promise<void>
  getThread(threadId: string): Promise<AiThread>
  sendTurn(input: { threadId: string; requestId: string; prompt: string; referenceIds: string[]; modelId: string; skillId?: string; thinkingLevel?: ThinkingLevel }): Promise<AiTurn>
  retryTurn(turnId: string): Promise<AiTurn>
  stopTurn(turnId: string): Promise<AiTurn>
}
export type AiApi = AiMethods & { onEvent(listener: (event: AiEvent) => void): () => void }
export const aiChannels = { call: 'whomi:ai-call', event: 'whomi:ai-event' } as const
