import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import { createSnapshotStore, type SnapshotStore } from '@deepseek-ai/dsh-client-store'
import { LIANGSHEN_PRESET_ID } from '../core/lever.ts'
import { PredictionDock as PredictionDockComponent } from './predictionOverlay.tsx'
import { en, zh, type LiangShenKey } from './locales.ts'
import {
  PREDICTION_CLIENT_ROUTE,
  PREDICTION_CLIENT_TIMEOUT_MS,
  PREDICTION_SLOT_ID,
  normalizeCandidates,
  normalizePredictionConfig,
  type PredictionConfigReader,
  type ResolvedPredictionConfig,
} from '../core/prediction.ts'

export type PredictionLocaleKey = Extract<LiangShenKey, `prediction.${string}`>

export type PredictionSubagentMode = 'one-shot' | 'continuable' | 'unknown' | null

export interface TokenSpanLike {
  readonly start: number
  readonly end: number
  readonly draftRev: number
}

export interface PredictionInputActionsLike {
  captureInsertion(): TokenSpanLike
  insertText(text: string, span: TokenSpanLike): boolean
}

export interface PredictionInputFacts {
  readonly sessionId: string
  readonly agentPreset?: string | null
  readonly running: boolean
  readonly blank: boolean
  readonly removed: boolean
  readonly awaitingFirstTurn: boolean
  readonly subagentMode: PredictionSubagentMode
  readonly canPrompt: boolean
  readonly draft: string
  readonly draftRev: number
  readonly phase: string
}

export function isReadOnlySession(facts: Pick<PredictionInputFacts, 'subagentMode' | 'canPrompt'>): boolean {
  if (!facts.canPrompt) return true
  return facts.subagentMode !== null && facts.subagentMode !== 'continuable'
}

export function isPromptableNow(facts: PredictionInputFacts): boolean {
  if (facts.running || facts.removed || facts.blank || facts.awaitingFirstTurn) return false
  if (isReadOnlySession(facts)) return false
  if (facts.draft !== '' || facts.phase !== 'plain') return false
  return true
}

export interface PredictionSnapshot {
  readonly sessionId: string | undefined
  readonly candidates: readonly string[]
  readonly activeIndex: number
  readonly visible: boolean
  readonly draftRev: number
}

const EMPTY_SNAPSHOT: PredictionSnapshot = {
  sessionId: undefined,
  candidates: [],
  activeIndex: 0,
  visible: false,
  draftRev: -1,
}

export interface PredictionKeyEvent {
  readonly key: string
  readonly code?: string
  readonly altKey: boolean
  readonly ctrlKey: boolean
  readonly metaKey: boolean
  readonly shiftKey: boolean
  readonly repeat?: boolean
  readonly isComposing?: boolean
  readonly keyCode?: number
  preventDefault(): void
  stopPropagation(): void
}

export interface PredictionKeyGuards {
  readonly menuOpen?: boolean
  readonly modalOpen?: boolean
}

export interface PredictionClientFace {
  getSnapshot(): PredictionSnapshot
  subscribe(listener: () => void): () => void
  getLocaleId(): string
  subscribeLocale(listener: () => void): () => void
  canPredict(sessionId: string, agentPreset?: string | null): boolean
  observe(facts: PredictionInputFacts, actions: PredictionInputActionsLike): void
  detach(sessionId: string): void
  adopt(index?: number): boolean
  dismiss(): boolean
  selectRelative(delta: number): void
  selectIndex(index: number): void
  text(key: PredictionLocaleKey, vars?: Readonly<Record<string, string | number>>): string
  handleKey(event: PredictionKeyEvent, guards?: PredictionKeyGuards): boolean
}

interface InflightRequest {
  readonly controller: AbortController
  readonly timer: ReturnType<typeof setTimeout>
  readonly requestId: number
  readonly generation: number
  readonly draftRev: number
}

interface SessionTrack {
  readonly sessionId: string
  wasRunning: boolean
  turnToken: number
  generation: number
  collapsedTurn: number | undefined
  requestedTurn: number | undefined
  inflight: InflightRequest | undefined
  actions: PredictionInputActionsLike
  latest: PredictionInputFacts
}

export interface PredictionClientOptions {
  readonly fetchImpl?: typeof fetch
  readonly timeoutMs?: number
  readonly addKeyListener?: (listener: (event: KeyboardEvent) => void) => () => void
  readonly keyGuards?: () => PredictionKeyGuards
  readonly registerSlots?: (controller: PredictionClientController) => () => void
  readonly subscribeConfig?: (listener: () => void) => () => void
  readonly isLiangShenSession?: (sessionId: string) => boolean
}

