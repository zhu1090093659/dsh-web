import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type { RemoteSessionReading } from '../../protocol.ts'
import type { RemoteProjectsController } from './controller.ts'
import { isRecord, toRpcError, toWorkspaceArchiveError } from './session-action-utils.ts'

type ServiceObject = Record<string, unknown>
type PatchOutcome = { result: unknown } | undefined
type PatchHandler = (args: unknown[]) => PatchOutcome

function getService(ctx: unknown, name: string): ServiceObject | undefined {
  if (ctx === null || typeof ctx !== 'object') return undefined
  const face = ctx as { get?: (service: string) => unknown } & ServiceObject
  try {
    const value = typeof face.get === 'function' ? face.get(name) : undefined
    return value !== null && typeof value === 'object' ? value as ServiceObject : undefined
  } catch {
    return undefined
  }
}

function readStoreSnapshot(store: unknown): ServiceObject {
  if (store === null || typeof store !== 'object') return {}
  const candidate = store as { getSnapshot?: () => unknown }
  if (typeof candidate.getSnapshot !== 'function') return {}
  try {
    const snap = candidate.getSnapshot()
    return isRecord(snap) ? snap : {}
  } catch {
    return {}
  }
}

function patchNamespaceMethods(
  ctx: ClientContext,
  deps: readonly string[],
  serviceName: string,
  patches: Record<string, PatchHandler>,
): () => void {
  const applyTo = (service: ServiceObject | undefined): (() => void) => {
    if (service === undefined) return () => {}
    const restores: Array<() => void> = []
    for (const [method, handler] of Object.entries(patches)) {
      const original = service[method]
      if (typeof original !== 'function') continue
      const descriptor = Object.getOwnPropertyDescriptor(service, method)
      const originalFn = original as (...a: unknown[]) => unknown
      const wrapped = function (this: unknown, ...args: unknown[]): unknown {
        const outcome = handler(args)
        if (outcome === undefined) return originalFn.apply(this, args)
        return outcome.result
      }
      try {
        Object.defineProperty(service, method, { configurable: true, enumerable: true, writable: true, value: wrapped })
      } catch {
        continue
      }
      restores.push(() => {
        try {
          if (descriptor !== undefined) Object.defineProperty(service, method, descriptor)
          else delete service[method]
        } catch {
          // Service disposed before unmount.
        }
      })
    }
    return () => { for (const restore of restores.splice(0)) restore() }
  }

  const inject = (ctx as unknown as {
    inject?: (services: readonly string[], callback: (inner: ClientContext) => (() => void) | void) => { dispose?: () => unknown }
  }).inject
  if (typeof inject !== 'function') {
    return applyTo(getService(ctx, serviceName))
  }
  try {
    const feed = inject.call(ctx, deps, inner => applyTo(getService(inner, serviceName)))
    return () => { try { void feed.dispose?.() } catch { /* feed already disposed */ } }
  } catch {
    return applyTo(getService(ctx, serviceName))
  }
}

function sessionStatusReading(ctx: unknown): ServiceObject | undefined {
  try {
    const status = getService(ctx, 'uiSession.sessionStatus')
    if (!isRecord(status) || !isRecord(status.reading)) return undefined
    return status.reading
  } catch {
    return undefined
  }
}

function acceptReading(ctx: unknown, localId: string, rec: RemoteSessionReading | undefined): void {
  const reading = sessionStatusReading(ctx)
  if (reading === undefined || typeof reading.accept !== 'function') return
  ;(reading.accept as (item: unknown) => void).call(reading, {
    sessionId: localId,
    completedTurn: rec?.completedTurn ?? 0,
    readTurn: rec?.readTurn ?? 0,
    manualUnread: rec?.manualUnread ?? false,
    failed: rec?.failed ?? false,
  })
}

