import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type { AgentsStateView, HarnessRuntimePatch, NativeLaunchTarget, NativeMirrorStatusView } from '../protocol.ts'
import { harnessEffortDisabled, harnessEffortsFor } from '../core/harness-presets.ts'
import type { AgentsTransport } from './host-api.ts'
import { failureOf } from './host-api.ts'
import type { MentionStateCache } from './agent-mention.ts'
import type { AgentTargetStore, MirrorBridge } from './native-mirror.ts'
import type { SessionFacesStore } from './session-faces.ts'
import { t } from './locales.ts'
import css from './model-menu.module.css'

export const AGENT_MODEL_PANE_KEY = 'dsh-agents-targets'

const mirrorLabelCache = new Map<string, string>()

const mirrorInvalidationListeners = new Set<(sessionId: string) => void>()

export function subscribeMirrorInvalidation(listener: (sessionId: string) => void): () => void {
  mirrorInvalidationListeners.add(listener)
  return () => { mirrorInvalidationListeners.delete(listener) }
}

export function invalidateMirrorStatus(localSessionId: string): void {
  for (const listener of [...mirrorInvalidationListeners]) listener(localSessionId)
}

export function mirrorLabelText(view: NativeMirrorStatusView): string {
  const model = view.model?.trim() ?? ''
  const items = view.options?.models ?? []
  const matched = items.find(item => item.value === model)
  const modelLabel = model === '' ? '' : (matched?.label ?? model)
  const effort = view.reasoningEffort?.trim() ?? ''
  const parts = [view.profileName === '' ? 'Harness' : view.profileName]
  if (modelLabel !== '' && modelLabel.toLowerCase() !== parts[0].toLowerCase()) parts.push(modelLabel)
  if (effort !== '' && !modelLabel.toLowerCase().includes(effort.toLowerCase())) parts.push(effort)
  return parts.join(' · ')
}

export function MirrorModelLabel(props: { readonly model?: { name?: string }; readonly sessionId?: string; readonly bridge: MirrorBridge; readonly transport: AgentsTransport; readonly targets?: AgentTargetStore }): ReactNode {
  const { sessionId, bridge, transport, targets } = props
  const [, setTick] = useState(0)
  useEffect(() => targets?.subscribe(() => setTick(tick => tick + 1)), [targets])
  useEffect(() => bridge.subscribe(() => setTick(tick => tick + 1)), [bridge])
  const pending = sessionId === undefined ? undefined : targets?.get(sessionId)
  const isMirror = sessionId !== undefined && bridge.isMirrorSessionId(sessionId)
  const [label, setLabel] = useState<string | undefined>(() => sessionId === undefined ? undefined : mirrorLabelCache.get(sessionId))
  const boundModelRef = useRef<string | undefined>(undefined)
  useEffect(() => {
    if (pending === undefined || sessionId === undefined || targets === undefined) { boundModelRef.current = undefined; return }
    if (boundModelRef.current === undefined) { boundModelRef.current = props.model?.name; return }
    if (props.model?.name !== undefined && props.model.name !== boundModelRef.current) targets.clear(sessionId)
  }, [pending, sessionId, targets, props.model?.name])
  useEffect(() => {
    if (!isMirror || sessionId === undefined) return
    let active = true
    const load = async (): Promise<void> => {
      try {
        const view = await transport.nativeMirrorStatus({ localSessionId: sessionId })
        const nextLabel = mirrorLabelText(view)
        mirrorLabelCache.set(sessionId, nextLabel)
        if (active) setLabel(nextLabel)
      } catch { /* Keep last known label until the next refresh. */ }
    }
    void load()
    const listener = (changed: string): void => { if (changed === sessionId) void load() }
    mirrorInvalidationListeners.add(listener)
    return () => { active = false; mirrorInvalidationListeners.delete(listener) }
  }, [isMirror, sessionId, transport])
  if (pending !== undefined && !isMirror) return <span data-dsh-plugin="agents" data-dsh-part="mirror-model-label">{pending.label}</span>
  if (isMirror) return <span data-dsh-plugin="agents" data-dsh-part="mirror-model-label" title={label}>{label ?? 'Harness'}</span>
  return <span>{props.model?.name ?? ''}</span>
}

