/**
 * The controller reads the live session projection and roster; only the
 * restore target is remembered for the current page visit.
 */

import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type { AgentPresetRoster } from '@deepseek-ai/dsh-agent-preset-registry/types'
import type { ISessions } from '@deepseek-ai/dsh-api-session-controller/client'
import { mainViewSessionId } from './main-session.ts'
import type { RemoteResult } from '@deepseek-ai/dsh-api-remotes/client'
import { createSnapshotStore, type SnapshotStore } from '@deepseek-ai/dsh-client-store'
import { LIANGSHEN_PRESET_ID, isActionable, leverState, restoreTarget, type LeverFacts, type LeverState } from '../core/lever.ts'
import type { LiangShenKey } from './locales.ts'

export type LeverError =
  | { kind: 'locked' }
  | { kind: 'missing' }
  /** A lost Remote answer may follow a committed switch, so timeout ends the busy state. */
  | { kind: 'timeout' }
  | { kind: 'failed'; reason: string }

export const SELECT_TIMEOUT_MS = 10_000

/** Registry and plugin settings can both change the roster this lever reads. */
export const ROSTER_SETTINGS_ENTRY_IDS: readonly string[] = ['agent-preset-registry', 'web-ui-liangshen', 'liangshen']

export interface LeverSnapshot {
  state: LeverState
  restoreLabel: string
  busy: boolean
  error?: LeverError
  burst: number
}

export interface AgentPresetRemote {
  list(): Promise<RemoteResult<AgentPresetRoster>>
  select(sessionId: string, agentPreset: string): Promise<RemoteResult<string>>
  composed?(sessionId: string): Promise<RemoteResult<string | null>>
}

type RosterRow = AgentPresetRoster['presets'][number] & { readonly nameKey?: string }

export interface LeverFace {
  store: SnapshotStore<LeverSnapshot>
  pull: () => void
  push: () => void
  t: (key: LiangShenKey, vars?: Record<string, string | number>) => string
}

type Translator = (key: LiangShenKey, vars?: Record<string, string | number>) => string

function presetOf(session: { projectionValues?: Record<string, unknown> } | undefined): string | undefined {
  const value = session?.projectionValues?.['agentPreset']
  return typeof value === 'string' ? value : undefined
}

export class LeverController {
  private readonly store: SnapshotStore<LeverSnapshot>

  /**
   * Resolve services defensively: an uninjected service must leave the lever
   * inert instead of taking down the plugin.
   */
  private readonly sessions: ISessions | undefined

  private readonly remote: AgentPresetRemote | undefined

  private rows: readonly RosterRow[] = []

  private unavailableRows: readonly RosterRow[] = []

  private previous: string | undefined

  private loading = false

  private readonly selectTimeoutMs: number

  private readonly disposers: (() => void)[] = []

  private cachedFace: LeverFace | undefined

  /** Cache the translator only after a successful lookup so a late locale can bind. */
  private cachedTranslate: Translator | undefined

  constructor(private readonly ctx: ClientContext, options: LeverControllerOptions = {}) {
    this.selectTimeoutMs = options.selectTimeoutMs ?? SELECT_TIMEOUT_MS
    this.sessions = readService<ISessions>(() => (ctx as unknown as { sessions: ISessions }).sessions)
    this.remote = readService<AgentPresetRemote>(
      () => (ctx as unknown as { remote: { agentPresets: AgentPresetRemote } }).remote.agentPresets,
    )
    this.store = createSnapshotStore<LeverSnapshot>({
      state: 'off',
      restoreLabel: '',
      busy: false,
      burst: 0,
    })
  }

  snapshot(): SnapshotStore<LeverSnapshot> {
    return this.store
  }

