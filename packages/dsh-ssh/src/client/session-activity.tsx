/** Report controller-held terminal and tunnel activity without background polling. */
import { createElement, type ReactNode } from 'react'
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type { TunnelInfo } from '../protocol.ts'
import type { PanelController, TerminalTabRecord } from './panel/controller.ts'
import { tt } from './panel/helpers.ts'

/** Stable id shared by the activity source and its island icon. */
export const SSH_ACTIVITY_ID = 'dsh-ssh'


export type SshActivityStatus = 'queued' | 'running' | 'stopping' | 'done' | 'failed' | 'inactive'


export interface SshSessionActivity {
  readonly id: string
  readonly status: SshActivityStatus
}

interface ObservableActivities {
  getSnapshot(): readonly SshSessionActivity[]
  subscribe(listener: () => void): () => void
}

interface SessionActivitiesFace {
  registerSource(source: {
    readonly id: string
    readonly title: () => string
    readonly observe: (sessionId: unknown) => ObservableActivities
  }): () => void
}

interface SessionPanelActivitiesFace {
  register(source: {
    readonly id: string
    readonly title: () => string
    readonly observe: (sessionId: unknown) => {
      getSnapshot(): ReadonlyArray<{
        readonly id: string
        readonly status: 'running' | 'attention' | 'waiting' | 'done' | 'failed' | 'canceled' | 'inactive'
        readonly text: string
      }>
      subscribe(listener: () => void): () => void
    }
  }): () => void
}

interface ActivitySlotsFace {
  inject(name: string, register: () => () => void): () => void
  register(options: { name: string; key: string }, component: () => ReactNode): () => void
}

const EMPTY_ACTIVITIES: readonly SshSessionActivity[] = []

function sameActivities(
  left: readonly SshSessionActivity[],
  right: readonly SshSessionActivity[],
): boolean {
  return left.length === right.length
    && left.every((item, index) => item.id === right[index]?.id && item.status === right[index]?.status)
}




function panelActivities(
  source: ObservableActivities,
  tabs: () => readonly TerminalTabRecord[],
  tunnels: () => readonly TunnelInfo[],
) {
  let previous = EMPTY_ACTIVITIES
  let previousTabs: readonly TerminalTabRecord[] | undefined
  let previousTunnels: readonly TunnelInfo[] | undefined
  let mapped: ReadonlyArray<{
    readonly id: string
    readonly status: 'running' | 'attention' | 'waiting' | 'done' | 'failed' | 'canceled' | 'inactive'
    readonly text: string
  }> = []
  return {
    getSnapshot: () => {
      const next = source.getSnapshot()
      const currentTabs = tabs()
      const currentTunnels = tunnels()
      if (next !== previous || currentTabs !== previousTabs || currentTunnels !== previousTunnels) {
        previous = next
        previousTabs = currentTabs
        previousTunnels = currentTunnels
        mapped = next.map(item => ({
          ...item,
          status: item.status === 'queued' ? 'waiting' : item.status === 'stopping' ? 'running' : item.status,
          text: item.id.startsWith('terminal:')
            ? currentTabs.find(tab => `terminal:${tab.id}` === item.id)?.alias ?? item.id
            : currentTunnels.find(tunnel => `tunnel:${tunnel.id}` === item.id)?.alias ?? item.id,
        }))
      }
      return mapped
    },
    subscribe: source.subscribe,
  }
}

export function sshActivitiesFrom(
  tabs: readonly TerminalTabRecord[],
  tunnels: readonly TunnelInfo[],
): readonly SshSessionActivity[] {
  const activities: SshSessionActivity[] = []
  for (const tab of tabs) {
    if (tab.status === 'connecting' || tab.status === 'connected') {
      activities.push({ id: `terminal:${tab.id}`, status: 'running' })
    }
  }
  for (const tunnel of tunnels) {
    if (tunnel.state === 'connecting' || tunnel.state === 'forwarding') {
      activities.push({ id: `tunnel:${tunnel.id}`, status: 'running' })
    }
  }
  return activities.length === 0 ? EMPTY_ACTIVITIES : activities
}


