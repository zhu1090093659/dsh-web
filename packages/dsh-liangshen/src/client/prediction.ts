import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type {} from '@deepseek-ai/dsh-client-ui-chat/client'
import { createSnapshotStore, type SnapshotStore } from '@deepseek-ai/dsh-client-store'
import { LIANGSHEN_PRESET_ID } from '../core/lever.ts'
import { PredictionTurnTail as PredictionTurnTailComponent } from './predictionOverlay.tsx'
import {
  RemotePredictionJobRoster,
  hasPendingPredictionJobs,
  type PredictionJobListFrameLike,
  type PredictionJobRosterLike,
  type PredictionJobStreamOptions,
  type PredictionManagedJobStreamLike,
} from './prediction-jobs.ts'
import { PredictionFeedbackStore, PredictionStorageStore, isValidPredictionWorkspace, type StorageLike } from './prediction-storage.ts'
import { en, zh, type LiangShenKey } from './locales.ts'
import {
  PREDICTION_CLIENT_ROUTE,
  PREDICTION_CLIENT_TIMEOUT_MS,
  PREDICTION_MODEL_CATALOG_CLIENT_TIMEOUT_MS,
  PREDICTION_MODEL_CLIENT_ROUTE,
  PREDICTION_MAX_AUTO_RETRIES,
  PREDICTION_RETRY_DELAY_MS,
  PREDICTION_SLOT_ID,
  isCompletedTurnEndReason,
  normalizeCandidates,
  normalizePredictionConfig,
  parsePredictionModelCatalogBody,
  type PredictionConfigReader,
  type PredictionModelOption,
  type ResolvedPredictionConfig,
} from '../core/prediction.ts'

export interface PredictionModelCatalogSnapshot {
  readonly status: 'idle' | 'loading' | 'ready' | 'error'
  readonly models: readonly PredictionModelOption[]
  readonly partial: boolean
}

export interface PredictionModelCatalogStoreOptions {
  readonly fetchImpl?: typeof fetch
  readonly timeoutMs?: number
}

/** Rejects on abort even when the underlying promise never settles; no unhandled rejections. */
function raceWithAbort<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let done = false
    const onAbort = (): void => {
      if (done) return
      done = true
      reject(new Error('model catalog aborted'))
    }
    if (signal.aborted) {
      onAbort()
      return
    }
    signal.addEventListener('abort', onAbort, { once: true })
    work.then(
      (value) => {
        if (done) return
        done = true
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      () => {
        if (done) return
        done = true
        signal.removeEventListener('abort', onAbort)
        reject(new Error('model catalog request failed'))
      },
    )
  })
}

/** Browser store for the authenticated, credential-free prediction model catalog with bounded loading. */
export class PredictionModelCatalogStore {
  private readonly store: SnapshotStore<PredictionModelCatalogSnapshot> = createSnapshotStore({
    status: 'idle',
    models: [],
    partial: false,
  })
  private readonly fetchImpl: typeof fetch
  private readonly timeoutMs: number
  private inflight: { controller: AbortController; timer: ReturnType<typeof setTimeout>; promise: Promise<void> } | undefined
  private requestSeq = 0
  private closed = false

  constructor(options: PredictionModelCatalogStoreOptions = {}) {
    this.fetchImpl = options.fetchImpl ?? ((...args: Parameters<typeof fetch>) => globalThis.fetch(...args))
    this.timeoutMs = options.timeoutMs !== undefined && options.timeoutMs > 0
      ? options.timeoutMs
      : PREDICTION_MODEL_CATALOG_CLIENT_TIMEOUT_MS
  }

  getSnapshot = (): PredictionModelCatalogSnapshot => this.store.getSnapshot()

  subscribe = (listener: () => void): (() => void) => {
    if (this.getSnapshot().status === 'idle') void this.load()
    return this.store.subscribe(listener)
  }

  load(): Promise<void> {
    if (this.closed) return Promise.resolve()
    if (this.inflight !== undefined) return this.inflight.promise
    const controller = new AbortController()
    const requestId = ++this.requestSeq
    const previous = this.store.getSnapshot()
    this.store.set({ status: 'loading', models: previous.models, partial: previous.partial })
    const timer = setTimeout(() => { controller.abort() }, this.timeoutMs)

    const promise = (async () => {
      try {
        const response = await raceWithAbort(this.fetchImpl(PREDICTION_MODEL_CLIENT_ROUTE, {
          method: 'GET',
          credentials: 'same-origin',
          headers: { accept: 'application/json' },
          signal: controller.signal,
        }), controller.signal)
        if (!response.ok) throw new Error('model catalog HTTP failure')
        const payload: unknown = await raceWithAbort(response.json(), controller.signal)
        const parsed = parsePredictionModelCatalogBody(payload)
        if (parsed === undefined) throw new Error('model catalog payload invalid')
        if (this.closed || controller.signal.aborted || requestId !== this.requestSeq) return
        this.store.set({ status: 'ready', models: parsed.models, partial: parsed.partial })
      } catch {
        if (this.closed || requestId !== this.requestSeq) return
        const current = this.store.getSnapshot()
        this.store.set({ status: 'error', models: current.models, partial: current.partial })
      } finally {
        clearTimeout(timer)
        if (this.inflight?.controller === controller) this.inflight = undefined
      }
    })()
    this.inflight = { controller, timer, promise }
    return promise
  }