export interface AgentMenuItem {
  readonly key: string
  readonly target: NativeLaunchTarget
  readonly label: string
  readonly caption: string
}

export interface AgentMenuSection {
  readonly key: string
  readonly title: string
  readonly items: readonly AgentMenuItem[]
}

function adapterLabel(state: AgentsStateView, adapterId: string): string {
  return state.harnessAdapters?.find(adapter => adapter.id === adapterId)?.label ?? adapterId
}

function matchesNeedle(needle: string, fields: readonly (string | undefined)[]): boolean {
  if (needle === '') return true
  return fields.some(field => field !== undefined && field.toLowerCase().includes(needle))
}

export function buildAgentMenuSections(state: AgentsStateView, query: string): AgentMenuSection[] {
  const needle = query.trim().toLowerCase()
  const profiles = state.harnesses ?? []
  const sections: AgentMenuSection[] = []

  const squadItems: AgentMenuItem[] = []
  for (const team of state.teams) {
    if (!matchesNeedle(needle, [team.name, team.description])) continue
    squadItems.push({
      key: 'squad:' + team.id,
      target: { kind: 'squad', teamId: team.id },
      label: team.name,
      caption: team.leadHarness !== undefined ? t('modelMenu.harnessLead') : t('modelMenu.memberCountShort', { count: String(team.members.length) }),
    })
  }
  if (squadItems.length > 0) sections.push({ key: 'squads', title: t('modelMenu.squads'), items: squadItems })

  for (const team of state.teams) {
    const items: AgentMenuItem[] = []
    for (const member of team.members) {
      const profile = member.harness === undefined ? undefined : profiles.find(candidate => candidate.id === member.harness)
      if (!matchesNeedle(needle, [member.name, team.name, member.preset, member.model, profile?.name, member.harness !== undefined ? adapterLabel(state, profile?.adapter ?? '') : undefined])) continue
      const caption = member.harness !== undefined
        ? (profile !== undefined ? adapterLabel(state, profile.adapter) : member.harness)
        : (member.preset !== undefined && member.preset !== '' ? member.preset : 'DSH')
      items.push({
        key: 'member:' + member.id,
        target: { kind: 'member', teamId: team.id, memberId: member.id },
        label: member.name,
        caption,
      })
    }
    if (items.length > 0) sections.push({ key: 'members:' + team.id, title: team.name, items })
  }

  const harnessItems: AgentMenuItem[] = []
  for (const profile of profiles) {
    if (!profile.enabled) continue
    const label = adapterLabel(state, profile.adapter)
    if (!matchesNeedle(needle, [profile.name, profile.id, label, profile.model])) continue
    harnessItems.push({
      key: 'harness:' + profile.id,
      target: { kind: 'harness', harnessId: profile.id },
      label: profile.name,
      caption: label,
    })
  }
  if (harnessItems.length > 0) sections.push({ key: 'harnesses', title: t('modelMenu.harnesses'), items: harnessItems })
  return sections
}

export function cwdFromSessions(sessions: unknown, sessionId: string | undefined): string | undefined {
  if (sessionId === undefined || typeof sessions !== 'object' || sessions === null) return undefined
  const list = (sessions as { list?: { getSnapshot?: unknown } }).list
  if (typeof list !== 'object' || list === null || typeof list.getSnapshot !== 'function') return undefined
  const snapshot = list.getSnapshot()
  if (typeof snapshot !== 'object' || snapshot === null) return undefined
  const byId = (snapshot as { byId?: unknown }).byId
  if (typeof byId !== 'object' || byId === null) return undefined
  const row = (byId as Record<string, unknown>)[sessionId]
  if (typeof row !== 'object' || row === null) return undefined
  const cwd = (row as { cwd?: unknown }).cwd
  return typeof cwd === 'string' && cwd !== '' ? cwd : undefined
}

export interface AgentModelMenuEntryProps {
  readonly locked?: boolean
  readonly openPane?: (pane: { key: string; title: string }) => void
  readonly transport?: AgentsTransport
  readonly cache?: MentionStateCache
}

