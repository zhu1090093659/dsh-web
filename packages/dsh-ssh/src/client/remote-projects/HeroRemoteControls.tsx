/**
 * Remote-aware controls for the New Session hero. Mounted only while the hero
 * device is remote and the hero conversation is active, shadowing the official
 * local model/permission/preset seats and rendering the remote project's branch.
 */

import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode, type RefObject } from 'react'
import {
  IconAgentPresetOutlineRegular,
  IconBranchOutlineRegular,
  IconCheckOutlineRegular,
  IconChevronDownOutlineRegular,
  Menu,
  type MenuEntry,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { RemoteModelOption, RemoteModelSelection } from '../../protocol.ts'
import { tt } from '../panel/helpers.ts'
import type { RemoteProjectsController } from './controller.ts'
import {
  DEFAULT_EFFORTS,
  formatEffortLabel,
  PERMISSION_PRESETS,
  type RemotePermissionPreset,
} from './composer-shared.tsx'
import css from './remote-projects.module.css'

type LocaleKey = Parameters<typeof tt>[0]

const BUILT_IN_PRESET_NAME_KEYS: Readonly<Record<string, LocaleKey>> = {
  standard: 'projects.preset.standard',
  chat: 'projects.preset.chat',
  ptc: 'projects.preset.ptc',
  minimal: 'projects.preset.minimal',
  cordis: 'projects.preset.cordis',
}

function presetLabel(preset: { id: string; name?: string }): string {
  if (preset.name !== undefined && preset.name !== '') return preset.name
  const key = BUILT_IN_PRESET_NAME_KEYS[preset.id]
  return key === undefined ? preset.id : tt(key)
}

export interface HeroRemoteControlProps {
  controller: RemoteProjectsController
}

function useDismissPopover(open: boolean, onClose: () => void, rootRef: RefObject<HTMLElement | null>): void {
  useEffect(() => {
    if (!open) return
    const onPointerDown = (event: MouseEvent): void => {
      const target = event.target as Node | null
      if (target !== null && rootRef.current?.contains(target) === true) return
      onClose()
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.stopPropagation()
        onClose()
      }
    }
    document.addEventListener('mousedown', onPointerDown, true)
    document.addEventListener('keydown', onKeyDown, true)
    return () => {
      document.removeEventListener('mousedown', onPointerDown, true)
      document.removeEventListener('keydown', onKeyDown, true)
    }
  }, [open, onClose, rootRef])
}

function useHeroRemoteDevice(controller: RemoteProjectsController) {
  const snap = useSyncExternalStore(controller.subscribe, controller.getSnapshot)
  const device = snap.heroDevice === 'local'
    ? undefined
    : snap.devices.find(candidate => candidate.alias === snap.heroDevice)
  return { snap, device }
}

function groupModels(models: readonly RemoteModelOption[]): Array<[string, { label: string; items: RemoteModelOption[] }]> {
  const grouped = new Map<string, { label: string; items: RemoteModelOption[] }>()
  for (const item of models) {
    const group = grouped.get(item.provider) ?? { label: item.providerName ?? item.provider, items: [] }
    group.items.push(item)
    grouped.set(item.provider, group)
  }
  return [...grouped.entries()]
}

