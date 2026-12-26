import { t } from './locales.ts'
import type { AgentsModelOption, AgentsStateView, HarnessLiveSessionView, HarnessTranscriptEntry, MemberDefinition, RunRecord, TeamDefinition } from '../protocol.ts'
import type { SquadTeamSnapshot, SubagentContextUse, SubagentDriver } from './team-source.ts'

export type TeamTaskStatus = 'pending' | 'in_progress' | 'completed'

export interface TeamTaskItem {
  id: string
  subject: string
  status: TeamTaskStatus
  ownerId?: string
  ownerName?: string
  ready?: boolean
}

export type TeamMemberState = 'running' | 'waiting' | 'idle' | 'failed' | 'closed' | 'unknown'

export interface TeamLiveMember {
  key: string
  sessionId?: string
  name: string
  role: 'lead' | 'member'
  runtime: 'dsh' | 'harness'
  state: TeamMemberState
  status: string
  action: string
  createdAt: number
  definition?: MemberDefinition
  task?: TeamTaskItem
  canOpenSession: boolean
  harnessSession?: HarnessLiveSessionView
  attentionDetail?: string
  isLeadPreset: boolean
  /** Stable catalog reference chosen on the member or squad definition. */
  petId?: string
}

export interface TeamLiveModel {
  run: RunRecord
  team?: TeamDefinition
  squadName?: string
  title?: string
  status: 'running' | 'waiting' | 'idle' | 'settled' | 'failed' | 'unknown'
  statusLabel: string
  elapsedMs: number
  members: TeamLiveMember[]
  active: TeamLiveMember[]
  needs: TeamLiveMember[]
  others: TeamLiveMember[]
  tasks: readonly TeamTaskItem[]
  completedTasks: readonly TeamTaskItem[]
  pendingTasks: readonly TeamTaskItem[]
  unspawned: readonly MemberDefinition[] | undefined
  catalogUnavailable: boolean
}

const TASK_STATUSES: readonly TeamTaskStatus[] = ['pending', 'in_progress', 'completed']

/** Read only the task vocabulary this panel displays; malformed projections are unavailable, never invented. */
export function readTeamTasks(value: unknown): TeamTaskItem[] | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const raw = (value as { tasks?: unknown }).tasks
  if (!Array.isArray(raw)) return undefined
  const tasks: TeamTaskItem[] = []
  for (const candidate of raw) {
    if (typeof candidate !== 'object' || candidate === null) continue
    const row = candidate as Record<string, unknown>
    if (typeof row.id !== 'string' || typeof row.subject !== 'string') continue
    if (typeof row.status !== 'string' || !(TASK_STATUSES as readonly string[]).includes(row.status)) continue
    const status = row.status as TeamTaskStatus
    const task: TeamTaskItem = { id: row.id, subject: row.subject.trim() || t('teamLive.task.unnamed'), status }
    if (typeof row.ownerId === 'string' && row.ownerId !== '') task.ownerId = row.ownerId
    if (typeof row.ownerName === 'string' && row.ownerName !== '') task.ownerName = row.ownerName
    if (typeof row.ready === 'boolean') task.ready = row.ready
    tasks.push(task)
  }
  return tasks
}

function collapse(text: string): string {
  return text.replace(/\s+/gu, ' ').trim()
}

function clip(text: string, length: number): string {
  return text.length > length ? text.slice(0, length - 1) + '…' : text
}

function latestEntry(session: HarnessLiveSessionView): HarnessTranscriptEntry | undefined {
  for (let index = session.transcript.length - 1; index >= 0; index -= 1) {
    const entry = session.transcript[index]
    if (entry === undefined || entry.kind === 'thought') continue
    const text = collapse(entry.kind === 'tool' ? entry.tool?.title ?? entry.text : entry.text)
    if (text !== '') return entry
  }
  return undefined
}

