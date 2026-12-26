import { normalizeLastReply } from './board-rules.ts'
import type { TaskRecord, TaskStatus } from './tasks.ts'

export const GATHER_TITLE_MAX = 200

export interface GatherSessionCandidate {
  sessionId: string
  title?: string
  cwd?: string
  running: boolean
  blocked?: boolean
  blank?: boolean
  parentSessionId?: string
  lastReply?: string
}

export interface GatherPlanItem {
  sessionId: string
  title: string
  status: TaskStatus
  needsYou?: boolean
  lastReply?: string
}

function bySessionId(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

function byCandidate(a: GatherSessionCandidate, b: GatherSessionCandidate): number {
  const idOrder = bySessionId(a.sessionId, b.sessionId)
  if (idOrder !== 0) return idOrder
  if (a.running !== b.running) return a.running ? -1 : 1
  const ab = a.blocked === true ? 1 : 0
  const bb = b.blocked === true ? 1 : 0
  if (ab !== bb) return bb - ab
  return bySessionId(a.title ?? '', b.title ?? '')
}

function singleLine(value: string, max: number): string {
  const clean = value.replace(/\s+/g, ' ').trim()
  return clean.length <= max ? clean : clean.slice(0, max)
}

function gatherTitle(candidate: GatherSessionCandidate): string {
  const title = candidate.title === undefined ? '' : singleLine(candidate.title, GATHER_TITLE_MAX)
  if (title !== '') return title
  const leaf = (candidate.cwd ?? '').replace(/[\\/]+$/, '').split(/[\\/]/).pop() ?? ''
  if (leaf !== '') return singleLine(leaf, GATHER_TITLE_MAX)
  return 'Session ' + candidate.sessionId.slice(0, 8)
}

export function heldSessionIds(tasks: readonly TaskRecord[]): Set<string> {
  const held = new Set<string>()
  for (const task of tasks) {
    if (task.trackedSessionId !== undefined && task.trackedSessionId !== '') held.add(task.trackedSessionId)
    for (const execution of task.executions) {
      if (execution.sessionId !== undefined && execution.sessionId !== '') held.add(execution.sessionId)
    }
  }
  return held
}

export function planGatherSessions(
  sessions: readonly GatherSessionCandidate[],
  existingTasks: readonly TaskRecord[],
): GatherPlanItem[] {
  const held = heldSessionIds(existingTasks)
  const sorted = [...sessions].sort(byCandidate)
  const seen = new Set<string>()
  const out: GatherPlanItem[] = []
  for (const session of sorted) {
    if (session.sessionId.trim() === '') continue
    if (held.has(session.sessionId) || seen.has(session.sessionId)) continue
    if (session.blank === true || session.parentSessionId !== undefined) continue
    seen.add(session.sessionId)
    const blocked = session.blocked === true
    const column: TaskStatus = session.running || blocked ? 'running' : 'review'
    const lastReply = normalizeLastReply(session.lastReply)
    out.push({
      sessionId: session.sessionId,
      title: gatherTitle(session),
      status: column,
      ...(blocked ? { needsYou: true } : {}),
      ...(lastReply === undefined ? {} : { lastReply }),
    })
  }
  return out
}