export function HeroRemoteModelControl({ controller }: HeroRemoteControlProps): ReactNode {
  const { snap, device } = useHeroRemoteDevice(controller)
  const [open, setOpen] = useState(false)
  const rootRef = useRef<HTMLSpanElement | null>(null)
  useDismissPopover(open, () => { setOpen(false) }, rootRef)

  const selection: RemoteModelSelection | null = snap.heroModel ?? device?.defaultModel ?? null
  const models = useMemo<RemoteModelOption[]>(() => {
    const list = [...(device?.models ?? [])]
    if (selection !== null && !list.some(item => item.provider === selection.provider && item.id === selection.model)) {
      list.unshift({ provider: selection.provider, id: selection.model, name: selection.model })
    }
    return list
  }, [device?.models, selection?.provider, selection?.model])
  const modelGroups = useMemo(() => groupModels(models), [models])
  const matched = selection === null
    ? undefined
    : models.find(item => item.id === selection.model && item.provider === selection.provider)
  const effortOptions = matched?.reasoningEfforts !== undefined && matched.reasoningEfforts.length > 0
    ? matched.reasoningEfforts
    : [...DEFAULT_EFFORTS]
  const effortLabel = formatEffortLabel(selection?.reasoningEffort)
  const modelLabel = selection === null
    ? tt('projects.composer.modelDefault')
    : (matched?.name ?? selection.model)

  if (snap.heroDevice === 'local') return null

  return (
    <span className={css.composerChipAnchor} ref={rootRef} data-dsh-plugin="ssh">
      <button
        type="button"
        className={css.composerModelTrigger}
        aria-label={tt('projects.composer.modelAria')}
        aria-haspopup="menu"
        aria-expanded={open}
        data-ssh-hero-model=""
        onClick={() => { setOpen(value => !value) }}
      >
        <span className={css.composerModelName}>{modelLabel}</span>
        {effortLabel !== '' && <span className={css.composerModelEffort}>{effortLabel}</span>}
        <IconChevronDownOutlineRegular
          size={12}
          className={open ? `${css.composerChevron} ${css.composerChevronOpen}` : css.composerChevron}
        />
      </button>
      {open && (
        <div
          role="menu"
          className={`${css.composerPopover} ${css.composerPopoverRight} ${css.composerModelPopover}`}
          data-ssh-hero-model-menu=""
        >
          <button
            type="button"
            role="menuitemradio"
            aria-checked={snap.heroModel === null}
            className={snap.heroModel === null ? `${css.popoverRow} ${css.popoverRowActive}` : css.popoverRow}
            onClick={() => { controller.selectHeroModel(null); setOpen(false) }}
          >
            <span className={css.popoverRowText}>
              <span className={css.popoverRowTitle}>{tt('projects.composer.modelDefault')}</span>
            </span>
            <span className={css.popoverRowCheck} aria-hidden="true">
              {snap.heroModel === null && <IconCheckOutlineRegular size={14} />}
            </span>
          </button>
          {selection !== null && (
            <>
              <div className={css.menuDivider} />
              <div className={css.menuSectionTitle}>{tt('projects.composer.effortSection')}</div>
              <div className={css.effortPills}>
                {effortOptions.map(eff => {
                  const selected = (selection.reasoningEffort ?? '').toLowerCase() === eff.toLowerCase()
                  return (
                    <button
                      key={eff}
                      type="button"
                      className={selected ? `${css.effortPill} ${css.effortPillActive}` : css.effortPill}
                      onClick={() => {
                        controller.selectHeroModel({
                          provider: selection.provider,
                          model: selection.model,
                          reasoningEffort: eff,
                        })
                      }}
                    >
                      {formatEffortLabel(eff)}
                    </button>
                  )
                })}
              </div>
            </>
          )}
          <div className={css.menuDivider} />
          <div className={css.menuSectionTitle}>{tt('projects.composer.modelSection')}</div>
          {modelGroups.length === 0 ? (
            <div className={css.menuEmpty}>{tt('projects.composer.noModels')}</div>
          ) : (
            <div className={css.modelScroll}>
              {modelGroups.map(([providerId, group]) => (
                <div key={providerId}>
                  <div className={css.modelGroupTitle}>{group.label}</div>
                  {group.items.map(option => {
                    const selected = selection !== null && selection.model === option.id && selection.provider === option.provider
                    return (
                      <button
                        key={`${option.provider}:${option.id}`}
                        type="button"
                        role="menuitemradio"
                        aria-checked={selected}
                        className={selected ? `${css.popoverRow} ${css.popoverRowActive}` : css.popoverRow}
                        onClick={() => {
                          const nextEffort = option.reasoningEfforts !== undefined && option.reasoningEfforts.length > 0
                            ? (selection?.reasoningEffort !== undefined && option.reasoningEfforts.includes(selection.reasoningEffort)
                                ? selection.reasoningEffort
                                : option.reasoningEfforts[option.reasoningEfforts.length - 1])
                            : selection?.reasoningEffort
                          controller.selectHeroModel({
                            provider: option.provider,
                            model: option.id,
                            ...(nextEffort !== undefined ? { reasoningEffort: nextEffort } : {}),
                          })
                          setOpen(false)
                        }}
                      >
                        <span className={css.popoverRowText}>
                          <span className={css.popoverRowTitle}>{option.name}</span>
                        </span>
                        <span className={css.popoverRowCheck} aria-hidden="true">
                          {selected && <IconCheckOutlineRegular size={14} />}
                        </span>
                      </button>
                    )
                  })}
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </span>
  )
}

export function HeroRemotePermissionControl({ controller }: HeroRemoteControlProps): ReactNode {
  const { snap } = useHeroRemoteDevice(controller)
  const [open, setOpen] = useState(false)
  const rootRef = useRef<HTMLSpanElement | null>(null)
  useDismissPopover(open, () => { setOpen(false) }, rootRef)
  const active = PERMISSION_PRESETS.find(preset => preset.value === snap.heroPermissionMode) ?? PERMISSION_PRESETS[0]!

  if (snap.heroDevice === 'local') return null

  return (
    <span className={css.composerChipAnchor} ref={rootRef} data-dsh-plugin="ssh">
      <button
        type="button"
        className={css.composerPermTrigger}
        aria-label={tt('projects.session.permissionMode')}
        aria-haspopup="menu"
        aria-expanded={open}
        data-ssh-hero-permission=""
        onClick={() => { setOpen(value => !value) }}
      >
        <span className={css.composerPermIcon} aria-hidden="true">{active.triggerIcon()}</span>
        <span className={css.composerChipLabel}>{tt(active.labelKey)}</span>
        <IconChevronDownOutlineRegular
          size={12}
          className={open ? `${css.composerChevron} ${css.composerChevronOpen}` : css.composerChevron}
        />
      </button>
      {open && (
        <div role="menu" className={`${css.composerPopover} ${css.composerPopoverLeft}`} data-ssh-hero-permission-menu="">
          {PERMISSION_PRESETS.map(preset => {
            const selected = snap.heroPermissionMode === preset.value
            return (
              <button
                key={preset.value}
                type="button"
                role="menuitemradio"
                aria-checked={selected}
                className={selected ? `${css.popoverRow} ${css.popoverRowActive}` : css.popoverRow}
                onClick={() => {
                  controller.selectHeroPermissionMode(preset.value as RemotePermissionPreset)
                  setOpen(false)
                }}
              >
                <span className={css.popoverRowIcon} aria-hidden="true">{preset.menuIcon()}</span>
                <span className={css.popoverRowText}>
                  <span className={css.popoverRowTitle}>{tt(preset.labelKey)}</span>
                  <span className={css.popoverRowDesc}>{tt(preset.descKey)}</span>
                </span>
                <span className={css.popoverRowCheck} aria-hidden="true">
                  {selected && <IconCheckOutlineRegular size={14} />}
                </span>
              </button>
            )
          })}
        </div>
      )}
    </span>
  )
}

export function HeroRemoteAgentPresetControl({ controller }: HeroRemoteControlProps): ReactNode {
  const { snap, device } = useHeroRemoteDevice(controller)
  const [open, setOpen] = useState(false)
  const presets = device?.agentPresets ?? []
  if (snap.heroDevice === 'local' || presets.length === 0) return null
  const selectedId = snap.heroAgentPreset ?? presets.find(preset => preset.isDefault === true)?.id ?? null
  const current = selectedId === null ? undefined : presets.find(preset => preset.id === selectedId)
  const triggerLabel = current === undefined ? tt('projects.hero.presetDefault') : presetLabel(current)
  const items: MenuEntry[] = presets.map(preset => ({
    id: preset.id,
    label: (
      <span className={css.heroPresetItem}>
        <span className={css.heroPresetItemName}>{presetLabel(preset)}</span>
        {preset.description !== undefined && <span className={css.heroPresetItemDesc}>{preset.description}</span>}
      </span>
    ),
  }))

  return (
    <span className={css.heroPresetAnchor} data-dsh-plugin="ssh">
      <Menu
        open={open}
        anchor={(
          <button
            type="button"
            className={css.heroPresetTrigger}
            aria-haspopup="menu"
            aria-expanded={open}
            aria-label={tt('projects.hero.presetAria')}
            title={current?.description}
            data-ssh-hero-preset=""
            onClick={() => { setOpen(value => !value) }}
          >
            <IconAgentPresetOutlineRegular size={14} />
            <span className={css.triggerLabel}>{triggerLabel}</span>
            <IconChevronDownOutlineRegular size={12} />
          </button>
        )}
        items={items}
        selectedId={selectedId ?? undefined}
        onSelect={(id) => {
          controller.selectHeroAgentPreset(id)
          setOpen(false)
        }}
        onClose={() => { setOpen(false) }}
        side="bottom"
        align="start"
        portal
      />
    </span>
  )
}

export function HeroRemoteBranchChip({ controller }: HeroRemoteControlProps): ReactNode {
  const { snap } = useHeroRemoteDevice(controller)
  const workspace = snap.heroWorkspace
  if (snap.heroDevice === 'local' || workspace === null || workspace.alias !== snap.heroDevice) return null
  if (snap.heroBranch === null || snap.heroBranch === '') return null
  return (
    <span className={css.heroRemoteBranch} data-dsh-plugin="ssh" data-ssh-hero-branch="" title={tt('projects.hero.branch')}>
      <IconBranchOutlineRegular size={14} />
      <span className={css.heroRemoteBranchLabel}>{snap.heroBranch}</span>
    </span>
  )
}
