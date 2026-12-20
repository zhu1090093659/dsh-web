import { MirrorTriggerLabelBridge, type MirrorTriggerMenuProps } from './mirror-trigger-label.tsx'
import { createAgentMenuSessionHelpers, type AgentModelMenuDeps } from './model-menu.tsx'
import { useEffect, useState, type ReactNode } from 'react'
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type { HarnessPermissionOption, HarnessPermissionView, NativeMirrorStatusView } from '../protocol.ts'
import type { AgentsTransport } from './host-api.ts'
import { retireMirrorSubmissions, type MirrorBridge } from './native-mirror.ts'
import { t } from './locales.ts'
import css from './mirror-permission.module.css'

export const MIRROR_PERMISSION_POLL_MS = 600

export interface MirrorPendingPermissionInit {
  readonly sessionId: string
  readonly permission: HarnessPermissionView
  readonly profileName: string
  readonly answer: (optionId: string) => Promise<void>
}

export class MirrorPendingPermission {
  readonly kind = 'harness-permission' as const
  readonly key: string
  readonly sessionId: string
  readonly requestId: string
  readonly title: string
  readonly summary?: string
  readonly profileName: string
  readonly options: readonly HarnessPermissionOption[]
  settled = false
  private readonly answerFn: (optionId: string) => Promise<void>

  constructor(init: MirrorPendingPermissionInit) {
    this.key = init.sessionId + ':harness-permission:' + init.permission.requestId
    this.sessionId = init.sessionId
    this.requestId = init.permission.requestId
    this.title = init.permission.title
    if (init.permission.summary !== undefined) this.summary = init.permission.summary
    this.profileName = init.profileName
    this.options = init.permission.options.map(option => ({ ...option }))
    this.answerFn = init.answer
  }

  get answerable(): boolean {
    return !this.settled
  }

  async answer(optionId: string): Promise<void> {
    if (this.settled) return
    if (!this.options.some(option => option.optionId === optionId)) return
    this.settled = true
    try {
      await this.answerFn(optionId)
    } catch (error) {
      this.settled = false
      throw error
    }
  }
}

export function isMirrorPendingPermission(value: unknown): value is MirrorPendingPermission {
  return value instanceof MirrorPendingPermission
    || (typeof value === 'object' && value !== null && (value as { kind?: unknown }).kind === 'harness-permission')
}

type PublishFn = (interaction: MirrorPendingPermission, delegate: () => Promise<void>) => () => void

interface WatchEntry {
  count: number
  timer?: ReturnType<typeof setInterval>
  inflight: boolean
  current?: MirrorPendingPermission
  unpublish?: () => void
}

export interface MirrorPermissionControllerOptions {
  transport: AgentsTransport
  bridge: MirrorBridge
  getPublisher(): PublishFn | undefined
  pollMs?: number
  getSessions?: () => unknown
}

/** Restore client running state from the host mirror status only when it differs (no loops). */
export function syncMirrorRunning(sessions: unknown, sessionId: string, running: boolean): boolean {
  if (typeof sessions !== 'object' || sessions === null || sessionId === '') return false
  const face = sessions as {
    list?: { getSnapshot?: () => { byId?: Record<string, { running?: boolean } | undefined> } }
    handleSessionStatus?: (id: string, running: boolean) => void
  }
  if (typeof face.handleSessionStatus !== 'function' || typeof face.list?.getSnapshot !== 'function') return false
  try {
    const current = face.list.getSnapshot().byId?.[sessionId]?.running
    if (typeof current !== 'boolean' || current === running) return false
    face.handleSessionStatus(sessionId, running)
    return true
  } catch {
    return false
  }
}

export class MirrorPermissionController {
  private readonly transport: AgentsTransport
  private readonly bridge: MirrorBridge
  private readonly getPublisher: () => PublishFn | undefined
  private readonly getSessions: (() => unknown) | undefined
  private readonly pollMs: number
  private readonly entries = new Map<string, WatchEntry>()
  private disposed = false

  constructor(options: MirrorPermissionControllerOptions) {
    this.transport = options.transport
    this.bridge = options.bridge
    this.getPublisher = options.getPublisher
    this.getSessions = options.getSessions
    this.pollMs = options.pollMs ?? MIRROR_PERMISSION_POLL_MS
  }

  watch(sessionId: string): () => void {
    if (this.disposed || !this.bridge.isMirrorSessionId(sessionId)) return () => {}
    let entry = this.entries.get(sessionId)
    if (entry === undefined) {
      entry = { count: 0, inflight: false }
      this.entries.set(sessionId, entry)
      const created = entry
      if (this.pollMs > 0) {
        created.timer = setInterval(() => { void this.pollOnce(sessionId) }, this.pollMs)
      }
      void this.pollOnce(sessionId)
    }
    entry.count += 1
    let released = false
    return () => {
      if (released) return
      released = true
      this.release(sessionId)
    }
  }

