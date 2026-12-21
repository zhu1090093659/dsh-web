/** @ trigger source: lists squad members and enabled harnesses, and wakes the chosen one on submit. */
import { createElement, type ComponentType, type ReactElement } from 'react'
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type {
  ClientSessionContext,
  CommandClaim,
  InputTriggerCandidate,
  InputTriggerPick,
  InputTriggerServiceContract,
  InputTriggerSource,
  PickOutcome,
} from '@deepseek-ai/dsh-client-ui-input-trigger/client'
import type { AgentsStateView, HarnessProfile, TeamDefinition } from '../protocol.ts'
import type { AgentsTransport } from './host-api.ts'
import { failureOf } from './host-api.ts'
import type { MirrorBridge } from './native-mirror.ts'
import { t } from './locales.ts'
import type { SessionFacesStore } from './session-faces.ts'

export const AGENT_MENTION_SOURCE = 'agents'

export type AgentMentionEntry =
  | {
    readonly kind: 'member'
    readonly handle: string
    readonly name: string
    readonly teamId: string
    readonly teamName: string
    readonly memberId: string
    readonly harnessId?: string
    readonly runtime: string
  }
  | {
    readonly kind: 'harness'
    readonly handle: string
    readonly name: string
    readonly harnessId: string
    readonly runtime: string
  }

function adapterLabelOf(state: AgentsStateView, adapterId: string): string {
  return state.harnessAdapters?.find(adapter => adapter.id === adapterId)?.label ?? adapterId
}

function harnessRuntimeOf(state: AgentsStateView, harnessId: string): string {
  const profile: HarnessProfile | undefined = state.harnesses?.find(candidate => candidate.id === harnessId)
  if (profile === undefined) return 'Harness · ' + harnessId
  return profile.name + ' · ' + adapterLabelOf(state, profile.adapter)
}

function uniqueHandle(base: string, used: Set<string>): string {
  let handle = base
  let suffix = 2
  while (used.has(handle)) {
    handle = base + ' (' + String(suffix) + ')'
    suffix += 1
  }
  used.add(handle)
  return handle
}

/** Build one stable handle per squad member and enabled harness profile. */
export function buildMentionEntries(state: AgentsStateView): AgentMentionEntry[] {
  const teams: readonly TeamDefinition[] = state.teams ?? []
  const harnesses: readonly HarnessProfile[] = state.harnesses ?? []
  const memberNameCounts = new Map<string, number>()
  const harnessNameCounts = new Map<string, number>()
  for (const team of teams) {
    for (const member of team.members) memberNameCounts.set(member.name, (memberNameCounts.get(member.name) ?? 0) + 1)
  }
  for (const profile of harnesses) {
    if (profile.enabled) harnessNameCounts.set(profile.name, (harnessNameCounts.get(profile.name) ?? 0) + 1)
  }
  const used = new Set<string>()
  const entries: AgentMentionEntry[] = []
  for (const team of teams) {
    for (const member of team.members) {
      const duplicated = (memberNameCounts.get(member.name) ?? 0) > 1
      const base = duplicated ? team.name + '/' + member.name : member.name
      const handle = uniqueHandle(base, used)
      const runtime = member.harness === undefined
        ? (member.preset === undefined || member.preset === '' ? 'DSH' : 'DSH · ' + member.preset)
        : harnessRuntimeOf(state, member.harness)
      entries.push({
        kind: 'member',
        handle,
        name: member.name,
        teamId: team.id,
        teamName: team.name,
        memberId: member.id,
        ...(member.harness === undefined ? {} : { harnessId: member.harness }),
        runtime,
      })
    }
  }
  for (const profile of harnesses) {
    if (!profile.enabled) continue
    const collides = (memberNameCounts.get(profile.name) ?? 0) > 0 || (harnessNameCounts.get(profile.name) ?? 0) > 1
    const base = collides ? profile.name + ' (Harness)' : profile.name
    entries.push({
      kind: 'harness',
      handle: uniqueHandle(base, used),
      name: profile.name,
      harnessId: profile.id,
      runtime: 'Harness · ' + adapterLabelOf(state, profile.adapter),
    })
  }
  return entries
}

export function filterMentionEntries(entries: readonly AgentMentionEntry[], query: string): AgentMentionEntry[] {
  const needle = query.trim().toLowerCase()
  if (needle === '') return [...entries]
  const scored: Array<{ entry: AgentMentionEntry; score: number }> = []
  for (const entry of entries) {
    const handle = entry.handle.toLowerCase()
    const name = entry.name.toLowerCase()
    const extra = (entry.kind === 'member' ? entry.teamName + ' ' + entry.runtime : entry.runtime).toLowerCase()
    let score: number
    if (handle === needle) score = 0
    else if (name === needle) score = 1
    else if (handle.startsWith(needle) || name.startsWith(needle)) score = 2
    else if (handle.includes(needle) || name.includes(needle)) score = 3
    else if (extra.includes(needle)) score = 4
    else continue
    scored.push({ entry, score })
  }
  scored.sort((left, right) => left.score - right.score)
  return scored.map(item => item.entry)
}