export function installMirrorSessionActions(
  ctx: ClientContext,
  controller: RemoteProjectsController,
): () => void {
  const disposers: Array<() => void> = []

  disposers.push(patchNamespaceMethods(ctx, ['remote.session'], 'remote.session', {
    rename: (args) => {
      const req = args[0]
      if (!isRecord(req) || typeof req.sessionId !== 'string') return undefined
      const target = controller.remoteTargetForLocal(req.sessionId)
      if (target === undefined) return undefined
      const title = typeof req.title === 'string' ? req.title : ''
      return {
        result: controller.renameRemoteSession(target.alias, target.remoteId, title).then(
          value => ({ ok: true as const, value: { title: value.title, seq: value.localSeq ?? 0 } }),
          (error: unknown) => ({ ok: false as const, error: toRpcError(error) }),
        ),
      }
    },
    fork: (args) => {
      const req = args[0]
      if (!isRecord(req) || typeof req.sessionId !== 'string') return undefined
      const target = controller.remoteTargetForLocal(req.sessionId)
      if (target === undefined) return undefined
      return {
        result: controller.forkRemoteSession(target.alias, target.remoteId, { mirrorChild: true }).then(
          value => value.localMirrorId !== undefined
            ? { ok: true as const, value: { sessionId: value.localMirrorId } }
            : { ok: false as const, error: { code: 'gateway/internal', message: 'forked session mirror is unavailable' } },
          (error: unknown) => ({ ok: false as const, error: toRpcError(error) }),
        ),
      }
    },
  }))

  disposers.push(patchNamespaceMethods(ctx, ['workspaces'], 'workspaces', {
    archiveSession: (args) => {
      const sessionId = typeof args[0] === 'string' ? args[0] : ''
      const target = controller.remoteTargetForLocal(sessionId)
      if (target === undefined) return undefined
      const options = args[1]
      const stopActivity = isRecord(options) && options.stopActivity === true
      return {
        result: controller.archiveRemoteSession(target.alias, target.remoteId, stopActivity).then(
          () => true,
          (error: unknown) => { throw toWorkspaceArchiveError(error, target.remoteId) },
        ),
      }
    },
    unarchiveSession: (args) => {
      const target = typeof args[0] === 'string' ? controller.remoteTargetForLocal(args[0]) : undefined
      if (target === undefined) return undefined
      return { result: controller.unarchiveRemoteSession(target.alias, target.remoteId).then(() => true) }
    },
    pinSession: (args) => {
      const target = typeof args[0] === 'string' ? controller.remoteTargetForLocal(args[0]) : undefined
      if (target === undefined) return undefined
      return { result: controller.pinRemoteSession(target.alias, target.remoteId, true).then(() => true) }
    },
    unpinSession: (args) => {
      const target = typeof args[0] === 'string' ? controller.remoteTargetForLocal(args[0]) : undefined
      if (target === undefined) return undefined
      return { result: controller.pinRemoteSession(target.alias, target.remoteId, false).then(() => true) }
    },
  }))

  disposers.push(patchNamespaceMethods(ctx, ['remote.sessionStatus'], 'remote.sessionStatus', {
    mark: (args) => {
      if (typeof args[0] !== 'string') return undefined
      const target = controller.remoteTargetForLocal(args[0])
      if (target === undefined) return undefined
      const raw = isRecord(args[1]) ? args[1] : {}
      const type = typeof raw.type === 'string' ? raw.type : 'read'
      const throughTurn = typeof raw.throughTurn === 'number' ? raw.throughTurn : undefined
      const kind = type === 'unread' ? 'mark-unread' : type === 'acknowledge' ? 'mark-acknowledge' : 'mark-read'
      return {
        result: controller.markRemoteReading(target.alias, target.remoteId, kind, throughTurn).then(
          rec => {
            if (typeof args[0] === 'string') acceptReading(ctx, args[0], rec)
            return { ok: true as const, value: undefined }
          },
          (error: unknown) => ({ ok: false as const, error: toRpcError(error) }),
        ),
      }
    },
  }))

  const syncAllMirrorReading = (): void => {
    try {
      syncAllMirrorReadingInner()
    } catch {
      // Reading mirrors are best-effort and must never break controller subscribers.
    }
  }
  const syncAllMirrorReadingInner = (): void => {
    const reading = sessionStatusReading(ctx)
    if (reading === undefined || typeof reading.accept !== 'function') return
    const current = isRecord(readStoreSnapshot(reading).items) ? readStoreSnapshot(reading).items as Record<string, unknown> : {}
    for (const device of controller.getSnapshot().devices) {
      for (const item of controller.mirrorTargetsForAlias(device.alias)) {
        const rec = device.reading?.[item.remoteId]
        const existing = isRecord(current[item.localId]) ? current[item.localId] as Record<string, unknown> : undefined
        if (rec === undefined && existing === undefined) continue
        // Keep a newer local mirror completion observed from live events over a stale reading pull.
        if (existing !== undefined && typeof existing.completedTurn === 'number' && existing.completedTurn > (rec?.completedTurn ?? 0) && rec?.manualUnread !== true) continue
        const desired = {
          completedTurn: rec?.completedTurn ?? 0,
          readTurn: rec?.readTurn ?? 0,
          manualUnread: rec?.manualUnread ?? false,
          failed: rec?.failed ?? false,
        }
        if (
          existing !== undefined
          && existing.completedTurn === desired.completedTurn
          && existing.readTurn === desired.readTurn
          && existing.manualUnread === desired.manualUnread
          && existing.failed === desired.failed
        ) continue
        ;(reading.accept as (value: unknown) => void).call(reading, { sessionId: item.localId, ...desired })
      }
    }
  }
  disposers.push(controller.subscribe(syncAllMirrorReading))
  queueMicrotask(syncAllMirrorReading)

  const sessions = getService(ctx, 'sessions')
  const sessionList = sessions !== undefined ? sessions.list : undefined
  const layout = getService(ctx, 'layout')
  const panelInfo = layout !== undefined ? layout.panelInfo : undefined
  const updateMainView = (): void => {
    try {
      const panelSnap = readStoreSnapshot(panelInfo)
      if (panelSnap.activePanelId !== null && panelSnap.activePanelId !== undefined) {
        controller.setMainViewLocalSession(null)
        return
      }
      const listSnap = readStoreSnapshot(sessionList)
      const byId = isRecord(listSnap.byId) ? listSnap.byId : {}
      let mainId: string | null = null
      for (const [id, row] of Object.entries(byId)) {
        if (!isRecord(row) || !isRecord(row.retainedBy)) continue
        const retained = typeof row.retainedBy.mainView === 'number' ? row.retainedBy.mainView : 0
        if (retained > 0) { mainId = id; break }
      }
      controller.setMainViewLocalSession(mainId)
    } catch {
      // Never break session-list or layout subscribers on tracking errors.
    }
  }
  if (isRecord(sessionList) && typeof sessionList.subscribe === 'function') {
    const unsub = (sessionList.subscribe as (fn: () => void) => unknown).call(sessionList, updateMainView)
    if (typeof unsub === 'function') disposers.push(unsub as () => void)
  }
  if (isRecord(panelInfo) && typeof panelInfo.subscribe === 'function') {
    const unsub = (panelInfo.subscribe as (fn: () => void) => unknown).call(panelInfo, updateMainView)
    if (typeof unsub === 'function') disposers.push(unsub as () => void)
  }
  updateMainView()

  return () => {
    for (const dispose of disposers.splice(0)) dispose()
  }
}