export function AgentModelMenuEntry(props: AgentModelMenuEntryProps): ReactNode {
  const { cache, transport } = props
  const [state, setState] = useState<AgentsStateView | undefined>(() => cache?.get())
  useEffect(() => {
    if (cache === undefined || transport === undefined) return
    let active = true
    const read = (): void => { if (active) setState(cache.get()) }
    const stop = cache.subscribe?.(read)
    read()
    if (cache.get() === undefined) void cache.ensure(transport, 0).then(read)
    return () => { active = false; stop?.() }
  }, [cache, transport])
  if (state === undefined || buildAgentMenuSections(state, '').length === 0) return null
  return (
    <button
      type="button"
      role="menuitem"
      className={css.summary}
      data-model-menu-pane={AGENT_MODEL_PANE_KEY}
      data-dsh-plugin="agents"
      data-dsh-part="model-menu-entry"
      disabled={props.locked === true}
      onClick={() => props.openPane?.({ key: AGENT_MODEL_PANE_KEY, title: t('modelMenu.title') })}
    >
      <span className={css.summaryLabel}>{t('modelMenu.title')}</span>
      <span className={css.summaryValue} />
      <svg className={css.summaryChevron} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden="true">
        <path d="M6 3.5 10.5 8 6 12.5" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    </button>
  )
}

export interface AgentModelMenuPaneProps {
  readonly locked?: boolean
  readonly dismiss?: () => void
  readonly reportFailure?: (message: string) => void
  readonly sessionId?: string
  readonly transport: AgentsTransport
  readonly faces: SessionFacesStore
  readonly cache: MentionStateCache
  readonly bridge: MirrorBridge
  readonly getCwd?: (sessionId: string | undefined) => string | undefined
  readonly ensureSessionListed?: (sessionId: string) => Promise<void>
  readonly targets?: AgentTargetStore
}