  start(): void {
    const list = this.sessions?.list
    if (list !== undefined) {
      this.disposers.push(list.subscribe(() => { this.refresh() }))
    }
    const remote = readService<{ $on?: (event: string, listener: (ns: string) => void) => () => void }>(
      () => (this.ctx as unknown as { remote: { $on: (event: string, listener: (ns: string) => void) => () => void } }).remote,
    )
    if (typeof remote?.$on === 'function') {
      this.disposers.push(remote.$on('settings/document-updated', (ns: string) => {
        if (ROSTER_SETTINGS_ENTRY_IDS.includes(ns)) void this.load()
      }))
    }
    this.refresh()
    if (this.remote !== undefined) void this.load()
  }

  dispose(): void {
    for (const dispose of this.disposers.splice(0)) dispose()
  }

  face(): LeverFace {
    const cached = this.cachedFace
    if (cached !== undefined) return cached
    const face: LeverFace = {
      store: this.store,
      pull: () => { void this.toggle('down') },
      push: () => { void this.toggle('up') },
      t: (key, vars) => {
        const translate = this.translate()
        return translate === undefined ? key : translate(key, vars)
      },
    }
    this.cachedFace = face
    return face
  }

  private translate(): Translator | undefined {
    const cached = this.cachedTranslate
    if (cached !== undefined) return cached
    const bound = readService<Translator>(() => this.ctx.locale.bind('liangshen'))
    if (typeof bound !== 'function') return undefined
    this.cachedTranslate = bound
    return bound
  }

  async load(): Promise<void> {
    if (this.loading) return
    const remote = this.remote
    if (remote === undefined) return
    this.loading = true
    try {
      const result = await remote.list()
      if (result.ok) {
        this.rows = result.value.presets as readonly RosterRow[]
        const extra = (result.value as AgentPresetRoster & { unavailable?: readonly RosterRow[] }).unavailable
        this.unavailableRows = Array.isArray(extra) ? extra : []
      }
    } catch {
    } finally {
      this.loading = false
      this.refresh()
    }
  }

  refresh(): void {
    const facts = this.facts()
    const snapshot = this.store.getSnapshot()
    const state = leverState(facts)
    // Resolve a restore label only for blank sessions; locked and missing states
    // never use it and should not pay for DOM or storage reads.
    const restoreLabel = facts.blank ? this.restoreLabelOf(facts) : ''
    if (snapshot.state === state && snapshot.restoreLabel === restoreLabel) return
    this.store.set({ ...snapshot, state, restoreLabel })
  }

  private restoreLabelOf(facts: LeverFacts): string {
    const target = restoreTarget(facts)
    return target === undefined ? '' : this.labelOf(target)
  }

  private async toggle(direction: 'down' | 'up'): Promise<void> {
    const snapshot = this.store.getSnapshot()
    if (snapshot.busy) return
    const remote = this.remote
    if (remote === undefined) return
    const facts = this.facts()
    if (!isActionable(leverState(facts))) return
    const target = direction === 'down' ? LIANGSHEN_PRESET_ID : restoreTarget(facts)
    const sessionId = this.currentSessionId()
    if (target === undefined || sessionId === undefined) return
    if (facts.agentPreset === target) {
      this.refresh()
      return
    }
    this.store.set({ ...snapshot, busy: true, error: undefined })
    let result: RemoteResult<string>
    try {
      result = await withTimeout(remote.select(sessionId, target), this.selectTimeoutMs)
    } catch (error) {
      // A timeout does not prove the switch failed; the next session read reports truth.
      const mapped: LeverError = error instanceof SwitchTimeout
        ? { kind: 'timeout' }
        : { kind: 'failed', reason: message(error) }
      this.store.set({ ...this.store.getSnapshot(), busy: false, error: mapped })
      this.refresh()
      return
    }
    if (!result.ok) {
      this.store.set({ ...this.store.getSnapshot(), busy: false, error: refusal(result.error) })
      this.refresh()
      return
    }
    if (direction === 'down') {
      let prev = facts.agentPreset
      if (prev === undefined && typeof remote.composed === 'function') {
        try {
          const composed = await remote.composed(sessionId)
          if (composed.ok && typeof composed.value === 'string' && composed.value !== '') {
            prev = composed.value
          }
        } catch {
        }
      }
      prev = prev ?? this.detectPreset()
      if (prev !== undefined && prev !== LIANGSHEN_PRESET_ID) {
        this.rememberPrevious(prev)
      }
    }
    const next = this.store.getSnapshot()
    this.store.set({ ...next, busy: false, error: undefined, burst: direction === 'down' ? next.burst + 1 : next.burst })
    this.refresh()
  }

