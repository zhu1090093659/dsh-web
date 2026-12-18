/**
 * Registers all multi-device remote project surfaces into DSH's official slots:
 * - `sidebar.session.action` (hoc): Device Selector dropdown beside New Session
 * - `conversation.hero.options` (list): Device/Project picker on the New Session hero
 * - `main` (keyed: 'ssh-remote-session'): Central Remote Session View
 * - Left sidebar `[data-sidebar-scrollport]` tree mount
 */

import type { ReactNode } from 'react'
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-ui-slots/client'
import type { SshApi } from '../api.ts'
import { SSH_REMOTE_SESSION_PANEL_ID, type RemoteProjectsController } from './controller.ts'
import { HeroDeviceOption, SidebarDeviceAction } from './DeviceSelector.tsx'
import { HeroRemoteWorkspacePicker } from './HeroRemoteWorkspacePicker.tsx'
import { mountHeroRemoteSubmit } from './hero-submit.ts'
import { RemoteSessionView } from './RemoteSessionView.tsx'
import { mountSidebarRemoteProjects } from './sidebar-mount.tsx'
import { mountLocalSessionMeta } from './sidebar-session-meta.ts'
import { SessionMetaCache } from './session-meta.ts'

export const SIDEBAR_DEVICE_SLOT_ID = 'dsh-ssh-device-selector'
export const HERO_DEVICE_SLOT_ID = 'dsh-ssh-hero-device'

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

function HeroDeviceOptionSlot({ controller }: HeroOptionRuntimeProps): ReactNode {
  return <HeroDeviceOption controller={controller} />
}

function RemoteSessionMainPage({ controller }: RemoteSessionPageRuntimeProps): ReactNode {
  return <RemoteSessionView controller={controller} />
}

export function registerRemoteProjectsSurfaces(
  ctx: ClientContext,
  controller: RemoteProjectsController,
  api: SshApi,
): () => void {
  const slots = (ctx as unknown as { slots?: SlotsFace }).slots
  const disposers: Array<() => void> = []

  if (typeof slots?.inject === 'function' && typeof slots?.register === 'function') {
    disposers.push(slots.inject('sidebar.session.action', () => slots.register({
      name: 'sidebar.session.action',
      id: SIDEBAR_DEVICE_SLOT_ID,
      order: 100,
      inject: () => ({ controller }),
    }, SidebarDeviceActionSlot as never)))

    disposers.push(slots.inject('conversation.hero.options', () => slots.register({
      name: 'conversation.hero.options',
      id: HERO_DEVICE_SLOT_ID,
      order: 20,
      inject: () => ({ controller }),
    }, HeroDeviceOptionSlot as never)))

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
            }, HeroRemoteWorkspacePicker as never)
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

    disposers.push(slots.inject('main', () => slots.register({
      name: 'main',
      key: SSH_REMOTE_SESSION_PANEL_ID,
      inject: () => ({ controller }),
    }, RemoteSessionMainPage as never)))
  }

  const metaCache = new SessionMetaCache(api)
  disposers.push(() => { metaCache.dispose() })
  disposers.push(mountHeroRemoteSubmit(controller))
  disposers.push(mountSidebarRemoteProjects(controller, api, metaCache, ctx))
  disposers.push(mountLocalSessionMeta(ctx, metaCache))

  return () => {
    for (const dispose of disposers.splice(0)) dispose()
  }
}