  private release(sessionId: string): void {
    const entry = this.entries.get(sessionId)
    if (entry === undefined) return
    entry.count -= 1
    if (entry.count > 0) return
    if (entry.timer !== undefined) clearInterval(entry.timer)
    entry.unpublish?.()
    this.entries.delete(sessionId)
  }

  async pollOnce(sessionId: string): Promise<void> {
    if (this.disposed || !this.bridge.isMirrorSessionId(sessionId)) return
    let entry = this.entries.get(sessionId)
    if (entry === undefined) {
      entry = { count: 0, inflight: false }
      this.entries.set(sessionId, entry)
    }
    if (entry.inflight) return
    entry.inflight = true
    try {
      const view: NativeMirrorStatusView = await this.transport.nativeMirrorStatus({ localSessionId: sessionId })
      if (this.disposed || this.entries.get(sessionId) !== entry) return
      this.applyView(sessionId, entry, view)
    } catch {
      // Transient status read failures keep the last published permission until the next tick.
    } finally {
      entry.inflight = false
    }
  }

  private applyView(sessionId: string, entry: WatchEntry, view: NativeMirrorStatusView): void {
    if (typeof view.running === 'boolean' && this.getSessions !== undefined && this.bridge.isMirrorSessionId(sessionId)) {
      syncMirrorRunning(this.getSessions(), sessionId, view.running)
    }
    if (view.droppedRequestIds !== undefined && view.droppedRequestIds.length > 0 && this.getSessions !== undefined && this.bridge.isMirrorSessionId(sessionId)) {
      retireMirrorSubmissions(this.getSessions(), sessionId, view.droppedRequestIds)
    }
    const permission = view.permission
    if (permission === undefined) {
      entry.unpublish?.()
      entry.unpublish = undefined
      entry.current = undefined
      return
    }
    const key = sessionId + ':harness-permission:' + permission.requestId
    if (entry.current !== undefined && entry.current.key === key) return
    entry.unpublish?.()
    entry.unpublish = undefined
    const publish = this.getPublisher()
    if (publish === undefined) return
    const requestId = permission.requestId
    const pending = new MirrorPendingPermission({
      sessionId,
      permission,
      profileName: view.profileName,
      answer: async (optionId) => {
        await this.transport.nativeMirrorPermission({ localSessionId: sessionId, requestId, optionId })
        await this.pollOnce(sessionId)
      },
    })
    entry.current = pending
    entry.unpublish = publish(pending, async () => {
      pending.settled = true
    })
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    for (const entry of this.entries.values()) {
      if (entry.timer !== undefined) clearInterval(entry.timer)
      entry.unpublish?.()
    }
    this.entries.clear()
  }
}

export interface MirrorPermissionWatchProps {
  readonly sessionId?: string
  readonly controller: MirrorPermissionController
  readonly bridge: MirrorBridge
  readonly transport?: AgentsTransport
  readonly menu?: MirrorTriggerMenuProps
}

export function MirrorPermissionWatch(props: MirrorPermissionWatchProps): ReactNode {
  const [bridgeTick, setBridgeTick] = useState(0)
  useEffect(() => props.bridge.subscribe(() => setBridgeTick(tick => tick + 1)), [props.bridge])
  const { sessionId, controller } = props
  const isMirror = sessionId !== undefined && props.bridge.isMirrorSessionId(sessionId)
  useEffect(() => {
    if (sessionId === undefined || !isMirror) return
    return controller.watch(sessionId)
  }, [controller, sessionId, isMirror])
  void bridgeTick
  return <MirrorTriggerLabelBridge sessionId={sessionId} bridge={props.bridge} transport={props.transport} menu={props.menu} />
}

function rejectOption(options: readonly HarnessPermissionOption[]): HarnessPermissionOption | undefined {
  return options.find(option => option.kind === 'reject_once')
    ?? options.find(option => option.kind === 'reject_always')
    ?? options.find(option => option.kind.startsWith('reject'))
}

function allowOption(options: readonly HarnessPermissionOption[]): HarnessPermissionOption | undefined {
  return options.find(option => option.kind === 'allow_once')
    ?? options.find(option => option.kind === 'allow_always')
    ?? options.find(option => !option.kind.startsWith('reject'))
}

function optionLabel(option: HarnessPermissionOption): string {
  if (option.name !== '') return option.name
  switch (option.kind) {
    case 'allow_once': return t('mirror.allowOnce')
    case 'allow_always': return t('mirror.allowAlways')
    case 'reject_once': return t('mirror.rejectOnce')
    case 'reject_always': return t('mirror.rejectAlways')
    default: return option.optionId
  }
}

export interface MirrorApprovalPanelProps {
  readonly matched: MirrorPendingPermission
  readonly renderFactorySlot?: (name: string, props: Record<string, unknown>) => ReactNode
}