interface ConfigFormLike {
  subscribe?(listener: () => void): () => void
}

interface SlotsServiceLike {
  inject(key: string, callback: () => (() => void)): () => void
  register(options: Record<string, unknown>, component: unknown): () => void
}

interface LocaleServiceLike {
  getLocale?(): { active?: string }
  getSnapshot?(): { active?: string }
  subscribe?(listener: () => void): () => void
  bind?(ns: string): ((key: string, vars?: Readonly<Record<string, string | number>>) => string) | undefined
}

function readService<T>(ctx: Context, name: string): T | undefined {
  try {
    const getter = (ctx as unknown as { get?: (key: string) => unknown }).get
    if (typeof getter === 'function') {
      const value = getter.call(ctx, name)
      if (value !== undefined) return value as T
    }
  } catch {
  }
  try {
    return (ctx as unknown as Record<string, unknown>)[name] as T | undefined
  } catch {
    return undefined
  }
}

export function defaultKeyGuards(): PredictionKeyGuards {
  if (typeof document === 'undefined') return {}
  try {
    const menuOpen = document.querySelector(
      '[data-menu-popup], [role="menu"], [contenteditable="true"][aria-expanded="true"]',
    ) !== null
    const modalOpen = document.querySelector(
      '[aria-modal="true"], dialog[open]',
    ) !== null
    return { menuOpen, modalOpen }
  } catch {
    return {}
  }
}

export function defaultAddKeyListener(listener: (event: KeyboardEvent) => void): () => void {
  if (typeof window === 'undefined') return () => {}
  window.addEventListener('keydown', listener, true)
  return () => { window.removeEventListener('keydown', listener, true) }
}

export class PredictionClientController {
  private readonly store: SnapshotStore<PredictionSnapshot> = createSnapshotStore<PredictionSnapshot>(EMPTY_SNAPSHOT)
  private readonly tracks = new Map<string, SessionTrack>()
  private readonly localeListeners = new Set<() => void>()
  private requestSeq = 0
  private closed = false
  private readonly fetchImpl: typeof fetch
  private readonly timeoutMs: number
  private readonly keyGuards: () => PredictionKeyGuards
  private readonly sessionEligible: (sessionId: string) => boolean

  constructor(
    private readonly ctx: Context,
    private readonly readConfig: PredictionConfigReader,
    private readonly options: PredictionClientOptions = {},
  ) {
    this.fetchImpl = options.fetchImpl ?? ((...args: Parameters<typeof fetch>) => globalThis.fetch(...args))
    this.timeoutMs = options.timeoutMs !== undefined && options.timeoutMs > 0
      ? options.timeoutMs
      : PREDICTION_CLIENT_TIMEOUT_MS
    this.keyGuards = options.keyGuards ?? defaultKeyGuards
    this.sessionEligible = options.isLiangShenSession ?? ((sessionId: string): boolean => {
      const sessions = readService<{
        projectionValues?(id: string): { agentPreset?: unknown } | undefined
      }>(ctx, 'sessions')
      return sessions?.projectionValues?.(sessionId)?.agentPreset === LIANGSHEN_PRESET_ID
    })
  }

  face(): PredictionClientFace {
    return this
  }

  getSnapshot = (): PredictionSnapshot => this.store.getSnapshot()

  subscribe = (listener: () => void): (() => void) => this.store.subscribe(listener)

  getLocaleId = (): string => {
    const locale = readService<LocaleServiceLike>(this.ctx, 'locale')
    try {
      const active = locale?.getLocale?.().active ?? locale?.getSnapshot?.().active
      if (typeof active === 'string' && active !== '') return active
    } catch {
    }
    return 'zh'
  }

  subscribeLocale = (listener: () => void): (() => void) => {
    this.localeListeners.add(listener)
    const locale = readService<LocaleServiceLike>(this.ctx, 'locale')
    let off: (() => void) | undefined
    try {
      if (typeof locale?.subscribe === 'function') off = locale.subscribe(listener)
    } catch {
      off = undefined
    }
    return () => {
      this.localeListeners.delete(listener)
      off?.()
    }
  }

  canPredict = (sessionId: string, agentPreset?: string | null): boolean => {
    if (agentPreset !== undefined) return agentPreset === LIANGSHEN_PRESET_ID
    try {
      return this.sessionEligible(sessionId)
    } catch {
      return false
    }
  }

