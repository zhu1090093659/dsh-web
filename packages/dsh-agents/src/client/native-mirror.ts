import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type { AgentsTransport } from './host-api.ts'
import type { NativeLaunchTarget } from '../protocol.ts'

export interface PendingAgentTarget {
  readonly target: NativeLaunchTarget
  readonly label: string
}

export interface AgentTargetStore {
  get(sessionId: string): PendingAgentTarget | undefined
  set(sessionId: string, value: PendingAgentTarget): void
  clear(sessionId: string): void
  subscribe(listener: () => void): () => void
}

export function createAgentTargetStore(): AgentTargetStore {
  const map = new Map<string, PendingAgentTarget>()
  const listeners = new Set<() => void>()
  const notify = (): void => { for (const listener of [...listeners]) listener() }
  return {
    get: sessionId => map.get(sessionId),
    set(sessionId, value) { map.set(sessionId, value); notify() },
    clear(sessionId) { if (map.delete(sessionId)) notify() },
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener) } },
  }
}
import { t } from './locales.ts'

export interface MirrorBridge {
  isMirrorSessionId(sessionId: string): boolean
  isKnownNonMirror(sessionId: string): boolean
  hasMirrorSessions(): boolean
  add(sessionId: string): void
  set(sessionIds: readonly string[]): void
  setIdsSource(fetchIds: () => Promise<{ sessionIds: string[] }>, listKnownIds?: () => string[]): void
  refresh(candidateIds?: readonly string[]): Promise<boolean>
  subscribe(listener: () => void): () => void
}

export const MIRROR_IDS_REFRESH_DEBOUNCE_MS = 250