/** Turn the latest recorded Harness entry into a factual activity line, without guessing intent. */
export function harnessActivityOf(session: HarnessLiveSessionView): string {
  const entry = latestEntry(session)
  if (entry === undefined) {
    if (session.status === 'idle' || session.status === 'closed') return t('teamLive.action.idle')
    if (session.status === 'failed') return session.lastError === undefined || session.lastError === '' ? t('teamLive.action.failedGeneric') : t('teamLive.action.failed', { text: clip(collapse(session.lastError), 72) })
    return t('teamLive.action.harnessRunning')
  }
  if (entry.kind === 'tool') {
    const tool = entry.tool
    const title = clip(collapse(tool?.title ?? entry.text), 68)
    if (tool?.status === 'in_progress') return t('teamLive.action.toolRunning', { title })
    if (tool?.status === 'pending') return t('teamLive.action.toolPending', { title })
    return t('teamLive.action.toolRecent', { title })
  }
  const text = clip(collapse(entry.text), 72)
  if (entry.kind === 'error') return t('teamLive.action.error', { text })
  if (entry.kind === 'assistant') return t('teamLive.action.reply', { text })
  return text
}

export function harnessTranscriptOf(session: HarnessLiveSessionView): readonly HarnessTranscriptEntry[] {
  return session.transcript.filter(entry => entry.kind !== 'thought' && collapse(entry.text) !== '')
}

function dshAction(memberId: string, role: 'lead' | 'member', task: TeamTaskItem | undefined): string {
  if (task !== undefined) return task.subject
  return role === 'lead' ? t('teamLive.action.lead') : t('teamLive.action.member')
}

export function newestSquadRunForSession(state: AgentsStateView, sessionId: string): RunRecord | undefined {
  let newest: RunRecord | undefined
  for (const run of state.runs) {
    if (run.kind !== 'squad' || run.sessionId !== sessionId) continue
    if (newest === undefined || run.createdAt >= newest.createdAt) newest = run
  }
  return newest
}

function harnessStateOf(status: HarnessLiveSessionView['status']): TeamMemberState {
  if (status === 'starting' || status === 'running') return 'running'
  if (status === 'waiting-permission') return 'waiting'
  if (status === 'idle') return 'idle'
  if (status === 'failed') return 'failed'
  return 'closed'
}

export function memberStatusLabel(state: TeamMemberState): string {
  switch (state) {
    case 'running': return t('teamLive.state.running')
    case 'waiting': return t('teamLive.state.waiting')
    case 'idle': return t('teamLive.state.idle')
    case 'failed': return t('teamLive.state.failed')
    case 'closed': return t('teamLive.state.closed')
    default: return t('teamLive.state.unknown')
  }
}

/** Human model name from the Host catalog, falling back to the provider-owned id. */
export function subagentModelLabel(driver: SubagentDriver, models?: readonly AgentsModelOption[]): string {
  const option = models?.find(candidate => candidate.model === driver.model && (driver.provider === undefined || candidate.provider === driver.provider))
  return option?.label !== undefined && option.label !== '' ? option.label : driver.model
}

/** Full provider/model route for hover and accessible naming. */
export function subagentModelRoute(driver: SubagentDriver): string {
  return driver.provider === undefined ? driver.model : driver.provider + '/' + driver.model
}

/** Compact token count matching the conversation stats strip (K and M only). */
export function formatCompactTokens(value: number): string {
  const safe = Number.isFinite(value) && value > 0 ? value : 0
  const scaled = (next: number): string => next >= 100 ? String(Math.round(next)) : String(Math.round(next * 10) / 10)
  if (safe < 1_000) return String(Math.round(safe))
  if (safe < 1_000_000) return scaled(safe / 1_000) + 'K'
  return scaled(safe / 1_000_000) + 'M'
}

/** Bounded context occupancy percentage; absent until both numerator and capacity are known. */
export function subagentContextPercent(context: SubagentContextUse): number | undefined {
  if (context.contextWindow === undefined || context.contextWindow <= 0) return undefined
  return Math.min(100, Math.round(context.usedTokens / context.contextWindow * 100))
}