function AgentMentionIcon({ size = 14 }: { size?: number }): ReactElement {
  return createElement(
    'svg',
    {
      viewBox: '0 0 16 16',
      width: size,
      height: size,
      fill: 'none',
      stroke: 'currentColor',
      strokeWidth: 1.3,
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
      'aria-hidden': true,
    },
    createElement('circle', { cx: 5.6, cy: 5.2, r: 2.1 }),
    createElement('path', { d: 'M1.9 13c0-1.9 1.6-3.2 3.7-3.2s3.7 1.3 3.7 3.2' }),
    createElement('circle', { cx: 11.4, cy: 6.3, r: 1.7 }),
    createElement('path', { d: 'M10.2 10.5c1.9 0 3.3 1.2 3.3 2.9' }),
  )
}

function candidateOf(entry: AgentMentionEntry): InputTriggerCandidate {
  return {
    name: entry.handle,
    label: entry.name,
    description: entry.kind === 'member' ? entry.teamName + ' · ' + entry.runtime : entry.runtime,
    icon: AgentMentionIcon as ComponentType<{ size?: number }>,
    section: t('mention.section'),
    value: JSON.stringify(entry),
  }
}

function parseEntry(value: string | undefined): AgentMentionEntry | undefined {
  if (value === undefined) return undefined
  try {
    const parsed = JSON.parse(value) as Partial<AgentMentionEntry> | null
    if (parsed === null || typeof parsed !== 'object') return undefined
    if (parsed.kind === 'member') {
      if (typeof parsed.handle !== 'string' || typeof parsed.name !== 'string' || typeof parsed.teamId !== 'string' || typeof parsed.teamName !== 'string' || typeof parsed.memberId !== 'string' || typeof parsed.runtime !== 'string') return undefined
      return parsed as AgentMentionEntry
    }
    if (parsed.kind === 'harness') {
      if (typeof parsed.handle !== 'string' || typeof parsed.name !== 'string' || typeof parsed.harnessId !== 'string' || typeof parsed.runtime !== 'string') return undefined
      return parsed as AgentMentionEntry
    }
    return undefined
  } catch {
    return undefined
  }
}

export interface MentionStateCache {
  get(): AgentsStateView | undefined
  set(view: AgentsStateView | undefined): void
  ensure(transport: AgentsTransport, maxAgeMs?: number, signal?: AbortSignal): Promise<AgentsStateView | undefined>
  /** Observe fresh state written by any menu, settings surface or fetch. */
  subscribe?(listener: () => void): () => void
}

