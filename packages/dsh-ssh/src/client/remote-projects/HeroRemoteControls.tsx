/**
 * Remote-aware controls for the New Session hero. Mounted only while the hero
 * device is remote and the hero conversation is active, shadowing the official
 * local model/permission/preset seats and rendering the remote project's branch.
 */

import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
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
} from './composer-shared.tsx'
import { ModelMenuList, PermissionMenuItems, usePopoverMenu } from './popover-shared.tsx'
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
  if (snap.heroHarness !== null) return <HeroRemoteHarnessModelControl controller={controller} />
  return <HeroRemoteDshModelControl controller={controller} device={device} />
}

function HeroRemoteDshModelControl({ controller, device }: { controller: RemoteProjectsController; device: ReturnType<typeof useHeroRemoteDevice>['device'] }): ReactNode {
  const { snap } = useHeroRemoteDevice(controller)
  const rootRef = useRef<HTMLSpanElement | null>(null)
  const { popover, toggle, select } = usePopoverMenu<'none' | 'open'>('none', rootRef)
  const open = popover !== 'none'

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
        onClick={() => { toggle('open') }}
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
            onClick={() => { select(() => { controller.selectHeroModel(null) }) }}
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
          <ModelMenuList
            groups={modelGroups}
            isSelected={option => selection !== null && selection.model === option.id && selection.provider === option.provider}
            onSelect={(option) => {
              const nextEffort = option.reasoningEfforts !== undefined && option.reasoningEfforts.length > 0
                ? (selection?.reasoningEffort !== undefined && option.reasoningEfforts.includes(selection.reasoningEffort)
                    ? selection.reasoningEffort
                    : option.reasoningEfforts[option.reasoningEfforts.length - 1])
                : selection?.reasoningEffort
              select(() => {
                controller.selectHeroModel({
                  provider: option.provider,
                  model: option.id,
                  ...(nextEffort !== undefined ? { reasoningEffort: nextEffort } : {}),
                })
              })
            }}
          />
        </div>
      )}
    </span>
  )
}

