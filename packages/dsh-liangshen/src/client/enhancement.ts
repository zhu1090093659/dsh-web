import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type {} from '@deepseek-ai/dsh-agent-preset-registry/types'
import { createSnapshotStore, type SnapshotStore } from '@deepseek-ai/dsh-client-store'
import { LIANGSHEN_PRESET_ID } from '../core/lever.ts'
import {
  ENHANCEMENT_BUTTON_SLOT_ID,
  ENHANCEMENT_CLIENT_ROUTE,
  ENHANCEMENT_CLIENT_TIMEOUT_MS,
  ENHANCEMENT_MAX_RESPONSE_CHARS,
  ENHANCEMENT_SLOT_ID,
  cleanEnhancedOutput,
  normalizeEnhancementConfig,
  type EnhancementConfigReader,
} from '../core/enhancement.ts'
import {
  EnhancementButton as EnhancementButtonComponent,
  EnhancementPreviewDock as EnhancementPreviewDockComponent,
} from './enhancementOverlay.tsx'
import { en, zh, type LiangShenKey } from './locales.ts'

export type EnhancementLocaleKey = Extract<LiangShenKey, `enhancement.${string}`>

export type EnhancementSubagentMode = 'one-shot' | 'continuable' | 'unknown' | null

export interface EnhancementInputActionsLike {
  setDraft(text: string): void
  captureInsertion?(): { readonly draftRev: number }
}

export interface EnhancementInputFacts {
  readonly sessionId: string
  readonly agentPreset?: string | null
  readonly running: boolean
  readonly removed: boolean
  readonly canPrompt: boolean
  readonly draft: string
  readonly draftRev: number
  readonly phase: string
  readonly occurrenceCount: number
  readonly subagentMode?: EnhancementSubagentMode
}

export type EnhancementStatus = 'idle' | 'loading' | 'preview' | 'stale' | 'error'
export type EnhancementFailureReason = 'timeout' | 'failed'

export interface EnhancementSnapshot {
  readonly sessionId: string | undefined
  readonly status: EnhancementStatus
  readonly original: string
  readonly enhanced: string
  readonly draftRev: number
  readonly canEnhance: boolean
  readonly reason?: EnhancementFailureReason
}

const EMPTY_SNAPSHOT: EnhancementSnapshot = {
  sessionId: undefined,
  status: 'idle',
  original: '',
  enhanced: '',
  draftRev: -1,
  canEnhance: false,
}

export interface EnhancementKeyEvent {
  readonly key: string
  readonly code?: string
  readonly altKey?: boolean
  readonly ctrlKey?: boolean
  readonly metaKey?: boolean
  readonly isComposing?: boolean
  readonly keyCode?: number
  preventDefault(): void
  stopPropagation(): void
}

export interface EnhancementKeyGuards {
  readonly menuOpen?: boolean
  readonly modalOpen?: boolean
}

export interface EnhancementClientFace {
  getSnapshot(): EnhancementSnapshot
  subscribe(listener: () => void): () => void
  getLocaleId(): string
  subscribeLocale(listener: () => void): () => void
  observe(facts: EnhancementInputFacts, actions: EnhancementInputActionsLike, observerId?: string): void
  detach(sessionId?: string, observerId?: string): void
  isEnhanceable(facts: EnhancementInputFacts): boolean
  canEnhance(sessionId: string, agentPreset?: string | null): boolean
  request(sessionId?: string): boolean
  apply(sessionId?: string): boolean
  cancel(sessionId?: string): boolean
  refreshConfig(): void
  text(key: EnhancementLocaleKey, vars?: Readonly<Record<string, string | number>>): string
  handleKey(event: EnhancementKeyEvent, guards?: EnhancementKeyGuards): boolean
}

