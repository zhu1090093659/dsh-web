import { randomUUID } from 'node:crypto'
import type { Agent, AgentOptions } from '@deepseek-ai/dsh-agent'
import type { SubagentProvider } from '@deepseek-ai/dsh-subagent'
import { AgentsError, isAgentsError } from '../core/errors.ts'
import { parseModelPin } from '../core/model-pin.ts'
import { resolveOfficialSubagentBridge } from '../core/official-subagent-bridge.ts'
import {
  FIRST_MESSAGE_MAX_LENGTH,
  HARNESS_PROMPT_MAX_LENGTH,
  NAME_MAX_LENGTH,
  type HarnessProfile,
  type MemberDefinition,
  type TeamDefinition,
} from '../protocol.ts'
import type { HarnessHostFace } from './harness-service.ts'
import type { HarnessSubagentsFace } from './harness-subagent.ts'
import type { DelegatedMemberSession } from './member-prompt.ts'
import {
  delegatePromptText,
  resolveDelegateTarget,
  type DelegateRequest,
  type DelegateStartResult,
} from './team-delegate.ts'

/** The harness starter seam; HarnessSubagentRuntime provides it with tool-context tagging. */
export interface HarnessDelegateStarter {
  startForTool(
    profile: HarnessProfile,
    request: { readonly description: string; readonly name?: string; readonly prompt: string },
    exec: { readonly parent: Agent; readonly signal: AbortSignal; readonly callId?: string; model?: string; reasoningEffort?: string },
  ): Promise<DelegateStartResult>
}

export interface DelegationSubagentsFace extends Pick<HarnessSubagentsFace, 'startActivation'> {
  getProvider?(name: string): SubagentProvider | undefined
  resolveMaxDepth?(configured?: number | 'provider-managed'): number | undefined
}

export interface DelegationContext {
  readonly parent: Agent
  readonly signal: AbortSignal
  readonly callId?: string
}

export interface DelegationRuntimeOptions {
  readonly view: () => { readonly teams: readonly TeamDefinition[] }
  readonly harness?: () => HarnessHostFace | undefined
  readonly harnessStarter?: () => HarnessDelegateStarter | undefined
  readonly hasOwnAdapter?: (adapterId: string) => boolean
  readonly subagents: () => DelegationSubagentsFace | undefined
  readonly resolvePreset?: (preset: string) => Promise<string | undefined>
  /** Bind a Host-started DSH teammate session to its member for the rest of its host-process lifetime. */
  readonly bindMemberSession?: (binding: DelegatedMemberSession) => () => void
  /** Reserve the local child session id before activation, so its first system-prompt assembly already carries the brief. */
  readonly newSessionId?: () => string
  /** The in-process spawn provider registered by the base bundle. */
  readonly providerName?: string
}

const DEFAULT_DELEGATE_PROVIDER = 'spawn'

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function optionalText(value: unknown, field: string): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (trimmed === '') return undefined
  if (trimmed.length > NAME_MAX_LENGTH) {
    throw new AgentsError('invalid-request', 'the ' + field + ' is ' + String(trimmed.length) + ' characters and the cap is ' + String(NAME_MAX_LENGTH))
  }
  return trimmed
}

/** Starts one resolved squad member or harness profile with the same seams the native delegation uses. */
export class AgentsDelegationRuntime {
  private readonly options: DelegationRuntimeOptions

  constructor(options: DelegationRuntimeOptions) {
    this.options = options
  }

  async delegate(request: DelegateRequest, context: DelegationContext): Promise<DelegateStartResult> {
    const rawTarget = typeof request.target === 'string' ? request.target.trim() : ''
    if (rawTarget === '') throw new AgentsError('invalid-request', 'a delegation target must not be blank')
    const task = typeof request.prompt === 'string' ? request.prompt.trim() : ''
    if (task === '') throw new AgentsError('invalid-request', 'a delegation task must not be blank')
    if (task.length > FIRST_MESSAGE_MAX_LENGTH) {
      throw new AgentsError('invalid-request', 'the task is ' + String(task.length) + ' characters and the cap is ' + String(FIRST_MESSAGE_MAX_LENGTH))
    }
    const description = optionalText(request.description, 'description')
    const name = optionalText(request.name, 'name')
    const harness = this.options.harness?.()
    let harnesses: readonly HarnessProfile[] = []
    if (harness !== undefined) {
      try { harnesses = harness.profiles() } catch { harnesses = [] }
    }
    const target = resolveDelegateTarget(rawTarget, { teams: this.options.view().teams, harnesses })
    if (target.kind === 'member' && target.member.harness === undefined) {
      return await this.startMember(target.team, target.member, task, description, name, context)
    }
    const profile = target.kind === 'harness' ? target.profile : this.profileFor(target.member, harness)
    const member = target.kind === 'member' ? target.member : undefined
    return await this.startHarness(profile, member, task, description, name, request.executionMode, context)
  }

