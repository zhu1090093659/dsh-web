import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type { ReactNode } from 'react'
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-slots/client'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import type { AgentsTransport } from './host-api.ts'
import { failureOf } from './host-api.ts'
import type { AgentsModelOption, AgentsStateView } from '../protocol.ts'
import { t } from './locales.ts'
import type { SessionFacesStore } from './session-faces.ts'
import type { SquadTeamSnapshot, SubagentActivityRow, SubagentContextUse, SubagentDriver } from './team-source.ts'
import { useHarnessLive } from './harness-live.ts'
import type { HarnessLiveActions } from './harness-live.ts'
import { harnessPermissionOptionLabel } from './HarnessLiveTranscript.tsx'
import { PetPortrait, assignPetPortraits, petPoseForState, usePetCatalog } from './pet-portraits.tsx'
import type { PetPortraitDefinition, PetPose } from './pet-portraits.tsx'
import { subagentAddressFor, subagentCurrentAction, useSubagentSession } from './subagent-history.ts'
import type { SubagentSessionRetainer, SubagentTimelineItem } from './subagent-history.ts'
import type { TeamMemberState } from './team-live-model.ts'
import { buildTeamLiveModel, dshMemberHistory, formatCompactTokens, harnessTranscriptOf, memberStatusLabel, newestSquadRunForSession, subagentContextPercent, subagentModelLabel, subagentModelRoute } from './team-live-model.ts'
import type { MemberHistoryEvent, TeamLiveMember, TeamLiveModel } from './team-live-model.ts'
import css from './team-live.module.css'

export const TEAM_LIVE_TAB_ID = '@linxin666/dsh-agents/team-live'
export const TEAM_LIVE_KIND = 'agents-team-live'
export const TEAM_LIVE_POLL_MS = 5_000

interface SidebarTabsFace {
  register(definition: Record<string, unknown>): () => void
}
interface SidebarRightFace {
  openTabIn?(sessionId: string, kind: string): void
  mounted?: { getSnapshot(): unknown }
}
interface SidebarSlotsFace {
  inject(key: string, callback: () => () => void): () => void
  register(options: Record<string, unknown>, component: unknown): () => void
}

function optionalService(ctx: ClientContext, name: string): unknown {
  try {
    const get = (ctx as unknown as { get?: (name: string) => unknown }).get
    return get === undefined ? undefined : get.call(ctx, name)
  } catch {
    return undefined
  }
}

export function TeamLiveIcon({ size = 16, className }: { size?: number; className?: string }): ReactNode {
  return (
    <svg width={size} height={size} className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2" />
      <circle cx="9" cy="7" r="4" />
      <path d="M22 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75" />
    </svg>
  )
}

/** Open the live-squad page after navigation adopts the freshly launched Lead session. */
export function openTeamLive(ctx: ClientContext, sessionId: string): boolean {
  const face = optionalService(ctx, 'sidebarRight') as SidebarRightFace | undefined
  if (face === undefined || typeof face.openTabIn !== 'function') return false
  const open = face.openTabIn.bind(face)
  if (face.mounted === undefined) {
    open(sessionId, TEAM_LIVE_KIND)
    return true
  }
  let attempts = 0
  const tryOpen = (): void => {
    let mounted: unknown
    try { mounted = face.mounted?.getSnapshot() } catch { mounted = sessionId }
    if (mounted === sessionId) {
      try { open(sessionId, TEAM_LIVE_KIND) } catch { /* the session may still be adopting */ }
      return
    }
    attempts += 1
    if (attempts < 30) globalThis.setTimeout(tryOpen, 100)
  }
  globalThis.setTimeout(tryOpen, 0)
  return true
}

/** Contribute one right-sidebar page type; a host without it keeps the Agents page unchanged. */
export function registerTeamLive(ctx: ClientContext, transport: AgentsTransport, faces: SessionFacesStore): () => void {
  const tabs = optionalService(ctx, 'sidebarRightTabs') as SidebarTabsFace | undefined
  if (tabs === undefined || typeof tabs.register !== 'function') return () => {}
  const disposeType = tabs.register({
    id: TEAM_LIVE_TAB_ID,
    kind: TEAM_LIVE_KIND,
    priority: 'extension',
    title: () => t('teamLive.title'),
    guide: [{
      id: 'team-live',
      order: 45,
      title: () => t('teamLive.title'),
      description: () => t('teamLive.guide'),
      icon: TeamLiveIcon,
    }],
  })
  const slots = ctx.slots as unknown as SidebarSlotsFace
  const disposeBody = slots.inject('sidebar.right.pane.tab', () => slots.register({
    name: 'sidebar.right.pane.tab',
    key: TEAM_LIVE_TAB_ID,
    inject: () => ({ transport, faces }),
  }, TeamLiveTab as never))
  return () => {
    disposeBody()
    disposeType()
  }
}

export interface TeamLiveTabProps {
  sessionId?: string
  transport?: AgentsTransport
  faces?: SessionFacesStore
  useProjection?: (key: string) => unknown
  /** Deterministic clock for component tests; production reads Date.now(). */
  now?: number
  /** Catalog override for tests; undefined discovers the optional Pet plugin at runtime. */
  petCatalog?: readonly PetPortraitDefinition[] | null
}

interface LoadReady {
  phase: 'ready'
  state: AgentsStateView
  stale?: string
}
type Load = { phase: 'loading' } | LoadReady | { phase: 'error'; message: string }

const ignoreProjection = (): unknown => undefined

function errorMessage(error: unknown): string {
  return error instanceof Error && error.message !== '' ? error.message : String(error)
}

function formatElapsed(ms: number): string {
  const minutes = Math.floor(Math.max(0, ms) / 60_000)
  if (minutes < 1) return t('teamLive.elapsed.underMinute')
  if (minutes < 60) return t('teamLive.elapsed.minutes', { count: String(minutes) })
  const hours = Math.floor(minutes / 60)
  const rest = minutes % 60
  return rest === 0 ? t('teamLive.elapsed.hour', { hours: String(hours) }) : t('teamLive.elapsed.hours', { hours: String(hours), minutes: String(rest) })
}

function formatClock(at: number): string {
  if (!Number.isFinite(at)) return ''
  const date = new Date(at)
  if (Number.isNaN(date.getTime())) return ''
  try {
    return new Intl.DateTimeFormat(document.documentElement.lang || undefined, { hour: '2-digit', minute: '2-digit', hour12: false }).format(date)
  } catch {
    return date.toISOString().slice(11, 16)
  }
}

