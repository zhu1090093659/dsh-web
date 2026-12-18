/**
 * Remote project picker for the New Session hero workspace slot.
 *
 * When the hero device selector points at a remote SSH device, this occupant
 * shadows the local WorkspacePicker menu at a lower priority and lists that
 * device's projects instead. The official workspace chip stays in place as the
 * anchor; its label is temporarily replaced with the remote selection state.
 */

import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode, type RefObject } from 'react'
import { IconFolderCloseRegular, IconPlusOutlineRegular, Menu, type MenuEntry } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { tt } from '../panel/helpers.ts'
import type { RemoteProjectsController } from './controller.ts'
import css from './remote-projects.module.css'

const ADD_PROJECT = '::add-remote-project'
const VISIBLE_PROJECT_ROWS = 6
let activeHeroWorkspaceAnchor: HTMLElement | null = null

export function openHeroWorkspaceMenu(): void {
  activeHeroWorkspaceAnchor?.click()
}

export interface HeroRemoteWorkspacePickerProps {
  controller: RemoteProjectsController
  open: boolean
  anchorRef?: RefObject<HTMLElement | null> | undefined
  onClose: () => void
}

function distinguishingPathSuffixes(
  workspaces: readonly { readonly id: string; readonly title: string; readonly path: string }[],
): ReadonlyMap<string, string> {
  const rows = workspaces.map(workspace => ({ ...workspace, parts: workspace.path.split(/([\\/])/) }))
  const suffix = (parts: readonly string[], count: number): string => parts.slice(-(2 * count - 1)).join('')
  const suffixes = new Map<string, string>()
  for (const row of rows) {
    const peers = rows.filter(other => other !== row && other.title === row.title)
    if (peers.length === 0) continue
    let count = 1
    while (2 * count - 1 < row.parts.length
      && (suffix(row.parts, count) === '' || peers.some(peer => suffix(peer.parts, count) === suffix(row.parts, count)))) {
      count += 1
    }
    suffixes.set(row.id, suffix(row.parts, count))
  }
  return suffixes
}

function useHeroChipLabel(anchorRef: RefObject<HTMLElement | null> | undefined, label: string): void {
  useEffect(() => {
    const button = anchorRef?.current
    if (button === null || button === undefined) return
    activeHeroWorkspaceAnchor = button
    const labelSlot = (): HTMLElement | null => button.querySelector<HTMLElement>('span')
    const original = labelSlot()?.textContent ?? ''
    const apply = (): void => {
      const span = labelSlot()
      if (span !== null && span.textContent !== label) span.textContent = label
    }
    apply()
    const observer = typeof MutationObserver !== 'undefined' ? new MutationObserver(apply) : null
    observer?.observe(button, { childList: true, subtree: true, characterData: true })
    return () => {
      observer?.disconnect()
      const span = labelSlot()
      if (span !== null) span.textContent = original
      if (activeHeroWorkspaceAnchor === button) activeHeroWorkspaceAnchor = null
    }
  }, [anchorRef, label])
}

export function HeroRemoteWorkspacePicker({
  controller, open, anchorRef, onClose,
}: HeroRemoteWorkspacePickerProps): ReactNode {
  const snap = useSyncExternalStore(controller.subscribe, controller.getSnapshot)
  const [query, setQuery] = useState('')
  const absentAnchor = useRef<HTMLElement>(null)
  const alias = snap.heroDevice
  const device = alias === 'local' ? undefined : snap.devices.find(candidate => candidate.alias === alias)
  const projects = device?.projects ?? []
  const syncing = snap.syncingAliases.has(alias)
  const chosen = snap.heroWorkspace?.alias === alias ? snap.heroWorkspace : null
  const label = chosen !== null ? chosen.title : tt('projects.hero.workspacePlaceholder')
  useHeroChipLabel(anchorRef, label)

  useEffect(() => {
    if (!open && query !== '') setQuery('')
  }, [open, query])

  const rows = useMemo(
    () => projects.map(project => ({ id: project.id, title: project.title, path: project.path })),
    [projects],
  )
  const listed = useMemo(() => {
    const suffixes = distinguishingPathSuffixes(rows)
    return rows.map(row => ({ ...row, suffix: suffixes.get(row.id) }))
  }, [rows])
  const showSearch = listed.length > 1
  const trimmed = query.trim().toLowerCase()
  const matching = trimmed === ''
    ? listed
    : listed.filter(row => row.title.toLowerCase().includes(trimmed) || row.path.toLowerCase().includes(trimmed))
  const items: MenuEntry[] = matching.map(row => ({
    id: row.id,
    label: row.suffix === undefined
      ? row.title
      : (
        <span className={css.heroWorkspaceProject} title={row.path}>
          <span className={css.heroWorkspaceTitle}>{row.title}</span>
          {' '}
          <span className={css.heroWorkspaceSuffix}>{row.suffix}</span>
        </span>
      ),
    icon: <IconFolderCloseRegular size={16} />,
  }))
  if (items.length === 0) {
    items.push({
      type: 'label',
      id: 'empty',
      text: syncing ? tt('projects.status.syncing') : tt('projects.empty.noProjects'),
    })
  }
  const footer: MenuEntry[] = device === undefined
    ? []
    : [{ id: ADD_PROJECT, label: tt('projects.action.addProject'), icon: <IconPlusOutlineRegular size={16} /> }]

  const handleSelect = (id: string): void => {
    if (id === ADD_PROJECT) {
      onClose()
      if (device !== undefined) controller.openAddProjectDialog(device.alias)
      return
    }
    const project = projects.find(candidate => candidate.id === id)
    if (project === undefined || device === undefined) return
    onClose()
    controller.selectHeroWorkspace({
      alias: device.alias,
      projectPath: project.path,
      projectTitle: project.title,
    })
  }

  if (alias === 'local') return null

  return (
    <Menu
      open={open}
      anchor={null}
      anchorRef={anchorRef ?? absentAnchor}
      items={items}
      {...(footer.length > 0 ? { footer } : {})}
      {...(showSearch
        ? {
            search: {
              label: tt('projects.hero.search'),
              value: query,
              onChange: setQuery,
              emptyMessage: tt('projects.hero.noResults'),
              skipAutoFocusOnTouch: true,
            },
          }
        : {})}
      maxVisibleRows={VISIBLE_PROJECT_ROWS}
      selectedId={chosen !== null ? projects.find(project => project.path === chosen.path)?.id : undefined}
      onSelect={handleSelect}
      onClose={onClose}
      side="bottom"
      portal
    />
  )
}
