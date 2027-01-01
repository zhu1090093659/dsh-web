/**
 * Registers all multi-device remote project surfaces into DSH's official slots:
 * - `sidebar.workspaces.header.action` (list, when declared): Add remote project icon button
 * - `sidebar.session.action` (hoc): Device Selector dropdown beside New Session (keeps device scope, sync, and manage; also keeps Add project while the header slot is undeclared)
 * - `conversation.hero.options` (list): Device/Project picker on the New Session hero
 * - `main` (keyed: 'ssh-remote-session'): Central Remote Session View
 * - `conversation.session.header.actions` (list): device chip on mirrored remote sessions
 * - Left sidebar `[data-sidebar-scrollport]` tree mount
 */

import { createContext, createElement, useContext, type ReactNode } from 'react'
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-ui-slots/client'
import type { SshApi } from '../api.ts'
import { SSH_REMOTE_SESSION_PANEL_ID, type RemoteProjectsController } from './controller.ts'
import { HeroDeviceOption, SidebarDeviceAction, WorkspaceHeaderAddAction } from './DeviceSelector.tsx'
import { HeroRemoteWorkspacePicker } from './HeroRemoteWorkspacePicker.tsx'
import type { HeroRemoteWorkspacePickerProps } from './HeroRemoteWorkspacePicker.tsx'
import {
  HeroRemoteAgentPresetControl,
  HeroRemoteBranchChip,
  HeroRemoteModelControl,
  HeroRemotePermissionControl,
} from './HeroRemoteControls.tsx'
import { mountHeroRemoteSubmit } from './hero-submit.ts'
import { RemoteSessionView } from './RemoteSessionView.tsx'
import { RemoteSessionDeviceChip } from './session-header-device.tsx'
import { mountSidebarRemoteProjects } from './sidebar-mount.tsx'
import { mountLocalSessionMeta, type LocalDeviceNamePreference, type WorkspaceDeviceScope } from './sidebar-session-meta.ts'
import { SessionMetaCache } from './session-meta.ts'
import type { SessionRowMetaPreference } from './session-row-meta.ts'
import type { RemoteProjectsTogglePreference } from './preferences.ts'

export const SIDEBAR_DEVICE_SLOT_ID = 'dsh-ssh-device-selector'
export const WORKSPACE_HEADER_ADD_SLOT_ID = 'dsh-ssh-workspace-header-add'
export const HERO_DEVICE_SLOT_ID = 'dsh-ssh-hero-device'
export const HERO_BRANCH_SLOT_ID = 'dsh-ssh-hero-branch'
export const SESSION_HEADER_DEVICE_SLOT_ID = 'dsh-ssh-session-device'
export const HERO_FRAME_SCOPE_SLOT_ID = 'dsh-ssh-hero-frame-scope'
const HERO_REMOTE_MARKER = 'data-dsh-ssh-remote-hero'
/** Main standalone New Session hero body; embedded side-chat or forge heroes carry variant="embedded". */
export const MAIN_HERO_CONTENT_SELECTOR = '[data-conversation-content][data-content-phase="hero"]:not([data-conversation-variant="embedded"])'

/**
 * True only inside the main standalone hero frame (conversation.hero.frame owner hero=true).
 * Slot shadows are global in SlotCore, so guarded seats use this scope to refuse rendering
 * remote controls inside non-hero or embedded InputBar instances.
 */
export const HeroRemoteMainScopeContext = createContext(false)

export function HeroRemoteFrameScope({ hero, children }: { hero?: boolean; children?: ReactNode }): ReactNode {
  return createElement(HeroRemoteMainScopeContext.Provider, { value: hero === true }, children)
}

export function isMainHeroContent(element: Element): boolean {
  return element.getAttribute('data-content-phase') === 'hero'
    && element.getAttribute('data-conversation-variant') !== 'embedded'
}

interface SlotsFace {
  inject(key: string, callback: () => () => void): () => void
  register(options: Record<string, unknown>, component: unknown): () => void
}

interface SidebarActionRuntimeProps {
  wide: boolean
  children?: ReactNode
  controller: RemoteProjectsController
}

interface HeroOptionRuntimeProps {
  controller: RemoteProjectsController
}

interface RemoteSessionPageRuntimeProps {
  controller: RemoteProjectsController
}

function SidebarDeviceActionSlot({ wide, children, controller }: SidebarActionRuntimeProps): ReactNode {
  return <SidebarDeviceAction wide={wide} controller={controller}>{children}</SidebarDeviceAction>
}

function WorkspaceHeaderAddSlot({ busy, controller }: { busy?: boolean; controller: RemoteProjectsController }): ReactNode {
  return <WorkspaceHeaderAddAction busy={busy} controller={controller} />
}

function HeroDeviceOptionSlot({ controller }: HeroOptionRuntimeProps): ReactNode {
  return <HeroDeviceOption controller={controller} />
}

function HeroBranchOptionSlot({ controller }: HeroOptionRuntimeProps): ReactNode {
  return <HeroRemoteBranchChip controller={controller} />
}