function initialOf(name: string): string {
  return Array.from(name.trim())[0]?.toUpperCase() ?? '?'
}

function avatarTone(member: Pick<TeamLiveMember, 'key' | 'role' | 'runtime'>): string {
  if (member.role === 'lead') return css.avatarLead
  if (member.runtime === 'harness') return css.avatarClay
  let hash = 0
  for (const character of member.key) hash = (hash + (character.codePointAt(0) ?? 0)) % 3
  return hash === 0 ? css.avatarSage : hash === 1 ? css.avatarIris : css.avatarClay
}

function BotGlyph({ size = 24 }: { size?: number }): ReactNode {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="4" y="7" width="16" height="12" rx="4" />
      <path d="M12 7V4M8 3h8" />
      <circle cx="9" cy="13" r="1" fill="currentColor" stroke="none" />
      <circle cx="15" cy="13" r="1" fill="currentColor" stroke="none" />
    </svg>
  )
}

function ChevronRightIcon(): ReactNode {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M9 6l6 6-6 6" />
    </svg>
  )
}

function MemberAvatar({ member, portrait, pose, large = false, botFallback = false }: { member: Pick<TeamLiveMember, 'key' | 'role' | 'runtime' | 'name' | 'state'>; portrait?: PetPortraitDefinition; pose?: PetPose; large?: boolean; botFallback?: boolean }): ReactNode {
  const hasPet = portrait?.image !== undefined
  const fallbackClass = hasPet ? css.avatarPet : css.avatarFallback
  return (
    <span className={css.avatar + ' ' + avatarTone(member) + (large ? ' ' + css.avatarLarge : '') + (fallbackClass === undefined ? '' : ' ' + fallbackClass)} aria-hidden="true">
      {hasPet ? <PetPortrait pet={portrait} pose={pose} large={large} /> : botFallback ? <BotGlyph size={large ? 36 : 23} /> : initialOf(member.name)}
      {member.state === 'running' ? <span className={css.workingDot} /> : null}
    </span>
  )
}

function subagentModeLabel(mode: SubagentActivityRow['mode']): string {
  if (mode === 'one-shot') return t('teamLive.subagent.mode.oneShot')
  if (mode === 'continuable') return t('teamLive.subagent.mode.continuable')
  if (mode === 'external') return t('teamLive.subagent.mode.external')
  return t('teamLive.subagent.mode.unknown')
}

function subagentStateOf(row: SubagentActivityRow): TeamMemberState {
  return row.running === true ? 'running' : row.running === false ? 'idle' : 'unknown'
}

interface SubagentListProps {
  rows: readonly SubagentActivityRow[]
  now: number
  portraits: ReadonlyMap<string, PetPortraitDefinition>
  models?: readonly AgentsModelOption[]
  onSelect: (sessionId: string) => void
}

/** A local subagent always explains its driver and context; an external leaf without projections shows neither. */
function subagentRuntimeText(row: SubagentActivityRow, models?: readonly AgentsModelOption[]): string | undefined {
  if (row.mode === 'external' && row.driver === undefined && row.context === undefined) return undefined
  const parts: string[] = []
  if (row.driver === undefined) {
    parts.push(t('teamLive.subagent.modelUnknown'))
  } else {
    parts.push(subagentModelLabel(row.driver, models))
    parts.push(row.driver.reasoningEffort === undefined ? t('teamLive.subagent.effort.default') : t('teamLive.subagent.effort', { level: row.driver.reasoningEffort }))
  }
  const context = row.context
  if (context === undefined) {
    parts.push(t('teamLive.subagent.context') + ' --')
  } else {
    const used = '~' + formatCompactTokens(context.usedTokens)
    const percent = subagentContextPercent(context)
    parts.push(percent === undefined || context.contextWindow === undefined
      ? t('teamLive.subagent.context.ariaUsed', { used })
      : t('teamLive.subagent.context.aria', { percent: String(percent), used, total: formatCompactTokens(context.contextWindow) }))
  }
  return parts.join(' · ')
}

function SubagentContextLine({ context }: { context: SubagentContextUse | undefined }): ReactNode {
  const percent = context === undefined ? undefined : subagentContextPercent(context)
  const used = context === undefined ? undefined : '~' + formatCompactTokens(context.usedTokens)
  const total = context?.contextWindow === undefined ? undefined : formatCompactTokens(context.contextWindow)
  const tokens = used === undefined ? '--' : total === undefined ? used : used + ' / ' + total
  const description = percent !== undefined && used !== undefined && total !== undefined
    ? t('teamLive.subagent.context.aria', { percent: String(percent), used, total })
    : used !== undefined
      ? t('teamLive.subagent.context.ariaUsed', { used })
      : undefined
  return (
    <span className={css.subagentContext} title={description} aria-label={description}>
      <span className={css.subagentContextLabel}>{t('teamLive.subagent.context')}</span>
      {percent === undefined ? null : (
        <span className={css.subagentContextTrack} aria-hidden="true">
          <span className={css.subagentContextFill} style={{ width: percent + '%' }} />
        </span>
      )}
      {percent === undefined ? null : <span className={css.subagentContextPercent}>{percent}%</span>}
      <span className={css.subagentContextTokens}>{tokens}</span>
    </span>
  )
}

function SubagentRuntime({ driver, context, models }: { driver: SubagentDriver | undefined; context: SubagentContextUse | undefined; models?: readonly AgentsModelOption[] }): ReactNode {
  const effort = driver?.reasoningEffort
  return (
    <span className={css.subagentRuntime}>
      <span className={css.subagentDriver}>
        {driver === undefined
          ? <span className={css.subagentModelUnknown}>{t('teamLive.subagent.modelUnknown')}</span>
          : <span className={css.subagentModel} title={subagentModelRoute(driver)}>{subagentModelLabel(driver, models)}</span>}
        {driver === undefined ? null : (
          <span className={css.subagentEffort} data-default={effort === undefined ? 'true' : undefined}>
            {effort === undefined ? t('teamLive.subagent.effort.default') : t('teamLive.subagent.effort', { level: effort })}
          </span>
        )}
      </span>
      <SubagentContextLine context={context} />
    </span>
  )
}