export function buildTeamLiveModel(input: {
  sessionId: string
  now: number
  state: AgentsStateView
  snapshot: SquadTeamSnapshot | undefined
  harnessSessions?: readonly HarnessLiveSessionView[]
  tasksProjection?: unknown
}): TeamLiveModel | undefined {
  const run = newestSquadRunForSession(input.state, input.sessionId)
  if (run === undefined) return undefined
  const team = input.state.teams.find(candidate => candidate.id === run.teamId)
  const snapshot: SquadTeamSnapshot = input.snapshot ?? { state: 'pending' }
  const tasks = readTeamTasks(input.tasksProjection) ?? []
  const inProgress = (ownerId: string): TeamTaskItem | undefined => tasks.find(task => task.status === 'in_progress' && task.ownerId === ownerId)
  const members: TeamLiveMember[] = []
  const matched = new Set<string>()
  const leadTask = inProgress(input.sessionId)
  const leadRunning = snapshot.state === 'unavailable' ? undefined : snapshot.leadRunning
  const leadState: TeamMemberState = leadRunning === true ? 'running' : leadRunning === false ? 'idle' : 'unknown'
  members.push({
    key: 'lead:' + input.sessionId,
    sessionId: input.sessionId,
    name: 'Lead',
    role: 'lead',
    runtime: 'dsh',
    state: leadState,
    status: memberStatusLabel(leadState),
    action: dshAction(input.sessionId, 'lead', leadTask),
    createdAt: run.createdAt,
    canOpenSession: false,
    isLeadPreset: team?.leadPreset !== undefined && team.leadPreset !== '',
    ...(team?.leadPetId === undefined ? {} : { petId: team.leadPetId }),
    ...(leadTask === undefined ? {} : { task: leadTask }),
  })
  if (snapshot.state === 'ready') {
    for (const row of [...snapshot.rows].sort((a, b) => a.createdAt - b.createdAt)) {
      const lookup = row.label ?? row.name
      const definition = lookup === undefined ? undefined : team?.members.find(member => member.name === lookup)
      if (definition !== undefined) matched.add(definition.id)
      const name = definition?.name ?? row.label ?? row.name ?? row.id.slice(0, 8)
      const state: TeamMemberState = row.running === true ? 'running' : row.running === false ? 'idle' : 'unknown'
      const task = inProgress(row.id)
      const action = row.running === true || task !== undefined
        ? dshAction(row.id, 'member', task)
        : row.running === false ? t('teamLive.action.idle') : t('teamLive.action.unknown')
      const member: TeamLiveMember = {
        key: 'session:' + row.id,
        sessionId: row.id,
        name,
        role: 'member',
        runtime: 'dsh',
        state,
        status: memberStatusLabel(state),
        action,
        createdAt: row.createdAt,
        canOpenSession: row.mode !== 'external',
        isLeadPreset: definition?.preset !== undefined && definition.preset !== '',
        ...(definition?.petId === undefined ? {} : { petId: definition.petId }),
      }
      if (definition !== undefined) member.definition = definition
      if (task !== undefined) member.task = task
      members.push(member)
    }
  }
  for (const live of input.harnessSessions ?? []) {
    if (live.parentSessionId !== undefined && live.parentSessionId !== input.sessionId) continue
    if (live.createdAt < run.createdAt) continue
    const definition = team?.members.find(member => member.harness === live.profileId && (live.activationName === undefined || live.activationName === '' || member.name === live.activationName))
    if (definition !== undefined) matched.add(definition.id)
    const name = definition?.name ?? (live.activationName !== undefined && live.activationName !== '' ? live.activationName : live.profileName)
    const state = harnessStateOf(live.status)
    let action: string
    if (state === 'waiting') action = live.permission?.title !== undefined && live.permission.title !== '' ? clip(collapse(live.permission.title), 80) : t('teamLive.needs.fallback')
    else if (state === 'running' || state === 'idle') action = live.status === 'starting' ? t('teamLive.action.starting') : harnessActivityOf(live)
    else if (state === 'failed') action = harnessActivityOf(live)
    else action = t('teamLive.action.closed')
    const member: TeamLiveMember = {
      key: 'harness:' + live.id,
      name,
      role: 'member',
      runtime: 'harness',
      state,
      status: memberStatusLabel(state),
      action,
      createdAt: live.createdAt,
      canOpenSession: false,
      harnessSession: live,
      isLeadPreset: false,
      ...(definition?.petId === undefined ? {} : { petId: definition.petId }),
    }
    if (definition !== undefined) member.definition = definition
    if (state === 'waiting') member.attentionDetail = live.permission?.summary !== undefined && live.permission.summary !== '' ? clip(collapse(live.permission.summary), 180) : t('teamLive.needs.detail')
    if (live.lastError !== undefined && live.lastError !== '' && state === 'failed') member.attentionDetail = clip(collapse(live.lastError), 160)
    members.push(member)
  }
  const needs = members.filter(member => member.state === 'waiting')
  const active = members.filter(member => member.state === 'running')
  const others = members.filter(member => member.state !== 'running' && member.state !== 'waiting')
  const completedTasks = tasks.filter(task => task.status === 'completed')
  const pendingTasks = tasks.filter(task => task.status === 'pending')
  let status: TeamLiveModel['status']
  if (run.status === 'failed' || members.some(member => member.state === 'failed')) status = 'failed'
  else if (needs.length > 0) status = 'waiting'
  else if (active.length > 0) status = 'running'
  else if (run.status === 'settled') status = 'settled'
  else if (snapshot.state === 'unavailable' || members.some(member => member.state === 'unknown')) status = 'unknown'
  else if (members.every(member => member.state === 'idle' || member.state === 'closed')) status = 'idle'
  else status = 'running'
  const statusLabel = status === 'running' ? t('teamLive.status.running') : status === 'waiting' ? t('teamLive.status.waiting') : status === 'idle' ? t('teamLive.status.idle') : status === 'settled' ? t('teamLive.status.settled') : status === 'failed' ? t('teamLive.status.failed') : t('teamLive.status.unknown')
  const goal = run.goal?.trim()
  const unspawned = snapshot.state === 'unavailable' || team === undefined ? undefined : team.members.filter(member => !matched.has(member.id))
  return {
    run,
    ...(team === undefined ? {} : { team }),
    ...(team === undefined ? {} : { squadName: team.name }),
    ...(goal === undefined || goal === '' ? {} : { title: goal }),
    status,
    statusLabel,
    elapsedMs: Math.max(0, input.now - run.createdAt),
    members,
    active,
    needs,
    others,
    tasks,
    completedTasks,
    pendingTasks,
    unspawned,
    catalogUnavailable: snapshot.state === 'unavailable',
  }
}