function HeroRemoteAgentPresetSlot({ controller }: HeroOptionRuntimeProps): ReactNode {
  const inMainHero = useContext(HeroRemoteMainScopeContext)
  if (!inMainHero) return null
  return <HeroRemoteAgentPresetControl controller={controller} />
}

function HeroRemoteModelSlot({ controller }: HeroOptionRuntimeProps): ReactNode {
  const inMainHero = useContext(HeroRemoteMainScopeContext)
  if (!inMainHero) return null
  return <HeroRemoteModelControl controller={controller} />
}

function HeroRemotePermissionSlot({ controller }: HeroOptionRuntimeProps): ReactNode {
  const inMainHero = useContext(HeroRemoteMainScopeContext)
  if (!inMainHero) return null
  return <HeroRemotePermissionControl controller={controller} />
}

function HeroRemoteWorkspaceShadowSlot(props: HeroRemoteWorkspacePickerProps): ReactNode {
  const inMainHero = useContext(HeroRemoteMainScopeContext)
  if (!inMainHero) return null
  return <HeroRemoteWorkspacePicker {...props} />
}

function RemoteSessionMainPage({ controller }: RemoteSessionPageRuntimeProps): ReactNode {
  return <RemoteSessionView controller={controller} />
}

function SessionHeaderDeviceSlot({ sessionId, controller }: { sessionId?: string; controller: RemoteProjectsController }): ReactNode {
  return <RemoteSessionDeviceChip sessionId={sessionId} controller={controller} />
}

function createWorkspaceDeviceScope(controller: RemoteProjectsController): WorkspaceDeviceScope {
  return {
    get: () => {
      const snap = controller.getSnapshot()
      return snap.selectedDevice === 'all' && snap.devices.some(device => device.enabled)
    },
    subscribe: controller.subscribe,
  }
}