export function MirrorApprovalPanel(props: MirrorApprovalPanelProps): ReactNode {
  const { matched } = props
  const [busy, setBusy] = useState(false)
  const options = matched.options
  const allow = allowOption(options)
  const reject = rejectOption(options)
  const allowAlways = options.find(option => option.kind === 'allow_always')
  const rejectAlways = options.find(option => option.kind === 'reject_always')

  const runAnswer = async (optionId: string | undefined): Promise<void> => {
    if (optionId === undefined || busy) return
    setBusy(true)
    try {
      await matched.answer(optionId)
    } catch {
      setBusy(false)
    }
  }

  const cardInput: Record<string, unknown> = {
    requestKey: matched.key,
    title: matched.title !== '' ? matched.title : t('mirror.permissionFallbackTitle', { name: matched.profileName }),
    ...(matched.summary === undefined || matched.summary === '' ? {} : { description: matched.summary }),
    canAnswer: () => !busy && matched.answerable,
    onAllow: () => runAnswer(allow?.optionId ?? options[0]?.optionId),
    onReject: () => runAnswer(reject?.optionId ?? options[options.length - 1]?.optionId),
    ...(allowAlways !== undefined && rejectAlways !== undefined
      ? { remember: { onAllow: () => runAnswer(allowAlways.optionId), onReject: () => runAnswer(rejectAlways.optionId) } }
      : {}),
  }
  if (typeof props.renderFactorySlot === 'function') {
    return (
      <div className={css.approvalRoot} data-dsh-plugin="agents" data-dsh-part="mirror-approval">
        {props.renderFactorySlot('conversation.approval.card', cardInput)}
      </div>
    )
  }
  return (
    <div className={css.approvalRoot} data-dsh-plugin="agents" data-dsh-part="mirror-approval">
      <div className={css.cardFallback}>
        <p className={css.fallbackTitle}>{cardInput.title as string}</p>
        {matched.summary === undefined || matched.summary === '' ? null : <p className={css.fallbackSummary}>{matched.summary}</p>}
        <div className={css.fallbackActions}>
          {options.map(option => (
            <button
              key={option.optionId}
              type="button"
              className={css.optionButton}
              disabled={busy || !matched.answerable}
              onClick={() => { void runAnswer(option.optionId) }}
            >
              {optionLabel(option)}
            </button>
          ))}
        </div>
      </div>
    </div>
  )
}

interface PermissionSlotsFace {
  inject(name: string, register: () => () => void): () => void
  register(options: Record<string, unknown>, component: unknown): () => void
}

export function registerMirrorPermissions(ctx: ClientContext, transport: AgentsTransport, bridge: MirrorBridge, menuDeps?: AgentModelMenuDeps): () => void {
  let publishFn: PublishFn | undefined
  const getPublisher = (): PublishFn | undefined => {
    if (publishFn !== undefined) return publishFn
    const get = (ctx as unknown as { get?: (name: string) => unknown }).get
    const ui = typeof get === 'function' ? get.call(ctx, 'uiSession') as {
      registerPendingInteraction?: (precedence: (interaction: MirrorPendingPermission) => number) => PublishFn
    } | undefined : undefined
    if (typeof ui?.registerPendingInteraction !== 'function') return undefined
    publishFn = ui.registerPendingInteraction(() => 1)
    return publishFn
  }
  const getSessions = (): unknown => {
    try {
      const get = (ctx as unknown as { get?: (name: string) => unknown }).get
      return typeof get === 'function' ? get.call(ctx, 'sessions') : undefined
    } catch {
      return undefined
    }
  }
  const controller = new MirrorPermissionController({ transport, bridge, getPublisher, getSessions })
  const disposers: Array<() => void> = [() => controller.dispose()]
  const slots = (ctx as unknown as { slots?: PermissionSlotsFace }).slots
  if (typeof slots?.inject === 'function' && typeof slots.register === 'function') {
    disposers.push(slots.inject('conversation.composer', () => slots.register({
      name: 'conversation.composer',
      priority: 5,
      select: (owner: { pendingInteraction?: unknown }) => isMirrorPendingPermission(owner?.pendingInteraction) ? owner.pendingInteraction : null,
    }, MirrorApprovalPanel as never)))
    disposers.push(slots.inject('conversation.session.header.actions', () => slots.register({
      name: 'conversation.session.header.actions',
      id: 'dsh-agents-mirror-permission',
      order: 1_000,
      inject: () => {
        const menu = menuDeps === undefined ? undefined : (() => { const helpers = createAgentMenuSessionHelpers(ctx); return { faces: menuDeps.faces, cache: menuDeps.cache, ...(menuDeps.targets === undefined ? {} : { targets: menuDeps.targets }), getCwd: helpers.getCwd, ensureSessionListed: helpers.ensureSessionListed } })()
        return { controller, bridge, transport, ...(menu === undefined ? {} : { menu }) }
      },
    }, MirrorPermissionWatch as never)))
  }
  return () => { for (const dispose of disposers.splice(0).reverse()) dispose() }
}