  text = (key: PredictionLocaleKey, vars?: Readonly<Record<string, string | number>>): string => {
    try {
      const translate = readService<LocaleServiceLike>(this.ctx, 'locale')?.bind?.('liangshen')
      if (typeof translate === 'function') return translate(key, vars)
    } catch {
    }
    const table = this.getLocaleId().toLowerCase().startsWith('zh') ? zh : en
    let text: string = table[key] ?? en[key]
    for (const [name, value] of Object.entries(vars ?? {})) {
      text = text.split('{' + name + '}').join(String(value))
    }
    return text
  }

  private publish(snapshot: PredictionSnapshot): void {
    const current = this.store.getSnapshot()
    if (
      current.sessionId === snapshot.sessionId
      && current.visible === snapshot.visible
      && current.activeIndex === snapshot.activeIndex
      && current.draftRev === snapshot.draftRev
      && current.candidates.length === snapshot.candidates.length
      && current.candidates.every((item, index) => item === snapshot.candidates[index])
    ) {
      return
    }
    this.store.set(snapshot)
  }

  private hideFor(sessionId?: string): void {
    const current = this.store.getSnapshot()
    if (sessionId === undefined || current.sessionId === sessionId) {
      this.publish(EMPTY_SNAPSHOT)
    }
  }

  private safeConfig(): ResolvedPredictionConfig {
    try {
      return normalizePredictionConfig(this.readConfig())
    } catch {
      return normalizePredictionConfig(undefined)
    }
  }

  private trackFor(facts: PredictionInputFacts, actions: PredictionInputActionsLike): SessionTrack {
    const existing = this.tracks.get(facts.sessionId)
    if (existing !== undefined) return existing
    const track: SessionTrack = {
      sessionId: facts.sessionId,
      wasRunning: facts.running,
      turnToken: facts.running ? 1 : 0,
      generation: 0,
      collapsedTurn: undefined,
      requestedTurn: undefined,
      inflight: undefined,
      actions,
      latest: facts,
    }
    this.tracks.set(facts.sessionId, track)
    if (this.tracks.size > 64) {
      for (const key of this.tracks.keys()) {
        if (this.tracks.size <= 64) break
        if (key !== facts.sessionId) this.tracks.delete(key)
      }
    }
    return track
  }

  private abortInflight(track: SessionTrack): void {
    const inflight = track.inflight
    if (inflight === undefined) return
    track.inflight = undefined
    clearTimeout(inflight.timer)
    inflight.controller.abort()
  }

  observe(facts: PredictionInputFacts, actions: PredictionInputActionsLike): void {
    if (this.closed || typeof facts.sessionId !== 'string' || facts.sessionId === '') return
    const track = this.trackFor(facts, actions)
    track.actions = actions
    track.latest = facts

    const config = this.safeConfig()
    if (!config.promptPrediction || !this.canPredict(facts.sessionId, facts.agentPreset)) {
      this.abortInflight(track)
      track.generation += 1
      track.wasRunning = facts.running
      this.publish(EMPTY_SNAPSHOT)
      return
    }

    if (facts.running) {
      if (!track.wasRunning) {
        track.turnToken += 1
        track.generation += 1
        this.abortInflight(track)
      }
      track.wasRunning = true
      this.hideFor(track.sessionId)
      return
    }

    const promptable = isPromptableNow(facts)
    if (track.inflight !== undefined && (!promptable || facts.draftRev !== track.inflight.draftRev)) {
      track.generation += 1
      this.abortInflight(track)
    }
    if (this.store.getSnapshot().sessionId === track.sessionId) {
      if (!promptable || facts.draftRev !== this.store.getSnapshot().draftRev || track.collapsedTurn === track.turnToken) {
        this.hideFor(track.sessionId)
      }
    }

    const justSettled = track.wasRunning && !facts.running
    track.wasRunning = false
    if (!justSettled || !promptable) return
    if (track.collapsedTurn === track.turnToken || track.requestedTurn === track.turnToken) return

    let span: TokenSpanLike
    try {
      span = actions.captureInsertion()
    } catch {
      return
    }
    track.requestedTurn = track.turnToken
    this.startRequest(track, span.draftRev, config.predictionCandidates)
  }

  detach(sessionId: string): void {
    const track = this.tracks.get(sessionId)
    if (track === undefined) return
    track.generation += 1
    this.abortInflight(track)
    this.hideFor(sessionId)
  }