export function AgentModelMenuPane(props: AgentModelMenuPaneProps): ReactNode {
  const { transport, cache } = props
  const [state, setState] = useState<AgentsStateView | undefined>(undefined)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | undefined>(undefined)
  const [reloadTick, setReloadTick] = useState(0)
  const [query, setQuery] = useState('')
  const [pendingKey, setPendingKey] = useState<string | undefined>(undefined)
  const [actionError, setActionError] = useState<string | undefined>(undefined)
  const [bridgeTick, setBridgeTick] = useState(0)
  const [mirrorStatus, setMirrorStatus] = useState<NativeMirrorStatusView | undefined>(undefined)
  const [configBusy, setConfigBusy] = useState(false)
  const [configLoading, setConfigLoading] = useState(false)
  const [configError, setConfigError] = useState<string | undefined>(undefined)
  useEffect(() => props.bridge.subscribe(() => setBridgeTick(tick => tick + 1)), [props.bridge])
  const isMirror = useMemo(
    () => props.sessionId !== undefined && props.bridge.isMirrorSessionId(props.sessionId),
    [props.sessionId, props.bridge, bridgeTick],
  )

  const loadMirrorStatus = async (refresh: boolean): Promise<void> => {
    const sessionId = props.sessionId
    if (sessionId === undefined) return
    setConfigLoading(true)
    try {
      const view = await transport.nativeMirrorStatus({ localSessionId: sessionId, ...(refresh ? { refresh: true } : {}) })
      setMirrorStatus(view)
      invalidateMirrorStatus(sessionId)
    } catch (error) {
      setConfigError(failureOf(error).message)
    } finally {
      setConfigLoading(false)
    }
  }

  useEffect(() => {
    setConfigError(undefined)
    if (isMirror && props.sessionId !== undefined) void loadMirrorStatus(true)
    else setMirrorStatus(undefined)
  }, [isMirror, props.sessionId])

  const applyRuntimePatch = async (patch: HarnessRuntimePatch): Promise<void> => {
    const sessionId = props.sessionId
    if (sessionId === undefined || configBusy || props.locked === true) return
    setConfigBusy(true)
    setConfigError(undefined)
    try {
      const result = await transport.nativeMirrorConfigure({ localSessionId: sessionId, ...patch })
      setMirrorStatus(result.status)
      invalidateMirrorStatus(sessionId)
    } catch (error) {
      setConfigError(failureOf(error).message)
    } finally {
      setConfigBusy(false)
    }
  }

  useEffect(() => {
    const controller = new AbortController()
    let active = true
    setLoading(true)
    void cache.ensure(transport, 0, controller.signal).then((view) => {
      if (!active) return
      setState(view)
      setLoadError(view === undefined ? t('error.unreachable') : undefined)
      setLoading(false)
    })
    return () => {
      active = false
      controller.abort()
    }
  }, [transport, cache, reloadTick])

  const sections = useMemo(() => state === undefined ? [] : buildAgentMenuSections(state, query), [state, query])
  const flatItems = useMemo(() => sections.flatMap(section => section.items), [sections])

  const launchItem = async (item: AgentMenuItem): Promise<void> => {
    if (props.locked === true || pendingKey !== undefined) return
    if (isMirror && props.sessionId !== undefined) {
      const currentId = props.sessionId
      setPendingKey(item.key)
      setActionError(undefined)
      try {
        const result = await transport.nativeMirrorSwitch({ localSessionId: currentId, target: item.target })
        props.targets?.clear(currentId)
        if (result.mirror) {
          invalidateMirrorStatus(result.sessionId)
          props.dismiss?.()
          return
        }
        await props.bridge.refresh([result.sessionId])
        const opener = props.faces.getSnapshot().openSession
        if (opener === undefined) throw new Error(t('modelMenu.openUnavailable'))
        await props.ensureSessionListed?.(result.sessionId)
        try {
          opener(result.sessionId)
        } catch {
          await props.ensureSessionListed?.(result.sessionId)
          opener(result.sessionId)
        }
        props.dismiss?.()
      } catch (error) {
        const message = error instanceof Error && error.message !== '' ? error.message : failureOf(error).message
        setActionError(message)
        props.reportFailure?.(message)
      } finally {
        setPendingKey(undefined)
      }
      return
    }
    if (props.sessionId !== undefined && props.targets !== undefined) {
      props.targets.set(props.sessionId, { target: item.target, label: item.label })
      props.dismiss?.()
      return
    }
    setPendingKey(item.key)
    setActionError(undefined)
    try {
      const cwd = props.getCwd?.(props.sessionId)
      const result = await transport.nativeLaunch({ target: item.target, ...(cwd === undefined ? {} : { cwd }) })
      if (result.mirror) props.bridge.add(result.sessionId)
      const opener = props.faces.getSnapshot().openSession
      if (opener === undefined) throw new Error(t('modelMenu.openUnavailable'))
      await props.ensureSessionListed?.(result.sessionId)
      try {
        opener(result.sessionId)
      } catch {
        await props.ensureSessionListed?.(result.sessionId)
        opener(result.sessionId)
      }
      props.dismiss?.()
    } catch (error) {
      const message = error instanceof Error && error.message !== '' ? error.message : failureOf(error).message
      setActionError(message)
      props.reportFailure?.(message)
    } finally {
      setPendingKey(undefined)
    }
  }

  const busy = pendingKey !== undefined
  return (
    <div className={css.pane} data-dsh-plugin="agents" data-dsh-part="model-menu-pane">
      <div className={css.searchRow}>
        <input
          type="text"
          role="searchbox"
          className={css.search}
          placeholder={t('modelMenu.search')}
          aria-label={t('modelMenu.search')}
          value={query}
          autoFocus
          disabled={busy}
          onChange={event => setQuery(event.currentTarget.value)}
          onKeyDown={(event) => {
            if (event.key !== 'Enter' || event.nativeEvent.isComposing) return
            event.preventDefault()
            const first = flatItems[0]
            if (first !== undefined) void launchItem(first)
          }}
        />
      </div>
      {isMirror && props.sessionId !== undefined ? (
        <section className={css.runtimeBox} data-dsh-plugin="agents" data-dsh-part="mirror-runtime-settings" aria-label={t('modelMenu.runtimeTitle')}>
          <div className={css.runtimeHeader}>
            <span className={css.groupLabel}>{t('modelMenu.runtimeTitle')}</span>
            <button type="button" className={css.runtimeRefresh} disabled={configBusy || configLoading || props.locked === true} onClick={() => { void loadMirrorStatus(true) }}>
              {t('harness.form.refreshModels')}
            </button>
          </div>
          {(() => {
            const currentModel = mirrorStatus?.model ?? ''
            const modelItems = mirrorStatus?.options?.models ?? []
            const modelListed = currentModel !== '' && modelItems.some(item => item.value === currentModel)
            const effortLevels = harnessEffortsFor(mirrorStatus?.options, currentModel)
            const noEffort = harnessEffortDisabled(mirrorStatus?.options, currentModel)
            const currentEffort = mirrorStatus?.reasoningEffort ?? ''
            const effortListed = effortLevels.includes(currentEffort)
            const modes = mirrorStatus?.options?.modes ?? []
            const currentMode = mirrorStatus?.sessionMode ?? ''
            const modeListed = modes.some(item => item.value === currentMode)
            return (
              <>
                <label className={css.runtimeRow}>
                  <span className={css.runtimeLabel}>{t('harness.card.model')}</span>
                  <select
                    className={css.runtimeSelect}
                    data-dsh-part="mirror-runtime-model"
                    value={currentModel}
                    disabled={configBusy || configLoading || props.locked === true}
                    onChange={event => { if (event.target.value !== '') void applyRuntimePatch({ model: event.target.value }) }}
                  >
                    {currentModel === '' ? <option value="" disabled>{t('harness.form.modelDefault')}</option> : null}
                    {modelItems.map(item => <option key={item.value} value={item.value}>{item.label === item.value ? item.value : item.label + ' · ' + item.value}</option>)}
                    {currentModel !== '' && !modelListed ? <option value={currentModel}>{currentModel}</option> : null}
                  </select>
                </label>
                <label className={css.runtimeRow}>
                  <span className={css.runtimeLabel}>{t('harness.card.reasoningEffort')}</span>
                  <select
                    className={css.runtimeSelect}
                    data-dsh-part="mirror-runtime-effort"
                    value={currentEffort}
                    disabled={configBusy || configLoading || noEffort || props.locked === true}
                    onChange={event => { if (event.target.value !== '') void applyRuntimePatch({ reasoningEffort: event.target.value }) }}
                  >
                    {currentEffort === '' || effortLevels.length === 0 ? <option value="" disabled>{noEffort ? t('form.effortNoLevels') : t('form.effortInherit')}</option> : null}
                    {effortLevels.map(level => <option key={level} value={level}>{level}</option>)}
                    {currentEffort !== '' && !effortListed ? <option value={currentEffort}>{currentEffort}</option> : null}
                  </select>
                </label>
                {modes.length === 0 ? null : (
                  <label className={css.runtimeRow}>
                    <span className={css.runtimeLabel}>{t('harness.card.sessionMode')}</span>
                    <select
                      className={css.runtimeSelect}
                      data-dsh-part="mirror-runtime-mode"
                      value={currentMode}
                      disabled={configBusy || configLoading || props.locked === true}
                      onChange={event => { if (event.target.value !== '') void applyRuntimePatch({ sessionMode: event.target.value }) }}
                    >
                    {currentMode === '' ? <option value="" disabled>{t('harness.form.sessionModeEmpty')}</option> : null}
                    {modes.map(item => <option key={item.value} value={item.value}>{item.label === item.value ? item.value : item.label + ' · ' + item.value}</option>)}
                    {currentMode !== '' && !modeListed ? <option value={currentMode}>{currentMode}</option> : null}
                    </select>
                  </label>
                )}
              </>
            )
          })()}
          {configLoading || configBusy ? <div className={css.status} role="status">{configLoading ? t('agents.loading') : t('modelMenu.configuring')}</div> : null}
          {configError !== undefined ? <div className={css.error} role="alert">{configError}</div> : null}
        </section>
      ) : null}
      {loading && state === undefined ? <div className={css.status} role="status">{t('modelMenu.loading')}</div> : null}
      {loadError !== undefined && state === undefined ? (
        <div className={css.error} role="alert">
          {loadError}
          <button type="button" className={css.retry} onClick={() => { setReloadTick(tick => tick + 1) }}>{t('agents.retry')}</button>
        </div>
      ) : null}
      {state !== undefined ? (
        <div className={css.groups} role="menu" aria-label={t('modelMenu.title')}>
          {sections.map(section => (
            <section key={section.key} className={css.group} role="group" aria-label={section.title}>
              <div className={css.groupLabel}>{section.title}</div>
              {section.items.map(item => (
                <button
                  key={item.key}
                  type="button"
                  role="menuitemradio"
                  aria-checked="false"
                  tabIndex={-1}
                  className={css.option}
                  data-dsh-plugin="agents"
                  data-dsh-part="model-menu-item"
                  data-target-key={item.key}
                  title={item.caption === '' ? item.label : item.label + ' · ' + item.caption}
                  disabled={props.locked === true || busy}
                  onClick={() => { void launchItem(item) }}
                >
                  <span className={css.optionLabel}>{item.label}</span>
                  {item.caption === '' ? null : <span className={css.optionCaption}>{item.caption}</span>}
                </button>
              ))}
            </section>
          ))}
          {flatItems.length === 0 ? <div className={css.empty} role="status">{t('modelMenu.empty')}</div> : null}
        </div>
      ) : null}
      {actionError !== undefined ? <div className={css.error} role="alert">{actionError}</div> : null}
    </div>
  )
}