function SubagentRow({ row, now, portrait, models, onSelect }: { row: SubagentActivityRow; now: number; portrait?: PetPortraitDefinition; models?: readonly AgentsModelOption[]; onSelect?: (sessionId: string) => void }): ReactNode {
  const state = subagentStateOf(row)
  const modeLabel = subagentModeLabel(row.mode)
  const elapsed = state === 'running' ? formatElapsed(now - (row.activeSince ?? row.createdAt)) : ''
  const subtitle = elapsed === '' ? modeLabel : modeLabel + ' · ' + elapsed
  const clickable = onSelect !== undefined && row.mode !== 'external'
  const runtimeText = subagentRuntimeText(row, models)
  const label = [row.label, subtitle, runtimeText].filter((part): part is string => part !== undefined && part !== '').join(' · ')
  const content = (
    <>
      <span className={css.subagentHead}>
        <MemberAvatar member={{ key: row.id, role: 'member', runtime: 'dsh', name: row.label, state }} portrait={portrait} pose={petPoseForState(state)} botFallback />
        <span className={css.memberBody}>
          <span className={css.memberNameLine}><span className={css.memberName}>{row.label}</span></span>
          <span className={css.memberAction}>{subtitle}</span>
        </span>
        <span className={css.subagentAside}>
          <span className={css.subagentPill} data-state={state}><span className={css.subagentPillDot} />{memberStatusLabel(state)}</span>
          {clickable ? <span className={css.subagentChevron}><ChevronRightIcon /></span> : null}
        </span>
      </span>
      {runtimeText === undefined ? null : (
        <span className={css.subagentRuntimeWrap}>
          <SubagentRuntime driver={row.driver} context={row.context} models={models} />
        </span>
      )}
    </>
  )
  if (clickable && onSelect !== undefined) {
    return (
      <button type="button" className={css.member + ' ' + css.subagentCard} onClick={() => { onSelect(row.id) }} aria-label={label} data-dsh-part="team-live-member" data-state={state}>
        {content}
      </button>
    )
  }
  return (
    <div className={css.member + ' ' + css.subagentCard + ' ' + css.subagentCardStatic} data-dsh-part="team-live-member" data-state={state}>
      {content}
    </div>
  )
}

function SubagentGroup({ title, rows, now, portraits, models, onSelect }: { title: string; rows: readonly SubagentActivityRow[]; now: number; portraits: ReadonlyMap<string, PetPortraitDefinition>; models?: readonly AgentsModelOption[]; onSelect: (sessionId: string) => void }): ReactNode {
  if (rows.length === 0) return null
  return (
    <section aria-label={title}>
      <div className={css.sectionHead}><h3>{title}</h3><span>{t('teamLive.subagent.count', { count: String(rows.length) })}</span></div>
      <div className={css.subagentList}>
        {rows.map(row => <SubagentRow key={row.id} row={row} now={now} portrait={portraits.get(row.id)} models={models} onSelect={onSelect} />)}
      </div>
    </section>
  )
}

function SubagentRoster(props: SubagentListProps): ReactNode {
  if (props.rows.length === 0) return null
  const active = props.rows.filter(row => row.running === true)
  const others = props.rows.filter(row => row.running !== true)
  if (active.length === 0) return <SubagentGroup title={t('teamLive.subagent.listTitle')} rows={others} now={props.now} portraits={props.portraits} models={props.models} onSelect={props.onSelect} />
  return (
    <>
      <SubagentGroup title={t('teamLive.happening')} rows={active} now={props.now} portraits={props.portraits} models={props.models} onSelect={props.onSelect} />
      <SubagentGroup title={t('teamLive.subagent.others')} rows={others} now={props.now} portraits={props.portraits} models={props.models} onSelect={props.onSelect} />
    </>
  )
}

function SubagentOverview({ rows, now, portraits, models, notice, onSelectSubagent }: { rows: readonly SubagentActivityRow[]; now: number; portraits: ReadonlyMap<string, PetPortraitDefinition>; models?: readonly AgentsModelOption[]; notice?: string; onSelectSubagent: (sessionId: string) => void }): ReactNode {
  const runningCount = rows.filter(row => row.running === true).length
  const idleCount = rows.filter(row => row.running === false).length
  const anyRunning = runningCount > 0
  const allIdle = rows.every(row => row.running === false)
  const tone = anyRunning ? 'running' : allIdle ? 'idle' : 'unknown'
  const statusLabel = anyRunning ? t('teamLive.status.running') : allIdle ? t('teamLive.status.idle') : t('teamLive.status.unknown')
  return (
    <div className={css.overview} data-dsh-part="team-live-overview">
      <header className={css.head}>
        <div className={css.kicker}><span className={css.kickerIcon}><TeamLiveIcon size={14} /></span>{t('teamLive.title')}</div>
        <h2 className={css.runTitle}>{t('teamLive.subagent.title')}</h2>
        <div className={css.meta}>
          <span className={css.liveState} data-tone={tone}><span className={css.liveDot} />{statusLabel}</span>
          <span className={css.metaSummary}><span>{t('teamLive.subagent.count', { count: String(rows.length) })}</span></span>
        </div>
      </header>
      {notice === undefined ? null : <p className={css.infoNote} role="status">{notice}</p>}
      <div className={css.subStats}>
        <div className={css.subStat} data-tone={runningCount > 0 ? 'running' : undefined}><span className={css.subStatValue}>{runningCount}</span><span className={css.subStatLabel}>{t('teamLive.subagent.stat.running')}</span></div>
        <div className={css.subStat} data-tone="idle"><span className={css.subStatValue}>{idleCount}</span><span className={css.subStatLabel}>{t('teamLive.subagent.stat.idle')}</span></div>
        <div className={css.subStat}><span className={css.subStatValue}>{rows.length}</span><span className={css.subStatLabel}>{t('teamLive.subagent.stat.total')}</span></div>
      </div>
      <SubagentRoster rows={rows} now={now} portraits={portraits} models={models} onSelect={onSelectSubagent} />
      <footer className={css.foot}><span className={css.footDot} />{t('teamLive.subagent.footer')}</footer>
    </div>
  )
}

function FoldIcon({ kind }: { kind: 'done' | 'pending' | 'unspawned' | 'others' }): ReactNode {
  return (
    <span className={css.foldIcon + (kind === 'unspawned' ? ' ' + css.foldIconDotted : '')} aria-hidden="true">
      {kind === 'done' ? <svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><path d="M5 12l4.5 4.5L19 7" /></svg>
        : kind === 'unspawned' ? <svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"><path d="M12 6v12M6 12h12" /></svg>
          : <span className={css.foldGlyph}>{kind === 'pending' ? '·' : '–'}</span>}
    </span>
  )
}