export function SshActivityIcon(): ReactNode {
  return createElement(
    'svg',
    {
      viewBox: '0 0 16 16',
      width: 16,
      height: 16,
      fill: 'none',
      stroke: 'currentColor',
      strokeWidth: '1.5',
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
      'aria-hidden': 'true',
    },
    createElement('rect', { x: 1.75, y: 2.25, width: 12.5, height: 11.5, rx: 1.75 }),
    createElement('path', { d: 'M4.25 5.25l2.75 2.75-2.75 2.75' }),
    createElement('path', { d: 'M8.5 10.75h3.25' }),
  )
}

function observeSsh(controller: Pick<PanelController, 'getSnapshot' | 'getActiveTunnels' | 'subscribe'>): ObservableActivities {
  let cachedTabs: readonly TerminalTabRecord[] | undefined
  let cachedTunnels: readonly TunnelInfo[] | undefined
  let cached: readonly SshSessionActivity[] = EMPTY_ACTIVITIES
  return {
    getSnapshot: () => {
      const tabs = controller.getSnapshot().terminalTabs
      const tunnels = controller.getActiveTunnels()
      if (tabs !== cachedTabs || tunnels !== cachedTunnels) {
        cachedTabs = tabs
        cachedTunnels = tunnels
        const next = sshActivitiesFrom(tabs, tunnels)
        if (!sameActivities(cached, next)) cached = next
      }
      return cached
    },
    subscribe: listener => controller.subscribe(listener),
  }
}

/** Register the optional activity source and icon; the disposer releases both. */
export function registerSshSessionActivity(
  ctx: ClientContext,
  controller: Pick<PanelController, 'getSnapshot' | 'getActiveTunnels' | 'subscribe'>,
): () => void {
  const disposers: Array<() => void> = []

  const injectFn = (ctx as unknown as { inject?: (deps: readonly string[], cb: (scope: ClientContext) => void) => { dispose(): unknown } }).inject
  if (typeof injectFn === 'function') {
    let stopSource: (() => void) | undefined
    const releaseSource = (): void => {
      const stop = stopSource
      stopSource = undefined
      stop?.()
    }
    const fork = injectFn.call(ctx, ['sessionActivities'], (scope) => {
      const service = (scope as unknown as { get?(name: string): unknown }).get?.('sessionActivities') as SessionActivitiesFace | undefined
      if (typeof service?.registerSource !== 'function') return
      scope.effect(() => {
        releaseSource()
        stopSource = service.registerSource({
          id: SSH_ACTIVITY_ID,
          title: () => tt('activity.title'),
          observe: () => observeSsh(controller),
        })
        return releaseSource
      }, 'dsh-ssh: session activity source')
    })
    disposers.push(() => {
      releaseSource()
      void fork?.dispose?.()
    })

    let stopPanelSource: (() => void) | undefined
    const releasePanelSource = (): void => {
      const stop = stopPanelSource
      stopPanelSource = undefined
      stop?.()
    }
    const panelFork = injectFn.call(ctx, ['sessionPanelActivities'], (scope) => {
      const service = (scope as unknown as { get?(name: string): unknown }).get?.('sessionPanelActivities') as SessionPanelActivitiesFace | undefined
      if (typeof service?.register !== 'function') return
      scope.effect(() => {
        releasePanelSource()
        stopPanelSource = service.register({
          id: SSH_ACTIVITY_ID,
          title: () => tt('activity.title'),
          observe: () => panelActivities(observeSsh(controller), () => controller.getSnapshot().terminalTabs, () => controller.getActiveTunnels()),
        })
        return releasePanelSource
      }, 'dsh-ssh: session panel activity')
    })
    disposers.push(() => {
      releasePanelSource()
      void panelFork?.dispose?.()
    })
  }

  const slots = (ctx as unknown as { slots?: ActivitySlotsFace }).slots
  if (typeof slots?.inject === 'function' && typeof slots?.register === 'function') {
    disposers.push(slots.inject(
      'conversation.session.panel.activity.icon',
      () => slots.register({
        name: 'conversation.session.panel.activity.icon',
        key: SSH_ACTIVITY_ID,
      }, SshActivityIcon),
    ))
  }

  return () => {
    for (const dispose of disposers.splice(0)) dispose()
  }
}