export function createMentionStateCache(): MentionStateCache {
  let current: AgentsStateView | undefined
  let fetchedAt = Number.NEGATIVE_INFINITY
  let pending: Promise<AgentsStateView | undefined> | undefined
  const listeners = new Set<() => void>()
  const notify = (): void => { for (const listener of listeners) listener() }
  const load = (transport: AgentsTransport, signal?: AbortSignal): Promise<AgentsStateView | undefined> => {
    if (pending !== undefined) return pending
    const request = transport.state(signal).then(
      (view) => { current = view; fetchedAt = Date.now(); notify(); return view },
      () => undefined,
    ).finally(() => { if (pending === request) pending = undefined })
    pending = request
    return request
  }
  return {
    get: () => current,
    set(view) {
      current = view
      fetchedAt = view === undefined ? Number.NEGATIVE_INFINITY : Date.now()
      notify()
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    ensure(transport, maxAgeMs = 2_000, signal) {
      if (current !== undefined && Date.now() - fetchedAt < maxAgeMs) return Promise.resolve(current)
      return load(transport, signal)
    },
  }
}

export interface AgentMentionDeps {
  readonly transport: AgentsTransport
  readonly faces: SessionFacesStore
  readonly cache: MentionStateCache
  readonly mirrorBridge?: MirrorBridge
}

function uniqueInsensitive(entries: readonly AgentMentionEntry[], handle: string): AgentMentionEntry | undefined {
  const lower = handle.toLowerCase()
  const hits = entries.filter(entry => entry.handle.toLowerCase() === lower)
  return hits.length === 1 ? hits[0] : undefined
}

export function createAgentMentionSource(deps: AgentMentionDeps): InputTriggerSource {
  const claimFor = (entry: AgentMentionEntry, sessionId: string): CommandClaim => ({
    name: 'agent-mention',
    token: '@' + entry.handle + ' ',
    hint: t('mention.hint'),
    submit: async (args, _actx, attachments) => {
      if (attachments.length > 0) return { kind: 'error', text: t('mention.attachmentsUnsupported') }
      const task = args.trim()
      try {
        if (entry.kind === 'harness') {
          if (task === '') return { kind: 'error', text: t('mention.harnessNeedsTask') }
          const result = await deps.transport.nativeLaunch({
            target: { kind: 'harness', harnessId: entry.harnessId },
            firstMessage: task,
          })
          deps.mirrorBridge?.add(result.sessionId)
          const openNative = deps.faces.getSnapshot().openSession
          if (openNative !== undefined) openNative(result.sessionId)
          return { kind: 'success', text: t('mention.nativeOpened', { name: entry.name }) }
        }
        if (entry.harnessId !== undefined) {
          const result = await deps.transport.nativeLaunch({
            target: { kind: 'member', teamId: entry.teamId, memberId: entry.memberId },
            ...(task === '' ? {} : { firstMessage: task }),
          })
          deps.mirrorBridge?.add(result.sessionId)
          const openNative = deps.faces.getSnapshot().openSession
          if (openNative !== undefined) openNative(result.sessionId)
          return { kind: 'success', text: t('mention.nativeOpened', { name: entry.name }) }
        }
        const run = await deps.transport.run(entry.teamId, entry.memberId, task === '' ? undefined : task, sessionId)
        if (run.sessionId === undefined) {
          return { kind: 'error', text: t('mention.harnessNeedsTask') }
        }
        const opener = deps.faces.getSnapshot().openSession
        if (opener !== undefined) {
          try { opener(run.sessionId) } catch { /* A navigation failure does not undo the wake. */ }
        }
        return { kind: 'success', text: t('mention.started', { name: entry.name, session: run.sessionId }) }
      } catch (error) {
        return { kind: 'error', text: failureOf(error).message }
      }
    },
  })
  const findEntry = (state: AgentsStateView, handle: string): AgentMentionEntry | undefined => {
    const entries = buildMentionEntries(state)
    return entries.find(entry => entry.handle === handle) ?? uniqueInsensitive(entries, handle)
  }
  return {
    trigger: '@',
    name: AGENT_MENTION_SOURCE,
    order: -1,
    showGroupTitle: false,
    async candidates(_session: ClientSessionContext, req) {
      const state = await deps.cache.ensure(deps.transport, 2_000, req.signal)
      if (req.signal.aborted || state === undefined) return []
      return filterMentionEntries(buildMentionEntries(state), req.query).map(candidateOf)
    },
    warm() {
      void deps.cache.ensure(deps.transport, 5_000)
    },
    matchSpace(session: ClientSessionContext, token: string): PickOutcome {
      if (!token.startsWith('@')) return undefined
      const state = deps.cache.get()
      if (state === undefined) return undefined
      const entry = findEntry(state, token.slice(1))
      return entry === undefined ? undefined : { claim: claimFor(entry, session.sessionId) }
    },
    async matchClaim(session: ClientSessionContext, token: string, signal: AbortSignal): Promise<CommandClaim | undefined> {
      if (!token.startsWith('@')) return undefined
      const state = await deps.cache.ensure(deps.transport, 2_000, signal)
      if (signal.aborted || state === undefined) return undefined
      const entry = findEntry(state, token.slice(1))
      return entry === undefined ? undefined : claimFor(entry, session.sessionId)
    },
    onPick(pick: InputTriggerPick): PickOutcome {
      const entry = parseEntry(pick.candidate.value)
      if (entry === undefined) return undefined
      if (pick.position === 'leading' && pick.action === 'pick') {
        return { claim: claimFor(entry, pick.session.sessionId) }
      }
      return { text: '@' + entry.handle + ' ' }
    },
  } satisfies InputTriggerSource
}

export function bridgeAgentMention(
  ctx: ClientContext,
  transport: AgentsTransport,
  faces: SessionFacesStore,
  cache: MentionStateCache = createMentionStateCache(),
  mirrorBridge?: MirrorBridge,
): () => void {
  const source = createAgentMentionSource({ transport, faces, cache, ...(mirrorBridge === undefined ? {} : { mirrorBridge }) })
  const disposers: Array<() => void> = []
  const injectFn = (ctx as unknown as {
    inject?: (deps: readonly string[], callback: (scope: ClientContext) => unknown) => { dispose?: () => unknown }
  }).inject
  if (typeof injectFn === 'function') {
    try {
      const fork = injectFn.call(ctx, ['inputTriggers'], (scope) => {
        const service = (scope as unknown as { get?: (name: string) => unknown }).get?.('inputTriggers') as InputTriggerServiceContract | undefined
          ?? (scope as unknown as { inputTriggers?: InputTriggerServiceContract }).inputTriggers
        if (service === undefined || typeof service.registerSource !== 'function') return
        scope.effect(() => service.registerSource(source), 'dsh-agents: @ agent mention source')
      })
      if (fork !== undefined) disposers.push(() => { void fork.dispose?.() })
    } catch { /* The trigger pipeline is optional. */ }
  }
  return () => {
    for (const dispose of disposers.splice(0).reverse()) dispose()
  }
}