function Chevron({ open }: { open: boolean }): ReactNode {
  return (
    <svg className={css.foldChevron} viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" data-open={open}>
      <path d="M6 9l6 6 6-6" />
    </svg>
  )
}

function EmptyInner({ title, text, action }: { title: string; text: string; action?: ReactNode }): ReactNode {
  return (
    <div className={css.empty} role="status">
      <span className={css.emptyGlyph}><TeamLiveIcon size={21} /></span>
      <p className={css.emptyTitle}>{title}</p>
      <p className={css.emptyText}>{text}</p>
      {action}
    </div>
  )
}

function MemberRow({ member, portrait, completed, now, onOpen }: { member: TeamLiveMember; portrait?: PetPortraitDefinition; completed: boolean; now: number; onOpen: () => void }): ReactNode {
  const pose = petPoseForState(member.state, completed)
  const since = member.runtime === 'harness' ? member.harnessSession?.activeTurn?.startedAt ?? member.createdAt : member.createdAt
  const elapsed = member.state === 'running' ? formatElapsed(now - since) : ''
  return (
    <button type="button" className={css.member} onClick={onOpen} aria-label={member.name + ' · ' + member.action} data-dsh-part="team-live-member" data-state={member.state}>
      <MemberAvatar member={member} portrait={portrait} pose={pose} />
      <span className={css.memberBody}>
        <span className={css.memberNameLine}><span className={css.memberName}>{member.name}</span>{member.role === 'lead' ? <span className={css.leadBadge}>Lead</span> : null}</span>
        <span className={css.memberAction}>{member.action}</span>
      </span>
      <span className={css.memberTime}>{elapsed}</span>
    </button>
  )
}

interface DetailEvent extends MemberHistoryEvent {
  time: string
}

function HarnessEvents({ member, harnessActions, pending, respond, actionError }: {
  member: TeamLiveMember
  harnessActions: HarnessLiveActions | undefined
  pending: boolean
  respond: (optionId: string) => void
  actionError?: string
}): ReactNode {
  const session = member.harnessSession
  if (session === undefined) return null
  const entries = harnessTranscriptOf(session).slice(-8)
  return (
    <>
      {member.state === 'waiting' && session.permission !== undefined ? (
        <section className={css.permissionCard} data-dsh-part="team-live-permission" aria-label={session.permission.title}>
          <p className={css.permissionLabel}>{t('teamLive.needTitle')}</p>
          <h4>{session.permission.title}</h4>
          {session.permission.summary !== undefined && session.permission.summary !== '' ? <p>{session.permission.summary}</p> : null}
          <div className={css.permissionActions}>
            {session.permission.options.map(option => {
              const reject = option.kind === 'reject_once' || option.kind === 'reject_always'
              const className = reject ? css.permissionDanger : css.permissionPrimary
              return (
                <button key={option.optionId} type="button" className={className} disabled={harnessActions === undefined || pending} onClick={() => { respond(option.optionId) }}>
                  {harnessPermissionOptionLabel(option)}
                </button>
              )
            })}
          </div>
          {actionError === undefined ? null : <p className={css.inlineError} role="alert">{actionError}</p>}
        </section>
      ) : null}
      <div className={css.timeline} data-dsh-part="team-live-timeline">
        {entries.length === 0 ? <p className={css.timelineEmpty}>{t('teamLive.history.noActivity')}</p> : entries.map((entry, index) => {
          const tool = entry.tool
          const title = entry.kind === 'tool' ? (tool?.title || t('teamLive.event.tool')) : entry.kind === 'assistant' ? t('teamLive.event.assistant') : entry.kind === 'user' ? t('teamLive.event.you') : entry.kind === 'error' ? t('teamLive.event.error') : t('teamLive.event.status')
          const detail = entry.kind === 'tool'
            ? [tool?.summary, tool?.content].filter((part): part is string => part !== undefined && part !== '').join(' · ')
            : entry.text.replace(/\s+/gu, ' ').trim()
          const tone = entry.kind === 'error' ? 'error' : index === entries.length - 1 && session.status === 'running' ? 'active' : entry.kind === 'tool' && tool?.status === 'completed' ? 'done' : 'neutral'
          return (
            <div className={css.event} data-tone={tone} key={entry.seq}>
              <span className={css.eventTime}>{formatClock(entry.createdAt)}</span>
              <span className={css.eventRail}><span className={css.eventDot} /></span>
              <div className={css.eventBody}><p className={css.eventTitle}>{title}</p>{detail === '' ? null : <p className={css.eventDetail}>{detail.length > 180 ? detail.slice(0, 179) + '…' : detail}</p>}</div>
            </div>
          )
        })}
      </div>
    </>
  )
}

function DshEvents({ member, model }: { member: TeamLiveMember; model: TeamLiveModel }): ReactNode {
  const events: DetailEvent[] = dshMemberHistory(member, model.run, model.tasks)
    .filter(event => !event.id.startsWith('task-'))
    .map(event => ({ ...event, time: event.at === undefined ? '' : formatClock(event.at) }))
  const owned = member.role === 'lead'
    ? model.tasks.filter(task => task.ownerId === model.run.sessionId)
    : member.sessionId === undefined ? [] : model.tasks.filter(task => task.ownerId === member.sessionId)
  return (
    <>
      <div className={css.timeline} data-dsh-part="team-live-timeline">
        {events.length === 0 ? <p className={css.timelineEmpty}>{t('teamLive.history.noActivity')}</p> : events.map(event => (
          <div className={css.event} data-tone={event.tone} key={event.id}>
            <span className={css.eventTime}>{event.time}</span>
            <span className={css.eventRail}><span className={css.eventDot} /></span>
            <div className={css.eventBody}><p className={css.eventTitle}>{event.title}</p>{event.detail === undefined ? null : <p className={css.eventDetail}>{event.detail}</p>}</div>
          </div>
        ))}
      </div>
      {owned.length === 0 ? null : (
        <section className={css.workSection} aria-label={t('teamLive.detail.tasks')}>
          <h4>{t('teamLive.detail.tasks')}</h4>
          <div className={css.workList}>
            {owned.map(task => (
              <div className={css.workItem} key={task.id} data-status={task.status}>
                <span className={css.workStatus}>{task.status === 'completed' ? t('teamLive.task.completed') : task.status === 'in_progress' ? t('teamLive.task.inProgress') : t('teamLive.task.pending')}</span>
                <span className={css.workSubject}>{task.subject}</span>
              </div>
            ))}
          </div>
        </section>
      )}
    </>
  )
}