interface ModelMenuSlotsFace {
  inject(name: string, register: () => () => void): () => void
  register(options: Record<string, unknown>, component: unknown): () => void
}

export interface AgentModelMenuDeps {
  readonly transport: AgentsTransport
  readonly faces: SessionFacesStore
  readonly cache: MentionStateCache
  readonly bridge: MirrorBridge
  readonly targets?: AgentTargetStore
}

export interface AgentMenuSessionHelpers {
  getCwd: (sessionId: string | undefined) => string | undefined
  ensureSessionListed: (sessionId: string) => Promise<void>
}

export function createAgentMenuSessionHelpers(ctx: ClientContext): AgentMenuSessionHelpers {
  const get = (ctx as unknown as { get?: (name: string) => unknown }).get
  const getCwd = (sessionId: string | undefined): string | undefined => {
    const sessions = typeof get === 'function' ? get.call(ctx, 'sessions') : undefined
    return cwdFromSessions(sessions, sessionId)
  }
  const ensureSessionListed = async (sessionId: string): Promise<void> => {
    const sessions = typeof get === 'function' ? get.call(ctx, 'sessions') as {
      list?: { getSnapshot?: () => { byId?: Record<string, unknown> } }
      refresh?: () => Promise<unknown>
    } | undefined : undefined
    const listed = (): boolean => typeof sessions?.list?.getSnapshot === 'function' && sessions.list.getSnapshot().byId?.[sessionId] !== undefined
    if (listed() || typeof sessions?.refresh !== 'function') return
    try { await sessions.refresh() } catch { /* opener retries once after a failed list refresh */ }
  }
  return { getCwd, ensureSessionListed }
}