  private profileFor(member: MemberDefinition, harness: HarnessHostFace | undefined): HarnessProfile {
    if (harness === undefined) throw new AgentsError('harness-adapter-unavailable', 'this deployment serves no harness host service')
    const id = member.harness as string
    const profile = harness.get(id)
    if (profile === undefined) throw new AgentsError('harness-not-found', 'no harness profile has the id "' + id + '"')
    return profile
  }

  private async startMember(
    team: TeamDefinition,
    member: MemberDefinition,
    task: string,
    description: string | undefined,
    name: string | undefined,
    context: DelegationContext,
  ): Promise<DelegateStartResult> {
    const subagents = this.options.subagents()
    if (subagents === undefined) {
      throw new AgentsError('session-create-failed', 'this deployment serves no subagent runtime, so squad member "' + member.name + '" cannot start as a teammate')
    }
    const providerName = this.options.providerName ?? DEFAULT_DELEGATE_PROVIDER
    const provider = subagents.getProvider?.(providerName)
    if (subagents.getProvider !== undefined && provider === undefined) {
      throw new AgentsError('session-create-failed', 'this deployment registers no "' + providerName + '" subagent provider, so squad member "' + member.name + '" cannot start as a teammate')
    }
    if (provider !== undefined) {
      if (provider.continuable !== true || provider.inheritsParentContext) {
        throw new AgentsError('session-create-failed', 'subagent provider "' + providerName + '" cannot start a fresh continuable teammate')
      }
      if (member.preset !== undefined && provider.capabilities.agentPreset !== true) {
        throw new AgentsError('session-create-failed', 'subagent provider "' + providerName + '" cannot compose member preset "' + member.preset + '"')
      }
    }
    const route = parseModelPin(member.model)
    if (member.model !== undefined && route === undefined) {
      throw new AgentsError('model-pin-invalid', 'member "' + member.name + '" pins the model "' + member.model + '" which is not a usable route')
    }
    if (route !== undefined && provider !== undefined && provider.capabilities.agentOptions !== true) {
      throw new AgentsError('session-create-failed', 'subagent provider "' + providerName + '" cannot apply the model pin of member "' + member.name + '"')
    }
    let agentPreset: string | undefined
    if (member.preset !== undefined) {
      agentPreset = this.options.resolvePreset === undefined ? member.preset : await this.options.resolvePreset(member.preset)
    }
    const agentOptions: AgentOptions | undefined = route === undefined
      ? undefined
      : {
          ...(route.provider === undefined ? {} : { provider: route.provider }),
          model: route.model,
          ...(member.reasoningEffort === undefined ? {} : { reasoningEffort: member.reasoningEffort as AgentOptions['reasoningEffort'] }),
        }
    const maxDepth = subagents.resolveMaxDepth?.()
    if (maxDepth !== undefined && provider !== undefined && provider.capabilities.depthLimit !== true) {
      throw new AgentsError('session-create-failed', 'subagent provider "' + providerName + '" cannot enforce the host delegation depth')
    }
    const prompt = delegatePromptText(member.brief, task)
    const label = description ?? member.name
    const childId = (this.options.newSessionId?.() ?? randomUUID()) as NonNullable<Parameters<DelegationSubagentsFace['startActivation']>[0]['childId']>
    let release = this.bindMemberSession(team, member, childId)
    try {
      const started = await subagents.startActivation({
        provider: providerName,
        label,
        ...(name === undefined ? {} : { name }),
        childId,
        prompt: [{ type: 'text', text: prompt }],
        parent: context.parent,
        ...(agentPreset === undefined ? {} : { agentPreset }),
        ...(agentOptions === undefined ? {} : { agentOptions }),
        ...(maxDepth === undefined ? {} : { maxDepth }),
        signal: context.signal,
        delivery: 'parent',
      })
      if (started.childId !== undefined && started.childId !== childId) {
        release()
        release = this.bindMemberSession(team, member, started.childId)
      }
      return { name: started.name }
    } catch (error) {
      release()
      if (isAgentsError(error)) throw error
      throw new AgentsError('session-create-failed', 'squad member "' + member.name + '" could not start as a teammate: ' + describe(error))
    }
  }