  private startRequest(track: SessionTrack, draftRev: number, limit: number): void {
    this.abortInflight(track)
    track.generation += 1
    const generation = track.generation
    const controller = new AbortController()
    const requestId = ++this.requestSeq
    const timer = setTimeout(() => { controller.abort() }, this.timeoutMs)
    track.inflight = { controller, timer, requestId, generation, draftRev }

    const body = JSON.stringify({ sessionId: track.sessionId, draftRev, limit })
    const work = async (): Promise<void> => {
      try {
        const response = await this.fetchImpl(PREDICTION_CLIENT_ROUTE, {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          body,
          signal: controller.signal,
        })
        if (!response.ok || controller.signal.aborted) return
        const payload: unknown = await response.json()
        if (controller.signal.aborted || this.closed) return
        const candidates = payload !== null && typeof payload === 'object'
          && (payload as { ok?: unknown }).ok === true
          ? normalizeCandidates((payload as { candidates?: unknown }).candidates, limit)
          : []
        this.applyResponse(track, generation, requestId, draftRev, candidates)
      } catch {
      } finally {
        clearTimeout(timer)
        if (track.inflight?.requestId === requestId) track.inflight = undefined
      }
    }
    void work().catch(() => {})
  }

  private applyResponse(
    track: SessionTrack,
    generation: number,
    requestId: number,
    draftRev: number,
    candidates: readonly string[],
  ): void {
    if (this.closed || track.generation !== generation) return
    if (!this.safeConfig().promptPrediction || !this.canPredict(track.sessionId, track.latest.agentPreset)) return
    if (track.inflight?.requestId !== requestId) return
    if (candidates.length === 0) return
    if (!isPromptableNow(track.latest)) return
    if (track.latest.draftRev !== draftRev || track.collapsedTurn === track.turnToken) return
    try {
      if (track.actions.captureInsertion().draftRev !== draftRev) return
    } catch {
      return
    }
    this.publish({
      sessionId: track.sessionId,
      candidates: [...candidates],
      activeIndex: 0,
      visible: true,
      draftRev,
    })
  }

  dismiss(): boolean {
    const current = this.store.getSnapshot()
    if (!current.visible || current.sessionId === undefined) return false
    const track = this.tracks.get(current.sessionId)
    if (track !== undefined) track.collapsedTurn = track.turnToken
    this.publish(EMPTY_SNAPSHOT)
    return true
  }

  selectRelative(delta: number): void {
    const current = this.store.getSnapshot()
    if (!current.visible || current.candidates.length === 0) return
    const count = current.candidates.length
    const next = ((current.activeIndex + delta) % count + count) % count
    this.publish({ ...current, activeIndex: next })
  }

  selectIndex(index: number): void {
    const current = this.store.getSnapshot()
    if (!current.visible || index < 0 || index >= current.candidates.length || index === current.activeIndex) return
    this.publish({ ...current, activeIndex: index })
  }

  adopt(index?: number): boolean {
    if (!this.safeConfig().promptPrediction) {
      this.publish(EMPTY_SNAPSHOT)
      return false
    }
    const current = this.store.getSnapshot()
    if (!current.visible || current.sessionId === undefined || current.candidates.length === 0) return false
    const track = this.tracks.get(current.sessionId)
    if (!this.canPredict(current.sessionId, track?.latest.agentPreset)) {
      this.hideFor(current.sessionId)
      return false
    }
    const target = index ?? current.activeIndex
    if (target < 0 || target >= current.candidates.length) return false
    if (track === undefined) return false
    if (!isPromptableNow(track.latest) || track.latest.draftRev !== current.draftRev) {
      this.hideFor(current.sessionId)
      return false
    }

    const text = current.candidates[target]
    if (text === undefined) return false
    let applied = false
    try {
      const span = track.actions.captureInsertion()
      if (span.draftRev !== current.draftRev || !isPromptableNow(track.latest)) {
        this.hideFor(current.sessionId)
        return false
      }
      applied = track.actions.insertText(text, { start: span.start, end: span.end, draftRev: span.draftRev }) === true
    } catch {
      applied = false
    }
    if (!applied) {
      this.hideFor(current.sessionId)
      return false
    }
    track.collapsedTurn = track.turnToken
    track.requestedTurn = track.turnToken
    this.publish(EMPTY_SNAPSHOT)
    return true
  }

