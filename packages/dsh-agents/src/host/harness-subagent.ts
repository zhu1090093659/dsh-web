import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import { defineTool, ToolContextUnavailableError, type ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { SubagentActivationSpec, SubagentProvider, SubagentResult, SubagentRun } from '@deepseek-ai/dsh-subagent'
import { HARNESS_PROMPT_MAX_LENGTH, derivedHarnessToolName, type HarnessLiveSessionView, type HarnessProfile } from '../protocol.ts'
import { withHarnessOverrides } from '../core/definition.ts'
import type { HarnessAdapterRegistry } from './harness-adapter.ts'
import type { HarnessTurnOutcome } from './harness-driver.ts'
import {
  HARNESS_DIAGNOSTIC_MAX_BYTES,
  boundHarnessText,
  type HarnessRunHandle,
  type HarnessRunInput,
  type HarnessRunOutcome,
} from './harness-runner.ts'
import type { HarnessSessionHandle, StartHarnessSessionOptions } from './harness-session.ts'

export const HARNESS_PROVIDER_PREFIX = 'agents-harness:'

export function harnessProviderName(profileId: string): string {
  return HARNESS_PROVIDER_PREFIX + profileId
}

export interface StartedSubagent {
  readonly name: string
  readonly childId?: string
}

export interface HarnessSubagentsFace {
  registerProvider(provider: SubagentProvider): () => void
  startActivation(spec: SubagentActivationSpec): Promise<StartedSubagent>
  getProvider?(name: string): SubagentProvider | undefined
  resolveMaxDepth?(configured?: number | 'provider-managed'): number | undefined
  rootOf?(caller: Agent): Agent
}

export interface HarnessToolsFace {
  register(tool: ToolDefinition): () => void
}

export interface HarnessSubagentRuntimeOptions {
  profiles: () => HarnessProfile[]
  adapters: HarnessAdapterRegistry
  startRun: (profile: HarnessProfile, input: HarnessRunInput) => Promise<HarnessRunHandle>
  supportsProtocol?: (profile: HarnessProfile) => boolean
  openSession?: (profile: HarnessProfile, options?: StartHarnessSessionOptions) => Promise<HarnessSessionHandle>
  runTurn?: (sessionId: string, prompt: string, signal?: AbortSignal) => Promise<HarnessTurnOutcome>
  cancelSession?: (id: string) => Promise<HarnessLiveSessionView>
  closeSession?: (id: string) => Promise<void>
  tagActivation?: (query: { callId?: string; parentSessionId?: string }, activationName: string) => void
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

function settleWithin(value: Promise<unknown>, ms: number): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => { resolve(false) }, ms)
    timer.unref?.()
    value.then(() => { clearTimeout(timer); resolve(true) }, () => { clearTimeout(timer); resolve(true) })
  })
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
  private readonly toolContext = new AsyncLocalStorage<{ parentSessionId: string; callId?: string; model?: string; reasoningEffort?: string }>()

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
          disposeTool = tools.register(this.buildTool(profile))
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
    const openSession = this.options.openSession
    const runTurn = this.options.runTurn
    const cancelSession = this.options.cancelSession
    const closeSession = this.options.closeSession
    const supportsProtocol = this.options.supportsProtocol
    const toolContext = this.toolContext
    // Pre-alpha.1 hosts read capabilities.outputSchema during admission; variable indirection avoids alpha.1 excess-property checks on the removed key.
    const capabilities = { agentOptions: false, agentPreset: false, outputSchema: false, depthLimit: false }
    return {
      name: providerName,
      capabilities,
      inheritsParentContext: false,
      async start(request): Promise<SubagentRun> {
        request.signal.throwIfAborted()
        const prompt = promptTextOf(request.prompt)
        const context = toolContext.getStore()
        const effective = withHarnessOverrides(profile, context)
        if (supportsProtocol?.(effective) === true && openSession !== undefined && runTurn !== undefined) {
          const handle = await openSession(effective, {
            baseCwd: request.cwd,
            ...(context?.parentSessionId === undefined ? {} : { parentSessionId: context.parentSessionId }),
            ...(context?.callId === undefined ? {} : { callId: context.callId }),
          })
          const id = randomUUID() as unknown as SubagentRun['id']
          let outcome: Promise<HarnessTurnOutcome>
          try {
            outcome = runTurn(handle.id, prompt, request.signal)
          } catch (error) {
            outcome = Promise.reject(error)
          }
          const result = outcome.then(toSubagentResult)
          let disposing: Promise<void> | undefined
          return {
            id,
            result,
            dispose: async (): Promise<void> => {
              if (disposing === undefined) {
                disposing = (async (): Promise<void> => {
                  try { await cancelSession?.(handle.id) } catch { /* A closed session needs no cancel. */ }
                  if (await settleWithin(result, 6_000)) return
                  try { await closeSession?.(handle.id) } catch { /* The host may already have dropped it. */ }
                  await settleWithin(result, 2_000)
                })()
              }
              await disposing
            },
          }
        }
        const handle = await startRun(effective, { prompt, cwd: request.cwd, signal: request.signal })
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

  /** Shared by the per-profile tool and dsh-agents delegation, keeping call context tagging. */
  async startForTool(
    profile: HarnessProfile,
    request: { readonly description: string; readonly name?: string; readonly prompt: string },
    exec: { readonly parent: Agent; readonly signal: AbortSignal; readonly callId?: string; readonly model?: string; readonly reasoningEffort?: string },
  ): Promise<{ name: string }> {
    const subagents = this.activeSubagents
    if (subagents === undefined) throw new ToolContextUnavailableError('the harness subagent runtime is no longer available')
    if (request.prompt.length > HARNESS_PROMPT_MAX_LENGTH) {
      throw new Error('the harness prompt is ' + request.prompt.length + ' characters and the cap is ' + HARNESS_PROMPT_MAX_LENGTH)
    }
    const callId = exec.callId
    const activation = await this.toolContext.run(
      {
        parentSessionId: exec.parent.id,
        ...(callId === undefined ? {} : { callId }),
        ...(exec.model === undefined ? {} : { model: exec.model }),
        ...(exec.reasoningEffort === undefined ? {} : { reasoningEffort: exec.reasoningEffort }),
      },
      () => subagents.startActivation({
        provider: harnessProviderName(profile.id),
        label: request.description,
        ...(request.name === undefined || request.name === '' ? {} : { name: request.name }),
        prompt: [{ type: 'text', text: request.prompt }],
        parent: exec.parent,
        signal: exec.signal,
        delivery: 'parent',
      }),
    )
    if (callId !== undefined) this.options.tagActivation?.({ callId, parentSessionId: exec.parent.id }, activation.name)
    return { name: activation.name }
  }

  private buildTool(profile: HarnessProfile): ToolDefinition {
    const toolName = derivedHarnessToolName(profile.id)
    const adapter = this.options.adapters.get(profile.adapter)
    const target = profile.transport === 'ssh'
      ? ' on the remote dsh-ssh host "' + String(profile.sshHost) + '"'
      : ' on this machine'
    const streaming = this.options.supportsProtocol?.(profile) === true
      && this.options.openSession !== undefined && this.options.runTurn !== undefined
    const description = 'Delegate a self-contained task to the external CLI harness "' + profile.name + '" (' + (adapter?.label ?? profile.adapter) + ')' + target
      + '. It runs the CLI in its own process with its own model and credentials; it does not share this conversation\'s context.'
      + (streaming
        ? ' The tool starts the run and returns its name immediately; the run streams live progress into its own view, where the user can send follow-ups and cancel, while the runtime delivers the final result as a subagent completion notice. This external run does not accept model send_message follow-ups.'
        : ' The tool runs the CLI to completion and delivers its result as a subagent completion notice.')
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
        const callId = typeof exec.callId === 'string' && exec.callId !== '' ? exec.callId : undefined
        const started = await this.startForTool(profile, {
          description: args.description,
          ...(args.name === undefined ? {} : { name: args.name }),
          prompt: args.prompt,
        }, {
          parent,
          signal: exec.signal,
          ...(callId === undefined ? {} : { callId }),
        })
        return { kind: 'activation' as const, name: started.name }
      },
    })
  }

  private warn(message: string, error?: unknown): void {
    if (this.options.warn !== undefined) this.options.warn(message, error)
  }
}