export interface EnhancementClientOptions {
  readonly fetchImpl?: typeof fetch
  readonly timeoutMs?: number
  readonly addKeyListener?: (listener: (event: KeyboardEvent) => void) => () => void
  readonly keyGuards?: () => EnhancementKeyGuards
  readonly registerSlots?: (controller: EnhancementClientController) => () => void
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

export function defaultKeyGuards(): EnhancementKeyGuards {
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

export function isEnhanceableInput(facts: EnhancementInputFacts): boolean {
  if (facts.agentPreset !== undefined && facts.agentPreset !== LIANGSHEN_PRESET_ID) return false
  if (facts.running || facts.removed || !facts.canPrompt) return false
  if (facts.subagentMode !== undefined && facts.subagentMode !== null && facts.subagentMode !== 'continuable') return false
  if (facts.phase !== 'plain') return false
  if (facts.draft.trim() === '') return false
  if (facts.occurrenceCount > 0) return false
  return true
}

export function enhancementDisabledReason(facts: EnhancementInputFacts): EnhancementLocaleKey | undefined {
  if (facts.running) return 'enhancement.disabledRunning'
  if (facts.removed || !facts.canPrompt) return 'enhancement.disabledReadOnly'
  if (facts.subagentMode !== undefined && facts.subagentMode !== null && facts.subagentMode !== 'continuable') {
    return 'enhancement.disabledReadOnly'
  }
  if (facts.draft.trim() === '') return 'enhancement.disabledEmpty'
  if (facts.phase !== 'plain') return 'enhancement.disabledPhase'
  if (facts.occurrenceCount > 0) return 'enhancement.disabledOccurrences'
  return undefined
}

interface InflightEnhancement {
  readonly controller: AbortController
  readonly timer: ReturnType<typeof setTimeout>
  readonly requestId: number
  readonly generation: number
  readonly sessionId: string
  readonly draft: string
  readonly draftRev: number
}

interface SessionTrack {
  readonly sessionId: string
  generation: number
  inflight: InflightEnhancement | undefined
  readonly observers: Set<string>
  actions: EnhancementInputActionsLike
  latest: EnhancementInputFacts
}

export class EnhancementClientController implements EnhancementClientFace {
  private readonly store: SnapshotStore<EnhancementSnapshot> = createSnapshotStore<EnhancementSnapshot>(EMPTY_SNAPSHOT)
  private readonly tracks = new Map<string, SessionTrack>()
  private readonly localeListeners = new Set<() => void>()
  private readonly cleanups: (() => void)[] = []
  private readonly fetchImpl: typeof fetch
  private readonly timeoutMs: number
  private readonly keyGuards: () => EnhancementKeyGuards
  private readonly sessionEligible: ((sessionId: string) => boolean) | undefined
  private activeSessionId: string | undefined
  private enhancementModel: string
  private requestSeq = 0
  private closed = false

  constructor(
    private readonly ctx: Context,
    private readonly readConfig: EnhancementConfigReader,
    private readonly options: EnhancementClientOptions = {},
  ) {
    this.fetchImpl = options.fetchImpl ?? ((...args: Parameters<typeof fetch>) => globalThis.fetch(...args))
    this.timeoutMs = options.timeoutMs !== undefined && options.timeoutMs > 0
      ? options.timeoutMs
      : ENHANCEMENT_CLIENT_TIMEOUT_MS
    this.keyGuards = options.keyGuards ?? defaultKeyGuards
    this.sessionEligible = options.isLiangShenSession
    this.enhancementModel = this.safeConfig().enhancementModel
  }

  face(): EnhancementClientFace {
    return this
  }

  registerCleanup(cleanup: () => void): void {
    if (this.closed) {
      try { cleanup() } catch {
      }
      return
    }
    this.cleanups.push(cleanup)
  }

  getSnapshot = (): EnhancementSnapshot => this.store.getSnapshot()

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
      if (off !== undefined) {
        try { off() } catch {
        }
      }
    }
  }

