import { randomUUID } from 'node:crypto'
import { defineTool, ToolContextUnavailableError, type ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { SubagentActivationSpec, SubagentProvider, SubagentResult, SubagentRun } from '@deepseek-ai/dsh-subagent'
import { HARNESS_PROMPT_MAX_LENGTH, derivedHarnessToolName, type HarnessProfile } from '../protocol.ts'
import type { HarnessAdapterRegistry } from './harness-adapter.ts'
import {
  HARNESS_DIAGNOSTIC_MAX_BYTES,
  boundHarnessText,
  type HarnessRunHandle,
  type HarnessRunInput,
  type HarnessRunOutcome,
} from './harness-runner.ts'

export const HARNESS_PROVIDER_PREFIX = 'agents-harness:'

export function harnessProviderName(profileId: string): string {
  return HARNESS_PROVIDER_PREFIX + profileId
}

export interface HarnessSubagentsFace {
  registerProvider(provider: SubagentProvider): () => void
  startActivation(spec: SubagentActivationSpec): Promise<{ name: string }>
}

export interface HarnessToolsFace {
  register(tool: ToolDefinition): () => void
}

export interface HarnessSubagentRuntimeOptions {
  profiles: () => HarnessProfile[]
  adapters: HarnessAdapterRegistry
  startRun: (profile: HarnessProfile, input: HarnessRunInput) => Promise<HarnessRunHandle>
  subagents?: () => HarnessSubagentsFace | undefined
  tools?: () => HarnessToolsFace | undefined
  warn?: (message: string, error?: unknown) => void
}

function promptTextOf(blocks: readonly ContentBlock[]): string {
  const parts: string[] = []
  for (const block of blocks) {
    if (block.type !== 'text') throw new Error('the harness provider accepts text prompts only')
    parts.push(block.text)
  }
  const prompt = parts.join('\n')
  if (prompt.length > HARNESS_PROMPT_MAX_LENGTH) {
    throw new Error('the harness prompt is ' + prompt.length + ' characters and the cap is ' + HARNESS_PROMPT_MAX_LENGTH)
  }
  return prompt
}

function toSubagentResult(outcome: HarnessRunOutcome): SubagentResult {
  const output: ContentBlock[] = outcome.text === '' ? [] : [{ type: 'text', text: outcome.text }]
  if (outcome.ok) return { output, stopReason: 'completed' }
  const fallback = outcome.aborted ? 'the harness run was cancelled' : 'the harness run failed'
  return {
    output,
    stopReason: outcome.aborted ? 'aborted' : 'error',
    diagnostic: boundHarnessText(outcome.error ?? fallback, HARNESS_DIAGNOSTIC_MAX_BYTES),
  }
}

/** Publishes one external subagent provider and one model tool per enabled harness profile. */
export class HarnessSubagentRuntime {
  private readonly options: HarnessSubagentRuntimeOptions
  private disposers: Array<() => void> = []
  private attached: HarnessSubagentsFace | undefined
  private activeSubagents: HarnessSubagentsFace | undefined

  constructor(options: HarnessSubagentRuntimeOptions) {
    this.options = options
  }

  attachSubagents(face: HarnessSubagentsFace | undefined): void {
    this.attached = face
    this.sync()
  }

  sync(): void {
    this.clear()
    const subagents = this.attached ?? this.options.subagents?.()
    if (subagents === undefined) return
    let profiles: HarnessProfile[]
    try {
      profiles = this.options.profiles()
    } catch (error) {
      this.warn('the harness ledger is unavailable; no harness subagent tools were registered', error)
      return
    }
    const tools = this.options.tools?.()
    this.activeSubagents = subagents
    for (const profile of profiles) {
      if (!profile.enabled) continue
      const adapter = this.options.adapters.get(profile.adapter)
      if (adapter === undefined) {
        this.warn('harness profile "' + profile.id + '" names adapter "' + profile.adapter + '" which is not installed')
        continue
      }
      let disposeProvider: (() => void) | undefined
      try {
        disposeProvider = subagents.registerProvider(this.buildProvider(profile))
      } catch (error) {
        this.warn('the harness subagent provider for profile "' + profile.id + '" could not be registered', error)
        continue
      }
      let disposeTool: (() => void) | undefined
      if (tools !== undefined) {
        try {
          disposeTool = tools.register(this.buildTool(profile, subagents))
        } catch (error) {
          this.warn('the harness subagent tool for profile "' + profile.id + '" could not be registered', error)
          disposeProvider()
          continue
        }
      }
      this.disposers.push(disposeProvider)
      if (disposeTool !== undefined) this.disposers.push(disposeTool)
    }
  }

  clear(): void {
    for (const dispose of this.disposers.splice(0).reverse()) {
      try { dispose() } catch { /* Withdrawal tolerates an already released registration. */ }
    }
    this.activeSubagents = undefined
  }

  dispose(): void {
    this.clear()
    this.attached = undefined
  }

  /** A provider name the model tool calls; the profile is captured at sync time. */
  private buildProvider(profile: HarnessProfile): SubagentProvider {
    const providerName = harnessProviderName(profile.id)
    const startRun = this.options.startRun
    return {
      name: providerName,
      capabilities: { agentOptions: false, agentPreset: false, outputSchema: false, depthLimit: false },
      inheritsParentContext: false,
      async start(request): Promise<SubagentRun> {
        request.signal.throwIfAborted()
        const prompt = promptTextOf(request.prompt)
        const handle = await startRun(profile, { prompt, cwd: request.cwd, signal: request.signal })
        const id = randomUUID() as unknown as SubagentRun['id']
        const result = handle.result.then(toSubagentResult)
        let disposing: Promise<void> | undefined
        return {
          id,
          result,
          dispose: async (): Promise<void> => {
            if (disposing === undefined) {
              disposing = (async (): Promise<void> => {
                await handle.cancel()
                await result.then(() => undefined, () => undefined)
              })()
            }
            await disposing
          },
        }
      },
    }
  }

  private buildTool(profile: HarnessProfile, subagents: HarnessSubagentsFace): ToolDefinition {
    const providerName = harnessProviderName(profile.id)
    const toolName = derivedHarnessToolName(profile.id)
    const adapter = this.options.adapters.get(profile.adapter)
    const target = profile.transport === 'ssh'
      ? ' on the remote dsh-ssh host "' + String(profile.sshHost) + '"'
      : ' on this machine'
    const description = 'Delegate a self-contained task to the external CLI harness "' + profile.name + '" (' + (adapter?.label ?? profile.adapter) + ')' + target
      + '. It runs the CLI in its own process with its own model and credentials; it does not share this conversation\'s context and accepts no follow-up messages.'
      + ' The tool starts the run and returns its name immediately; the runtime delivers the result as a subagent completion notice.'
      + ' Use description as the short display label, name to address the run, and prompt as the complete task text.'
    return defineTool({
      name: toolName,
      host: 'independent',
      description,
      parameters: {
        description: { type: 'string', required: true, description: 'A short (3-5 word) description of the delegated task, for display.' },
        name: { type: 'string', description: 'Optional short name for the subagent: lower-case letters, digits, and hyphens, starting with a letter, at most 32 characters.' },
        prompt: { type: 'string', required: true, description: 'The complete, self-contained task for the harness. It does not share this conversation\'s context, so include everything it needs. At most ' + String(HARNESS_PROMPT_MAX_LENGTH) + ' characters.' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            kind: { type: 'string', required: true, const: 'activation' },
            name: { type: 'string', required: true },
          },
        },
        render: (_args, value) => [{ type: 'text', text: 'started subagent ' + value.name }],
        presentationMeta: (_args, value) => ({ kind: value.kind, name: value.name }),
      },
      isConcurrencySafe: () => true,
      execute: async (args, exec) => {
        const parent = exec.agent
        if (parent === undefined) throw new ToolContextUnavailableError('a harness delegation tool requires a calling agent (exec.agent was undefined)')
        if (this.activeSubagents !== subagents) throw new ToolContextUnavailableError('the harness subagent runtime is no longer available')
        if (args.prompt.length > HARNESS_PROMPT_MAX_LENGTH) {
          throw new Error('the harness prompt is ' + args.prompt.length + ' characters and the cap is ' + HARNESS_PROMPT_MAX_LENGTH)
        }
        const activation = await subagents.startActivation({
          provider: providerName,
          label: args.description,
          ...(args.name === undefined || args.name === '' ? {} : { name: args.name }),
          prompt: [{ type: 'text', text: args.prompt }],
          parent,
          signal: exec.signal,
          delivery: 'parent',
        })
        return { kind: 'activation' as const, name: activation.name }
      },
    })
  }

  private warn(message: string, error?: unknown): void {
    if (this.options.warn !== undefined) this.options.warn(message, error)
  }
}