function HeroRemoteHarnessModelControl({ controller }: HeroRemoteControlProps): ReactNode {
  const { snap } = useHeroRemoteDevice(controller)
  const rootRef = useRef<HTMLSpanElement | null>(null)
  const { popover, toggle, select } = usePopoverMenu<'none' | 'open'>('none', rootRef)
  const open = popover !== 'none'
  const harnessKey = snap.heroHarness?.key ?? ''
  const workspacePath = snap.heroWorkspace?.path ?? ''
  const workspaceAlias = snap.heroWorkspace?.alias ?? ''
  const hasHarness = snap.heroHarness !== null
  useEffect(() => {
    if (hasHarness) void controller.refreshHeroHarnessOptions()
  }, [controller, hasHarness, harnessKey, workspacePath, workspaceAlias])

  const options = snap.heroHarnessOptions
  const effectiveModel = snap.heroHarnessModel ?? options?.currentModel ?? ''
  const matched = options?.models.find(item => item.value === effectiveModel)
  const pinnedMatched = snap.heroHarnessModel !== null
    ? options?.models.find(item => item.value === snap.heroHarnessModel)
    : undefined
  const modelLabel = snap.heroHarnessModel !== null
    ? (pinnedMatched?.label ?? snap.heroHarnessModel)
    : (options?.currentModel !== undefined && options.currentModel !== '' ? (matched?.label ?? options.currentModel) : tt('projects.hero.harnessDefaultModel'))
  const effortOptions = options === null
    ? []
    : (matched !== undefined
        ? (matched.efforts !== undefined ? [...matched.efforts] : (options.efforts.length > 0 ? [...options.efforts] : []))
        : (effectiveModel === '' && options.efforts.length > 0 ? [...options.efforts] : []))
  const activeEffort = snap.heroHarnessEffort ?? options?.currentEffort
  const effortLabel = effortOptions.length > 0 ? formatEffortLabel(activeEffort) : ''
  const activeMode = snap.heroHarnessSessionMode ?? options?.currentMode ?? ''

  if (snap.heroDevice === 'local' || snap.heroHarness === null) return null

  return (
    <span className={css.composerChipAnchor} ref={rootRef} data-dsh-plugin="ssh">
      <button
        type="button"
        className={css.composerModelTrigger}
        aria-label={tt('projects.composer.modelAria')}
        aria-haspopup="menu"
        aria-expanded={open}
        data-ssh-hero-model=""
        data-ssh-hero-harness-model=""
        onClick={() => {
          if (!open) void controller.refreshHeroHarnessOptions()
          toggle('open')
        }}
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
          data-ssh-hero-harness-model-menu=""
        >
          <button
            type="button"
            role="menuitemradio"
            aria-checked={snap.heroHarnessModel === null}
            className={snap.heroHarnessModel === null ? `${css.popoverRow} ${css.popoverRowActive}` : css.popoverRow}
            onClick={() => { select(() => { controller.selectHeroHarnessModel({ model: null, reasoningEffort: null }) }) }}
          >
            <span className={css.popoverRowText}>
              <span className={css.popoverRowTitle}>{tt('projects.hero.harnessDefaultModel')}</span>
              {options?.currentModel !== undefined && <span className={css.popoverRowDesc}>{options.currentModel}</span>}
            </span>
            <span className={css.popoverRowCheck} aria-hidden="true">
              {snap.heroHarnessModel === null && <IconCheckOutlineRegular size={14} />}
            </span>
          </button>
          {effortOptions.length > 0 && (
            <>
              <div className={css.menuDivider} />
              <div className={css.menuSectionTitle}>{tt('projects.composer.effortSection')}</div>
              <div className={css.effortPills}>
                {effortOptions.map(eff => {
                  const selected = (activeEffort ?? '').toLowerCase() === eff.toLowerCase()
                  return (
                    <button
                      key={eff}
                      type="button"
                      aria-pressed={selected}
                      className={selected ? `${css.effortPill} ${css.effortPillActive}` : css.effortPill}
                      onClick={() => {
                        controller.selectHeroHarnessModel({
                          ...(snap.heroHarnessModel === null && effectiveModel !== '' ? { model: effectiveModel } : {}),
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
          {options !== undefined && options !== null && options.modes.length > 0 && (
            <>
              <div className={css.menuDivider} />
              <div className={css.menuSectionTitle}>{tt('projects.hero.harnessModeSection')}</div>
              {options.modes.map(mode => {
                const selected = activeMode === mode.value
                return (
                  <button
                    key={mode.value}
                    type="button"
                    role="menuitemradio"
                    aria-checked={selected}
                    className={selected ? `${css.popoverRow} ${css.popoverRowActive}` : css.popoverRow}
                    onClick={() => { select(() => { controller.selectHeroHarnessModel({ sessionMode: mode.value }) }) }}
                  >
                    <span className={css.popoverRowText}>
                      <span className={css.popoverRowTitle}>{mode.label}</span>
                    </span>
                    <span className={css.popoverRowCheck} aria-hidden="true">
                      {selected && <IconCheckOutlineRegular size={14} />}
                    </span>
                  </button>
                )
              })}
            </>
          )}
          <div className={css.menuDivider} />
          <div className={css.menuSectionTitle}>{snap.heroHarness.label}</div>
          {snap.heroHarnessOptionsLoading && options === null ? (
            <div className={css.menuEmpty} data-ssh-hero-harness-options-loading="">{tt('projects.hero.harnessOptionsLoading')}</div>
          ) : snap.heroHarnessOptionsError !== null ? (
            <div className={css.menuEmpty} data-ssh-hero-harness-options-error="">
              <div>{snap.heroHarnessOptionsError}</div>
              <button
                type="button"
                className={css.btn}
                onClick={() => { void controller.refreshHeroHarnessOptions(true) }}
              >
                {tt('projects.hero.harnessOptionsRetry')}
              </button>
            </div>
          ) : options !== null && options.models.length > 0 ? (
            <div className={css.modelScroll}>
              {options.models.map(model => {
                const selected = snap.heroHarnessModel === model.value
                return (
                  <button
                    key={model.value}
                    type="button"
                    role="menuitemradio"
                    aria-checked={selected}
                    className={selected ? `${css.popoverRow} ${css.popoverRowActive}` : css.popoverRow}
                    onClick={() => {
                      const nextEfforts = model.efforts
                      const nextEffort = nextEfforts !== undefined
                        ? (nextEfforts.length === 0
                            ? null
                            : (snap.heroHarnessEffort !== null && nextEfforts.includes(snap.heroHarnessEffort)
                                ? snap.heroHarnessEffort
                                : (nextEfforts[nextEfforts.length - 1] ?? null)))
                        : snap.heroHarnessEffort
                      select(() => {
                        controller.selectHeroHarnessModel({ model: model.value, reasoningEffort: nextEffort })
                      })
                    }}
                  >
                    <span className={css.popoverRowText}>
                      <span className={css.popoverRowTitle}>{model.label}</span>
                    </span>
                    <span className={css.popoverRowCheck} aria-hidden="true">
                      {selected && <IconCheckOutlineRegular size={14} />}
                    </span>
                  </button>
                )
              })}
            </div>
          ) : (
            <div className={css.menuEmpty}>{options?.warnings?.[0] ?? tt('projects.hero.harnessNoModels')}</div>
          )}
        </div>
      )}
    </span>
  )
}

export function HeroRemotePermissionControl({ controller }: HeroRemoteControlProps): ReactNode {
  const { snap } = useHeroRemoteDevice(controller)
  if (snap.heroHarness !== null) return <HeroRemoteHarnessPermissionControl controller={controller} />
  return <HeroRemoteDshPermissionControl controller={controller} />
}

function HeroRemoteDshPermissionControl({ controller }: HeroRemoteControlProps): ReactNode {
  const { snap } = useHeroRemoteDevice(controller)
  const rootRef = useRef<HTMLSpanElement | null>(null)
  const { popover, toggle, select } = usePopoverMenu<'none' | 'open'>('none', rootRef)
  const open = popover !== 'none'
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
        onClick={() => { toggle('open') }}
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
          <PermissionMenuItems
            selected={snap.heroPermissionMode}
            onSelect={(preset) => { select(() => { controller.selectHeroPermissionMode(preset) }) }}
          />
        </div>
      )}
    </span>
  )
}

function HeroRemoteHarnessPermissionControl({ controller }: HeroRemoteControlProps): ReactNode {
  const { snap } = useHeroRemoteDevice(controller)
  const rootRef = useRef<HTMLSpanElement | null>(null)
  const { popover, toggle, select } = usePopoverMenu<'none' | 'open'>('none', rootRef)
  const open = popover !== 'none'
  const manual = snap.heroHarnessPermissions === 'manual'
  const activeIcon = manual ? PERMISSION_PRESETS[0]! : PERMISSION_PRESETS[1]!

  if (snap.heroDevice === 'local' || snap.heroHarness === null) return null

  const choices = [
    { value: 'auto' as const, labelKey: 'projects.hero.harnessAuto' as LocaleKey, descKey: 'projects.hero.harnessAutoDesc' as LocaleKey, preset: PERMISSION_PRESETS[1]! },
    { value: 'manual' as const, labelKey: 'projects.hero.harnessManual' as LocaleKey, descKey: 'projects.hero.harnessManualDesc' as LocaleKey, preset: PERMISSION_PRESETS[0]! },
  ]

  return (
    <span className={css.composerChipAnchor} ref={rootRef} data-dsh-plugin="ssh">
      {snap.heroHarnessError !== null && (
        <div
          role="alert"
          className={`${css.composerPopover} ${css.composerPopoverLeft} ${css.heroHarnessErrorCard}`}
          data-ssh-hero-harness-error=""
        >
          <span className={css.heroHarnessErrorText}>{snap.heroHarnessError}</span>
          <button
            type="button"
            className={css.heroHarnessErrorClose}
            aria-label={tt('projects.composer.dismissError')}
            onClick={() => { controller.clearHeroHarnessError() }}
          >
            ×
          </button>
        </div>
      )}
      <button
        type="button"
        className={css.composerPermTrigger}
        aria-label={tt('projects.session.permissionMode')}
        aria-haspopup="menu"
        aria-expanded={open}
        data-ssh-hero-permission=""
        data-ssh-hero-harness-permission=""
        onClick={() => { toggle('open') }}
      >
        <span className={css.composerPermIcon} aria-hidden="true">{activeIcon.triggerIcon()}</span>
        <span className={css.composerChipLabel}>{manual ? tt('projects.hero.harnessManual') : tt('projects.hero.harnessAuto')}</span>
        <IconChevronDownOutlineRegular
          size={12}
          className={open ? `${css.composerChevron} ${css.composerChevronOpen}` : css.composerChevron}
        />
      </button>
      {open && (
        <div
          role="menu"
          className={`${css.composerPopover} ${css.composerPopoverLeft}`}
          data-ssh-hero-permission-menu=""
          data-ssh-hero-harness-permission-menu=""
        >
          {choices.map(choice => {
            const selected = snap.heroHarnessPermissions === choice.value
            return (
              <button
                key={choice.value}
                type="button"
                role="menuitemradio"
                aria-checked={selected}
                className={selected ? `${css.popoverRow} ${css.popoverRowActive}` : css.popoverRow}
                onClick={() => { select(() => { controller.selectHeroHarnessPermissions(choice.value) }) }}
              >
                <span className={css.popoverRowIcon} aria-hidden="true">{choice.preset.menuIcon()}</span>
                <span className={css.popoverRowText}>
                  <span className={css.popoverRowTitle}>{tt(choice.labelKey)}</span>
                  <span className={css.popoverRowDesc}>{tt(choice.descKey)}</span>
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
  const heroDevice = snap.heroDevice
  useEffect(() => {
    if (heroDevice !== 'local') void controller.refreshHeroHarnessCatalog()
  }, [controller, heroDevice])
  const presets = device?.agentPresets ?? []
  const harnessCatalog = snap.heroHarnessCatalog
  const hasHarnesses = harnessCatalog.available && (harnessCatalog.adapters.length > 0 || harnessCatalog.profiles.length > 0)
  if (heroDevice === 'local' || (presets.length === 0 && !hasHarnesses)) return null
  const selectedId = snap.heroHarness !== null
    ? null
    : (snap.heroAgentPreset ?? presets.find(preset => preset.isDefault === true)?.id ?? null)
  const current = selectedId === null ? undefined : presets.find(preset => preset.id === selectedId)
  const triggerLabel = snap.heroHarness !== null
    ? snap.heroHarness.label
    : (current === undefined ? tt('projects.hero.presetDefault') : presetLabel(current))
  const items: MenuEntry[] = presets.map(preset => ({
    id: 'dsh:' + preset.id,
    label: (
      <span className={css.heroPresetItem}>
        <span className={css.heroPresetItemName}>{presetLabel(preset)}</span>
        {preset.description !== undefined && <span className={css.heroPresetItemDesc}>{preset.description}</span>}
      </span>
    ),
  }))
  if (hasHarnesses) {
    items.push({ type: 'separator', id: 'ssh-harness-separator' })
    items.push({ type: 'label', id: 'ssh-harness-label', text: tt('projects.hero.harnessSection') })
    for (const adapter of harnessCatalog.adapters) {
      items.push({
        id: 'adapter:' + adapter.id,
        label: (
          <span className={css.heroPresetItem} data-ssh-hero-harness-item={'adapter:' + adapter.id}>
            <span className={css.heroPresetItemName}>{adapter.label}</span>
          </span>
        ),
      })
    }
    for (const profile of harnessCatalog.profiles) {
      const detail = profile.model !== undefined ? `${profile.adapterLabel} · ${profile.model}` : profile.adapterLabel
      items.push({
        id: 'profile:' + profile.id,
        label: (
          <span className={css.heroPresetItem} data-ssh-hero-harness-item={'profile:' + profile.id}>
            <span className={css.heroPresetItemName}>{profile.name}</span>
            <span className={css.heroPresetItemDesc}>{detail}</span>
          </span>
        ),
      })
    }
  }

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
            title={snap.heroHarness !== null ? snap.heroHarness.label : current?.description}
            data-ssh-hero-preset=""
            aria-busy={snap.heroHarnessLaunching || undefined}
            data-ssh-hero-harness-launching={snap.heroHarnessLaunching ? '' : undefined}
            onClick={() => { setOpen(value => !value) }}
          >
            <IconAgentPresetOutlineRegular size={14} />
            <span className={css.triggerLabel}>{triggerLabel}</span>
            <IconChevronDownOutlineRegular size={12} />
          </button>
        )}
        items={items}
        selectedId={snap.heroHarness !== null ? snap.heroHarness.key : (selectedId === null ? undefined : 'dsh:' + selectedId)}
        onSelect={(id) => {
          setOpen(false)
          if (id.startsWith('dsh:')) {
            controller.selectHeroAgentPreset(id.slice(4))
            return
          }
          if (id.startsWith('adapter:')) {
            const adapterId = id.slice('adapter:'.length)
            const adapter = harnessCatalog.adapters.find(item => item.id === adapterId)
            if (adapter !== undefined) {
              controller.selectHeroHarness({ key: id, source: { kind: 'adapter', adapter: adapter.id }, label: adapter.label, adapter: adapter.id })
            }
            return
          }
          if (id.startsWith('profile:')) {
            const profileId = id.slice('profile:'.length)
            const profile = harnessCatalog.profiles.find(item => item.id === profileId)
            if (profile !== undefined) {
              controller.selectHeroHarness({
                key: id,
                source: { kind: 'profile', profileId: profile.id },
                label: profile.name,
                adapter: profile.adapter,
              }, {
                ...(profile.model !== undefined ? { model: profile.model } : {}),
                ...(profile.reasoningEffort !== undefined ? { reasoningEffort: profile.reasoningEffort } : {}),
                ...(profile.permissions !== undefined ? { permissions: profile.permissions } : {}),
              })
            }
          }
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
