import type { Context } from '@deepseek-ai/cordis'
import { readProviderTogglesSync, type ProviderSkillIdentity } from './provider-toggles.ts'

export const SKILL_TOOL_NAME = 'skill'

export interface SkillSummaryLike {
  readonly name: string
  readonly provider?: string
  readonly invocation?: {
    readonly modelInvocable?: boolean
    readonly userInvocable?: boolean
  }
}

export interface SkillGatePolicyInput {
  readonly selection?: unknown
  readonly defaultSelection?: unknown
  readonly skills: readonly SkillSummaryLike[]
  readonly disabledProviders?: readonly ProviderSkillIdentity[]
}

export interface SkillGatePolicy {
  readonly allowedNames: readonly string[]
  readonly removeSkillTool: boolean
}

export function skillsChosenOff(selection: unknown, defaultSelection: unknown): boolean {
  if (Array.isArray(selection)) return selection.length === 0
  return (selection === undefined || selection === null) && defaultSelection === 'none'
}

function identityKey(provider: string, name: string): string {
  return JSON.stringify([provider, name])
}

function disabledIdentityKeys(disabled: readonly ProviderSkillIdentity[]): ReadonlySet<string> {
  return new Set(disabled.map(entry => identityKey(entry.provider, entry.name)))
}

export function modelEnabledSkillMap(
  skills: readonly SkillSummaryLike[],
  disabledProviders: readonly ProviderSkillIdentity[] = [],
): Map<string, string> {
  const off = disabledIdentityKeys(disabledProviders)
  const out = new Map<string, string>()
  for (const skill of skills) {
    if (typeof skill?.name !== 'string' || skill.name === '') continue
    if (skill.invocation?.modelInvocable !== true) continue
    const provider = skill.provider ?? ''
    if (off.has(identityKey(provider, skill.name))) continue
    out.set(skill.name, provider)
  }
  return out
}

export function allModelInvocableProviderMap(skills: readonly SkillSummaryLike[]): Map<string, string> {
  const out = new Map<string, string>()
  for (const skill of skills) {
    if (typeof skill?.name !== 'string' || skill.name === '') continue
    if (skill.invocation?.modelInvocable !== true) continue
    out.set(skill.name, skill.provider ?? '')
  }
  return out
}

export function resolveSkillGatePolicy(input: SkillGatePolicyInput): SkillGatePolicy {
  const enabled = modelEnabledSkillMap(input.skills, input.disabledProviders ?? [])
  let allowed: string[]
  if (Array.isArray(input.selection)) {
    allowed = [...new Set(input.selection.filter((name): name is string => typeof name === 'string' && enabled.has(name)))].sort()
  } else if (skillsChosenOff(input.selection, input.defaultSelection)) {
    allowed = []
  } else {
    allowed = [...enabled.keys()].sort()
  }
  return { allowedNames: allowed, removeSkillTool: allowed.length === 0 }
}

