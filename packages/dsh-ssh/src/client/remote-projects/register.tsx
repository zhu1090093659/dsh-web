/**
 * Registers all multi-device remote project surfaces into DSH's official slots:
 * - `conversation.hero.options` (list): Device/Project picker on the New Session hero
 * - `main` (keyed: 'ssh-remote-session'): Central Remote Session View
 * - Left sidebar `[data-sidebar-scrollport]` tree mount
 */

import type { ReactNode } from 'react'
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-ui-slots/client'
import type { SshApi } from '../api.ts'
import { SSH_REMOTE_SESSION_PANEL_ID, type RemoteProjectsController } from './controller.ts'
import { HeroDeviceOption } from './DeviceSelector.tsx'
import { RemoteSessionView } from './RemoteSessionView.tsx'
import { mountSidebarRemoteProjects } from './sidebar-mount.tsx'

export const SIDEBAR_DEVICE_SLOT_ID = 'dsh-ssh-device-selector'
export const HERO_DEVICE_SLOT_ID = 'dsh-ssh-hero-device'

interface SlotsFace {
  inject(key: string, callback: () => () => void): () => void
  register(options: Record<string, unknown>, component: unknown): () => void
}

interface HeroOptionRuntimeProps {
  controller: RemoteProjectsController
}

interface RemoteSessionPageRuntimeProps {
  controller: RemoteProjectsController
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
    disposers.push(slots.inject('conversation.hero.options', () => slots.register({
      name: 'conversation.hero.options',
      id: HERO_DEVICE_SLOT_ID,
      order: 20,
      inject: () => ({ controller }),
    }, HeroDeviceOptionSlot as never)))

    disposers.push(slots.inject('main', () => slots.register({
      name: 'main',
      key: SSH_REMOTE_SESSION_PANEL_ID,
      inject: () => ({ controller }),
    }, RemoteSessionMainPage as never)))
  }

  disposers.push(mountSidebarRemoteProjects(controller, api))

  return () => {
    for (const dispose of disposers.splice(0)) dispose()
  }
}