export function createMirrorBridge(initial: readonly string[] = []): MirrorBridge {
  let ids = new Set(initial)
  let nonMirrorIds = new Set<string>()
  let fetchIds: (() => Promise<{ sessionIds: string[] }>) | undefined
  let listKnownIds: (() => string[]) | undefined
  let inflight: Promise<boolean> | undefined
  const listeners = new Set<() => void>()
  const notify = (): void => {
    for (const listener of [...listeners]) listener()
  }
  return {
    isMirrorSessionId: sessionId => ids.has(sessionId),
    isKnownNonMirror: sessionId => !ids.has(sessionId) && nonMirrorIds.has(sessionId),
    hasMirrorSessions: () => ids.size > 0,
    add(sessionId) {
      nonMirrorIds.delete(sessionId)
      if (ids.has(sessionId)) return
      const next = new Set(ids)
      next.add(sessionId)
      ids = next
      notify()
    },
    set(sessionIds) {
      const next = new Set(sessionIds)
      for (const id of next) nonMirrorIds.delete(id)
      const changed = next.size !== ids.size || [...next].some(id => !ids.has(id))
      ids = next
      if (changed) notify()
    },
    setIdsSource(source, knownIds) {
      fetchIds = source
      if (knownIds !== undefined) listKnownIds = knownIds
    },
    async refresh(candidateIds: readonly string[] = []): Promise<boolean> {
      if (inflight !== undefined) return await inflight
      const source = fetchIds
      if (source === undefined) return false
      const task = (async (): Promise<boolean> => {
        try {
          const result = await source()
          const rows = Array.isArray(result?.sessionIds) ? result.sessionIds : []
          const next = new Set([...ids, ...rows.filter((id): id is string => typeof id === 'string' && id !== '')])
          const candidates = new Set<string>([...nonMirrorIds, ...candidateIds])
          if (listKnownIds !== undefined) {
            try {
              for (const id of listKnownIds()) if (typeof id === 'string' && id !== '') candidates.add(id)
            } catch { /* optional session list read */ }
          }
          const nextNonMirror = new Set<string>()
          for (const id of candidates) if (!next.has(id)) nextNonMirror.add(id)
          const changed = next.size !== ids.size || [...next].some(id => !ids.has(id))
          ids = next
          nonMirrorIds = nextNonMirror
          if (changed) notify()
          return true
        } catch {
          return false
        }
      })()
      inflight = task
      try {
        return await task
      } finally {
        if (inflight === task) inflight = undefined
      }
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
}

type RemoteResultLike = { ok: true; value: unknown } | { ok: false; error: { code: string; message: string } }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function failureResult(error: unknown): RemoteResultLike {
  const message = error instanceof Error && error.message !== '' ? error.message : t('error.unknown')
  return { ok: false, error: { code: 'gateway/bad-request', message } }
}

function textFromContent(content: unknown): string | undefined {
  if (typeof content === 'string') return content.trim() === '' ? undefined : content
  if (!Array.isArray(content)) return undefined
  const parts: string[] = []
  for (const part of content) {
    if (!isRecord(part) || part.type !== 'text' || typeof part.text !== 'string') return undefined
    parts.push(part.text)
  }
  const text = parts.join('\n')
  return text.trim() === '' ? undefined : text
}

type MethodHandler = (args: unknown[]) => unknown

function patchNamespace(inner: ClientContext, serviceName: string, patches: Record<string, MethodHandler>): () => void {
  const get = (inner as unknown as { get?: (name: string) => unknown }).get
  const service = typeof get === 'function' ? get.call(inner, serviceName) : undefined
  if (service === undefined || typeof service !== 'object') return () => {}
  const target = service as Record<string, unknown>
  const restores: Array<() => void> = []
  for (const [method, handler] of Object.entries(patches)) {
    const descriptor = Object.getOwnPropertyDescriptor(target, method)
    const original = target[method]
    if (typeof original !== 'function') continue
    const wrapped = function (this: unknown, ...args: unknown[]): unknown {
      const overridden = handler(args)
      if (overridden !== undefined && typeof (overridden as { then?: unknown }).then === 'function') {
        return (overridden as Promise<unknown>).then(value => (
          value === undefined ? (original as (...a: unknown[]) => unknown).apply(this, args) : value
        ))
      }
      if (overridden !== undefined) return overridden
      return (original as (...a: unknown[]) => unknown).apply(this, args)
    }
    try {
      Object.defineProperty(target, method, { configurable: true, enumerable: true, writable: true, value: wrapped })
    } catch {
      continue
    }
    restores.push(() => {
      try {
        if (descriptor !== undefined) Object.defineProperty(target, method, descriptor)
        else delete target[method]
      } catch { /* namespace already disposed */ }
    })
  }
  return () => { for (const restore of restores.splice(0)) restore() }
}

/** Retire cancelled queued optimistic echoes through the local Session's own failure retirement path. */
export function retireMirrorSubmissions(sessions: unknown, sessionId: string, requestIds: readonly string[]): number {
  if (requestIds.length === 0 || typeof sessions !== 'object' || sessions === null) return 0
  const binding = (sessions as { binding?: (id: string) => unknown }).binding
  if (typeof binding !== 'function') return 0
  let session: unknown
  try {
    session = (binding.call(sessions, sessionId) as { session?: unknown } | undefined)?.session
  } catch {
    return 0
  }
  const retire = typeof session === 'object' && session !== null
    ? (session as { retireFailedSubmission?: (requestId: string) => void }).retireFailedSubmission
    : undefined
  if (typeof retire !== 'function') return 0
  let count = 0
  for (const requestId of requestIds) {
    if (typeof requestId !== 'string' || requestId === '') continue
    try {
      retire.call(session, requestId)
      count += 1
    } catch { /* submission already retired */ }
  }
  return count
}

export function installNativeMirrorPromptBridge(ctx: ClientContext, bridge: MirrorBridge, transport: AgentsTransport, getSessions?: () => unknown, targets?: AgentTargetStore, getOpenSession?: () => ((sessionId: string) => void) | undefined): () => void {
  const inject = (ctx as unknown as {
    inject?: (deps: readonly string[], callback: (inner: ClientContext) => (() => void) | void) => { dispose?: () => unknown }
  }).inject
  if (typeof inject !== 'function') return () => {}
  bridge.setIdsSource(() => transport.nativeMirrorIds())
  const readSessions = (): unknown => {
    if (getSessions !== undefined) {
      try { return getSessions() } catch { return undefined }
    }
    try {
      const get = (ctx as unknown as { get?: (name: string) => unknown }).get
      return typeof get === 'function' ? get.call(ctx, 'sessions') : undefined
    } catch {
      return undefined
    }
  }
  const forwardPrompt = (sessionId: string, request: Record<string, unknown>): Promise<RemoteResultLike> => {
    const text = textFromContent(request.content)
    if (text === undefined) return Promise.resolve(failureResult(new Error(t('mirror.textOnly'))))
    const requestId = typeof request.requestId === 'string' && request.requestId !== '' ? request.requestId : undefined
    const mode = request.mode === 'steer' ? 'steer' : request.mode === 'queue' ? 'queue' : undefined
    return transport.nativeMirrorPrompt({
      localSessionId: sessionId,
      text,
      ...(requestId === undefined ? {} : { requestId }),
      ...(mode === undefined ? {} : { mode }),
    }).then(
      () => ({ ok: true as const, value: { accepted: true } }),
      (error: unknown) => failureResult(error),
    )
  }
  const forwardCancel = (sessionId: string): Promise<RemoteResultLike> =>
    transport.nativeMirrorCancel({ localSessionId: sessionId }).then(
      (result) => {
        const dropped = Array.isArray(result?.droppedRequestIds) ? result.droppedRequestIds : []
        if (dropped.length > 0) retireMirrorSubmissions(readSessions(), sessionId, dropped)
        return { ok: true as const, value: { accepted: true } }
      },
      (error: unknown) => failureResult(error),
    )
  const forwardBoundTarget = (sessionId: string, request: Record<string, unknown>, pending: PendingAgentTarget): Promise<RemoteResultLike | undefined> => {
    const text = textFromContent(request.content)
    const requestId = typeof request.requestId === 'string' && request.requestId !== '' ? request.requestId : undefined
    return transport.nativeLaunch({
      target: pending.target,
      sessionId,
      ...(text === undefined ? {} : { firstMessage: text }),
      ...(requestId === undefined ? {} : { requestId }),
    }).then(
      (result) => {
        targets?.clear(sessionId)
        if (result.mirror) {
          bridge.add(sessionId)
          return { ok: true as const, value: { accepted: true } }
        }
        if (result.sessionId !== sessionId) {
          getOpenSession?.()?.(result.sessionId)
          return { ok: true as const, value: { accepted: true } }
        }
        return undefined
      },
      (error: unknown) => failureResult(error),
    )
  }
  const afterRefresh = async (sessionId: string, forward: () => Promise<RemoteResultLike>): Promise<RemoteResultLike | undefined> => {
    const refreshed = await bridge.refresh([sessionId])
    if (bridge.isMirrorSessionId(sessionId)) return await forward()
    // Only fall back to remote.session after the host confirmed this id is not a mirror.
    if (refreshed || bridge.isKnownNonMirror(sessionId)) return undefined
    return failureResult(new Error(t('error.unreachable')))
  }
  const feeds: Array<{ dispose?: () => unknown }> = []
  try {
    feeds.push(inject.call(ctx, ['remote.session'], (inner) => patchNamespace(inner, 'remote.session', {
      prompt: (args) => {
        const request = args[0]
        if (!isRecord(request)) return undefined
        const sessionId = typeof request.sessionId === 'string' ? request.sessionId : ''
        if (sessionId === '') return undefined
        const pending = targets?.get(sessionId)
        if (pending !== undefined) return forwardBoundTarget(sessionId, request, pending)
        if (bridge.isMirrorSessionId(sessionId)) return forwardPrompt(sessionId, request)
        if (bridge.isKnownNonMirror(sessionId)) return undefined
        return afterRefresh(sessionId, () => forwardPrompt(sessionId, request))
      },
      cancel: (args) => {
        const request = args[0]
        if (!isRecord(request)) return undefined
        const sessionId = typeof request.sessionId === 'string' ? request.sessionId : ''
        if (sessionId === '') return undefined
        if (bridge.isMirrorSessionId(sessionId)) return forwardCancel(sessionId)
        if (bridge.isKnownNonMirror(sessionId)) return undefined
        return afterRefresh(sessionId, () => forwardCancel(sessionId))
      },
    })))
  } catch {
    for (const feed of feeds.splice(0)) {
      try { void feed.dispose?.() } catch { /* already disposed */ }
    }
    return () => {}
  }
  return () => {
    for (const feed of feeds.splice(0)) {
      try { void feed.dispose?.() } catch { /* already disposed */ }
    }
  }
}

/** Keep mirror ids fresh across tabs and reconnects: initial load, unknown listed ids, focus/visibility, and reconnect. */
export function installMirrorBridgeSync(ctx: ClientContext, bridge: MirrorBridge, transport: Pick<AgentsTransport, 'nativeMirrorIds'>, debounceMs = MIRROR_IDS_REFRESH_DEBOUNCE_MS): () => void {
  const get = (ctx as unknown as { get?: (name: string) => unknown }).get
  const getService = (name: string): unknown => {
    try { return typeof get === 'function' ? get.call(ctx, name) : undefined } catch { return undefined }
  }
  type ListFace = {
    getSnapshot(): { byId?: Record<string, unknown> }
    subscribe(listener: () => void): () => void
  }
  const listOf = (sessions: unknown): ListFace | undefined => {
    if (typeof sessions !== 'object' || sessions === null) return undefined
    const list = (sessions as { list?: unknown }).list
    if (typeof list !== 'object' || list === null) return undefined
    const candidate = list as Partial<ListFace>
    return typeof candidate.getSnapshot === 'function' && typeof candidate.subscribe === 'function' ? candidate as ListFace : undefined
  }
  const knownListedIds = (): string[] => {
    try {
      const list = listOf(getService('sessions'))
      return list === undefined ? [] : Object.keys(list.getSnapshot().byId ?? {})
    } catch {
      return []
    }
  }
  bridge.setIdsSource(() => transport.nativeMirrorIds(), knownListedIds)

  let timer: ReturnType<typeof setTimeout> | undefined
  const scheduleRefresh = (): void => {
    if (timer !== undefined) return
    const handle = setTimeout(() => {
      timer = undefined
      void bridge.refresh().catch(() => undefined)
    }, Math.max(0, debounceMs)) as unknown as { unref?: () => void }
    handle.unref?.()
    timer = handle as unknown as ReturnType<typeof setTimeout>
  }

  const onListChange = (list: ListFace): void => {
    let ids: string[] = []
    try { ids = Object.keys(list.getSnapshot().byId ?? {}) } catch { return }
    for (const id of ids) {
      if (!bridge.isMirrorSessionId(id) && !bridge.isKnownNonMirror(id)) {
        scheduleRefresh()
        return
      }
    }
  }

  const disposers: Array<() => void> = []
  const bindList = (sessions: unknown): (() => void) => {
    const list = listOf(sessions)
    if (list === undefined) return () => {}
    const stop = list.subscribe(() => onListChange(list))
    onListChange(list)
    return stop
  }

  const inject = (ctx as unknown as {
    inject?: (deps: readonly string[], callback: (inner: ClientContext) => (() => void) | void) => { dispose?: () => unknown }
  }).inject
  let listHandle: { dispose?: () => unknown } | undefined
  if (typeof inject === 'function') {
    try {
      listHandle = inject.call(ctx, ['sessions'], (inner) => {
        const innerGet = (inner as unknown as { get?: (name: string) => unknown }).get
        const sessions = typeof innerGet === 'function' ? innerGet.call(inner, 'sessions') : undefined
        return bindList(sessions)
      })
      disposers.push(() => { try { void listHandle?.dispose?.() } catch { /* already disposed */ } })
    } catch {
      disposers.push(bindList(getService('sessions')))
    }
  } else {
    disposers.push(bindList(getService('sessions')))
  }

  const win = typeof window === 'undefined' ? undefined : window
  if (win !== undefined && typeof win.addEventListener === 'function') {
    win.addEventListener('focus', scheduleRefresh)
    win.addEventListener('online', scheduleRefresh)
    disposers.push(() => { win.removeEventListener('focus', scheduleRefresh); win.removeEventListener('online', scheduleRefresh) })
  }
  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    document.addEventListener('visibilitychange', scheduleRefresh)
    disposers.push(() => { document.removeEventListener('visibilitychange', scheduleRefresh) })
  }
  const connection = getService('connection') as { generation?: { subscribe?: (listener: () => void) => () => void } } | undefined
  if (typeof connection?.generation?.subscribe === 'function') {
    try { disposers.push(connection.generation.subscribe(scheduleRefresh)) } catch { /* connection generation face optional */ }
  }
  const onEvent = (ctx as unknown as { on?: (name: string, listener: () => void) => () => void }).on
  if (typeof onEvent === 'function') {
    try {
      const off = onEvent.call(ctx, 'connection/reset', scheduleRefresh)
      if (typeof off === 'function') disposers.push(off)
    } catch { /* connection/reset event optional */ }
  }

  void bridge.refresh().catch(() => undefined)
  return () => {
    if (timer !== undefined) clearTimeout(timer)
    timer = undefined
    for (const dispose of disposers.splice(0).reverse()) {
      try { dispose() } catch { /* already disposed */ }
    }
  }
}

interface MirrorDisplaySessionRow {
  readonly blank?: boolean
  readonly running?: boolean
}

interface MirrorDisplaySessionsFace {
  readonly list?: {
    getSnapshot(): { byId?: Record<string, MirrorDisplaySessionRow | undefined> }
    subscribe(listener: () => void): () => void
  }
  handleSessionStatus?(sessionId: string, running: boolean): void
}

/**
 * Mirror sessions have no host Agent loop, so before their first turn they are still
 * display-blank and the shell would show a workspace-less Hero with an inert composer.
 * Reuse the session manager's own running-status engagement transition (true then false)
 * to mark display engagement without writing fake turns or leaving running=true.
 */
export function ensureMirrorDisplaySession(sessions: unknown, sessionId: string): boolean {
  if (typeof sessions !== 'object' || sessions === null || sessionId === '') return false
  const face = sessions as MirrorDisplaySessionsFace
  if (typeof face.handleSessionStatus !== 'function' || typeof face.list?.getSnapshot !== 'function') return false
  const row = face.list.getSnapshot().byId?.[sessionId]
  if (row === undefined || row.blank !== true || row.running === true) return false
  try {
    face.handleSessionStatus(sessionId, true)
    face.handleSessionStatus(sessionId, false)
    return true
  } catch {
    return false
  }
}

export function installMirrorDisplayBridge(ctx: ClientContext, bridge: MirrorBridge): () => void {
  const inject = (ctx as unknown as {
    inject?: (deps: readonly string[], callback: (inner: ClientContext) => (() => void) | void) => { dispose?: () => unknown }
  }).inject
  if (typeof inject !== 'function') return () => {}
  let handle: { dispose?: () => unknown } | undefined
  try {
    handle = inject.call(ctx, ['sessions'], (inner) => {
      const get = (inner as unknown as { get?: (name: string) => unknown }).get
      const effect = (inner as unknown as { effect?: (execute: () => () => void, label: string) => unknown }).effect
      const bind = (): (() => void) => {
        const sessions = typeof get === 'function' ? get.call(inner, 'sessions') : undefined
        const list = (sessions as MirrorDisplaySessionsFace | undefined)?.list
        if (list === undefined || typeof list.subscribe !== 'function') return () => {}
        let active = true
        const sync = (): void => {
          if (!active) return
          let ids: string[] = []
          try { ids = Object.keys(list.getSnapshot().byId ?? {}) } catch { return }
          for (const id of ids) {
            if (bridge.isMirrorSessionId(id)) ensureMirrorDisplaySession(sessions, id)
          }
        }
        const stopList = list.subscribe(sync)
        const stopBridge = bridge.subscribe(sync)
        sync()
        return () => {
          active = false
          stopList()
          stopBridge()
        }
      }
      if (typeof effect === 'function') {
        let disposeBinding: (() => void) | undefined
        effect.call(inner, () => {
          disposeBinding = bind()
          return () => { disposeBinding?.(); disposeBinding = undefined }
        }, 'dsh-agents: native mirror display engagement')
        return () => { disposeBinding?.(); disposeBinding = undefined }
      }
      return bind()
    })
  } catch {
    return () => {}
  }
  return () => {
    try { void handle?.dispose?.() } catch { /* already disposed */ }
  }
}