const SKILL_BULLET_RE = /^- `([^`]+)`: /u

export function filterSkillCatalogText(text: string, allowed: ReadonlySet<string>, removeSkillTool: boolean): string {
  if (removeSkillTool) {
    return [
      '<system-reminder>',
      'No skills are enabled for this session; the skill tool is unavailable.',
      '',
      '<available_skills>',
      '</available_skills>',
      '</system-reminder>',
    ].join('\n')
  }
  const out: string[] = []
  for (const line of text.split('\n')) {
    const match = SKILL_BULLET_RE.exec(line)
    if (match !== null && !allowed.has(match[1] ?? '')) continue
    out.push(line)
  }
  return out.join('\n')
}

export function filterSkillCatalogMessages<T extends { readonly content?: unknown; readonly source?: unknown }>(
  messages: readonly T[],
  allowed: ReadonlySet<string>,
  removeSkillTool: boolean,
): readonly T[] {
  let changed = false
  const next = messages.map((message) => {
    const source = message.source as { readonly kind?: unknown } | undefined
    if (source?.kind !== 'skill-catalog' || !Array.isArray(message.content)) return message
    let contentChanged = false
    const content = (message.content as readonly unknown[]).map((block) => {
      const part = block as { readonly type?: unknown; readonly text?: unknown } | undefined
      if (part?.type !== 'text' || typeof part.text !== 'string') return block
      const text = filterSkillCatalogText(part.text, allowed, removeSkillTool)
      if (text === part.text) return block
      contentChanged = true
      return { ...part, text }
    })
    if (!contentChanged) return message
    changed = true
    return { ...message, content } as T
  })
  return changed ? next : messages
}

interface SkillSnapshotLike {
  readonly skills?: readonly SkillSummaryLike[]
}

interface SkillRegistryLike {
  snapshot(options?: { readonly scope?: unknown; readonly cwd?: string }): Promise<SkillSnapshotLike>
}

interface ToolExecutionLike {
  readonly name?: string
  readonly arguments?: unknown
  readonly agent?: unknown
}

interface ScopedToolsLike {
  restrict?(filter: { readonly deny?: string[] }): () => void
  guard?(guard: (exec: ToolExecutionLike) => string | undefined): () => void
}

interface AgentLike {
  readonly ctx?: {
    get?(name: string, strict?: boolean): unknown
    readonly tools?: ScopedToolsLike
  }
  readonly session?: {
    readonly header?: { readonly cwd?: unknown }
  }
}

interface GateContextShape {
  on?(event: string, listener: (...args: never[]) => unknown, options?: unknown): unknown
  get?(name: string, strict?: boolean): unknown
  effect?(fn: () => unknown, label?: string): unknown
  readonly logger?: { warn?(message: string): void }
  readonly tools?: ScopedToolsLike
}

interface ScopeGateState {
  allowed: Set<string>
  modelProviders: Map<string, string>
  removeSkillTool: boolean
  ready: boolean
  mask?: () => void
  seq: number
  lastSkills?: readonly SkillSummaryLike[]
}

export interface SkillGateRuntimeOptions {
  readonly dshHome: string
  readonly registry: SkillRegistryLike
  readonly defaultSelection?: 'auto' | 'none'
  readonly selectionFor?: (agent: unknown) => unknown
}

export interface SkillGateHandle {
  refresh(): Promise<void>
  syncAgent(agent: unknown): Promise<void>
  dispose(): void
}

function scopedToolsOf(agent: AgentLike | undefined): ScopedToolsLike | undefined {
  const agentCtx = agent?.ctx
  if (agentCtx === undefined || agentCtx === null) return undefined
  if (typeof agentCtx.get === 'function') {
    try {
      const bound = agentCtx.get('tools', false)
      if (bound !== undefined && bound !== null) return bound as ScopedToolsLike
    } catch {
    }
  }
  return agentCtx.tools
}

function createState(): ScopeGateState {
  return {
    allowed: new Set(),
    modelProviders: new Map(),
    removeSkillTool: false,
    ready: false,
    seq: 0,
  }
}

export function installSkillGate(ctx: Context, options: SkillGateRuntimeOptions): SkillGateHandle {
  const host = ctx as unknown as GateContextShape
  const dshHome = options.dshHome
  const registry = options.registry
  const states = new Map<object, ScopeGateState>()
  const globalState = createState()
  const disposers: Array<() => void> = []
  let tail: Promise<void> = Promise.resolve()
  let disposed = false

  const warn = (message: string): void => {
    try {
      host.logger?.warn?.(`dsh-skill-explorer skill gate: ${message}`)
    } catch {
    }
  }

  const toolsService = (): ScopedToolsLike | undefined => {
    try {
      const viaGet = host.get?.('tools', false)
      if (viaGet !== undefined && viaGet !== null) return viaGet as ScopedToolsLike
    } catch {
    }
    return host.tools
  }

  const applyMask = (agent: unknown, st: ScopeGateState, removeSkillTool: boolean): void => {
    if (!removeSkillTool) {
      const lift = st.mask
      st.mask = undefined
      if (lift !== undefined) {
        try {
          lift()
        } catch (error) {
          warn(`lifting the skill tool restriction failed: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
      return
    }
    if (st.mask !== undefined) return
    const scoped = scopedToolsOf(agent as AgentLike | undefined)
    if (typeof scoped?.restrict !== 'function') return
    try {
      const dispose = scoped.restrict({ deny: [SKILL_TOOL_NAME] })
      if (typeof dispose === 'function') st.mask = dispose
    } catch (error) {
      warn(`restricting the skill tool failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  const computeState = (st: ScopeGateState, skills: readonly SkillSummaryLike[], selection: unknown): SkillGatePolicy => {
    const disabled = readProviderTogglesSync(dshHome).disabled
    const policy = resolveSkillGatePolicy({
      selection,
      defaultSelection: options.defaultSelection,
      skills,
      disabledProviders: disabled,
    })
    st.allowed = new Set(policy.allowedNames)
    st.modelProviders = allModelInvocableProviderMap(skills)
    st.removeSkillTool = policy.removeSkillTool
    st.ready = true
    st.lastSkills = skills
    return policy
  }

  const syncAgentInner = async (agent: unknown): Promise<void> => {
    if (disposed || (typeof agent !== 'object' || agent === null)) return
    const key = agent as object
    let st = states.get(key)
    if (st === undefined) {
      st = createState()
      states.set(key, st)
    }
    const seq = ++st.seq
    const cwd = (agent as AgentLike).session?.header?.cwd
    const lookup = {
      scope: agent,
      ...(typeof cwd === 'string' && cwd !== '' ? { cwd } : {}),
    }
    let skills: readonly SkillSummaryLike[]
    try {
      const snapshot = await registry.snapshot(lookup)
      skills = Array.isArray(snapshot?.skills) ? snapshot.skills : []
    } catch (error) {
      warn(`skill discovery failed; using last known catalog: ${error instanceof Error ? error.message : String(error)}`)
      skills = st.lastSkills ?? []
    }
    if (disposed || st.seq !== seq || states.get(key) !== st) return
    const policy = computeState(st, skills, options.selectionFor?.(agent))
    applyMask(agent, st, policy.removeSkillTool)
  }

  const syncGlobalInner = async (): Promise<void> => {
    if (disposed) return
    try {
      const snapshot = await registry.snapshot({})
      if (disposed) return
      computeState(globalState, Array.isArray(snapshot?.skills) ? snapshot.skills : [], undefined)
    } catch (error) {
      warn(`global skill discovery failed: ${error instanceof Error ? error.message : String(error)}`)
      if (!globalState.ready) {
        globalState.allowed = new Set()
        globalState.removeSkillTool = true
        globalState.ready = true
      }
    }
  }

  const refreshOnce = async (): Promise<void> => {
    const agents = liveAgents()
    await Promise.all([...agents.map(agent => syncAgentInner(agent)), syncGlobalInner()])
  }

  const liveAgents = (): unknown[] => {
    try {
      const registryAgents = host.get?.('agents', false) as { list?(): unknown[] } | undefined
      const listed = registryAgents?.list?.()
      return Array.isArray(listed) ? listed : []
    } catch {
      return []
    }
  }

  const enqueue = (task: () => Promise<void>): Promise<void> => {
    if (disposed) return Promise.resolve()
    const run = tail.then(async () => {
      if (!disposed) await task()
    })
    tail = run.catch((error: unknown) => {
      warn(`refresh failed: ${error instanceof Error ? error.message : String(error)}`)
    })
    return run.catch((error: unknown) => {
      warn(`refresh failed: ${error instanceof Error ? error.message : String(error)}`)
    })
  }

  const guard = (exec: ToolExecutionLike): string | undefined => {
    if (exec?.name !== SKILL_TOOL_NAME) return undefined
    const args = typeof exec.arguments === 'object' && exec.arguments !== null
      ? exec.arguments as { readonly name?: unknown }
      : undefined
    const name = typeof args?.name === 'string' ? args.name : ''
    if (name === '') return undefined

    const agent = exec.agent
    const knownAgent = typeof agent === 'object' && agent !== null ? agent as object : undefined
    if (knownAgent !== undefined && !states.has(knownAgent) && !disposed) {
      void enqueue(() => syncAgentInner(agent))
    }
    const st = knownAgent !== undefined ? states.get(knownAgent) : undefined
    const effective = st ?? globalState
    if (!effective.ready) {
      return 'SKILL_WHITELIST_UNAVAILABLE: session skill whitelist is not ready; skill loading is refused'
    }
    const provider = effective.modelProviders.get(name)
    if (provider !== undefined) {
      const key = identityKey(provider, name)
      const disabled = readProviderTogglesSync(dshHome).disabled
      if (disabledIdentityKeys(disabled).has(key)) {
        return `SKILL_DISABLED: skill "${name}" is disabled for model invocation in the skill center`
      }
    }
    if (effective.allowed.has(name)) return undefined
    return `SKILL_NOT_IN_WHITELIST: skill "${name}" is not in this session's enabled skill whitelist and cannot be loaded`
  }

  const disposeAll = (): void => {
    if (disposed) return
    disposed = true
    for (const st of states.values()) {
      const lift = st.mask
      st.mask = undefined
      if (lift !== undefined) {
        try {
          lift()
        } catch {
        }
      }
    }
    states.clear()
    for (const dispose of disposers.splice(0)) {
      try {
        dispose()
      } catch {
      }
    }
  }

  const tools = toolsService()
  if (typeof tools?.guard === 'function') {
    try {
      const disposeGuard = tools.guard(guard)
      if (typeof disposeGuard === 'function') disposers.push(disposeGuard)
    } catch (error) {
      warn(`registering the skill guard failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  if (typeof host.on === 'function') {
    const addListener = (event: string, listener: (...args: never[]) => unknown, opts?: unknown): void => {
      try {
        const dispose = opts === undefined ? host.on?.(event, listener) : host.on?.(event, listener, opts)
        if (typeof dispose === 'function') disposers.push(dispose as () => void)
      } catch (error) {
        warn(`subscribing to ${event} failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    addListener('agent/created', (async (payload: unknown) => {
      const agent = (payload as { agent?: unknown } | undefined)?.agent
      await enqueue(() => syncAgentInner(agent))
      return undefined
    }) as (...args: never[]) => unknown, { global: true })
    addListener('agent/disposed', ((payload: unknown) => {
      const agent = (payload as { agent?: unknown } | undefined)?.agent
      if (typeof agent !== 'object' || agent === null) return
      const st = states.get(agent)
      states.delete(agent)
      if (st !== undefined) st.seq += 1
      const lift = st?.mask
      if (st !== undefined) st.mask = undefined
      if (lift !== undefined) {
        try {
          lift()
        } catch {
        }
      }
    }) as (...args: never[]) => unknown)
    addListener('skills/change', async () => {
      await enqueue(refreshOnce)
    }, { global: true })
    addListener('agent/pre-step', (async (payload: unknown, next: () => Promise<unknown>) => {
      const decision = await next() as { kind?: string; messages?: unknown } | undefined
      if (decision === undefined || decision.kind === 'reject' || !Array.isArray(decision.messages) || disposed) return decision
      const agent = (payload as { agent?: unknown } | undefined)?.agent
      const st = typeof agent === 'object' && agent !== null ? states.get(agent) : undefined
      const source = st?.ready === true ? st : globalState
      if (!source.ready) return decision
      const messages = filterSkillCatalogMessages(decision.messages as Array<{ content?: unknown; source?: unknown }>, source.allowed, source.removeSkillTool)
      return messages === decision.messages ? decision : { ...decision, messages }
    }) as (...args: never[]) => unknown, { prepend: true })
  }

  if (typeof host.effect === 'function') {
    try {
      host.effect(() => disposeAll, 'skill-explorer: skill gate')
    } catch {
    }
  }

  void enqueue(refreshOnce)

  return {
    refresh: () => enqueue(refreshOnce),
    syncAgent: (agent: unknown) => enqueue(() => syncAgentInner(agent)),
    dispose: disposeAll,
  }
}