export function registerAgentModelMenu(ctx: ClientContext, deps: AgentModelMenuDeps): () => void {
  const slots = (ctx as unknown as { slots?: ModelMenuSlotsFace }).slots
  if (typeof slots?.inject !== 'function' || typeof slots.register !== 'function') return () => {}
  const { getCwd, ensureSessionListed } = createAgentMenuSessionHelpers(ctx)
  const disposers: Array<() => void> = []
  disposers.push(slots.inject('conversation.input.model.options', () => slots.register({
    name: 'conversation.input.model.options',
    id: AGENT_MODEL_PANE_KEY,
    order: 20,
    inject: () => ({ transport: deps.transport, cache: deps.cache }),
  }, AgentModelMenuEntry as never)))
  disposers.push(slots.inject('conversation.input.model.pane', () => slots.register({
    name: 'conversation.input.model.pane',
    key: AGENT_MODEL_PANE_KEY,
    inject: () => ({
      transport: deps.transport,
      faces: deps.faces,
      cache: deps.cache,
      bridge: deps.bridge,
      getCwd,
      ensureSessionListed,
      targets: deps.targets,
    }),
  }, AgentModelMenuPane as never)))
  disposers.push(slots.inject('conversation.input.model.label', () => slots.register({
    name: 'conversation.input.model.label',
    inject: () => ({ bridge: deps.bridge, transport: deps.transport, targets: deps.targets }),
  }, MirrorModelLabel as never)))
  return () => { for (const dispose of disposers.splice(0).reverse()) dispose() }
}