/** DSH-only events are limited to timestamps this deployment actually reports. */
export interface MemberHistoryEvent {
  id: string
  at?: number
  tone: 'neutral' | 'active' | 'done' | 'error'
  title: string
  detail?: string
}

export function dshMemberHistory(member: TeamLiveMember, run: RunRecord, tasks: readonly TeamTaskItem[]): MemberHistoryEvent[] {
  const events: MemberHistoryEvent[] = []
  if (member.role === 'lead') {
    events.push({ id: 'run-started', at: run.createdAt, tone: 'neutral', title: t('teamLive.history.started'), detail: t('teamLive.history.startedDetail') })
  } else {
    events.push({ id: 'joined', at: member.createdAt, tone: 'neutral', title: t('teamLive.history.joined'), detail: t('teamLive.history.joinedDetail') })
  }
  for (const task of tasks) {
    if (task.ownerId === undefined) continue
    if (member.role === 'lead' ? task.ownerId !== run.sessionId : task.ownerId !== member.sessionId) continue
    if (task.status === 'completed') events.push({ id: 'task-done:' + task.id, tone: 'done', title: t('teamLive.history.taskDone'), detail: task.subject })
    else if (task.status === 'in_progress') events.push({ id: 'task-active:' + task.id, tone: member.state === 'running' ? 'active' : 'neutral', title: t('teamLive.history.taskActive'), detail: task.subject })
  }
  if (member.state === 'idle') events.push({ id: 'idle', tone: 'neutral', title: t('teamLive.state.idle'), detail: t('teamLive.history.idleDetail') })
  if (member.state === 'failed') events.push({ id: 'failed', tone: 'error', title: t('teamLive.state.failed'), ...(member.attentionDetail === undefined ? {} : { detail: member.attentionDetail }) })
  return events
}
