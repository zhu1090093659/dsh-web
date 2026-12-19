import type { ReactNode } from 'react'
import type { HarnessLiveSessionView } from '../protocol.ts'
import type { AgentsTransport } from './host-api.ts'
import { HARNESS_LIVE_POLL_MS, useHarnessLive } from './harness-live.ts'
import { HarnessLiveTranscript, harnessRuntimeLabel, harnessStatusLabel } from './HarnessLiveTranscript.tsx'
import { t } from './locales.ts'
import css from './harness-live.module.css'

export const HARNESS_ACTIVITY_POLL_MS = 700

export type SessionPanelItemStatus = 'running' | 'attention' | 'waiting' | 'done' | 'failed' | 'canceled' | 'inactive'

export type SessionPanelItemAction =
  | { readonly kind: 'expand' }
  | { readonly kind: 'goto'; readonly onClick: () => void }

export interface SessionPanelItemDetails {
  readonly title?: string | null
  readonly statusText?: string
  readonly description?: readonly string[]
  readonly usage?: { readonly tokens?: number; readonly durationMs?: number }
}

export interface SessionPanelActivityItem {
  readonly id: string
  readonly status: SessionPanelItemStatus
  readonly text: string
  readonly time?: number | string | null
  readonly action?: SessionPanelItemAction
  readonly details?: SessionPanelItemDetails
  readonly onStop?: () => Promise<boolean> | Promise<void> | boolean | void
  readonly weight?: number
}

const EMPTY_SESSIONS: readonly HarnessLiveSessionView[] = []

export interface HarnessActivityFeed {
  getSnapshot(): readonly HarnessLiveSessionView[]
  subscribe(listener: () => void): () => void
  dispose(): void
}

/** Polls one DSH session's harness children only while the panel holds a listener. */
export function createHarnessActivityFeed(
  transport: AgentsTransport | undefined,
  sessionId: string,
  intervalMs: number = HARNESS_ACTIVITY_POLL_MS,
): HarnessActivityFeed {
  let current: readonly HarnessLiveSessionView[] = EMPTY_SESSIONS
  const listeners = new Set<() => void>()
  let timer: ReturnType<typeof setInterval> | undefined
  let inFlight = false

  const notify = (): void => {
    for (const listener of [...listeners]) listener()
  }

  const poll = async (): Promise<void> => {
    if (transport === undefined || inFlight) return
    inFlight = true
    try {
      const view = await transport.harnessLive({ parentSessionId: sessionId })
      if (view.sessions !== current) {
        current = view.sessions
        notify()
      }
    } catch {
      // Keep the last good list while the Host is unreachable.
    } finally {
      inFlight = false
    }
  }

  const start = (): void => {
    if (timer !== undefined) return
    void poll()
    if (intervalMs > 0) timer = globalThis.setInterval(() => { void poll() }, intervalMs)
  }

  const stop = (): void => {
    if (timer === undefined) return
    globalThis.clearInterval(timer)
    timer = undefined
  }

  return {
    getSnapshot: () => current,
    subscribe(listener) {
      listeners.add(listener)
      if (listeners.size === 1) start()
      return () => {
        listeners.delete(listener)
        if (listeners.size === 0) stop()
      }
    },
    dispose() {
      stop()
      listeners.clear()
    },
  }
}

function panelStatus(session: HarnessLiveSessionView): SessionPanelItemStatus {
  switch (session.status) {
    case 'starting': return 'waiting'
    case 'waiting-permission': return 'attention'
    case 'running': return 'running'
    case 'idle': return 'done'
    case 'failed': return 'failed'
    case 'closed': return 'canceled'
    default: return 'inactive'
  }
}

function collapse(text: string): string {
  return text.replace(/\s+/gu, ' ').trim()
}

function harnessSnippet(session: HarnessLiveSessionView): string | undefined {
  for (let index = session.transcript.length - 1; index >= 0; index -= 1) {
    const entry = session.transcript[index]
    if (entry.kind !== 'assistant' && entry.kind !== 'status' && entry.kind !== 'error') continue
    const text = collapse(entry.text)
    if (text === '') continue
    return text.length > 120 ? text.slice(0, 119) + '…' : text
  }
  return undefined
}

export function harnessPanelItemOf(session: HarnessLiveSessionView, transport: AgentsTransport): SessionPanelActivityItem {
  const status = panelStatus(session)
  const statusText = harnessStatusLabel(session.status)
  const runtime = harnessRuntimeLabel(session)
  const snippet = harnessSnippet(session)
  const description = snippet === undefined ? [runtime] : [snippet, runtime]
  const item: SessionPanelActivityItem = {
    id: 'harness:' + session.id,
    status,
    text: t('harness.activity.text', { name: session.profileName, state: statusText }),
    time: session.activeTurn?.startedAt ?? session.createdAt,
    action: { kind: 'expand' },
    details: {
      title: session.profileName,
      statusText,
      description,
    },
    weight: 2,
  }
  if (session.activeTurn === undefined) return item
  return {
    ...item,
    onStop: async (): Promise<boolean> => {
      await transport.harnessCancel(session.id)
      return true
    },
  }
}

export function harnessPanelItemsOf(
  sessions: readonly HarnessLiveSessionView[],
  transport: AgentsTransport,
): readonly SessionPanelActivityItem[] {
  return sessions.map(session => harnessPanelItemOf(session, transport))
}

export interface HarnessActivityContentProps {
  itemId?: unknown
  transport?: AgentsTransport
  pollMs?: number
}

export function HarnessActivityContent({ itemId, transport, pollMs }: HarnessActivityContentProps): ReactNode {
  const liveId = typeof itemId === 'string' && itemId.startsWith('harness:') ? itemId.slice('harness:'.length) : undefined
  const live = useHarnessLive(transport, liveId === undefined ? undefined : { id: liveId }, { pollMs: pollMs ?? HARNESS_LIVE_POLL_MS })
  if (liveId === undefined) return null
  const session = live.sessions.find(candidate => candidate.id === liveId) ?? live.sessions[0]
  return (
    <div className={css.panelItem} data-dsh-part="harness-panel-item">
      {session === undefined
        ? <p className={css.emptyNote} role={live.error === undefined ? 'status' : 'alert'}>{live.error ?? t('harness.live.loading')}</p>
        : <HarnessLiveTranscript session={session} actions={live} error={live.error} />}
    </div>
  )
}