  dispose(): void {
    if (this.closed) return
    this.closed = true
    this.requestSeq += 1
    const inflight = this.inflight
    this.inflight = undefined
    if (inflight !== undefined) {
      clearTimeout(inflight.timer)
      inflight.controller.abort()
    }
  }
}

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
  submit?(): void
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
  readonly turn: number
  readonly seq: number
  readonly turnClosed: boolean
  readonly turnEndReason?: string
  readonly closingTextPresent?: boolean
  readonly sessionModel?: string
  readonly workingDirectory?: string
}

export function isReadOnlySession(facts: Pick<PredictionInputFacts, 'subagentMode' | 'canPrompt'>): boolean {
  if (!facts.canPrompt) return true
  return facts.subagentMode !== null && facts.subagentMode !== 'continuable'
}

/** Session-level prompt readiness shared by every turn tail in the same session. */
export function isDraftPromptable(facts: PredictionInputFacts): boolean {
  if (facts.running || facts.removed || facts.blank || facts.awaitingFirstTurn) return false
  if (isReadOnlySession(facts)) return false
  if (facts.draft !== '' || facts.phase !== 'plain') return false
  return true
}

/** Only a genuinely completed reply (completed turn/end reason + non-empty closing assistant text) qualifies. */
export function isCompletedReplyTail(facts: PredictionInputFacts): boolean {
  return facts.turnClosed && isCompletedTurnEndReason(facts.turnEndReason) && facts.closingTextPresent === true
}

export function isPromptableNow(facts: PredictionInputFacts): boolean {
  return isDraftPromptable(facts) && isCompletedReplyTail(facts)
}

export interface PredictionSessionListSnapshot {
  readonly byId: Readonly<Record<string, { readonly parentId?: string; readonly origin?: string; readonly running: boolean }>>
}

export interface PredictionSessionListStore {
  getSnapshot(): PredictionSessionListSnapshot
  subscribe(listener: () => void): () => void
}

export function hasRunningPredictionDescendant(snapshot: PredictionSessionListSnapshot | undefined, sessionId: string): boolean {
  if (snapshot === undefined) return false
  const children = new Map<string, string[]>()
  for (const [id, row] of Object.entries(snapshot.byId)) {
    if (row.origin !== 'subagent' || row.parentId === undefined) continue
    const siblings = children.get(row.parentId) ?? []
    siblings.push(id)
    children.set(row.parentId, siblings)
  }
  const pending = [sessionId]
  const visited = new Set<string>()
  while (pending.length > 0) {
    const parent = pending.pop() as string
    for (const child of children.get(parent) ?? []) {
      if (visited.has(child)) continue
      visited.add(child)
      if (snapshot.byId[child]?.running === true) return true
      pending.push(child)
    }
  }
  return false
}

export interface PredictionSnapshot {
  readonly sessionId: string | undefined
  readonly candidates: readonly string[]
  readonly activeIndex: number
  readonly visible: boolean
  readonly draftRev: number
  readonly turn: number
  readonly seq: number
  readonly generation: number
  readonly signature: string
  readonly manual?: boolean
  readonly pending?: boolean
  readonly retry?: boolean
}

const EMPTY_SNAPSHOT: PredictionSnapshot = {
  sessionId: undefined,
  candidates: [],
  activeIndex: 0,
  visible: false,
  draftRev: -1,
  turn: -1,
  seq: -1,
  generation: -1,
  signature: '',
}

export interface PredictionTurnRef {
  readonly turn: number
  readonly seq: number
}

export interface PredictionKeyEvent {
  readonly key: string
  readonly code?: string
  readonly target?: EventTarget | null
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
  observe(facts: PredictionInputFacts, actions: PredictionInputActionsLike, observerId?: string): void
  detach(sessionId?: string, observerId?: string): void
  adopt(index?: number, expected?: PredictionTurnRef): boolean
  dismiss(): boolean
  selectRelative(delta: number): void
  selectIndex(index: number): void
  text(key: PredictionLocaleKey, vars?: Readonly<Record<string, string | number>>): string
  handleKey(event: PredictionKeyEvent, guards?: PredictionKeyGuards): boolean
  request(sessionId: string): boolean
}

interface InflightRequest {
  readonly controller: AbortController
  readonly timer: ReturnType<typeof setTimeout>
  readonly requestId: number
  readonly generation: number
  readonly draftRev: number
  readonly turn: number
  readonly seq: number
  readonly signature: string
}