export function registerRemoteProjectsSurfaces(
  ctx: ClientContext,
  controller: RemoteProjectsController,
  api: SshApi,
  options: {
    showLocalDeviceName?: LocalDeviceNamePreference
    sessionRowMeta?: SessionRowMetaPreference
    showSidebarDeviceSelector?: RemoteProjectsTogglePreference
  } = {},
): () => void {
  const slots = (ctx as unknown as { slots?: SlotsFace }).slots
  const disposers: Array<() => void> = []

  const heroListeners = new Set<() => void>()
  let heroNotifyScheduled = false
  const notifyHeroListeners = (): void => {
    if (heroNotifyScheduled) return
    heroNotifyScheduled = true
    queueMicrotask(() => {
      heroNotifyScheduled = false
      for (const listener of [...heroListeners]) listener()
    })
  }
  const markHeroRemote = (): void => {
    if (typeof document === 'undefined') return
    const remote = controller.getSnapshot().heroDevice !== 'local'
    for (const element of document.querySelectorAll<HTMLElement>('[data-conversation-content]')) {
      const should = remote && isMainHeroContent(element)
      if (should && !element.hasAttribute(HERO_REMOTE_MARKER)) element.setAttribute(HERO_REMOTE_MARKER, '')
      else if (!should && element.hasAttribute(HERO_REMOTE_MARKER)) element.removeAttribute(HERO_REMOTE_MARKER)
    }
  }
  heroListeners.add(markHeroRemote)
  disposers.push(controller.subscribe(notifyHeroListeners))
  if (typeof document !== 'undefined' && typeof MutationObserver !== 'undefined') {
    const observer = new MutationObserver((mutations) => {
      const relevant = mutations.some(mutation => {
        if (mutation.type === 'attributes'
          && (mutation.attributeName === 'data-content-phase' || mutation.attributeName === 'data-conversation-variant')) return true
        if (mutation.type !== 'childList') return false
        const nodes = [...mutation.addedNodes, ...mutation.removedNodes]
        return nodes.some(node => typeof Element !== 'undefined'
          && node instanceof Element
          && (node.matches(MAIN_HERO_CONTENT_SELECTOR) || node.querySelector(MAIN_HERO_CONTENT_SELECTOR) !== null))
      })
      if (relevant) notifyHeroListeners()
    })
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['data-content-phase', 'data-conversation-variant'],
    })
    disposers.push(() => { observer.disconnect() })
  }
  disposers.push(() => {
    heroListeners.delete(markHeroRemote)
    if (typeof document === 'undefined') return
    for (const element of document.querySelectorAll<HTMLElement>(`[${HERO_REMOTE_MARKER}]`)) {
      element.removeAttribute(HERO_REMOTE_MARKER)
    }
  })
  markHeroRemote()

  if (typeof slots?.inject === 'function' && typeof slots?.register === 'function') {
    try {
      disposers.push(slots.inject('conversation.hero.frame', () => {
        try {
          return slots.register({
            name: 'conversation.hero.frame',
            id: HERO_FRAME_SCOPE_SLOT_ID,
            order: 100,
          }, HeroRemoteFrameScope as never)
        } catch {
          return () => {}
        }
      }))
    } catch {
      // Hero frame HOC slot undeclared on older shells; DOM gate still applies.
    }

    disposers.push(slots.inject('sidebar.workspaces.header.action', () => {
      let registered: (() => void) | null = null
      try {
        registered = slots.register({
          name: 'sidebar.workspaces.header.action',
          id: WORKSPACE_HEADER_ADD_SLOT_ID,
          order: 100,
          inject: () => ({ controller }),
        }, WorkspaceHeaderAddSlot as never)
      } catch {
        controller.setWorkspaceHeaderAddActive(false)
        return () => {}
      }
      controller.setWorkspaceHeaderAddActive(true)
      return () => {
        controller.setWorkspaceHeaderAddActive(false)
        registered?.()
      }
    }))

    const registerDeviceSelector = (): (() => void) => {
      let registered: (() => void) | null = null
      const sync = (): void => {
        const visible = options.showSidebarDeviceSelector?.get() !== false
        if (visible && registered === null) {
          registered = slots.inject('sidebar.session.action', () => slots.register({
            name: 'sidebar.session.action',
            id: SIDEBAR_DEVICE_SLOT_ID,
            order: 100,
            inject: () => ({ controller }),
          }, SidebarDeviceActionSlot as never))
        } else if (!visible && registered !== null) {
          registered()
          registered = null
        }
      }
      sync()
      const unsubscribe = options.showSidebarDeviceSelector?.subscribe(sync) ?? (() => {})
      return () => {
        unsubscribe()
        registered?.()
        registered = null
      }
    }
    disposers.push(registerDeviceSelector())

    disposers.push(slots.inject('conversation.hero.options', () => slots.register({
      name: 'conversation.hero.options',
      id: HERO_DEVICE_SLOT_ID,
      order: 20,
      inject: () => ({ controller }),
    }, HeroDeviceOptionSlot as never)))

    disposers.push(slots.inject('conversation.hero.options', () => slots.register({
      name: 'conversation.hero.options',
      id: HERO_BRANCH_SLOT_ID,
      order: 15,
      inject: () => ({ controller }),
    }, HeroBranchOptionSlot as never)))

    const shadowHeroSlot = (slotName: string, component: unknown): (() => void) => slots.inject(slotName, () => {
      let shadow: (() => void) | null = null
      let active = false
      const sync = (): void => {
        const should = controller.getSnapshot().heroDevice !== 'local'
          && typeof document !== 'undefined'
          && document.querySelector(MAIN_HERO_CONTENT_SELECTOR) !== null
        if (should === active) return
        active = should
        if (should) {
          try {
            shadow = slots.register({
              name: slotName,
              priority: -1,
              inject: () => ({ controller }),
            }, component as never)
          } catch {
            shadow = null
            active = false
          }
        } else {
          shadow?.()
          shadow = null
        }
      }
      sync()
      heroListeners.add(sync)
      return () => {
        heroListeners.delete(sync)
        shadow?.()
        shadow = null
        active = false
      }
    })
    disposers.push(shadowHeroSlot('conversation.hero.agentPreset', HeroRemoteAgentPresetSlot))
    disposers.push(shadowHeroSlot('conversation.input.model', HeroRemoteModelSlot))
    disposers.push(shadowHeroSlot('conversation.input.permission', HeroRemotePermissionSlot))

    disposers.push(slots.inject('conversation.hero.workspace', () => {
      let shadow: (() => void) | null = null
      let active = false
      const sync = (): void => {
        const shouldShadow = controller.getSnapshot().heroDevice !== 'local'
        if (shouldShadow === active) return
        active = shouldShadow
        if (shouldShadow) {
          try {
            shadow = slots.register({
              name: 'conversation.hero.workspace',
              priority: -1,
              inject: () => ({ controller }),
            }, HeroRemoteWorkspaceShadowSlot as never)
          } catch {
            shadow = null
            active = false
          }
        } else {
          shadow?.()
          shadow = null
        }
      }
      sync()
      const unsubscribe = controller.subscribe(sync)
      return () => {
        unsubscribe()
        shadow?.()
        shadow = null
        active = false
      }
    }))

    disposers.push(slots.inject('conversation.session.header.actions', () => slots.register({
      name: 'conversation.session.header.actions',
      id: SESSION_HEADER_DEVICE_SLOT_ID,
      order: 50,
      inject: () => ({ controller }),
    }, SessionHeaderDeviceSlot as never)))

    disposers.push(slots.inject('main', () => slots.register({
      name: 'main',
      key: SSH_REMOTE_SESSION_PANEL_ID,
      inject: () => ({ controller }),
    }, RemoteSessionMainPage as never)))
  }

  const metaCache = new SessionMetaCache(api)
  disposers.push(() => { metaCache.dispose() })
  disposers.push(mountHeroRemoteSubmit(controller, ctx))
  disposers.push(mountSidebarRemoteProjects(controller, api, metaCache, ctx, options.sessionRowMeta))
  disposers.push(mountLocalSessionMeta(ctx, metaCache, {
    showLocalDeviceName: options.showLocalDeviceName,
    sessionRowMeta: options.sessionRowMeta,
    workspaceDeviceScope: createWorkspaceDeviceScope(controller),
  }))

  return () => {
    for (const dispose of disposers.splice(0)) dispose()
  }
}