function DetailView({ member, portrait, model, now, harnessActions, harnessError, openSession, onBack }: {
  member: TeamLiveMember
  portrait?: PetPortraitDefinition
  model: TeamLiveModel
  now: number
  harnessActions: HarnessLiveActions | undefined
  harnessError?: string
  openSession?: (sessionId: string) => void
  onBack: () => void
}): ReactNode {
  const [pendingOption, setPendingOption] = useState<string | undefined>(undefined)
  const [actionError, setActionError] = useState<string | undefined>(undefined)
  useEffect(() => { setPendingOption(undefined); setActionError(undefined) }, [member.key])
  const permission = member.harnessSession?.permission
  const respond = (optionId: string): void => {
    if (harnessActions === undefined || permission === undefined || member.harnessSession === undefined) return
    setPendingOption(optionId)
    setActionError(undefined)
    void Promise.resolve(harnessActions.respond(member.harnessSession.id, permission.requestId, optionId)).then(ok => {
      if (!ok) setActionError(t('teamLive.permission.failed'))
    }).catch(error => { setActionError(errorMessage(error)) }).finally(() => { setPendingOption(undefined) })
  }
  const context = member.role === 'lead'
    ? t('teamLive.context.lead')
    : member.runtime === 'harness'
      ? member.definition === undefined
        ? t('teamLive.context.unmatched')
        : t('teamLive.context.harness', { profile: member.harnessSession?.profileName ?? member.definition.name })
      : member.definition === undefined ? t('teamLive.context.unmatched') : t('teamLive.context.member')
  const activeSince = member.runtime === 'harness' ? member.harnessSession?.activeTurn?.startedAt ?? member.createdAt : member.createdAt
  const runningFor = member.state === 'running' ? formatElapsed(now - activeSince) : ''
  const canOpen = member.canOpenSession && member.sessionId !== undefined && openSession !== undefined
  return (
    <div className={css.detail} data-dsh-part="team-live-detail">
      <header className={css.detailTop}>
        <button type="button" className={css.back} onClick={onBack}>
          <svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M19 12H5M11 18l-6-6 6-6" /></svg>
          {t('teamLive.detail.back')}
        </button>
      </header>
      <section className={css.detailProfile}>
        <div className={css.detailPerson}>
          <MemberAvatar member={member} portrait={portrait} pose={petPoseForState(member.state, model.status === 'settled')} large />
          <div className={css.detailIdentity}>
            <div className={css.detailNameRow}><h2 className={css.detailName}>{member.name}</h2><span className={css.statusText} data-state={member.state}><span className={css.statusDot} />{memberStatusLabel(member.state)}</span></div>
            <p className={css.detailContext}>{context}</p>
          </div>
        </div>
        <h3 className={css.detailTask}>{member.action}</h3>
        <p className={css.detailContext}>{runningFor === '' ? t('teamLive.detail.note') : t('teamLive.runningFor', { elapsed: runningFor })}</p>
      </section>
      <div className={css.detailDivider} />
      <div className={css.timelineHead}><h3>{t('teamLive.detail.recent')}</h3><span>{t('teamLive.detail.only', { name: member.name })}</span></div>
      {member.runtime === 'harness'
        ? <HarnessEvents member={member} harnessActions={harnessActions} pending={pendingOption !== undefined} respond={respond} actionError={actionError ?? harnessError} />
        : <DshEvents member={member} model={model} />}
      {canOpen ? (
        <div className={css.detailActions}>
          <button type="button" className={css.openSession} onClick={() => { if (member.sessionId !== undefined) openSession?.(member.sessionId) }}>
            {t('teamLive.detail.openSession')}
            <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M7 17L17 7M8 7h9v9" /></svg>
          </button>
        </div>
      ) : null}
      <footer className={css.detailFoot}>
        <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true"><circle cx="12" cy="12" r="8.5" /><path d="M12 7v5l3 2" /></svg>
        {t('teamLive.detail.note')}
      </footer>
    </div>
  )
}

function subagentItemTitle(item: SubagentTimelineItem): string {
  if (item.kind === 'prompt') return t('teamLive.subagent.event.prompt')
  if (item.kind === 'relay') return t('teamLive.subagent.event.relay')
  if (item.kind === 'progress') return t('teamLive.subagent.event.progress')
  if (item.kind === 'assistant') return item.live ? t('teamLive.event.assistant') + ' · ' + t('teamLive.subagent.event.replying') : t('teamLive.event.assistant')
  if (item.kind === 'turn-error') return t('teamLive.event.error')
  return t('teamLive.subagent.event.aborted')
}

function subagentItemTone(item: SubagentTimelineItem): string {
  if (item.kind === 'turn-error') return 'error'
  if (item.live === true) return 'active'
  if (item.kind === 'progress') return 'done'
  return 'neutral'
}

