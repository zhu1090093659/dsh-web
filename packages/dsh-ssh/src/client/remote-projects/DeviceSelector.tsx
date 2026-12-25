/**
 * Device selector dropdown entries injected into DSH's official slots:
 * 1. `sidebar.session.action` (hoc): wraps New Session with a device filter & aggregation switcher.
 * 2. `conversation.hero.options` (list): compact device/project picker on the New Session hero.
 */

import { type ReactNode, useCallback, useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import { createPortal } from 'react-dom'
import {
  Button,
  IconCheckOutlineRegular,
  IconFolderOpenOutlineRegular,
  IconPinFillRegular,
  IconPinOutlineRegular,
  IconPlusOutlineRegular,
  IconRefreshOutlineRegular,
  IconSettingsOutlineRegular,
  Menu,
  Tooltip,
  type MenuEntry,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import { tt } from '../panel/helpers.ts'
import type { RemoteProjectsController } from './controller.ts'
import { deviceAttentionText, statusDotClass } from './device-status.ts'
import { usePopoverMenu } from './popover-shared.tsx'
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

export function computeSidebarMenuFrame(input: {
  rowLeft: number
  rowWidth: number
  sidebarLeft?: number | undefined
  sidebarRight?: number | undefined
  viewportWidth: number
}): { left: number; width: number } {
  const edgeMargin = 8
  const viewW = Math.max(0, input.viewportWidth)
  const minViewLeft = Math.min(edgeMargin, Math.max(0, viewW - 48))
  const maxViewRight = Math.max(minViewLeft + 48, viewW - edgeMargin)
  const paneMinLeft = input.sidebarLeft !== undefined ? input.sidebarLeft + edgeMargin : minViewLeft
  const paneMaxRight = input.sidebarRight !== undefined ? input.sidebarRight - edgeMargin : maxViewRight
  const minLeft = Math.max(minViewLeft, Math.min(paneMinLeft, maxViewRight - 48))
  const maxRight = Math.min(maxViewRight, Math.max(minLeft + 48, paneMaxRight))

  if (maxRight - minLeft >= 200) {
    const width = Math.max(200, Math.min(Math.round(input.rowWidth), maxRight - minLeft))
    const left = Math.max(minLeft, Math.min(Math.round(input.rowLeft), maxRight - width))
    return { left, width }
  }

  const width = Math.max(48, Math.min(272, maxViewRight - minViewLeft))
  const left = Math.max(minViewLeft, Math.min(Math.round(input.rowLeft), maxViewRight - width))
  return { left, width }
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

function checkSlot(active: boolean): ReactNode {
  return (
    <span className={css.menuCheck} aria-hidden="true">
      {active && <IconCheckOutlineRegular size={14} />}
    </span>
  )
}

function useDeviceMenu(
  controller: RemoteProjectsController,
  placement: { minWidth?: number; maxWidth?: number; align?: 'left' | 'right' },
) {
  const snap = useSyncExternalStore(controller.subscribe, controller.getSnapshot)
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const menuRef = useRef<HTMLDivElement | null>(null)
  const { popover, toggle, select, close } = usePopoverMenu<'none' | 'open'>('none', triggerRef, triggerRef, menuRef)
  const open = popover !== 'none'

  useEffect(() => {
    void controller.ensureLoaded()
  }, [controller])

  return {
    snap,
    open,
    triggerRef,
    menuRef,
    pos: open ? computeMenuPosition(triggerRef.current, placement) : null,
    toggle: (): void => {
      toggle('open')
      if (!open) void controller.loadDevices({ syncStale: false })
    },
    choose: select,
    close,
  }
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
  const scopeGroupId = useId()
  const remoteGroupId = useId()

  useEffect(() => {
    void controller.ensureLoaded()
  }, [controller])

  useEffect(() => {
    if (open) void controller.loadDevices({ syncStale: false })
  }, [open, controller])

  useEffect(() => {
    if (!wide) setOpen(false)
  }, [wide])

  useLayoutEffect(() => {
    if (!open || typeof document === 'undefined') return
    const rowElement = (): HTMLElement | null => {
      const trigger = triggerRef.current
      if (trigger === null) return null
      const slotHost = trigger.closest('[data-slot="sidebar.session.action"]')
      if (slotHost?.parentElement instanceof HTMLElement) return slotHost.parentElement
      return trigger.parentElement
    }
    const update = (): void => {
      const trigger = triggerRef.current
      if (trigger === null) return
      const triggerRect = trigger.getBoundingClientRect()
      const rowEl = rowElement()
      const rowRect = (rowEl ?? trigger).getBoundingClientRect()
      const sidebarRect = trigger.closest('[data-pane="sidebar"]')?.getBoundingClientRect()
      const frame = computeSidebarMenuFrame({
        rowLeft: rowRect.left,
        rowWidth: rowRect.width || trigger.getBoundingClientRect().width,
        sidebarLeft: sidebarRect?.left,
        sidebarRight: sidebarRect?.right,
        viewportWidth: window.innerWidth,
      })
      const top = Math.max(12, Math.ceil(triggerRect.bottom) + 4)
      const maxHeight = Math.max(96, Math.floor(window.innerHeight - top - 12))
      document.body.style.setProperty('--ssh-sidebar-menu-left', `${frame.left}px`)
      document.body.style.setProperty('--ssh-sidebar-menu-width', `${frame.width}px`)
      document.body.style.setProperty('--ssh-sidebar-menu-top', `${top}px`)
      document.body.style.setProperty('--ssh-sidebar-menu-max-height', `${maxHeight}px`)
    }
    update()
    window.addEventListener('resize', update)
    const rowEl = rowElement()
    const observer = typeof ResizeObserver === 'undefined' || rowEl === null ? null : new ResizeObserver(update)
    if (observer !== null && rowEl !== null) observer.observe(rowEl)
    return () => {
      window.removeEventListener('resize', update)
      observer?.disconnect()
      document.body.style.removeProperty('--ssh-sidebar-menu-left')
      document.body.style.removeProperty('--ssh-sidebar-menu-width')
      document.body.style.removeProperty('--ssh-sidebar-menu-top')
      document.body.style.removeProperty('--ssh-sidebar-menu-max-height')
    }
  }, [open])

  const close = useCallback((): void => { setOpen(false) }, [])
  const choose = useCallback((action: () => void, restoreFocus = true): void => {
    action()
    setOpen(false)
    if (restoreFocus) triggerRef.current?.focus({ preventScroll: true })
  }, [])

  if (!wide) {
    return <>{children}</>
  }

  const isAll = snap.selectedDevice === 'all'
  const isLocal = snap.selectedDevice === 'local'
  const selectedSnapshot = !isAll && !isLocal
    ? snap.devices.find(d => d.alias === snap.selectedDevice)
    : undefined
  const anySyncing = snap.syncingAliases.size > 0
  const label = isAll
    ? tt('projects.device.all')
    : isLocal
      ? tt('projects.device.local')
      : snap.selectedDevice

  const selectedSyncing = !isAll && !isLocal && snap.syncingAliases.has(snap.selectedDevice)
  const triggerTitle = isAll && anySyncing
    ? `${tt('projects.device.aria')} · ${label} · ${tt('projects.status.syncing')}`
    : `${tt('projects.device.aria')} · ${label}`

  const footer: MenuEntry[] = [
    {
      id: 'sync',
      label: tt(anySyncing ? 'projects.action.cancelSync' : 'projects.action.syncAll'),
      icon: <IconRefreshOutlineRegular className={anySyncing ? css.spinIcon : undefined} />,
    },
    ...(!snap.workspaceHeaderAddActive && snap.devices.length > 0
      ? [{ id: 'add', label: tt('projects.action.addProject'), icon: <IconPlusOutlineRegular /> }]
      : []),
    { id: 'manage', label: tt('projects.action.manageDevices'), icon: <IconSettingsOutlineRegular /> },
  ]

  const onFooterSelect = (id: string): void => {
    if (id === 'sync') {
      setOpen(false)
      if (anySyncing) controller.cancelSync()
      else void controller.syncDevices({ force: true })
    } else if (id === 'add') {
      close()
      controller.openAddProjectDialog()
    } else if (id === 'manage') {
      close()
      controller.openSshHostsManager('projects')
    }
  }

  const trigger = (
    <button
      ref={triggerRef}
      type="button"
      className={css.deviceTrigger}
      data-dsh-plugin="ssh"
      aria-haspopup="menu"
      aria-expanded={open}
      aria-label={triggerTitle}
      title={triggerTitle}
      data-ssh-device-selector=""
      onClick={() => { setOpen(prev => !prev) }}
    >
      <span className={css.triggerIcon} aria-hidden="true">
        {isAll
          ? <ServerIcon />
          : isLocal
            ? <MonitorIcon />
            : <span className={statusDotClass(selectedSnapshot, selectedSyncing)} />}
      </span>
      {isAll && anySyncing && <span className={`${css.dot} ${css.dotSyncing}`} aria-hidden="true" />}
      <span className={css.triggerLabel}>{label}</span>
      <ChevronIcon open={open} />
    </button>
  )

  return (
    <>
      {children}
      <Menu
        open={open}
        anchor={trigger}
        anchorRef={triggerRef}
        onClose={close}
        onSelect={onFooterSelect}
        footer={footer}
        portal={true}
        dense={true}
        selection="fill"
        className={css.menuAnchorHost}
        listClassName={css.sidebarMenuCard}
      >
        <div role="group" aria-labelledby={scopeGroupId} className={css.menuGroup}>
          <div id={scopeGroupId} className={css.menuGroupLabel}>{tt('projects.device.scopeTitle')}</div>
          <button
            type="button"
            role="menuitemradio"
            aria-checked={isAll}
            className={isAll ? `${css.menuOption} ${css.menuOptionSelected}` : css.menuOption}
            onClick={(event) => { choose(() => { controller.selectDevice('all') }, event.detail === 0) }}
          >
            <span className={css.menuRowIcon} aria-hidden="true"><ServerIcon /></span>
            <span className={css.menuItemLabel}>{tt('projects.device.all')}</span>
          </button>
          <button
            type="button"
            role="menuitemradio"
            aria-checked={isLocal}
            className={isLocal ? `${css.menuOption} ${css.menuOptionSelected}` : css.menuOption}
            onClick={(event) => { choose(() => { controller.selectDevice('local') }, event.detail === 0) }}
          >
            <span className={css.menuRowIcon} aria-hidden="true"><MonitorIcon /></span>
            <span className={css.menuItemLabel}>{tt('projects.device.local')}</span>
          </button>
        </div>

        <div className={css.menuSeparator} role="separator" />

        <div role="group" aria-labelledby={remoteGroupId} className={css.menuGroup}>
          <div id={remoteGroupId} className={css.menuGroupHeader}>
            <span>{tt('projects.device.remoteTitle')}</span>
            {snap.devices.length > 0 && <span className={css.menuGroupMeta}>{tt('projects.device.pinShort')}</span>}
          </div>

          {snap.devices.length === 0 ? (
            <div className={css.menuEmpty}>{tt('projects.device.noHosts')}</div>
          ) : (
            snap.devices.map(dev => {
              const syncing = snap.syncingAliases.has(dev.alias)
              const active = snap.selectedDevice === dev.alias
              const pinLabel = dev.enabled ? tt('projects.device.unpin') : tt('projects.device.pin')
              const statusText = deviceAttentionText(dev, syncing)
              const metaClass = !syncing && dev.status === 'error'
                ? `${css.deviceRowMeta} ${css.deviceRowMetaError}`
                : css.deviceRowMeta
              return (
                <div key={dev.alias} className={active ? `${css.deviceRow} ${css.deviceRowActive}` : css.deviceRow}>
                  <button
                    type="button"
                    role="menuitemradio"
                    aria-checked={active}
                    className={css.deviceRowMain}
                    title={statusText !== '' ? `${dev.alias} · ${dev.host} · ${statusText}` : `${dev.alias} · ${dev.host}`}
                    onClick={(event) => { choose(() => { controller.selectDevice(dev.alias) }, event.detail === 0) }}
                  >
                    <span className={css.menuRowIcon} aria-hidden="true">
                      <span className={statusDotClass(dev, syncing)} />
                    </span>
                    <span className={css.menuItemLabel}>{dev.alias}</span>
                    <span className={metaClass}>{statusText !== '' ? statusText : dev.host}</span>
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
        </div>
      </Menu>
    </>
  )
}

export interface WorkspaceHeaderAddActionProps {
  busy?: boolean
  controller: RemoteProjectsController
}

/**
 * Occupant of `sidebar.workspaces.header.action` for the one semantically matching
 * device operation: adding a remote folder/project that cannot be picked on this
 * machine. Remote paths are never handed to owner `addWorkspace` (that API adopts
 * local machine directories); the dialog stays in the body portal host. Device
 * scope filtering, sync-all, and device management stay in `sidebar.session.action`.
 */
export function WorkspaceHeaderAddAction({ busy = false, controller }: WorkspaceHeaderAddActionProps): ReactNode {
  const snap = useSyncExternalStore(controller.subscribe, controller.getSnapshot)
  useEffect(() => {
    void controller.ensureLoaded()
  }, [controller])
  const label = tt('projects.action.addProject')
  return (
    <Tooltip label={label} side="bottom" delayMs={500} portal>
      <Button
        aria-label={label}
        disabled={busy || snap.devices.length === 0}
        onClick={() => { controller.openAddProjectDialog() }}
        data-dsh-plugin="ssh"
        data-ssh-workspace-header-add=""
      >
        <IconFolderOpenOutlineRegular size={16} />
      </Button>
    </Tooltip>
  )
}

export interface HeroDeviceOptionProps {
  controller: RemoteProjectsController
}

export function HeroDeviceOption({ controller }: HeroDeviceOptionProps): ReactNode {
  const { snap, open, triggerRef, menuRef, pos, toggle, choose } = useDeviceMenu(controller, {
    minWidth: 280,
    maxWidth: 320,
    align: 'right',
  })
  const selectedLabel = snap.heroDevice === 'local'
    ? tt('projects.device.local')
    : snap.heroDevice

  return (
    <span data-dsh-plugin="ssh">
      <button
        ref={triggerRef}
        type="button"
        className={css.heroTrigger}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={`${tt('projects.hero.aria')} · ${selectedLabel}`}
        data-ssh-hero-device=""
        onClick={toggle}
      >
        <ServerIcon />
        <span className={css.triggerLabel}>{selectedLabel}</span>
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
              role="menuitemradio"
              aria-checked={snap.heroDevice === 'local'}
              className={css.menuItem}
              onClick={() => { choose(() => { controller.selectHeroDevice('local') }) }}
            >
              <span className={css.menuItemIcon} aria-hidden="true"><MonitorIcon /></span>
              <span className={css.menuItemLabel}>{tt('projects.device.local')}</span>
              {checkSlot(snap.heroDevice === 'local')}
            </button>
          </div>

          <div className={css.menuDivider} />
          <div className={css.menuSectionTitle}>{tt('projects.device.remoteTitle')}</div>
          {snap.devices.length === 0 ? (
            <div className={css.menuEmpty}>{tt('projects.device.noHosts')}</div>
          ) : (
            snap.devices.map(dev => {
              const syncing = snap.syncingAliases.has(dev.alias)
              const active = snap.heroDevice === dev.alias
              return (
                <div key={dev.alias} className={css.menuItemRow}>
                  <button
                    type="button"
                    role="menuitemradio"
                    aria-checked={active}
                    className={css.menuItem}
                    title={`${dev.alias} · ${dev.host}`}
                    onClick={() => { choose(() => { controller.selectHeroDevice(dev.alias) }) }}
                  >
                    <span className={statusDotClass(dev, syncing)} aria-hidden="true" />
                    <span className={css.menuItemLabel}>{dev.alias}</span>
                    <span className={css.menuItemMeta}>
                      {syncing ? tt('projects.status.syncing') : dev.host}
                    </span>
                    {checkSlot(active)}
                  </button>
                </div>
              )
            })
          )}
        </div>,
        document.body,
      )}
    </span>
  )
}