  text = (key: EnhancementLocaleKey, vars?: Readonly<Record<string, string | number>>): string => {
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

  private publish(snapshot: EnhancementSnapshot): void {
    const current = this.store.getSnapshot()
    if (
      current.sessionId === snapshot.sessionId
      && current.status === snapshot.status
      && current.original === snapshot.original
      && current.enhanced === snapshot.enhanced
      && current.draftRev === snapshot.draftRev
      && current.canEnhance === snapshot.canEnhance
      && current.reason === snapshot.reason
    ) {
      return
    }
    this.store.set(snapshot)
  }

  private safeConfig() {
    try {
      return normalizeEnhancementConfig(this.readConfig())
    } catch {
      return normalizeEnhancementConfig(undefined)
    }
  }

  canEnhance(sessionId: string, agentPreset?: string | null): boolean {
    if (this.closed || typeof sessionId !== 'string' || sessionId === '') return false
    if (!this.safeConfig().promptEnhancement) return false
    if (agentPreset !== undefined && agentPreset !== LIANGSHEN_PRESET_ID) return false
    if (this.sessionEligible !== undefined) {
      try {
        if (!this.sessionEligible(sessionId)) return false
      } catch {
        return false
      }
    } else if (agentPreset === undefined) {
      try {
        const sessions = readService<{
          projectionValues?(id: string): { agentPreset?: unknown } | undefined
        }>(this.ctx, 'sessions')
        if (sessions?.projectionValues?.(sessionId)?.agentPreset !== LIANGSHEN_PRESET_ID) return false
      } catch {
        return false
      }
    }
    return true
  }

  isEnhanceable(facts: EnhancementInputFacts): boolean {
    if (!this.canEnhance(facts.sessionId, facts.agentPreset)) return false
    return isEnhanceableInput(facts)
  }

  private trackFor(facts: EnhancementInputFacts, actions: EnhancementInputActionsLike): SessionTrack {
    const existing = this.tracks.get(facts.sessionId)
    if (existing !== undefined) return existing
    const track: SessionTrack = {
      sessionId: facts.sessionId,
      generation: 0,
      inflight: undefined,
      observers: new Set(),
      actions,
      latest: facts,
    }
    this.tracks.set(facts.sessionId, track)
    if (this.tracks.size > 64) {
      for (const key of this.tracks.keys()) {
        if (this.tracks.size <= 64) break
        if (key !== facts.sessionId) {
          const stale = this.tracks.get(key)
          if (stale !== undefined) this.abortInflight(stale)
          this.tracks.delete(key)
        }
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

  observe(facts: EnhancementInputFacts, actions: EnhancementInputActionsLike, observerId?: string): void {
    if (this.closed || typeof facts.sessionId !== 'string' || facts.sessionId === '') return
    const track = this.trackFor(facts, actions)
    track.actions = actions
    track.latest = facts
    track.observers.add(observerId ?? 'default')
    this.activeSessionId = facts.sessionId

    if (!this.canEnhance(facts.sessionId, facts.agentPreset)) {
      track.generation += 1
      this.abortInflight(track)
      if (this.store.getSnapshot().sessionId === facts.sessionId) this.publish(EMPTY_SNAPSHOT)
      return
    }

    const inputOk = this.isEnhanceable(facts)
    const snap = this.store.getSnapshot()
    if (snap.sessionId !== facts.sessionId) {
      if (snap.sessionId !== undefined || snap.canEnhance !== inputOk) {
        this.publish({ ...EMPTY_SNAPSHOT, canEnhance: inputOk })
      }
      return
    }

    if (snap.status === 'idle' || snap.status === 'error') {
      if (snap.canEnhance !== inputOk) this.publish({ ...snap, canEnhance: inputOk })
      return
    }

    if (facts.draft !== snap.original || facts.draftRev !== snap.draftRev) {
      track.generation += 1
      this.abortInflight(track)
      this.publish({
        sessionId: facts.sessionId,
        status: 'stale',
        original: snap.original,
        enhanced: '',
        draftRev: snap.draftRev,
        canEnhance: inputOk,
      })
      return
    }

    if (
      (snap.status === 'loading' || snap.status === 'preview')
      && (facts.running || facts.phase !== 'plain' || facts.removed || !facts.canPrompt)
    ) {
      track.generation += 1
      this.abortInflight(track)
      this.publish({
        sessionId: facts.sessionId,
        status: 'stale',
        original: snap.original,
        enhanced: '',
        draftRev: snap.draftRev,
        canEnhance: inputOk,
      })
      return
    }

    if (snap.canEnhance !== inputOk) this.publish({ ...snap, canEnhance: inputOk })
  }

  detach(sessionId?: string, observerId?: string): void {
    if (sessionId === undefined) {
      for (const track of this.tracks.values()) {
        track.generation += 1
        this.abortInflight(track)
      }
      this.tracks.clear()
      this.publish(EMPTY_SNAPSHOT)
      return
    }
    const track = this.tracks.get(sessionId)
    if (track === undefined) {
      if (this.store.getSnapshot().sessionId === sessionId) this.publish(EMPTY_SNAPSHOT)
      return
    }
    if (observerId !== undefined) {
      track.observers.delete(observerId)
      if (track.observers.size > 0) return
    }
    track.generation += 1
    this.abortInflight(track)
    this.tracks.delete(sessionId)
    if (this.store.getSnapshot().sessionId === sessionId) {
      const nextSession = this.activeSessionId !== undefined && this.activeSessionId !== sessionId
        ? this.tracks.get(this.activeSessionId)
        : undefined
      const inputOk = nextSession !== undefined && this.isEnhanceable(nextSession.latest)
      this.publish({ ...EMPTY_SNAPSHOT, canEnhance: inputOk })
    }
  }

  request(sessionId?: string): boolean {
    if (this.closed || !this.safeConfig().promptEnhancement) return false
    const sid = sessionId ?? this.activeSessionId ?? this.store.getSnapshot().sessionId
    if (sid === undefined) return false
    const track = this.tracks.get(sid)
    if (track === undefined || !this.isEnhanceable(track.latest)) {
      if (this.store.getSnapshot().sessionId === sid) {
        this.publish({ ...this.store.getSnapshot(), canEnhance: false })
      }
      return false
    }

    this.activeSessionId = sid
    this.abortInflight(track)
    track.generation += 1
    const generation = track.generation
    const controller = new AbortController()
    const requestId = ++this.requestSeq
    let inflight: InflightEnhancement
    const timer = setTimeout(() => {
      controller.abort()
      this.finishFailure(track, inflight, 'timeout')
    }, this.timeoutMs)
    inflight = {
      controller,
      timer,
      requestId,
      generation,
      sessionId: sid,
      draft: track.latest.draft,
      draftRev: track.latest.draftRev,
    }
    track.inflight = inflight

    this.publish({
      sessionId: sid,
      status: 'loading',
      original: inflight.draft,
      enhanced: '',
      draftRev: inflight.draftRev,
      canEnhance: true,
    })

    const body = JSON.stringify({ sessionId: sid, draft: inflight.draft, draftRev: inflight.draftRev })
    const work = async (): Promise<void> => {
      try {
        const response = await this.fetchImpl(ENHANCEMENT_CLIENT_ROUTE, {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          body,
          signal: controller.signal,
        })
        if (controller.signal.aborted || this.closed) return
        if (!response.ok) {
          this.finishFailure(track, inflight, 'failed')
          return
        }
        const payload: unknown = await response.json()
        if (controller.signal.aborted || this.closed) return
        const rawEnhanced = payload !== null && typeof payload === 'object' && (payload as { ok?: unknown }).ok === true
          ? (payload as { enhanced?: unknown }).enhanced
          : undefined
        this.applyResponse(track, inflight, cleanEnhancedOutput(rawEnhanced, ENHANCEMENT_MAX_RESPONSE_CHARS))
      } catch {
        if (controller.signal.aborted || this.closed) return
        this.finishFailure(track, inflight, 'failed')
      } finally {
        clearTimeout(timer)
        if (track.inflight?.requestId === requestId) track.inflight = undefined
      }
    }
    void work().catch(() => {})
    return true
  }

  private finishFailure(track: SessionTrack, inflight: InflightEnhancement, reason: EnhancementFailureReason): void {
    if (this.closed || track.inflight?.requestId !== inflight.requestId || track.generation !== inflight.generation) return
    track.inflight = undefined
    clearTimeout(inflight.timer)
    if (this.store.getSnapshot().sessionId !== track.sessionId) return
    if (!this.canEnhance(track.sessionId, track.latest.agentPreset)) {
      this.publish(EMPTY_SNAPSHOT)
      return
    }
    this.publish({
      sessionId: track.sessionId,
      status: 'error',
      original: inflight.draft,
      enhanced: '',
      draftRev: inflight.draftRev,
      canEnhance: this.isEnhanceable(track.latest),
      reason,
    })
  }

  private applyResponse(track: SessionTrack, inflight: InflightEnhancement, enhanced: string): void {
    if (this.closed || track.generation !== inflight.generation || track.inflight?.requestId !== inflight.requestId) return
    track.inflight = undefined
    clearTimeout(inflight.timer)
    if (this.store.getSnapshot().sessionId !== track.sessionId) return
    if (!this.canEnhance(track.sessionId, track.latest.agentPreset)) {
      this.publish(EMPTY_SNAPSHOT)
      return
    }
    const draftUnchanged = track.latest.draft === inflight.draft && track.latest.draftRev === inflight.draftRev
    if (!draftUnchanged || (this.store.getSnapshot().status === 'stale')) {
      this.publish({
        sessionId: track.sessionId,
        status: 'stale',
        original: inflight.draft,
        enhanced: '',
        draftRev: inflight.draftRev,
        canEnhance: this.isEnhanceable(track.latest),
      })
      return
    }
    if (enhanced === '') {
      this.publish({
        sessionId: track.sessionId,
        status: 'error',
        original: inflight.draft,
        enhanced: '',
        draftRev: inflight.draftRev,
        canEnhance: this.isEnhanceable(track.latest),
        reason: 'failed',
      })
      return
    }
    this.publish({
      sessionId: track.sessionId,
      status: 'preview',
      original: inflight.draft,
      enhanced,
      draftRev: inflight.draftRev,
      canEnhance: this.isEnhanceable(track.latest),
    })
  }

  apply(sessionId?: string): boolean {
    if (this.closed || !this.safeConfig().promptEnhancement) return false
    const snap = this.store.getSnapshot()
    const sid = sessionId ?? snap.sessionId
    if (sid === undefined || snap.status !== 'preview' || snap.sessionId !== sid || snap.enhanced.trim() === '') return false
    const track = this.tracks.get(sid)
    if (track === undefined) return false
    const facts = track.latest
    const unchanged = facts.sessionId === sid && facts.draft === snap.original && facts.draftRev === snap.draftRev
    let revisionOk = false
    try {
      const span = track.actions.captureInsertion?.()
      revisionOk = span === undefined || span.draftRev === facts.draftRev
    } catch {
      revisionOk = false
    }
    if (!unchanged || !revisionOk || !this.isEnhanceable(facts)) {
      if (this.canEnhance(sid, facts.agentPreset)) {
        this.publish({
          sessionId: sid,
          status: 'stale',
          original: snap.original,
          enhanced: '',
          draftRev: snap.draftRev,
          canEnhance: false,
        })
      } else {
        this.publish(EMPTY_SNAPSHOT)
      }
      return false
    }

    try {
      track.actions.setDraft(snap.enhanced)
    } catch {
      return false
    }
    track.generation += 1
    this.abortInflight(track)
    this.publish(EMPTY_SNAPSHOT)
    return true
  }

  cancel(sessionId?: string): boolean {
    const snap = this.store.getSnapshot()
    if (snap.status === 'idle') return false
    if (sessionId !== undefined && snap.sessionId !== sessionId) return false
    if (snap.sessionId !== undefined) {
      const track = this.tracks.get(snap.sessionId)
      if (track !== undefined) {
        track.generation += 1
        this.abortInflight(track)
      }
    }
    this.publish(EMPTY_SNAPSHOT)
    return true
  }

  handleKey(event: EnhancementKeyEvent, guards?: EnhancementKeyGuards): boolean {
    if (this.closed) return false
    if (event.isComposing === true || event.keyCode === 229 || event.key === 'Process') return false
    const merged = guards ?? this.keyGuards()
    if (merged.menuOpen === true || merged.modalOpen === true) return false
    if (event.ctrlKey === true || event.metaKey === true || event.altKey === true) return false
    if (event.key !== 'Escape' && event.code !== 'Escape') return false
    if (this.store.getSnapshot().status === 'idle') return false
    event.preventDefault()
    event.stopPropagation()
    this.cancel()
    return true
  }

  refreshConfig(): void {
    if (this.closed) return
    const config = this.safeConfig()
    const modelChanged = config.enhancementModel !== this.enhancementModel
    this.enhancementModel = config.enhancementModel
    if (!config.promptEnhancement || modelChanged) {
      for (const track of this.tracks.values()) {
        track.generation += 1
        this.abortInflight(track)
      }
      this.publish(EMPTY_SNAPSHOT)
      return
    }
    const snap = this.store.getSnapshot()
    if (snap.sessionId !== undefined) {
      const track = this.tracks.get(snap.sessionId)
      if (track !== undefined) {
        const canEnhance = this.isEnhanceable(track.latest)
        if (!this.canEnhance(track.sessionId, track.latest.agentPreset)) this.publish(EMPTY_SNAPSHOT)
        else if (snap.canEnhance !== canEnhance) this.publish({ ...snap, canEnhance })
      }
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
    this.store.set(EMPTY_SNAPSHOT)
    this.localeListeners.clear()
    for (const cleanup of this.cleanups.splice(0)) {
      try { cleanup() } catch {
      }
    }
  }
}

export function installEnhancementClient(
  ctx: Context,
  readConfig: EnhancementConfigReader,
  options: EnhancementClientOptions = {},
): EnhancementClientController {
  const controller = new EnhancementClientController(ctx, readConfig, options)

  const removeKeyListener = (options.addKeyListener ?? defaultAddKeyListener)((event) => {
    controller.handleKey(event)
  })
  controller.registerCleanup(() => { removeKeyListener() })

  if (options.registerSlots !== undefined) {
    try {
      const removeSlots = options.registerSlots(controller)
      controller.registerCleanup(removeSlots)
    } catch {
    }
  } else {
    const slots = readService<SlotsServiceLike>(ctx, 'slots')
    if (slots !== undefined && typeof slots.inject === 'function' && typeof slots.register === 'function') {
      const injections: Array<[string, string, number, unknown]> = [
        ['conversation.input.right', ENHANCEMENT_BUTTON_SLOT_ID, 20, EnhancementButtonComponent],
        ['conversation.input.dock', ENHANCEMENT_SLOT_ID, 31, EnhancementPreviewDockComponent],
      ]
      for (const [slotName, id, order, component] of injections) {
        try {
          const off = slots.inject(slotName, () => {
            try {
              const unregister = slots.register({
                name: slotName,
                id,
                order,
                inject: () => ({ enhancement: controller.face() }),
              }, component)
              return () => { unregister() }
            } catch {
              return () => {}
            }
          })
          controller.registerCleanup(() => { off() })
        } catch {
        }
      }
    }
  }

  if (options.subscribeConfig !== undefined) {
    try {
      const unsubscribeConfig = options.subscribeConfig(() => { controller.refreshConfig() })
      controller.registerCleanup(unsubscribeConfig)
    } catch {
    }
  } else {
    const configForms = readService<{ get?(ns: string): ConfigFormLike | undefined }>(ctx, 'configForms')
    try {
      const form = configForms?.get?.('liangshen')
      if (typeof form?.subscribe === 'function') {
        const unsubscribeConfig = form.subscribe(() => { controller.refreshConfig() })
        controller.registerCleanup(unsubscribeConfig)
      }
    } catch {
    }
  }

  try {
    ctx.effect(() => () => { controller.dispose() }, 'liangshen: prompt enhancement client')
  } catch {
  }
  return controller
}

export { EnhancementButton, EnhancementPreviewDock } from './enhancementOverlay.tsx'