  private detectPreset(): string | undefined {
    try {
      if (typeof sessionStorage !== 'undefined') {
        const stored = sessionStorage.getItem('dsh-liangshen:previous-preset')
        const all = [...this.rows, ...this.unavailableRows]
        if (stored && stored !== LIANGSHEN_PRESET_ID && all.some(r => r.id === stored)) {
          return stored
        }
      }
    } catch {
    }

    return undefined
  }

  private rememberPrevious(presetId: string | undefined): void {
    if (presetId === undefined || presetId === LIANGSHEN_PRESET_ID) return
    this.previous = presetId
    try {
      if (typeof sessionStorage !== 'undefined') {
        sessionStorage.setItem('dsh-liangshen:previous-preset', presetId)
      }
    } catch {
    }
  }

  private facts(): LeverFacts {
    const summary = this.currentSession()
    const available = this.rows.filter(row => row.broken === undefined).map(row => row.id)
    const fallback = this.rows.find(row => row.isDefault)?.id
    const currentPreset = presetOf(summary)
    const blank = summary?.blank === true

    if (!blank) return { blank, agentPreset: currentPreset, available, fallback }

    if (currentPreset !== undefined && currentPreset !== LIANGSHEN_PRESET_ID) {
      this.rememberPrevious(currentPreset)
    }

    const previous = this.previous ?? this.detectPreset()

    return { blank, agentPreset: currentPreset, available, fallback, previous }
  }

  private currentSessionId(): string | undefined {
    return mainViewSessionId(this.sessions?.list.getSnapshot().byId)
  }

  private currentSession(): { blank?: boolean, projectionValues?: Record<string, unknown> } | undefined {
    const state = this.sessions?.list.getSnapshot()
    const current = mainViewSessionId(state?.byId)
    if (state === undefined || current === undefined) return undefined
    return state.byId[current] as unknown as { blank?: boolean, projectionValues?: Record<string, unknown> } | undefined
  }

  private labelOf(id: string): string {
    const row = this.rows.find(candidate => candidate.id === id)
      ?? this.unavailableRows.find(candidate => candidate.id === id)
    if (row?.name !== undefined && row.name.trim() !== '') return row.name
    const translate = this.translate()
    if (row?.nameKey === 'presetAgentName' || row?.nameKey === 'presetPtcName' || id === 'ptc') {
      return translate === undefined ? 'Agent Mode' : translate('lever.state.off')
    }
    return id
  }
}

export interface LeverControllerOptions {
  selectTimeoutMs?: number
}

class SwitchTimeout extends Error {
  constructor() {
    super('the preset switch did not answer in time')
    this.name = 'SwitchTimeout'
  }
}

function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => { reject(new SwitchTimeout()) }, ms)
    work.then(
      (value) => { clearTimeout(timer); resolve(value) },
      (error: unknown) => { clearTimeout(timer); reject(error instanceof Error ? error : new Error(String(error))) },
    )
  })
}

function readService<T>(read: () => T): T | undefined {
  try {
    return read()
  } catch {
    return undefined
  }
}

function refusal(error: { code?: string, message?: string, details?: unknown }): LeverError {
  if (error.code === 'agent-preset/locked') return { kind: 'locked' }
  if (error.code === 'agent-preset/not-found') return { kind: 'missing' }
  const details = error.details
  if (typeof details === 'object' && details !== null && typeof (details as { reason?: unknown }).reason === 'string') {
    return { kind: 'failed', reason: (details as { reason: string }).reason }
  }
  return { kind: 'failed', reason: error.message ?? error.code ?? 'unknown' }
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