function SubagentDetailView({ row, leadSessionId, now, portrait, models, retainer, openSession, notice, onBack }: {
  row: SubagentActivityRow
  leadSessionId: string
  now: number
  portrait?: PetPortraitDefinition
  models?: readonly AgentsModelOption[]
  retainer?: SubagentSessionRetainer
  openSession?: (sessionId: string) => void
  notice?: string
  onBack: () => void
}): ReactNode {
  const address = useMemo(() => subagentAddressFor(row, leadSessionId), [row, leadSessionId])
  const view = useSubagentSession(retainer, address)
  const running = view.phase === 'ready' ? view.running : row.running === true
  const state: TeamMemberState = running ? 'running' : (view.phase === 'ready' || row.running === false) ? 'idle' : 'unknown'
  const modeLabel = subagentModeLabel(row.mode)
  const runtimeText = subagentRuntimeText(row, models)
  const activeSince = row.activeSince ?? row.createdAt
  const runningFor = running ? formatElapsed(now - activeSince) : ''
  const current = subagentCurrentAction(view)
  const currentText = current.kind === 'idle'
    ? t('teamLive.action.idle')
    : current.kind === 'replying'
      ? t('teamLive.subagent.event.replying')
      : current.kind === 'working'
        ? t('teamLive.action.member')
        : t('teamLive.action.toolRunning', { title: current.toolName !== '' ? current.toolName : t('teamLive.event.tool') })
  const canOpen = row.mode !== 'external' && openSession !== undefined
  return (
    <div className={css.detail} data-dsh-part="team-live-detail">
      <header className={css.detailTop}>
        <button type="button" className={css.back} onClick={onBack}>
          <svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M19 12H5M11 18l-6-6 6-6" /></svg>
          {t('teamLive.subagent.detailBack')}
        </button>
      </header>
      {notice === undefined ? null : <p className={css.infoNote} role="status">{notice}</p>}
      <section className={css.detailProfile}>
        <div className={css.detailPerson}>
          <MemberAvatar member={{ key: row.id, role: 'member', runtime: 'dsh', name: row.label, state }} portrait={portrait} pose={petPoseForState(state)} large botFallback />
          <div className={css.detailIdentity}>
            <div className={css.detailNameRow}><h2 className={css.detailName}>{row.label}</h2><span className={css.statusText} data-state={state}><span className={css.statusDot} />{memberStatusLabel(state)}</span></div>
            <p className={css.detailContext}>{modeLabel}</p>
          </div>
        </div>
        {runtimeText === undefined ? null : <div className={css.detailRuntime}><SubagentRuntime driver={row.driver} context={row.context} models={models} /></div>}
        <h3 className={css.detailTask}>{running ? currentText : t('teamLive.action.idle')}</h3>
        {runningFor === '' ? null : <p className={css.detailContext}>{t('teamLive.runningFor', { elapsed: runningFor })}</p>}
      </section>
      <div className={css.detailDivider} />
      <div className={css.timelineHead}><h3>{t('teamLive.subagent.stageTitle')}</h3><span>{t('teamLive.subagent.stageCount', { count: String(view.items.length) })}</span></div>
      {view.hasMore && view.phase === 'ready' ? (
        <button type="button" className={css.loadOlder} disabled={view.loadingOlder} onClick={view.loadOlder}>
          {view.loadingOlder ? t('teamLive.subagent.loadingOlder') : t('teamLive.subagent.loadOlder')}
        </button>
      ) : null}
      {view.phase === 'loading' ? (
        <p className={css.timelineEmpty} role="status">{t('teamLive.subagent.detail.loading')}</p>
      ) : view.phase === 'error' ? (
        <p className={css.runError} role="alert">{t('teamLive.subagent.detail.error', { message: view.error ?? '' })}</p>
      ) : view.phase === 'unavailable' ? (
        <p className={css.timelineEmpty} role="status">{t('teamLive.subagent.detail.unavailable')}</p>
      ) : (
        <div className={css.timeline} data-dsh-part="team-live-timeline">
          {view.items.length === 0 ? (
            <p className={css.timelineEmpty}>{view.running ? t('teamLive.subagent.stageWaiting') : t('teamLive.history.noActivity')}</p>
          ) : view.items.map(item => (
            <div className={css.event} data-tone={subagentItemTone(item)} data-kind={item.kind} key={item.key}>
              <span className={css.eventTime}>{formatClock(item.at)}</span>
              <span className={css.eventRail}><span className={css.eventDot} /></span>
              <div className={css.eventBody}>
                <p className={css.eventTitle}>{subagentItemTitle(item)}</p>
                {item.text === '' ? null : <p className={css.eventDetail + ' ' + css.eventPreWrap}>{item.text}</p>}
              </div>
            </div>
          ))}
        </div>
      )}
      {canOpen ? (
        <div className={css.detailActions}>
          <button type="button" className={css.openSession} onClick={() => { openSession?.(row.id) }}>
            {t('teamLive.detail.openSession')}
            <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M7 17L17 7M8 7h9v9" /></svg>
          </button>
        </div>
      ) : null}
      <footer className={css.detailFoot}>
        <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true"><circle cx="12" cy="12" r="8.5" /><path d="M12 7v5l3 2" /></svg>
        {t('teamLive.subagent.detailNote')}
      </footer>
    </div>
  )
}

