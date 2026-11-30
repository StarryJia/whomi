import { observeSubscription } from './subscription-request'
import OpenAI from 'openai'
import { isProviderTimeout, modelTimeout } from '../agent/model-timeout'
import { isContextLimitCode, modelContextLimit } from '../../src/shared/model-limits'
import { BoundaryError } from '../../src/shared/desktop-validation'
import type { RuntimeRunner, RuntimeResult } from './ai-service'

export type CherrySubscription = 'grok-cli' | 'copilot'
export const grokBaseUrl = 'https://cli-chat-proxy.grok.com/v1'
export const copilotBaseUrl = 'https://api.githubcopilot.com'
export type RuntimeAccess = { token:string; baseUrl:string }

export function subscriptionHeaders(provider: CherrySubscription, model: string, appVersion = '0.0.0'): Record<string, string> {
  return provider === 'grok-cli' ? {'User-Agent':'Whomi/' + appVersion,'x-grok-client-identifier':'whomi','x-grok-client-version':appVersion,'x-xai-token-auth':'xai-grok-cli',
    'x-authenticateresponse':'authenticate-response','x-grok-client-mode':'interactive','x-grok-model-override':model} : { 'User-Agent':'Whomi' }
}

export function cherryAccountRunner(provider: CherrySubscription, access: (id: string, signal: AbortSignal) => Promise<RuntimeAccess>, request: typeof fetch, appVersion = '0.0.0'): RuntimeRunner {
  return { async run(input, { signal, onText, log }) {
    const isGrok = provider === 'grok-cli', model = input.model
    if (model.planProvider !== provider || !model.planAccount || model.baseUrl.replace(/\/+$/, '') !== (isGrok ? grokBaseUrl : copilotBaseUrl) ||
      model.protocol !== (isGrok ? 'openai-responses' : 'openai-completions')) throw new BoundaryError('INVALID_MODEL','请重新选择此账户的模型。')
    const credential = await access(model.planAccount, signal)
    const observed = observeSubscription(input, credential.token, signal, request, log)
    const client = new OpenAI({ apiKey:credential.token, baseURL:credential.baseUrl, organization:null, project:null, fetch:observed.fetch, fetchOptions:{redirect:'error'}, maxRetries:0,
      logLevel:'off', defaultHeaders:subscriptionHeaders(provider, model.model, appVersion) })
    const history = (input.history ?? []).map(item => ({role:item.role,content:item.text}))
    const messages = [...history,{role:'user' as const,content:input.prompt}]
    const startedAt = Date.now()
    let text = '', firstTokenMs: number | undefined
    function append(delta: string) {
      if (!delta) return
      firstTokenMs ??= Date.now()-startedAt
      text += delta
      onText(text)
    }
    function finish(inputTokens?: number,outputTokens?: number, limited = false): RuntimeResult {
      if (!text.trim() && !limited) throw new BoundaryError('ACCOUNT_INCOMPLETE','未收到完整回答，请重试。')
      const completedAt=Date.now(),durationMs=completedAt-startedAt
      return observed.finish({...(limited ? {stopReason:'length' as const} : {}),text,checkpoint:'',usage:{startedAt,completedAt,durationMs,firstTokenMs,
        ...(inputTokens === undefined ? {} : {inputTokens,totalInputTokens:inputTokens}),
        ...(outputTokens === undefined ? {} : {outputTokens,outputTokensPerSecond:outputTokens/Math.max(.001,durationMs/1000)}),
        ...(inputTokens === undefined || outputTokens === undefined ? {incomplete:true} : {})}})
    }
    try {
      if (isGrok) {
        const events = await client.responses.create({model:model.model,stream:true,store:false,instructions:input.systemPrompt,
          ...(input.outputTokenLimit === undefined ? {} : { max_output_tokens: input.outputTokenLimit }),
          input:messages,include:['reasoning.encrypted_content']},{signal})
        for await (const event of events) {
          observed.stream(event)
          if (event.type==='response.output_text.delta') append(event.delta)
          else if (event.type==='response.completed' && event.response.status==='completed') return finish(event.response.usage?.input_tokens,event.response.usage?.output_tokens)
          else if (event.type==='response.incomplete' && event.response.incomplete_details?.reason==='max_output_tokens') return finish(event.response.usage?.input_tokens,event.response.usage?.output_tokens,true)
          else if ((event.type==='response.failed' && isContextLimitCode(event.response.error?.code)) || (event.type==='error' && isContextLimitCode(event.code))) throw modelContextLimit()
          else if (input.purpose === 'insight' && ((event.type === 'response.failed' && isProviderTimeout({ code: event.response.error?.code })) || (event.type === 'error' && isProviderTimeout({ code: event.code })))) throw modelTimeout()
          else if (event.type==='response.failed' || event.type==='response.incomplete' || event.type==='error') break
        }
      } else {
        const events = await client.chat.completions.create({model:model.model,stream:true,stream_options:{include_usage:true},
          ...(input.outputTokenLimit === undefined ? {} : { max_completion_tokens: input.outputTokenLimit }),
          messages:[{role:'system',content:input.systemPrompt},...messages]},{signal})
        let complete=false, limited=false, usage: OpenAI.CompletionUsage | null | undefined
        for await (const event of events) {
          observed.stream(event)
          const choice=event.choices[0]
          if (choice?.delta?.content) append(choice.delta.content)
          if (choice?.finish_reason) { complete=choice.finish_reason==='stop'; limited=choice.finish_reason==='length' }
          usage=event.usage ?? usage
        }
        if ((complete || limited) && !signal.aborted) return finish(usage?.prompt_tokens,usage?.completion_tokens,limited)
      }
    } catch(error) {
      if (signal.aborted) throw observed.failed(signal.reason)
      if (error instanceof BoundaryError) throw observed.failed(error)
      let mapped = new BoundaryError('ACCOUNT_REQUEST','模型请求失败，请检查连接后重试。')
      if (error instanceof OpenAI.APIError) {
        if (input.purpose === 'insight' && isProviderTimeout(error)) mapped = modelTimeout()
        else if (isContextLimitCode(error.code)) mapped = modelContextLimit()
        else if (error.status===401 || error.status===403) mapped = new BoundaryError('ACCOUNT_ACCESS','请重新登录并核对此模型的使用权限。')
      }
      throw observed.failed(mapped, error)
    }
    throw observed.failed(new BoundaryError('ACCOUNT_INCOMPLETE','未收到完整回答，请重试。'))
  }}
}