  handleKey(event: PredictionKeyEvent, guards?: PredictionKeyGuards): boolean {
    if (this.closed) return false
    if (event.isComposing === true || event.keyCode === 229 || event.key === 'Process') return false
    const merged = guards ?? this.keyGuards()
    if (merged.menuOpen === true || merged.modalOpen === true) return false

    const current = this.store.getSnapshot()
    if (!current.visible || current.candidates.length === 0) return false
    const track = current.sessionId === undefined ? undefined : this.tracks.get(current.sessionId)
    const draft = track?.latest.draft ?? ''
    if (draft.startsWith('/') || draft.startsWith('@')) return false

    const consume = (): void => {
      event.preventDefault()
      event.stopPropagation()
    }

    if ((event.key === 'Escape' || event.code === 'Escape') && !event.ctrlKey && !event.metaKey && !event.altKey) {
      consume()
      this.dismiss()
      return true
    }
    const plainAlt = event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey
    if (plainAlt && (event.key === 'ArrowDown' || event.code === 'ArrowDown')) {
      consume()
      this.selectRelative(1)
      return true
    }
    if (plainAlt && (event.key === 'ArrowUp' || event.code === 'ArrowUp')) {
      consume()
      this.selectRelative(-1)
      return true
    }
    if (plainAlt && event.key === 'Enter') {
      consume()
      this.adopt(current.activeIndex)
      return true
    }
    return false
  }

  refreshConfig(): void {
    if (this.closed) return
    const config = this.safeConfig()
    if (!config.promptPrediction) {
      for (const track of this.tracks.values()) {
        track.generation += 1
        this.abortInflight(track)
      }
      this.publish(EMPTY_SNAPSHOT)
      return
    }
    const current = this.store.getSnapshot()
    if (current.visible && current.candidates.length > config.predictionCandidates) {
      const candidates = current.candidates.slice(0, config.predictionCandidates)
      this.publish({
        ...current,
        candidates,
        activeIndex: Math.min(current.activeIndex, Math.max(0, candidates.length - 1)),
      })
    }
  }

  dispose(): void {
    if (this.closed) return
    this.closed = true
    for (const track of this.tracks.values()) {
      this.abortInflight(track)
      track.generation += 1
    }
    this.tracks.clear()
    this.publish(EMPTY_SNAPSHOT)
    this.localeListeners.clear()
  }
}

export function installPredictionClient(
  ctx: Context,
  readConfig: PredictionConfigReader,
  options: PredictionClientOptions = {},
): PredictionClientController {
  const controller = new PredictionClientController(ctx, readConfig, options)

  const removeKeyListener = (options.addKeyListener ?? defaultAddKeyListener)((event) => {
    controller.handleKey(event)
  })

  let removeSlots: (() => void) | undefined
  if (options.registerSlots !== undefined) {
    try {
      removeSlots = options.registerSlots(controller)
    } catch {
      removeSlots = undefined
    }
  } else {
    const slots = readService<SlotsServiceLike>(ctx, 'slots')
    if (slots !== undefined && typeof slots.inject === 'function' && typeof slots.register === 'function') {
      try {
        const off = slots.inject('conversation.input.dock', () => {
          try {
            const unregister = slots.register({
              name: 'conversation.input.dock',
              id: PREDICTION_SLOT_ID,
              order: 30,
              inject: () => ({ prediction: controller.face() }),
            }, PredictionDockComponent)
            return () => { unregister() }
          } catch {
            return () => {}
          }
        })
        removeSlots = () => { off() }
      } catch {
        removeSlots = undefined
      }
    }
  }

  let unsubscribeConfig: (() => void) | undefined
  if (options.subscribeConfig !== undefined) {
    try {
      unsubscribeConfig = options.subscribeConfig(() => { controller.refreshConfig() })
    } catch {
      unsubscribeConfig = undefined
    }
  } else {
    const configForms = readService<{ get?(ns: string): ConfigFormLike | undefined }>(ctx, 'configForms')
    try {
      const form = configForms?.get?.('liangshen')
      if (typeof form?.subscribe === 'function') unsubscribeConfig = form.subscribe(() => { controller.refreshConfig() })
    } catch {
      unsubscribeConfig = undefined
    }
  }

  let disposed = false
  const disposeAll = (): void => {
    if (disposed) return
    disposed = true
    removeKeyListener()
    try {
      unsubscribeConfig?.()
    } catch {
    }
    try {
      removeSlots?.()
    } catch {
    }
    controller.dispose()
  }

  try {
    ctx.effect(() => disposeAll, 'liangshen: prompt prediction client')
  } catch {
  }
  return controller
}

export { PredictionDock } from './predictionOverlay.tsx'