interface SessionTrack {
  readonly sessionId: string
  latestTurn: number | undefined
  latestTurnSeq: number | undefined
  anchorReady: boolean
  sessionModel: string
  generation: number
  lastRequestedSignature: string | undefined
  dismissedSignature: string | undefined
  configKey: string
  configHydrated: boolean
  sending: boolean
  readonly observers: Set<string>
  inflight: InflightRequest | undefined
  retryTimer: ReturnType<typeof setTimeout> | undefined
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
  readonly storage?: StorageLike | null
  readonly now?: () => number
  readonly isConfigReady?: () => boolean
  readonly feedbackStore?: PredictionFeedbackStore
  readonly sessionList?: PredictionSessionListStore
  readonly jobRoster?: PredictionJobRosterLike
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

interface PredictionRemoteStreamFace {
  $stream(options: PredictionJobStreamOptions): PredictionManagedJobStreamLike
}

interface PredictionJobNamespaceFace {
  list(request: { sessionId: string }, signal?: AbortSignal): AsyncIterable<PredictionJobListFrameLike>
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

const BLOCKED_TARGET_TAGS = new Set(['INPUT', 'TEXTAREA', 'SELECT', 'BUTTON', 'A', 'OPTION', 'DIALOG'])
const BLOCKED_TARGET_ROLES = new Set(['menu', 'menuitem', 'listbox', 'option', 'dialog', 'alertdialog', 'combobox'])

function elementTreeAllowsPredictionKey(element: unknown): boolean {
  if (element === null || element === undefined || typeof element !== 'object') return true
  const candidate = element as Element
  if (typeof candidate.tagName !== 'string') return true
  const inComposer = typeof candidate.closest === 'function'
    ? candidate.closest('[data-composer-input]') !== null
    : typeof candidate.getAttribute === 'function' && candidate.getAttribute('data-composer-input') !== null
  let node: Element | null = candidate
  for (let depth = 0; node !== null && depth < 64; depth += 1) {
    const tag = typeof node.tagName === 'string' ? node.tagName.toUpperCase() : ''
    if (tag === 'BODY' || tag === 'HTML') return true
    if (BLOCKED_TARGET_TAGS.has(tag)) return false
    const currentNode = node
    const getAttr = (name: string): string | null => typeof currentNode.getAttribute === 'function' ? currentNode.getAttribute(name) : null
    const contentEditable = getAttr('contenteditable')
    if (contentEditable !== null && contentEditable !== 'false' && !inComposer) return false
    const role = getAttr('role')
    if (role !== null && BLOCKED_TARGET_ROLES.has(role)) return false
    if (getAttr('aria-modal') === 'true' || getAttr('popover') !== null || getAttr('data-menu-popup') !== null) return false
    node = node.parentElement ?? null
  }
  return true
}

/** Allows body / no interactive focus or the current composer editor only; both target and activeElement must pass. */
export function isPredictionShortcutTargetAllowed(target?: unknown, activeElement?: unknown): boolean {
  const active = activeElement !== undefined
    ? activeElement
    : (typeof document !== 'undefined' ? document.activeElement : undefined)
  return elementTreeAllowsPredictionKey(target) && elementTreeAllowsPredictionKey(active)
}

function configKeyOf(config: ResolvedPredictionConfig): string {
  return [config.promptPrediction ? '1' : '0', String(config.predictionCandidates), config.predictionModel, config.predictionHistoryReference ? '1' : '0', config.predictionTiming].join('|')
}

export function defaultKeyGuards(): PredictionKeyGuards {
  if (typeof document === 'undefined') return {}
  try {
    let popoverOpen = false
    try { popoverOpen = document.querySelector('[popover]:popover-open') !== null } catch { popoverOpen = false }
    const menuOpen = popoverOpen || document.querySelector(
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
  private readonly persistence: PredictionStorageStore
  private readonly feedbackStore: PredictionFeedbackStore
  private readonly configReady: () => boolean
  private readonly sessionList: PredictionSessionListStore | undefined
  private readonly unsubscribeSessionList: (() => void) | undefined
  private jobRoster: PredictionJobRosterLike | undefined
  private unsubscribeJobRoster: (() => void) | undefined
  private readonly jobWatches = new Map<string, () => void>()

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
    this.configReady = options.isConfigReady ?? (() => true)
    this.feedbackStore = options.feedbackStore ?? new PredictionFeedbackStore({
      ...(options.storage !== undefined ? { storage: options.storage } : {}),
      ...(options.now !== undefined ? { now: options.now } : {}),
    })
    this.persistence = new PredictionStorageStore({
      ...(options.storage !== undefined ? { storage: options.storage } : {}),
      ...(options.now !== undefined ? { now: options.now } : {}),
    })
    this.sessionEligible = options.isLiangShenSession ?? ((sessionId: string): boolean => {
      const sessions = readService<{
        projectionValues?(id: string): { agentPreset?: unknown } | undefined
      }>(ctx, 'sessions')
      return sessions?.projectionValues?.(sessionId)?.agentPreset === LIANGSHEN_PRESET_ID
    })
    this.sessionList = options.sessionList ?? readService<{ list?: PredictionSessionListStore }>(ctx, 'sessions')?.list
    try {
      this.unsubscribeSessionList = this.sessionList?.subscribe(() => { this.refreshDescendants() })
    } catch {
      this.unsubscribeSessionList = undefined
    }
    if (options.jobRoster !== undefined) this.setJobRoster(options.jobRoster)
  }

  attachJobRoster(roster: PredictionJobRosterLike): () => void {
    if (this.closed) return () => {}
    this.setJobRoster(roster)
    return () => {
      if (this.jobRoster === roster) this.setJobRoster(undefined)
    }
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
      && current.turn === snapshot.turn
      && current.seq === snapshot.seq
      && current.generation === snapshot.generation
      && current.signature === snapshot.signature
      && current.manual === snapshot.manual
      && current.pending === snapshot.pending
      && current.retry === snapshot.retry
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

  private trackFor(facts: PredictionInputFacts, actions: PredictionInputActionsLike, observerId?: string): SessionTrack {
    let track = this.tracks.get(facts.sessionId)
    if (track === undefined) {
      track = {
        sessionId: facts.sessionId,
        latestTurn: undefined,
        latestTurnSeq: undefined,
        anchorReady: false,
        sessionModel: facts.sessionModel ?? '',
        generation: 0,
        lastRequestedSignature: undefined,
        dismissedSignature: undefined,
        retryTimer: undefined,
        configKey: this.configReady() ? configKeyOf(this.safeConfig()) : '',
        configHydrated: this.configReady(),
        sending: false,
        observers: new Set(),
        inflight: undefined,
        actions,
        latest: facts,
      }
      this.tracks.set(facts.sessionId, track)
      if (this.tracks.size > 64) {
        for (const key of this.tracks.keys()) {
          if (this.tracks.size <= 64) break
          if (key === facts.sessionId) continue
          const evicted = this.tracks.get(key)
          if (evicted !== undefined) {
            evicted.generation += 1
            this.abortInflight(evicted)
          }
          this.tracks.delete(key)
        }
      }
    }
    track.actions = actions
    track.latest = facts
    track.observers.add(observerId ?? 'default')
    return track
  }

  private abortInflight(track: SessionTrack): void {
    if (track.retryTimer !== undefined) {
      clearTimeout(track.retryTimer)
      track.retryTimer = undefined
    }
    const inflight = track.inflight
    if (inflight === undefined) return
    track.inflight = undefined
    clearTimeout(inflight.timer)
    inflight.controller.abort()
  }

  private effectiveRouteFor(track: SessionTrack, config: ResolvedPredictionConfig): string {
    return config.predictionModel !== '' ? config.predictionModel : track.sessionModel
  }

  private anchorSignature(track: SessionTrack, config: ResolvedPredictionConfig): string {
    if (track.latestTurn === undefined || track.latestTurnSeq === undefined) return ''
    return [config.promptPrediction ? '1' : '0', String(config.predictionCandidates), this.effectiveRouteFor(track, config), String(track.latestTurn), String(track.latestTurnSeq), config.predictionHistoryReference ? '1' : '0', config.predictionTiming].join('|')
  }

  observe(facts: PredictionInputFacts, actions: PredictionInputActionsLike, observerId?: string): void {
    if (this.closed || typeof facts.sessionId !== 'string' || facts.sessionId === '') return
    const track = this.trackFor(facts, actions, observerId)
    const config = this.safeConfig()
    if (facts.sessionModel !== undefined) track.sessionModel = facts.sessionModel
    if (config.predictionModel === '' && track.sessionModel === '') {
      const stored = this.persistence.read(facts.sessionId)
      if (stored !== undefined && stored.effectiveRoute !== '') track.sessionModel = stored.effectiveRoute
    }
    if (isCompletedReplyTail(facts)) {
      const stored = this.persistence.read(facts.sessionId)
      const belowStored = stored !== undefined && facts.turn < stored.turn && (track.latestTurn === undefined || track.latestTurn < stored.turn)
      if (!belowStored && (track.latestTurn === undefined || facts.turn >= track.latestTurn)) {
        track.latestTurn = facts.turn
        track.latestTurnSeq = facts.seq
        track.anchorReady = true
      }
    }
    this.evaluateTrack(track, config)
  }

  private evaluateTrack(track: SessionTrack, config: ResolvedPredictionConfig, force = false, attempt = 1, retryUi = false): void {
    this.syncJobWatch(track, config)
    if (!this.configReady()) {
      track.generation += 1
      this.abortInflight(track)
      this.hideFor(track.sessionId)
      return
    }
    const nextConfigKey = configKeyOf(config)
    if (!track.configHydrated) {
      track.configHydrated = true
      track.configKey = nextConfigKey
    } else if (track.configKey !== nextConfigKey) {
      this.persistence.clear(track.sessionId)
      track.configKey = nextConfigKey
      track.lastRequestedSignature = undefined
    }

    if (!config.promptPrediction || !this.canPredict(track.sessionId, track.latest.agentPreset)) {
      track.generation += 1
      this.abortInflight(track)
      track.lastRequestedSignature = undefined
      this.hideFor(track.sessionId)
      return
    }

    const draftReady = isDraftPromptable(track.latest)
    const stored = force ? undefined : this.persistence.read(track.sessionId)

    // Turn tails mount and observe in arbitrary order; an anchor older than stored must neither clear it nor request.
    if (stored !== undefined && track.latestTurn !== undefined && track.latestTurn < stored.turn) {
      if (!draftReady) this.hideFor(track.sessionId)
      return
    }

    const signature = this.anchorSignature(track, config)
    if ((track.inflight !== undefined || track.retryTimer !== undefined) && (
      !draftReady
      || signature === ''
      || (track.inflight !== undefined && (track.inflight.signature !== signature || track.inflight.draftRev !== track.latest.draftRev))
    )) {
      track.generation += 1
      this.abortInflight(track)
    }

    const visible = this.store.getSnapshot()
    if (visible.sessionId === track.sessionId && (
      !draftReady
      || signature === ''
      || visible.signature !== signature
      || visible.draftRev !== track.latest.draftRev
    )) {
      this.hideFor(track.sessionId)
    }

    if (!draftReady || !track.anchorReady || signature === '') return

    // Restore precedes manual and agents gates: matching stored candidates never auto-request.
    if (stored !== undefined) {
      const matches = stored.turn === track.latestTurn
        && stored.seq === track.latestTurnSeq
        && stored.signature === signature
        && stored.effectiveRoute === this.effectiveRouteFor(track, config)
      if (matches) {
        if (!stored.visible || stored.dismissed || stored.consumed) {
          track.dismissedSignature = stored.signature
          track.lastRequestedSignature = stored.signature
          if (config.predictionTiming !== 'manual') {
            this.hideFor(track.sessionId)
            return
          }
        } else if (track.dismissedSignature !== signature) {
          let restoreSpan: TokenSpanLike
          try {
            restoreSpan = track.actions.captureInsertion()
          } catch {
            return
          }
          if (restoreSpan.draftRev !== track.latest.draftRev) return
          track.lastRequestedSignature = stored.signature
          this.publish({
            sessionId: track.sessionId,
            candidates: [...stored.candidates],
            activeIndex: 0,
            visible: true,
            draftRev: restoreSpan.draftRev,
            turn: stored.turn,
            seq: stored.seq,
            generation: track.generation,
            signature: stored.signature,
          })
          return
        }
      } else {
        this.persistence.clear(track.sessionId)
      }
    }

    if (config.predictionTiming === 'manual' && !force) {
      const current = this.store.getSnapshot()
      if (current.sessionId === track.sessionId && current.visible && current.signature === signature && current.draftRev === track.latest.draftRev) return
      this.publish({
        sessionId: track.sessionId,
        candidates: [],
        activeIndex: 0,
        visible: false,
        draftRev: track.latest.draftRev,
        turn: track.latestTurn as number,
        seq: track.latestTurnSeq as number,
        generation: track.generation,
        signature,
        manual: true,
        pending: current.sessionId === track.sessionId && current.signature === signature && current.pending === true,
      })
      return
    }

    const waitsForAgents = config.predictionTiming === 'agents' || config.predictionTiming === 'agentsJobs'
    const waitsForJobs = config.predictionTiming === 'agentsJobs'
    const blockedByAgents = waitsForAgents && (
      this.sessionList === undefined || hasRunningPredictionDescendant(this.sessionList.getSnapshot(), track.sessionId)
    )
    const blockedByJobs = waitsForJobs && (
      this.jobRoster === undefined || hasPendingPredictionJobs(this.jobRoster.getSnapshot(track.sessionId), track.sessionId)
    )
    if (!force && (blockedByAgents || blockedByJobs)) {
      if (track.inflight !== undefined || track.retryTimer !== undefined) {
        track.generation += 1
        this.abortInflight(track)
      }
      if (track.lastRequestedSignature === signature) track.lastRequestedSignature = undefined
      this.hideFor(track.sessionId)
      return
    }

    if (!force && (track.lastRequestedSignature === signature || track.dismissedSignature === signature)) return
    const current = this.store.getSnapshot()
    if (!force && current.sessionId === track.sessionId && current.visible && current.signature === signature) return

    let span: TokenSpanLike
    try {
      span = track.actions.captureInsertion()
    } catch {
      return
    }
    if (span.draftRev !== track.latest.draftRev) return
    track.lastRequestedSignature = signature
    this.startRequest(track, span.draftRev, config.predictionCandidates, track.latestTurn as number, track.latestTurnSeq as number, signature, force, attempt, retryUi)
  }

  request(sessionId: string): boolean {
    if (this.closed || !this.configReady()) return false
    const config = this.safeConfig()
    const track = this.tracks.get(sessionId)
    if (!config.promptPrediction || track === undefined) return false
    const current = this.store.getSnapshot()
    const retryPrompt = current.retry === true && current.sessionId === sessionId && current.signature !== ''
    if (config.predictionTiming !== 'manual' && !retryPrompt) return false
    if (!this.canPredict(sessionId, track.latest.agentPreset) || !isDraftPromptable(track.latest) || !track.anchorReady) return false
    const signature = this.anchorSignature(track, config)
    if (signature === '') return false
    if (retryPrompt && (current.signature !== signature || current.draftRev !== track.latest.draftRev || current.turn !== track.latestTurn || current.seq !== track.latestTurnSeq)) return false
    track.dismissedSignature = undefined
    track.lastRequestedSignature = undefined
    this.persistence.clear(sessionId)
    this.evaluateTrack(track, config, true, 1, retryPrompt)
    return track.inflight !== undefined
  }

  detach(sessionId?: string, observerId?: string): void {
    if (sessionId === undefined) {
      this.releaseAllJobWatches()
      for (const track of this.tracks.values()) {
        track.generation += 1
        this.abortInflight(track)
      }
      this.tracks.clear()
      this.publish(EMPTY_SNAPSHOT)
      return
    }
    const track = this.tracks.get(sessionId)
    if (track === undefined) return
    if (observerId !== undefined) {
      track.observers.delete(observerId)
      if (track.observers.size > 0) return
    }
    track.generation += 1
    this.abortInflight(track)
    this.tracks.delete(sessionId)
    const releaseJobWatch = this.jobWatches.get(sessionId)
    if (releaseJobWatch !== undefined) {
      this.jobWatches.delete(sessionId)
      try { releaseJobWatch() } catch {}
    }
    this.hideFor(sessionId)
  }

  private startRequest(track: SessionTrack, draftRev: number, limit: number, turn: number, seq: number, signature: string, manual = false, attempt = 1, retryUi = false): void {
    this.abortInflight(track)
    track.generation += 1
    const generation = track.generation
    const controller = new AbortController()
    const requestId = ++this.requestSeq
    const timer = setTimeout(() => { controller.abort() }, this.timeoutMs)
    track.inflight = { controller, timer, requestId, generation, draftRev, turn, seq, signature }
    if (manual || retryUi) {
      this.publish({
        sessionId: track.sessionId,
        candidates: [],
        activeIndex: 0,
        visible: false,
        draftRev,
        turn,
        seq,
        generation,
        signature,
        ...(retryUi ? { retry: true } : { manual: true }),
        pending: true,
      })
    }

    const workspace = track.latest.workingDirectory
    const feedback = isValidPredictionWorkspace(workspace) ? this.feedbackStore.select(workspace) : undefined
    const body = JSON.stringify({
      sessionId: track.sessionId,
      draftRev,
      limit,
      ...(feedback === undefined ? {} : { feedback }),
    })
    let failed = false
    const work = async (): Promise<void> => {
      try {
        const response = await this.fetchImpl(PREDICTION_CLIENT_ROUTE, {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          body,
          signal: controller.signal,
        })
        if (controller.signal.aborted || this.closed) return
        if (!response.ok) {
          failed = true
          return
        }
        const payload: unknown = await response.json()
        if (controller.signal.aborted || this.closed) return
        const candidates = payload !== null && typeof payload === 'object'
          && (payload as { ok?: unknown }).ok === true
          ? normalizeCandidates((payload as { candidates?: unknown }).candidates, limit)
          : []
        if (candidates.length === 0) {
          failed = true
          return
        }
        this.applyResponse(track, generation, requestId, draftRev, turn, seq, signature, candidates)
      } catch {
        if (!controller.signal.aborted) failed = true
      } finally {
        clearTimeout(timer)
        if (track.inflight?.requestId === requestId) {
          track.inflight = undefined
          if (failed && !controller.signal.aborted && !this.closed) {
            this.scheduleRetryOrPrompt(track, draftRev, turn, seq, signature, attempt, retryUi)
          } else if (manual || retryUi) {
            const current = this.store.getSnapshot()
            if (current.sessionId === track.sessionId && current.signature === signature && current.pending === true) {
              this.publish({ ...current, pending: false })
            }
          }
        }
      }
    }
    void work().catch(() => {})
  }

  private scheduleRetryOrPrompt(track: SessionTrack, draftRev: number, turn: number, seq: number, signature: string, attempt: number, retryUi: boolean): void {
    if (this.closed || track.inflight !== undefined || track.retryTimer !== undefined) return
    if (track.latestTurn !== turn || track.latestTurnSeq !== seq || track.dismissedSignature === signature) return
    const configNow = this.safeConfig()
    if (!configNow.promptPrediction || !this.canPredict(track.sessionId, track.latest.agentPreset)) return
    if (this.anchorSignature(track, configNow) !== signature) return
    if (!isDraftPromptable(track.latest) || track.latest.draftRev !== draftRev) return
    try {
      if (track.actions.captureInsertion().draftRev !== draftRev) return
    } catch {
      return
    }

    const showManualAction = configNow.predictionTiming === 'manual' && !retryUi
    if (!showManualAction && !retryUi && attempt <= PREDICTION_MAX_AUTO_RETRIES) {
      const timer = setTimeout(() => {
        if (track.retryTimer !== timer) return
        track.retryTimer = undefined
        if (this.closed || track.inflight !== undefined) return
        if (track.dismissedSignature === signature || track.lastRequestedSignature !== signature) return
        track.lastRequestedSignature = undefined
        this.evaluateTrack(track, this.safeConfig(), false, attempt + 1, false)
      }, PREDICTION_RETRY_DELAY_MS)
      track.retryTimer = timer
      return
    }

    this.publish({
      sessionId: track.sessionId,
      candidates: [],
      activeIndex: 0,
      visible: false,
      draftRev,
      turn,
      seq,
      generation: track.generation,
      signature,
      ...(showManualAction ? { manual: true } : { retry: true }),
      pending: false,
    })
  }

  private applyResponse(
    track: SessionTrack,
    generation: number,
    requestId: number,
    draftRev: number,
    turn: number,
    seq: number,
    signature: string,
    candidates: readonly string[],
  ): void {
    if (this.closed || track.generation !== generation) return
    const configNow = this.safeConfig()
    if (!configNow.promptPrediction || !this.canPredict(track.sessionId, track.latest.agentPreset)) return
    if (track.inflight?.requestId !== requestId) return
    if (candidates.length === 0) return
    if (track.latestTurn !== turn || track.latestTurnSeq !== seq) return
    if (this.anchorSignature(track, configNow) !== signature) return
    if (!isDraftPromptable(track.latest) || track.latest.draftRev !== draftRev) return
    try {
      if (track.actions.captureInsertion().draftRev !== draftRev) return
    } catch {
      return
    }
    this.persistence.save({
      sessionId: track.sessionId,
      turn,
      seq,
      signature,
      effectiveRoute: this.effectiveRouteFor(track, configNow),
      candidates: [...candidates],
      visible: true,
      dismissed: false,
      consumed: false,
    })
    this.publish({
      sessionId: track.sessionId,
      candidates: [...candidates],
      activeIndex: 0,
      visible: true,
      draftRev,
      turn,
      seq,
      generation: track.generation,
      signature,
    })
  }

  dismiss(): boolean {
    const current = this.store.getSnapshot()
    if (!current.visible || current.sessionId === undefined) return false
    const track = this.tracks.get(current.sessionId)
    if (track !== undefined) {
      track.dismissedSignature = current.signature
      track.generation += 1
      this.persistence.save({
        sessionId: current.sessionId,
        turn: current.turn,
        seq: current.seq,
        signature: current.signature,
        effectiveRoute: this.effectiveRouteFor(track, this.safeConfig()),
        candidates: [...current.candidates],
        visible: false,
        dismissed: true,
        consumed: false,
      })
      const workspace = track.latest.workingDirectory
      if (isValidPredictionWorkspace(workspace)) {
        this.feedbackStore.recordDismissed(workspace, track.sessionId, current.candidates)
      }
    }
    this.publish(EMPTY_SNAPSHOT)
    const config = this.safeConfig()
    if (track !== undefined && config.predictionTiming === 'manual') this.evaluateTrack(track, config)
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

  /** Explicit activation inserts through revision-guarded InputActions and submits once; never auto-sends on arrival. */
  adopt(index?: number, expected?: PredictionTurnRef): boolean {
    if (this.closed || !this.configReady() || !this.safeConfig().promptPrediction) {
      this.publish(EMPTY_SNAPSHOT)
      return false
    }
    const current = this.store.getSnapshot()
    if (!current.visible || current.sessionId === undefined || current.candidates.length === 0) return false
    const track = this.tracks.get(current.sessionId)
    if (track === undefined || track.sending) return false

    const target = index ?? current.activeIndex
    if (target < 0 || target >= current.candidates.length) return false
    if (expected !== undefined && (expected.turn !== current.turn || expected.seq !== current.seq)) return false

    const valid = this.canPredict(current.sessionId, track.latest.agentPreset)
      && track.latestTurn === current.turn
      && track.latestTurnSeq === current.seq
      && track.dismissedSignature !== current.signature
      && current.signature !== ''
      && this.anchorSignature(track, this.safeConfig()) === current.signature
      && current.generation === track.generation
      && isDraftPromptable(track.latest)
      && track.latest.draftRev === current.draftRev
      && typeof track.actions.submit === 'function'
    if (!valid) {
      this.hideFor(current.sessionId)
      return false
    }

    let span: TokenSpanLike
    try {
      span = track.actions.captureInsertion()
    } catch {
      this.hideFor(current.sessionId)
      return false
    }
    if (span.draftRev !== current.draftRev) {
      this.hideFor(current.sessionId)
      return false
    }
    const text = current.candidates[target]
    if (typeof text !== 'string' || text === '') {
      this.hideFor(current.sessionId)
      return false
    }

    track.sending = true
    try {
      let applied = false
      try {
        applied = track.actions.insertText(text, { start: span.start, end: span.end, draftRev: span.draftRev }) === true
      } catch {
        applied = false
      }
      if (!applied) {
        this.hideFor(current.sessionId)
        return false
      }
      track.dismissedSignature = current.signature
      track.generation += 1
      this.publish(EMPTY_SNAPSHOT)
      try {
        track.actions.submit?.()
      } catch {
        track.dismissedSignature = undefined
        return false
      }
      this.persistence.save({
        sessionId: current.sessionId,
        turn: current.turn,
        seq: current.seq,
        signature: current.signature,
        effectiveRoute: this.effectiveRouteFor(track, this.safeConfig()),
        candidates: [...current.candidates],
        visible: false,
        dismissed: false,
        consumed: true,
      })
      const workspace = track.latest.workingDirectory
      if (isValidPredictionWorkspace(workspace)) {
        this.feedbackStore.recordAdopted(workspace, track.sessionId, text)
      }
      return true
    } finally {
      track.sending = false
    }
  }

  handleKey(event: PredictionKeyEvent, guards?: PredictionKeyGuards): boolean {
    if (this.closed) return false
    if (event.isComposing === true || event.keyCode === 229 || event.key === 'Process') return false
    if (!isPredictionShortcutTargetAllowed(event.target)) return false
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
    for (const track of this.tracks.values()) {
      this.evaluateTrack(track, config)
    }
  }

  refreshDescendants(): void {
    if (this.closed) return
    const config = this.safeConfig()
    if (config.predictionTiming !== 'agents' && config.predictionTiming !== 'agentsJobs') return
    for (const track of this.tracks.values()) this.evaluateTrack(track, config)
  }

  refreshJobs(): void {
    if (this.closed) return
    const config = this.safeConfig()
    if (config.predictionTiming !== 'agentsJobs') {
      for (const track of this.tracks.values()) this.syncJobWatch(track, config)
      return
    }
    for (const track of this.tracks.values()) this.evaluateTrack(track, config)
  }

  private setJobRoster(roster: PredictionJobRosterLike | undefined): void {
    try { this.unsubscribeJobRoster?.() } catch {}
    this.unsubscribeJobRoster = undefined
    this.releaseAllJobWatches()
    this.jobRoster = roster
    if (roster !== undefined) {
      try {
        this.unsubscribeJobRoster = roster.subscribe(() => { this.refreshJobs() })
      } catch {
        this.unsubscribeJobRoster = undefined
      }
    }
    if (this.closed) return
    const config = this.safeConfig()
    for (const track of this.tracks.values()) this.evaluateTrack(track, config)
  }

  private syncJobWatch(track: SessionTrack, config: ResolvedPredictionConfig): void {
    const shouldWatch = this.jobRoster !== undefined && config.predictionTiming === 'agentsJobs' && track.anchorReady
    const existing = this.jobWatches.get(track.sessionId)
    if (shouldWatch) {
      if (existing !== undefined || this.jobRoster === undefined) return
      try {
        this.jobWatches.set(track.sessionId, this.jobRoster.watch(track.sessionId))
      } catch {
      }
      return
    }
    if (existing !== undefined) {
      this.jobWatches.delete(track.sessionId)
      try { existing() } catch {}
    }
  }

  private releaseAllJobWatches(): void {
    for (const release of this.jobWatches.values()) {
      try { release() } catch {}
    }
    this.jobWatches.clear()
  }

  dispose(): void {
    if (this.closed) return
    this.closed = true
    try { this.unsubscribeJobRoster?.() } catch {}
    this.unsubscribeJobRoster = undefined
    this.releaseAllJobWatches()
    this.jobRoster = undefined
    for (const track of this.tracks.values()) {
      this.abortInflight(track)
      track.generation += 1
    }
    this.tracks.clear()
    try { this.unsubscribeSessionList?.() } catch {}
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
        const off = slots.inject('conversation.chat.turnTail', () => {
          try {
            const unregister = slots.register({
              name: 'conversation.chat.turnTail',
              id: PREDICTION_SLOT_ID,
              order: 30,
              inject: () => ({ prediction: controller.face() }),
            }, PredictionTurnTailComponent)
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
  let jobRosterFiber: { dispose(): Promise<void> } | undefined
  if (options.jobRoster === undefined) {
    try {
      jobRosterFiber = ctx.inject(['remote:job'], (scope) => {
        const remote = readService<PredictionRemoteStreamFace>(scope, 'remote')
        const jobs = readService<PredictionJobNamespaceFace>(scope, 'remote:job')
        if (remote === undefined || jobs === undefined || typeof remote.$stream !== 'function' || typeof jobs.list !== 'function') return
        const roster = new RemotePredictionJobRoster(
          (sessionId, signal) => jobs.list({ sessionId }, signal),
          optionsOf => remote.$stream(optionsOf),
        )
        const detachRoster = controller.attachJobRoster(roster)
        return () => {
          detachRoster()
          roster.dispose()
        }
      })
    } catch {
      jobRosterFiber = undefined
    }
  }

  const disposeAll = (): void => {
    if (disposed) return
    disposed = true
    const fiber = jobRosterFiber
    jobRosterFiber = undefined
    if (fiber !== undefined) {
      try { void fiber.dispose().catch(() => {}) } catch {}
    }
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

export { PredictionTurnTail } from './predictionOverlay.tsx'
