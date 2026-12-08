/**
 * Fold plan mode, active namespaces, todos, and facts from durable events.
 * Omit unread or empty fields, and republish only when the rendered line changes.
 */

import {
  DEFAULT_IDLE_RECLAIM_STEPS,
  DEFAULT_MAX_ACTIVE_NAMESPACES,
  DEFAULT_PAGED_TOOL_PATTERNS,
  TOOL_ACTIVATE_NAME,
  erroredCallId,
  integerAtLeast,
  latestVisiblePluginMessage,
  reconcileStepMessage,
  replayActivations,
  sessionEvents,
  validatePagedToolPatterns,
} from './paging.mjs'

import { applyFactLedgerEvent, renderLedgerField } from './fact-ledger.mjs'

export const name = 'liangshen-working-context'

const MAX_TITLE_CHARS = 80

const MAX_TITLES = 3

function foldPlanMode(projection, event) {
  if (event?.type !== 'plan/mode' || typeof event.data?.active !== 'boolean') return projection
  projection.seen = true
  projection.active = event.data.active
  return projection
}

function foldTodos(current, event) {
  if (event?.type === 'turn/start') return undefined
  if (event?.type === 'todo/write' && Array.isArray(event.data?.todos)) return event.data.todos
  return current
}

function inProgressTitles(todos) {
  return (todos ?? [])
    .filter(item => item?.status === 'in_progress' && typeof item?.content === 'string' && item.content.trim() !== '')
    .map(item => item.content.trim())
}

export function planModeState(events) {
  const projection = { seen: false, active: false }
  for (const event of Array.isArray(events) ? events : []) foldPlanMode(projection, event)
  return projection
}

export function inProgressTodos(events) {
  let todos
  for (const event of Array.isArray(events) ? events : []) todos = foldTodos(todos, event)
  return inProgressTitles(todos)
}

function clipTitle(title) {
  if (title.length <= MAX_TITLE_CHARS) return title
  return `${title.slice(0, MAX_TITLE_CHARS - 3)}...`
}

/** Fold all fields and failed-call ids in one pass; skip activation replay when no activation exists. */
export function renderWorkingContext(events, options) {
  const patterns = options?.pagedToolPatterns ?? DEFAULT_PAGED_TOOL_PATTERNS
  const maxActive = options?.maxActiveNamespaces ?? DEFAULT_MAX_ACTIVE_NAMESPACES
  const idleReclaim = options?.idleReclaimSteps ?? DEFAULT_IDLE_RECLAIM_STEPS
  const list = Array.isArray(events) ? events : []
  const plan = { seen: false, active: false }
  const facts = []
  const errored = new Set()
  let todos
  let sawActivation = false
  for (const event of list) {
    foldPlanMode(plan, event)
    todos = foldTodos(todos, event)
    applyFactLedgerEvent(facts, event)
    const failedCallId = erroredCallId(event)
    if (failedCallId !== undefined) errored.add(failedCallId)
    if ((event?.type === 'tool/call' || event?.type === 'tool/ptc-dispatch') && event.data?.name === TOOL_ACTIVATE_NAME) {
      sawActivation = true
    }
  }

  const fields = []
  if (plan.seen) fields.push(`plan mode: ${plan.active ? 'on' : 'off'}`)

  if (sawActivation) {
    const { active } = replayActivations(list, maxActive, patterns, errored, idleReclaim)
    if (active.length > 0) fields.push(`active namespaces: ${[...active].sort().join(', ')}`)
  }

  const titles = inProgressTitles(todos)
  if (titles.length > 0) {
    const shown = titles.slice(0, MAX_TITLES).map(clipTitle)
    const rest = titles.length - shown.length
    fields.push(`in progress: ${shown.join('; ')}${rest > 0 ? `; +${rest} more` : ''}`)
  }

  const ledgerField = renderLedgerField(facts)
  if (ledgerField !== undefined) fields.push(ledgerField)

  return fields.length === 0 ? undefined : `[Working Context: ${fields.join(' | ')}]`
}

function isContextMessage(message) {
  const source = message?.source
  return source?.kind === name || (source?.kind === 'plugin' && source?.plugin === name)
}

export function createContextMessage(line) {
  return {
    id: globalThis.crypto.randomUUID(),
    role: 'user',
    content: [{ type: 'text', text: line }],
    source: { kind: name },
  }
}

export function apply(ctx, config) {
  const pagedToolPatterns = validatePagedToolPatterns(name, config?.pagedToolPatterns)
  const maxActiveNamespaces = integerAtLeast(
    name,
    config?.maxActiveNamespaces,
    'maxActiveNamespaces',
    1,
    DEFAULT_MAX_ACTIVE_NAMESPACES,
  )
  const idleReclaimSteps = integerAtLeast(
    name,
    config?.idleReclaimSteps,
    'idleReclaimSteps',
    0,
    DEFAULT_IDLE_RECLAIM_STEPS,
  )

  ctx.on('agent/pre-step', async (payload, next) => {
    const decision = await next()
    if (decision.kind !== 'enter') return decision
    const agent = payload?.agent
    if (agent?.session === undefined) return decision

    const line = renderWorkingContext(sessionEvents(agent.session), {
      pagedToolPatterns,
      maxActiveNamespaces,
      idleReclaimSteps,
    })

    // Inject nothing for an empty projection; shared reconciliation ages out the
    // stale published line under the same rules as the catalog message.
    return reconcileStepMessage(
      decision,
      latestVisiblePluginMessage(agent, isContextMessage),
      line,
      () => createContextMessage(line),
      isContextMessage,
    )
  }, { prepend: true })
}
