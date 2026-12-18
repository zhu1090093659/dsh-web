/**
 * Device selectors injected into DSH's official slots, using the host Menu
 * primitive so sizing, color, focus, keyboard walk and selection marks stay
 * identical to native DSH dropdowns.
 */

import { type ReactNode, useEffect, useState, useSyncExternalStore } from 'react'
import { Menu, type MenuEntry } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { tt } from '../panel/helpers.ts'
import type { RemoteProjectsController } from './controller.ts'
import css from './remote-projects.module.css'

function ServerIcon(): ReactNode {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <rect x="2" y="2.5" width="12" height="4.2" rx="1.2" stroke="currentColor" strokeWidth="1.3" />
      <rect x="2" y="9.3" width="12" height="4.2" rx="1.2" stroke="currentColor" strokeWidth="1.3" />
      <circle cx="4.5" cy="4.6" r="0.8" fill="currentColor" />
      <circle cx="4.5" cy="11.4" r="0.8" fill="currentColor" />
    </svg>
  )
}

function ChevronIcon({ open }: { open: boolean }): ReactNode {
  return (
    <svg
      width="12"
      height="12"
      viewBox="0 0 12 12"
      fill="none"
      aria-hidden="true"
      className={open ? `${css.chevron} ${css.chevronOpen}` : css.chevron}
    >
      <path d="M3 4.5L6 7.5L9 4.5" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

export interface SidebarDeviceActionProps {
  controller: RemoteProjectsController
}

/**
 * Remote-project section scope control: reads as the title of this section,
 * with the current device, a disclosure chevron, and the add/refresh actions
 * belonging to the same row. Host skins style the surrounding sidebar chrome.
 */
export function SidebarDeviceAction({ controller }: SidebarDeviceActionProps): ReactNode {
  const snap = useSyncExternalStore(controller.subscribe, controller.getSnapshot)
  const [open, setOpen] = useState(false)

  useEffect(() => {
    void controller.ensureLoaded()
  }, [controller])

  const label = snap.selectedDevice === 'all'
    ? tt('projects.device.all')
    : snap.selectedDevice === 'local'
      ? tt('projects.device.local')
      : snap.selectedDevice

  const selectedRemote = snap.selectedDevice !== 'all' && snap.selectedDevice !== 'local'
    ? snap.devices.find(d => d.alias === snap.selectedDevice)
    : undefined

  const items: MenuEntry[] = [
    { type: 'label', id: 'scope', text: tt('projects.device.scopeTitle') },
    { id: 'device:all', label: tt('projects.device.all'), icon: <ServerIcon /> },
    { id: 'device:local', label: tt('projects.device.local'), icon: <ServerIcon /> },
  ]
  if (snap.devices.length === 0) {
    items.push(
      { type: 'separator', id: 'remote-separator' },
      { type: 'label', id: 'remote-title', text: tt('projects.device.noHosts') },
    )
  } else {
    items.push(
      { type: 'separator', id: 'remote-separator' },
      { type: 'label', id: 'remote-title', text: tt('projects.device.remoteTitle') },
      ...snap.devices.map(dev => ({ id: `device:${dev.alias}`, label: dev.alias, icon: <ServerIcon /> })),
    )
  }
  items.push(
    { type: 'separator', id: 'action-separator' },
    { id: 'action:sync', label: tt('projects.action.syncAll') },
  )
  if (snap.devices.length > 0) {
    items.push({ id: 'action:add', label: tt('projects.action.addProject') })
  }
  items.push({ id: 'action:manage', label: tt('projects.action.manageDevices') })

  const footer: MenuEntry[] | undefined = selectedRemote === undefined
    ? undefined
    : [{
        id: `action:pin:${selectedRemote.alias}`,
        label: selectedRemote.enabled ? tt('projects.device.unpin') : tt('projects.device.pin'),
      }]

  const handleSelect = (id: string): void => {
    setOpen(false)
    if (id === 'device:all' || id === 'device:local') {
      controller.selectDevice(id === 'device:all' ? 'all' : 'local')
      return
    }
    if (id.startsWith('device:')) {
      controller.selectDevice(id.slice('device:'.length))
      return
    }
    if (id === 'action:sync') {
      void controller.syncDevices({ force: true })
      return
    }
    if (id === 'action:add') {
      controller.openAddProjectDialog()
      return
    }
    if (id === 'action:manage') {
      controller.openSshHostsManager('projects')
      return
    }
    if (id.startsWith('action:pin:') && selectedRemote !== undefined) {
      void controller.toggleDeviceEnabled(selectedRemote.alias, !selectedRemote.enabled)
    }
  }

  const triggerLabel = `${tt('projects.device.aria')} · ${label}`

  return (
    <div className={css.scopeAction} data-dsh-plugin="ssh">
      <Menu
        open={open}
        onClose={() => { setOpen(false) }}
        onSelect={handleSelect}
        selectedId={`device:${snap.selectedDevice}`}
        items={items}
        footer={footer}
        portal
        className={css.scopeMenuAnchor}
        listClassName={css.deviceMenuSurface}
        anchor={(
          <button
            type="button"
            className={css.scopeTrigger}
            aria-haspopup="menu"
            aria-expanded={open}
            aria-label={triggerLabel}
            title={triggerLabel}
            data-ssh-device-selector=""
            onClick={() => {
              const next = !open
              setOpen(next)
              if (next) void controller.loadDevices({ syncStale: false })
            }}
          >
            <ServerIcon />
            <span className={css.scopeLabel}>{label}</span>
            <ChevronIcon open={open} />
          </button>
        )}
      />
    </div>
  )
}

export interface HeroDeviceOptionProps {
  controller: RemoteProjectsController
}

export function HeroDeviceOption({ controller }: HeroDeviceOptionProps): ReactNode {
  const snap = useSyncExternalStore(controller.subscribe, controller.getSnapshot)
  const [open, setOpen] = useState(false)
  const [pickedAlias, setPickedAlias] = useState<string | null>(null)

  useEffect(() => {
    void controller.ensureLoaded()
  }, [controller])

  const activeDevice = pickedAlias !== null ? snap.devices.find(d => d.alias === pickedAlias) : undefined
  const actions = new Map<string, () => void>()
  const items: MenuEntry[] = [
    { type: 'label', id: 'hero-title', text: tt('projects.hero.title') },
    { id: 'local', label: tt('projects.device.local'), icon: <ServerIcon /> },
  ]
  actions.set('local', () => {
    setPickedAlias(null)
    setOpen(false)
  })

  if (snap.devices.length === 0) {
    items.push(
      { type: 'separator', id: 'hero-device-separator' },
      { id: 'no-hosts', label: tt('projects.device.noHosts'), disabled: true },
    )
  } else {
    items.push(
      { type: 'separator', id: 'hero-device-separator' },
      { type: 'label', id: 'hero-remote-title', text: tt('projects.device.remoteTitle') },
    )
    for (const dev of snap.devices) {
      const deviceId = `device:${dev.alias}`
      const expanded = activeDevice?.alias === dev.alias
      items.push({ id: deviceId, label: dev.alias, icon: <ServerIcon /> })
      actions.set(deviceId, () => {
        setPickedAlias(expanded ? null : dev.alias)
        if (dev.stale || dev.status === 'idle') {
          void controller.syncDevices({ alias: dev.alias, force: false })
        }
      })
      if (!expanded) continue
      if (dev.projects.length === 0) {
        const syncing = snap.syncingAliases.has(dev.alias)
        items.push({
          id: `empty:${dev.alias}`,
          label: syncing ? tt('projects.status.syncing') : tt('projects.empty.noProjects'),
          disabled: true,
        })
      }
      for (const proj of dev.projects) {
        const projectId = `project:${dev.alias}:${encodeURIComponent(proj.path)}`
        items.push({
          id: projectId,
          label: (
            <span className={css.heroProjectOption}>
              <span className={css.heroProjectTitle} data-ssh-hero-project-title="">{proj.title}</span>
              <span className={css.heroProjectPath} data-ssh-hero-project-path="">{proj.path}</span>
            </span>
          ),
        })
        actions.set(projectId, () => {
          setOpen(false)
          controller.startNewRemoteSession({
            alias: dev.alias,
            projectPath: proj.path,
            projectTitle: proj.title,
          })
        })
      }
      const addId = `add-project:${dev.alias}`
      items.push({ id: addId, label: tt('projects.action.addProject') })
      actions.set(addId, () => {
        setOpen(false)
        controller.openAddProjectDialog(dev.alias)
      })
    }
  }

  items.push({ type: 'separator', id: 'hero-action-separator' })
  items.push({ id: 'action:manage', label: tt('projects.action.manageDevices') })
  actions.set('action:manage', () => {
    setOpen(false)
    controller.openSshHostsManager('projects')
  })

  return (
    <Menu
      open={open}
      onClose={() => { setOpen(false) }}
      onSelect={(id) => { actions.get(id)?.() }}
      selectedId={pickedAlias === null ? 'local' : `device:${pickedAlias}`}
      items={items}
      align="end"
      portal
      className={css.heroDeviceMenuAnchor}
      listClassName={css.deviceMenuSurface}
      anchor={(
        <button
          type="button"
          className={css.heroTrigger}
          aria-haspopup="menu"
          aria-expanded={open}
          aria-label={tt('projects.hero.aria')}
          data-ssh-hero-device=""
          onClick={() => {
            const next = !open
            setOpen(next)
            if (next) void controller.loadDevices({ syncStale: false })
          }}
        >
          <ServerIcon />
          <span className={css.triggerLabel}>{tt('projects.device.local')}</span>
          <ChevronIcon open={open} />
        </button>
      )}
    />
  )
}