function OverviewView({ model, petPortraits, now, expanded, toggle, onOpenMember, subagentExtras, subagentPortraits, models, onSelectSubagent }: {
  model: TeamLiveModel
  petPortraits: ReadonlyMap<string, PetPortraitDefinition>
  now: number
  expanded: ReadonlySet<string>
  toggle: (key: string) => void
  onOpenMember: (key: string) => void
  subagentExtras?: readonly SubagentActivityRow[]
  subagentPortraits?: ReadonlyMap<string, PetPortraitDefinition>
  models?: readonly AgentsModelOption[]
  onSelectSubagent?: (sessionId: string) => void
}): ReactNode {
  const failure = model.run.failure?.trim() || model.members.find(member => member.state === 'failed')?.action || t('teamLive.unknownReason')
  return (
    <div className={css.overview} data-dsh-part="team-live-overview">
      <header className={css.head}>
        <div className={css.kicker}><span className={css.kickerIcon}><TeamLiveIcon size={14} /></span>{model.title !== undefined && model.squadName !== undefined ? model.squadName : t('teamLive.title')}</div>
        <h2 className={css.runTitle}>{model.title ?? model.squadName ?? t('teamLive.title')}</h2>
        <div className={css.meta}>
          <span className={css.liveState} data-tone={model.status}><span className={css.liveDot} />{model.statusLabel}</span>
          <span className={css.dotText}>· {formatElapsed(model.elapsedMs)}</span>
          <span className={css.metaSummary}><span>{t('teamLive.people', { count: String(model.members.length) })}</span>{model.needs.length === 0 ? null : <><span className={css.metaSep} /><span className={css.attentionText}>{t('teamLive.attention', { count: String(model.needs.length) })}</span></>}</span>
        </div>
      </header>
      {model.status === 'failed' ? <p className={css.runError} role="alert">{t('teamLive.runFailed', { reason: failure })}</p> : null}
      {model.catalogUnavailable ? <p className={css.infoNote} role="status">{t('teamLive.catalogUnavailable')}</p> : null}
      {model.needs.map(member => (
        <section className={css.needs} key={member.key} data-dsh-part="team-live-need">
          <div className={css.needsTop}>
            <div className={css.needsLabel}><span className={css.needsMark}>!</span>{t('teamLive.needTitle')}</div>
            <button type="button" className={css.needsButton} onClick={() => { onOpenMember(member.key) }}>{t('teamLive.viewRequest')}<Arrow /></button>
          </div>
          <h3 className={css.needsTitle}>{member.name} · {member.action}</h3>
          <p className={css.needsDetail}>{member.attentionDetail ?? t('teamLive.needs.detail')}</p>
        </section>
      ))}
      {model.active.length === 0 ? <p className={css.quiet}><span />{t('teamLive.noActive')}</p> : (
        <>
          <div className={css.sectionHead}><h3>{t('teamLive.happening')}</h3><span>{t('teamLive.peopleShort', { count: String(model.active.length) })}</span></div>
          <div className={css.roster}>
            {model.active.map(member => <MemberRow key={member.key} member={member} portrait={petPortraits.get(member.key)} completed={model.status === 'settled'} now={now} onOpen={() => { onOpenMember(member.key) }} />)}
          </div>
        </>
      )}
      <div className={css.lower}>
        {model.others.length > 0 ? (
          <>
            <button type="button" className={css.foldRow} aria-expanded={expanded.has('others')} onClick={() => { toggle('others') }}><FoldIcon kind="others" /><span className={css.foldLabel}>{t('teamLive.others', { count: String(model.others.length) })}</span><Chevron open={expanded.has('others')} /></button>
            {expanded.has('others') ? <div className={css.foldPanel}>{model.others.map(member => <MemberRow key={member.key} member={member} portrait={petPortraits.get(member.key)} completed={model.status === 'settled'} now={now} onOpen={() => { onOpenMember(member.key) }} />)}</div> : null}
          </>
        ) : null}
        {model.completedTasks.length > 0 ? (
          <>
            <button type="button" className={css.foldRow} aria-expanded={expanded.has('completed')} onClick={() => { toggle('completed') }}><FoldIcon kind="done" /><span className={css.foldLabel}>{t('teamLive.completed', { count: String(model.completedTasks.length) })}</span><Chevron open={expanded.has('completed')} /></button>
            {expanded.has('completed') ? <div className={css.foldPanel}>{model.completedTasks.map(task => <FoldTask key={task.id} task={task} />)}</div> : null}
          </>
        ) : null}
        {model.pendingTasks.length > 0 ? (
          <>
            <button type="button" className={css.foldRow} aria-expanded={expanded.has('pending')} onClick={() => { toggle('pending') }}><FoldIcon kind="pending" /><span className={css.foldLabel}>{t('teamLive.pending', { count: String(model.pendingTasks.length) })}</span><Chevron open={expanded.has('pending')} /></button>
            {expanded.has('pending') ? <div className={css.foldPanel}>{model.pendingTasks.map(task => <FoldTask key={task.id} task={task} />)}</div> : null}
          </>
        ) : null}
        {model.unspawned !== undefined && model.unspawned.length > 0 ? (
          <>
            <button type="button" className={css.foldRow} aria-expanded={expanded.has('unspawned')} onClick={() => { toggle('unspawned') }}><FoldIcon kind="unspawned" /><span className={css.foldLabel}>{t('teamLive.unspawned', { count: String(model.unspawned.length) })}</span><Chevron open={expanded.has('unspawned')} /></button>
            {expanded.has('unspawned') ? <div className={css.foldPanel}>{model.unspawned.map(member => <div className={css.foldPerson} key={member.id}><span>{member.name}</span><small>{member.harness === undefined ? 'DSH' : 'Harness'}</small></div>)}</div> : null}
          </>
        ) : null}
      </div>
      {subagentExtras !== undefined && subagentExtras.length > 0 && subagentPortraits !== undefined && onSelectSubagent !== undefined ? (
        <SubagentGroup title={t('teamLive.subagent.title')} rows={subagentExtras} now={now} portraits={subagentPortraits} models={models} onSelect={onSelectSubagent} />
      ) : null}
      <footer className={css.foot}><span className={css.footDot} />{t('teamLive.footer')}</footer>
    </div>
  )
}

function FoldTask({ task }: { task: TeamLiveModel['tasks'][number] }): ReactNode {
  return (
    <div className={css.foldTask} data-status={task.status}>
      <span className={css.taskDot} />
      <span className={css.taskSubject}>{task.subject}</span>
      {task.ownerName === undefined ? null : <span className={css.taskOwner}>{task.ownerName}</span>}
    </div>
  )
}

function Arrow(): ReactNode {
  return <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M5 12h14M13 6l6 6-6 6" /></svg>
}

