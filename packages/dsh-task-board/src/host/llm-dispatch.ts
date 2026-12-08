import { ReasoningEffortId, type GenerateOptions, type LlmCallConfig, type LlmRuntime, type StreamChunk } from '@deepseek-ai/dsh-llm'

export type OneShotRequest = Pick<GenerateOptions, 'messages' | 'signal'> & Pick<GenerateOptions, 'system'>

export interface OneShotCallConfig {
  provider: string
  model: string
  reasoningEffort?: string
  temperature?: number
  maxTokens?: number
}

type PreparedRuntime = LlmRuntime & { prepareCall?: LlmRuntime['prepareCall'] }

export async function openOneShotStream(
  llm: LlmRuntime,
  config: OneShotCallConfig,
  request: OneShotRequest,
): Promise<AsyncIterable<StreamChunk>> {
  const call: LlmCallConfig = {
    provider: config.provider,
    model: config.model,
    ...(config.reasoningEffort === undefined ? {} : { reasoningEffort: ReasoningEffortId(config.reasoningEffort) }),
    ...(config.temperature === undefined ? {} : { temperature: config.temperature }),
    ...(config.maxTokens === undefined ? {} : { maxTokens: config.maxTokens }),
  }
  const runtime = llm as PreparedRuntime
  if (typeof runtime.prepareCall !== 'function') {
    return llm.stream({ ...call, ...request } as GenerateOptions)
  }
  const prepared = await runtime.prepareCall(call, request.signal)
  return prepared.stream({ ...prepared.config, ...request })
}