  private bindMemberSession(team: TeamDefinition, member: MemberDefinition, sessionId: string): () => void {
    return this.options.bindMemberSession?.({ sessionId, teamId: team.id, memberId: member.id }) ?? (() => undefined)
  }

  private async startHarness(
    profile: HarnessProfile,
    member: MemberDefinition | undefined,
    task: string,
    description: string | undefined,
    name: string | undefined,
    executionMode: 'session' | 'one-shot' | undefined,
    context: DelegationContext,
  ): Promise<DelegateStartResult> {
    const harness = this.options.harness?.()
    if (harness === undefined) throw new AgentsError('harness-adapter-unavailable', 'this deployment serves no harness host service')
    const stored = harness.get(profile.id)
    if (stored === undefined) throw new AgentsError('harness-not-found', 'no harness profile has the id "' + profile.id + '"')
    if (!stored.enabled) throw new AgentsError('harness-disabled', 'the harness profile "' + stored.name + '" is disabled')
    const prompt = delegatePromptText(member?.brief, task)
    if (prompt.length > HARNESS_PROMPT_MAX_LENGTH) {
      throw new AgentsError('invalid-request', 'the harness prompt is ' + String(prompt.length) + ' characters and the cap is ' + String(HARNESS_PROMPT_MAX_LENGTH))
    }
    const label = description ?? member?.name ?? stored.name
    const subagents = this.options.subagents()
    const hasOwnAdapter = this.options.hasOwnAdapter !== undefined
      ? this.options.hasOwnAdapter(stored.adapter)
      : harness.adapterLabel(stored.adapter) !== undefined
    const bridge = resolveOfficialSubagentBridge({
      profile: stored,
      ...(executionMode === undefined ? {} : { executionMode }),
      hasOwnAdapter,
      hasProvider: providerName => subagents?.getProvider?.(providerName) !== undefined,
      overrides: {
        ...(member?.model === undefined ? {} : { model: member.model }),
        ...(member?.reasoningEffort === undefined ? {} : { reasoningEffort: member.reasoningEffort }),
      },
    })
    if (bridge.useOfficial && bridge.provider !== undefined && subagents !== undefined) {
      try {
        const started = await subagents.startActivation({
          provider: bridge.provider,
          label,
          ...(name === undefined ? {} : { name }),
          prompt: [{ type: 'text', text: prompt }],
          parent: context.parent,
          ...(stored.cwd === undefined || stored.cwd.trim() === '' ? {} : { cwd: stored.cwd }),
          signal: context.signal,
          delivery: 'parent',
        })
        return { name: started.name }
      } catch (error) {
        if (isAgentsError(error)) throw error
        throw new AgentsError('harness-start-failed', 'harness "' + stored.name + '" could not start via official provider "' + bridge.provider + '": ' + describe(error))
      }
    }
    if (!hasOwnAdapter) {
      throw new AgentsError('harness-adapter-unavailable', 'no harness adapter "' + stored.adapter + '" is registered for profile "' + stored.name + '"')
    }
    const starter = this.options.harnessStarter?.()
    if (starter === undefined) throw new AgentsError('harness-adapter-unavailable', 'the harness subagent runtime is unavailable')
    try {
      return await starter.startForTool(stored, {
        description: label,
        ...(name === undefined ? {} : { name }),
        prompt,
      }, {
        parent: context.parent,
        signal: context.signal,
        ...(context.callId === undefined ? {} : { callId: context.callId }),
        ...(member?.model === undefined ? {} : { model: member.model }),
        ...(member?.reasoningEffort === undefined ? {} : { reasoningEffort: member.reasoningEffort }),
      })
    } catch (error) {
      if (isAgentsError(error)) throw error
      throw new AgentsError('harness-start-failed', 'harness "' + stored.name + '" could not start: ' + describe(error))
    }
  }
}