function TeamLiveConnected({ sessionId, transport, faces, useProjection, nowOverride, petCatalogInjected }: {
  sessionId: string
  transport: AgentsTransport
  faces: SessionFacesStore
  useProjection: (key: string) => unknown
  nowOverride?: number
  petCatalogInjected?: readonly PetPortraitDefinition[] | null
}): ReactNode {
  const [load, setLoad] = useState<Load>({ phase: 'loading' })
  const [snapshot, setSnapshot] = useState<SquadTeamSnapshot | undefined>(undefined)
  const [selectedKey, setSelectedKey] = useState<string | undefined>(undefined)
  const [selectedSubagentId, setSelectedSubagentId] = useState<string | undefined>(undefined)
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set())
  const [clock, setClock] = useState(() => nowOverride ?? Date.now())
  const mounted = useRef(true)
  const facesSnapshot = useSyncExternalStore(faces.subscribe, faces.getSnapshot, faces.getSnapshot)
  const refresh = useCallback(async (signal?: AbortSignal): Promise<void> => {
    try {
      const state = await transport.state(signal)
      if (!mounted.current) return
      setLoad({ phase: 'ready', state })
    } catch (error) {
      if (signal?.aborted) return
      const message = failureOf(error).message
      if (!mounted.current) return
      setLoad(previous => previous.phase === 'ready' ? { ...previous, stale: message } : { phase: 'error', message })
    }
  }, [transport])
  useEffect(() => {
    mounted.current = true
    const controller = new AbortController()
    void refresh(controller.signal)
    const timer = globalThis.setInterval(() => { void refresh(controller.signal) }, TEAM_LIVE_POLL_MS)
    return () => {
      mounted.current = false
      controller.abort()
      globalThis.clearInterval(timer)
    }
  }, [refresh])
  useEffect(() => {
    if (nowOverride !== undefined) return
    const timer = globalThis.setInterval(() => { setClock(Date.now()) }, 30_000)
    return () => { globalThis.clearInterval(timer) }
  }, [nowOverride])
  const run = load.phase === 'ready' ? newestSquadRunForSession(load.state, sessionId) : undefined
  const runId = run?.id
  const teamSource = facesSnapshot.teamSource
  useEffect(() => {
    let active = true
    setSnapshot(undefined)
    const stop = teamSource.watch(sessionId, (next) => { if (active) setSnapshot(next) })
    return () => {
      active = false
      stop()
    }
  }, [teamSource, sessionId])
  useEffect(() => {
    setSelectedKey(undefined)
    setSelectedSubagentId(undefined)
    setExpanded(new Set())
  }, [sessionId])
  const harness = useHarnessLive(transport, runId === undefined ? undefined : { parentSessionId: sessionId })
  const tasksProjection = useProjection('agentTeam')
  const discoveredPets = usePetCatalog(petCatalogInjected === undefined)
  const petCatalog = petCatalogInjected === undefined ? (discoveredPets.status === 'ready' ? discoveredPets.pets : []) : petCatalogInjected ?? []
  const now = nowOverride ?? clock
  const model = useMemo(() => load.phase === 'ready'
    ? buildTeamLiveModel({ sessionId, now, state: load.state, snapshot, harnessSessions: harness.sessions, tasksProjection })
    : undefined, [load.phase, load.phase === 'ready' ? load.state : undefined, sessionId, now, snapshot, harness.sessions, tasksProjection])
  const petPortraits = useMemo(() => assignPetPortraits(model?.members ?? [], model?.run.teamId ?? '', petCatalog), [model, petCatalog])
  const allSubagents = useMemo(() => snapshot?.state === 'ready' ? (snapshot.subagents ?? []) : [], [snapshot])
  const extraSubagents = useMemo(() => {
    if (model === undefined) return allSubagents
    const owned = new Set<string>()
    for (const member of model.members) {
      if (member.sessionId !== undefined) owned.add(member.sessionId)
    }
    return allSubagents.filter(row => !owned.has(row.id))
  }, [model, allSubagents])
  const subagentPortraits = useMemo(() => {
    const seeds: TeamLiveMember[] = allSubagents.map(row => ({
      key: row.id,
      name: row.label,
      role: 'member',
      runtime: 'dsh',
      state: subagentStateOf(row),
      status: '',
      action: row.label,
      createdAt: row.createdAt,
      canOpenSession: false,
      isLeadPreset: false,
    }))
    return assignPetPortraits(seeds, 'subagent:' + sessionId, petCatalog)
  }, [allSubagents, sessionId, petCatalog])
  const toggle = (key: string): void => {
    setExpanded(previous => {
      const next = new Set(previous)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }
  const selectedSubagent = selectedSubagentId === undefined ? undefined : extraSubagents.find(row => row.id === selectedSubagentId)
  const selectSubagent = (id: string): void => {
    setSelectedKey(undefined)
    setSelectedSubagentId(id)
  }
  const openMember = (key: string): void => {
    setSelectedSubagentId(undefined)
    setSelectedKey(key)
  }
  let content: ReactNode
  const models = load.phase === 'ready' ? load.state.models : undefined
  const subagentView = (notice?: string): ReactNode => selectedSubagent !== undefined
    ? <SubagentDetailView key={selectedSubagent.id} row={selectedSubagent} leadSessionId={sessionId} now={now} portrait={subagentPortraits.get(selectedSubagent.id)} models={models} retainer={facesSnapshot.subagentSessions} openSession={facesSnapshot.openSession} notice={notice} onBack={() => { setSelectedSubagentId(undefined) }} />
    : <SubagentOverview rows={extraSubagents} now={now} portraits={subagentPortraits} models={models} notice={notice} onSelectSubagent={selectSubagent} />
  if (load.phase === 'loading') {
    content = extraSubagents.length === 0 ? <EmptyInner title={t('teamLive.title')} text={t('teamLive.loading')} /> : subagentView()
  } else if (load.phase === 'error') {
    const loadError = t('teamLive.loadError', { message: load.message })
    content = extraSubagents.length === 0
      ? <EmptyInner title={t('error.title')} text={loadError} action={<button type="button" className={css.retry} onClick={() => { void refresh() }}>{t('teamLive.retry')}</button>} />
      : subagentView(loadError)
  } else if (model === undefined) {
    content = extraSubagents.length === 0 ? <EmptyInner title={t('teamLive.noRunTitle')} text={t('teamLive.noRunHint')} /> : subagentView()
  } else {
    const selected = selectedKey === undefined ? undefined : model.members.find(member => member.key === selectedKey)
    if (selected !== undefined) {
      content = <DetailView member={selected} portrait={petPortraits.get(selected.key)} model={model} now={now} harnessActions={harness} harnessError={harness.error} openSession={facesSnapshot.openSession} onBack={() => { setSelectedKey(undefined) }} />
    } else if (selectedSubagent !== undefined) {
      content = <SubagentDetailView key={selectedSubagent.id} row={selectedSubagent} leadSessionId={sessionId} now={now} portrait={subagentPortraits.get(selectedSubagent.id)} models={models} retainer={facesSnapshot.subagentSessions} openSession={facesSnapshot.openSession} onBack={() => { setSelectedSubagentId(undefined) }} />
    } else {
      content = (
        <>
          {load.stale === undefined ? null : <p className={css.infoNote} role="status">{t('teamLive.loadError', { message: load.stale })}</p>}
          {harness.error === undefined ? null : <p className={css.infoNote} role="status">{t('teamLive.harnessError', { message: harness.error })}</p>}
          <OverviewView model={model} petPortraits={petPortraits} now={now} expanded={expanded} toggle={toggle} onOpenMember={openMember} subagentExtras={extraSubagents} subagentPortraits={subagentPortraits} models={models} onSelectSubagent={selectSubagent} />
        </>
      )
    }
  }
  return <section className={css.root} data-dsh-plugin="agents" data-dsh-part="team-live" aria-label={t('teamLive.title')}>{content}</section>
}

export function TeamLiveTab({ sessionId, transport, faces, useProjection = ignoreProjection, now, petCatalog }: TeamLiveTabProps): ReactNode {
  if (sessionId === undefined || transport === undefined || faces === undefined) {
    return <section className={css.root} data-dsh-plugin="agents" data-dsh-part="team-live" aria-label={t('teamLive.title')}><EmptyInner title={t('teamLive.title')} text={t('teamLive.loading')} /></section>
  }
  return <TeamLiveConnected sessionId={sessionId} transport={transport} faces={faces} useProjection={useProjection} nowOverride={now} petCatalogInjected={petCatalog} />
}
