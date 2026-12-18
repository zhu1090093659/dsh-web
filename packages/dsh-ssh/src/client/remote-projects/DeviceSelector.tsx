/**
 * Device selector dropdown entries injected into DSH's official slots:
 * 1. `sidebar.session.action` (hoc): wraps New Session with a device filter & aggregation switcher.
 * 2. `conversation.hero.options` (list): compact device/project picker on the New Session hero.
 */

import { type ReactNode, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { createPortal } from 'react-dom'
import {
  IconCheckOutlineRegular,
  IconPinFillRegular,
  IconPinOutlineRegular,
  IconPlusOutlineRegular,
  IconRefreshOutlineRegular,
  IconSettingsOutlineRegular,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { RemoteDeviceSnapshot } from '../../protocol.ts'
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

function MonitorIcon(): ReactNode {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <rect x="2" y="2.8" width="12" height="8.4" rx="1.4" stroke="currentColor" strokeWidth="1.3" />
      <path d="M5.6 13.4h4.8M8 11.2v2.2" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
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

function statusDotClass(device: RemoteDeviceSnapshot | undefined, syncing: boolean): string {
  if (syncing) return `${css.dot} ${css.dotSyncing}`
  if (device === undefined) return `${css.dot} ${css.dotOnline}`
  if (device.status === 'online') return `${css.dot} ${css.dotOnline}`
  if (device.status === 'syncing') return `${css.dot} ${css.dotSyncing}`
  if (device.status === 'offline' || device.status === 'error') return `${css.dot} ${css.dotError}`
  return `${css.dot} ${css.dotIdle}`
}

function computeMenuPosition(
  anchor: HTMLElement | null,
  options: { minWidth?: number; maxWidth?: number; align?: 'left' | 'right' } = {},
): { top: number; left: number; width: number; maxHeight: number } {
  const minW = options.minWidth ?? 256
  const maxW = options.maxWidth ?? 320
  if (anchor === null || typeof window === 'undefined') {
    return { top: 64, left: 16, width: minW, maxHeight: 420 }
  }
  const margin = 12
  const viewportCap = Math.max(220, window.innerWidth - margin * 2)
  const rect = anchor.getBoundingClientRect()
  const width = Math.min(viewportCap, Math.min(maxW, Math.max(minW, Math.ceil(rect.width))))
  const maxLeft = Math.max(margin, window.innerWidth - width - margin)
  const alignRight = options.align === 'right' || rect.left + width > window.innerWidth - margin
  const preferredLeft = alignRight ? rect.right - width : rect.left
  const left = Math.min(Math.max(margin, preferredLeft), maxLeft)
  const spaceBelow = window.innerHeight - rect.bottom - margin
  const spaceAbove = rect.top - margin
  const placeBelow = spaceBelow >= 200 || spaceBelow >= spaceAbove
  const available = placeBelow ? window.innerHeight - rect.bottom - 6 - margin : rect.top - 6 - margin
  const maxHeight = Math.max(120, Math.min(460, Math.floor(available)))
  const top = placeBelow ? rect.bottom + 6 : Math.max(margin, rect.top - 6 - maxHeight)
  return { top, left, width, maxHeight }
}

function useDismissMenu(
  open: boolean,
  onClose: () => void,
  triggerRef: React.RefObject<HTMLElement | null>,
  menuRef: React.RefObject<HTMLElement | null>,
): void {
  useEffect(() => {
    if (!open) return
    const onPointerDown = (event: MouseEvent): void => {
      const target = event.target as Node | null
      if (target === null) return
      if (triggerRef.current?.contains(target) || menuRef.current?.contains(target)) return
      onClose()
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.stopPropagation()
        onClose()
        triggerRef.current?.focus()
      }
    }
    document.addEventListener('mousedown', onPointerDown, true)
    document.addEventListener('keydown', onKeyDown, true)
    return () => {
      document.removeEventListener('mousedown', onPointerDown, true)
      document.removeEventListener('keydown', onKeyDown, true)
    }
  }, [open, onClose, triggerRef, menuRef])
}

export interface SidebarDeviceActionProps {
  wide: boolean
  children?: ReactNode
  controller: RemoteProjectsController
}

export function SidebarDeviceAction({ wide, children, controller }: SidebarDeviceActionProps): ReactNode {
  const snap = useSyncExternalStore(controller.subscribe, controller.getSnapshot)
  const [open, setOpen] = useState(false)
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const menuRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    void controller.ensureLoaded()
  }, [controller])

  useDismissMenu(open, () => { setOpen(false) }, triggerRef, menuRef)

  if (!wide) {
    return <>{children}</>
  }

  const enabledCount = snap.devices.filter(d => d.enabled).length
  const selectedSnapshot = snap.selectedDevice !== 'all' && snap.selectedDevice !== 'local'
    ? snap.devices.find(d => d.alias === snap.selectedDevice)
    : undefined
  const anySyncing = snap.syncingAliases.size > 0
  const label = snap.selectedDevice === 'all'
    ? tt('projects.device.all')
    : snap.selectedDevice === 'local'
      ? tt('projects.device.local')
      : snap.selectedDevice

  const selectedSyncing = snap.selectedDevice !== 'all' && snap.selectedDevice !== 'local'
    && snap.syncingAliases.has(snap.selectedDevice)
  const triggerDot = snap.selectedDevice === 'all'
    ? (anySyncing ? `${css.dot} ${css.dotSyncing}` : null)
    : snap.selectedDevice === 'local'
      ? null
      : statusDotClass(selectedSnapshot, selectedSyncing)
  const triggerMeta = snap.selectedDevice === 'all'
    ? (anySyncing
        ? tt('projects.status.syncing')
        : enabledCount > 0 ? tt('projects.device.remoteCount', { count: enabledCount }) : '')
    : selectedSyncing ? tt('projects.status.syncing') : ''

  const pos = open ? computeMenuPosition(triggerRef.current, { minWidth: 272, maxWidth: 320, align: 'left' }) : null

  const checkSlot = (active: boolean): ReactNode => (
    <span className={css.menuCheck} aria-hidden="true">
      {active && <IconCheckOutlineRegular size={14} />}
    </span>
  )

  return (
    <div className={css.actionWrap} data-dsh-plugin="ssh">
      {children}
      <button
        ref={triggerRef}
        type="button"
        className={css.deviceTrigger}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={`${tt('projects.device.aria')} · ${label}`}
        title={`${tt('projects.device.aria')} · ${label}`}
        data-ssh-device-selector=""
        onClick={() => {
          const next = !open
          setOpen(next)
          if (next) void controller.loadDevices({ syncStale: false })
        }}
      >
        <span className={css.triggerIcon} aria-hidden="true"><ServerIcon /></span>
        {triggerDot !== null && <span className={triggerDot} aria-hidden="true" />}
        <span className={css.triggerLabel}>{label}</span>
        {triggerMeta !== '' && <span className={css.triggerMeta}>{triggerMeta}</span>}
        <ChevronIcon open={open} />
      </button>

      {open && pos !== null && typeof document !== 'undefined' && createPortal(
        <div
          ref={menuRef}
          role="menu"
          className={css.menuPortal}
          data-dsh-plugin="ssh"
          data-ssh-device-menu=""
          style={{ top: pos.top, left: pos.left, width: pos.width, maxHeight: pos.maxHeight }}
        >
          <div className={css.menuSectionTitle}>{tt('projects.device.scopeTitle')}</div>
          <div className={css.menuItemRow}>
            <button
              type="button"
              role="menuitemradio"
              aria-checked={snap.selectedDevice === 'all'}
              className={css.menuItem}
              onClick={() => { controller.selectDevice('all'); setOpen(false) }}
            >
              <span className={css.menuItemIcon} aria-hidden="true"><ServerIcon /></span>
              <span className={css.menuItemLabel}>{tt('projects.device.all')}</span>
              {enabledCount > 0 && (
                <span className={css.menuItemMeta}>{tt('projects.device.remoteCount', { count: enabledCount })}</span>
              )}
              {checkSlot(snap.selectedDevice === 'all')}
            </button>
          </div>
          <div className={css.menuItemRow}>
            <button
              type="button"
              role="menuitemradio"
              aria-checked={snap.selectedDevice === 'local'}
              className={css.menuItem}
              onClick={() => { controller.selectDevice('local'); setOpen(false) }}
            >
              <span className={css.menuItemIcon} aria-hidden="true"><MonitorIcon /></span>
              <span className={css.menuItemLabel}>{tt('projects.device.local')}</span>
              {checkSlot(snap.selectedDevice === 'local')}
            </button>
          </div>

          <div className={css.menuDivider} />
          <div className={css.menuSectionTitle}>{tt('projects.device.remoteTitle')}</div>

          {snap.devices.length === 0 ? (
            <div className={css.menuEmpty}>{tt('projects.device.noHosts')}</div>
          ) : (
            snap.devices.map(dev => {
              const syncing = snap.syncingAliases.has(dev.alias)
              const active = snap.selectedDevice === dev.alias
              const pinLabel = dev.enabled ? tt('projects.device.unpin') : tt('projects.device.pin')
              return (
                <div key={dev.alias} className={css.menuItemRow}>
                  <button
                    type="button"
                    role="menuitemradio"
                    aria-checked={active}
                    className={css.menuItem}
                    title={`${dev.alias} · ${dev.host}`}
                    onClick={() => { controller.selectDevice(dev.alias); setOpen(false) }}
                  >
                    <span className={statusDotClass(dev, syncing)} aria-hidden="true" />
                    <span className={css.menuItemLabel}>{dev.alias}</span>
                    <span className={css.menuItemMeta}>
                      {syncing ? tt('projects.status.syncing') : dev.host}
                    </span>
                    {checkSlot(active)}
                  </button>
                  <button
                    type="button"
                    className={dev.enabled ? `${css.pinToggle} ${css.pinToggleActive}` : css.pinToggle}
                    aria-pressed={dev.enabled}
                    aria-label={`${pinLabel} · ${dev.alias}`}
                    title={pinLabel}
                    onClick={(event) => {
                      event.stopPropagation()
                      void controller.toggleDeviceEnabled(dev.alias, !dev.enabled)
                    }}
                  >
                    {dev.enabled ? <IconPinFillRegular size={14} /> : <IconPinOutlineRegular size={14} />}
                  </button>
                </div>
              )
            })
          )}

          <div className={css.menuDivider} />
          <div className={css.menuItemRow}>
            <button
              type="button"
              role="menuitem"
              className={css.menuItem}
              onClick={() => { void controller.syncDevices({ force: true }); setOpen(false) }}
            >
              <span className={css.menuItemIcon} aria-hidden="true"><IconRefreshOutlineRegular size={14} /></span>
              <span className={css.menuItemLabel}>{tt('projects.action.syncAll')}</span>
              {anySyncing && <span className={css.menuItemMeta}>{tt('projects.status.syncing')}</span>}
            </button>
          </div>
          {snap.devices.length > 0 && (
            <div className={css.menuItemRow}>
              <button
                type="button"
                role="menuitem"
                className={css.menuItem}
                onClick={() => { setOpen(false); controller.openAddProjectDialog() }}
              >
                <span className={css.menuItemIcon} aria-hidden="true"><IconPlusOutlineRegular size={14} /></span>
                <span className={css.menuItemLabel}>{tt('projects.action.addProject')}</span>
              </button>
            </div>
          )}
          <div className={css.menuItemRow}>
            <button
              type="button"
              role="menuitem"
              className={css.menuItem}
              onClick={() => { setOpen(false); controller.openSshHostsManager('projects') }}
            >
              <span className={css.menuItemIcon} aria-hidden="true"><IconSettingsOutlineRegular size={14} /></span>
              <span className={css.menuItemLabel}>{tt('projects.action.manageDevices')}</span>
            </button>
          </div>
        </div>,
        document.body,
      )}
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
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const menuRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    void controller.ensureLoaded()
  }, [controller])

  useDismissMenu(open, () => { setOpen(false) }, triggerRef, menuRef)

  const pos = open ? computeMenuPosition(triggerRef.current, { minWidth: 280, maxWidth: 320, align: 'right' }) : null
  const activeDevice = pickedAlias !== null ? snap.devices.find(d => d.alias === pickedAlias) : undefined

  return (
    <span data-dsh-plugin="ssh">
      <button
        ref={triggerRef}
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

      {open && pos !== null && typeof document !== 'undefined' && createPortal(
        <div
          ref={menuRef}
          role="menu"
          className={css.menuPortal}
          data-dsh-plugin="ssh"
          data-ssh-hero-device-menu=""
          style={{ top: pos.top, left: pos.left, width: pos.width, maxHeight: pos.maxHeight }}
        >
          <div className={css.menuSectionTitle}>{tt('projects.hero.title')}</div>
          <div className={css.menuItemRow}>
            <button
              type="button"
              role="menuitem"
              className={`${css.menuItem} ${css.menuItemActive}`}
              onClick={() => { setOpen(false) }}
            >
              <span className={css.menuItemIcon} aria-hidden="true"><MonitorIcon /></span>
              <span className={css.menuItemLabel}>{tt('projects.device.local')}</span>
            </button>
          </div>

          <div className={css.menuDivider} />
          {snap.devices.length === 0 ? (
            <div className={css.menuEmpty}>{tt('projects.device.noHosts')}</div>
          ) : (
            snap.devices.map(dev => {
              const syncing = snap.syncingAliases.has(dev.alias)
              const expanded = activeDevice?.alias === dev.alias
              return (
                <div key={dev.alias}>
                  <div className={css.menuItemRow}>
                    <button
                      type="button"
                      role="menuitem"
                      className={css.menuItem}
                      onClick={() => {
                        setPickedAlias(expanded ? null : dev.alias)
                        if (dev.stale || dev.status === 'idle') {
                          void controller.syncDevices({ alias: dev.alias, force: false })
                        }
                      }}
                    >
                      <span className={statusDotClass(dev, syncing)} aria-hidden="true" />
                      <span className={css.menuItemLabel}>{dev.alias}</span>
                      <span className={css.menuItemMeta}>
                        {syncing ? tt('projects.status.syncing') : String(dev.projects.length)}
                      </span>
                    </button>
                  </div>
                  {expanded && (
                    <div className={css.heroProjectList}>
                      {dev.projects.length === 0 ? (
                        <div className={css.menuEmpty}>
                          {syncing ? tt('projects.status.syncing') : tt('projects.empty.noProjects')}
                        </div>
                      ) : (
                        dev.projects.map(proj => (
                          <button
                            key={proj.id}
                            type="button"
                            role="menuitem"
                            className={`${css.menuItem} ${css.heroProjectItem}`}
                            title={proj.path}
                            onClick={() => {
                              setOpen(false)
                              controller.startNewRemoteSession({
                                alias: dev.alias,
                                projectPath: proj.path,
                                projectTitle: proj.title,
                              })
                            }}
                          >
                            <span className={css.heroProjectTitle}>{proj.title}</span>
                            <span className={css.heroProjectPath}>{proj.path}</span>
                          </button>
                        ))
                      )}
                      <button
                        type="button"
                        role="menuitem"
                        className={css.menuItem}
                        onClick={() => {
                          setOpen(false)
                          controller.openAddProjectDialog(dev.alias)
                        }}
                      >
                        <span className={css.menuItemIcon} aria-hidden="true"><IconPlusOutlineRegular size={14} /></span>
                        <span className={css.menuItemLabel}>{tt('projects.action.addProject')}</span>
                      </button>
                    </div>
                  )}
                </div>
              )
            })
          )}
          <div className={css.menuDivider} />
          <button
            type="button"
            role="menuitem"
            className={css.menuItem}
            onClick={() => { setOpen(false); controller.openSshHostsManager('projects') }}
          >
            <span className={css.menuItemIcon} aria-hidden="true"><IconSettingsOutlineRegular size={14} /></span>
            <span className={css.menuItemLabel}>{tt('projects.action.manageDevices')}</span>
          </button>
        </div>,
        document.body,
      )}
    </span>
  )
}
