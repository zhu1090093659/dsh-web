/**
 * Deny coordinator-only tools to delegated children and foreground waits while
 * their children run. `ctx.tools.guard()` keeps the declared tool surface and
 * prompt prefix stable; unreadable host facts fail open.
 */

export const name = 'liangshen-dispatch-guard'

/**
 * Declare only `tools`; optional agent services are read through `ctx.get()`
 * so a host without them still mounts the guard.
 */
export const inject = ['tools']

export const DEFAULT_COORDINATOR_TOOLS = Object.freeze([
  'ask_user_question',
  'enter_plan_mode',
  'leave_plan_mode',
  'exit_plan_mode',
  'create_goal',
  'update_goal',
  'present',
])

export const DEFAULT_SHELL_TOOLS = Object.freeze([
  'bash',
  'pwsh',
  'win_bash',
])

/** Unrecognized statements pass; only an exact pure-wait statement is denied. */
const WAIT_COMMAND_PATTERN = /^(?:sleep\s+\d+(?:\.\d+)?[smhd]?|Start-Sleep\s+(?:-(?:Seconds|Milliseconds|s|m)\s+)?\d+(?:\.\d+)?|timeout(?:\.exe)?\s+(?:\/t\s+)?\d+(?:\s+\/nobreak)?|ping(?:\.exe)?\s+-n\s+\d+\s+(?:127\.0\.0\.1|localhost))$/i

const NOOP_COMMAND_PATTERN = /^(?:echo\b.*|Write-Host\b.*|Write-Output\b.*|true|:)$/i

const COMMENT_COMMAND_PATTERN = /^#/

function asRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value : undefined
}

function asArray(value) {
  return Array.isArray(value) ? value : []
}

function idOf(value) {
  const record = asRecord(value)
  return typeof record?.['id'] === 'string' ? record['id'] : undefined
}

/**
 * Optional services must be read through `ctx.get()`; direct property access
 * throws without `inject` and would break tool calls.
 */
function readService(ctx, serviceName) {
  const reader = asRecord(ctx)?.['get']
  if (typeof reader !== 'function') return undefined
  try {
    return reader.call(ctx, serviceName)
  } catch {
    return undefined
  }
}

function rootsOf(agents) {
  const roots = asRecord(agents)?.['roots']
  if (typeof roots !== 'function') return undefined
  try {
    const listed = roots.call(agents)
    return Array.isArray(listed) ? listed : undefined
  } catch {
    return undefined
  }
}

/**
 * Prefer durable subagent lineage, then the live root set. Missing or stale
 * identity data returns false so the coordinator is never misclassified.
 */
export function isDelegatedCaller(agent, ctx) {
  const caller = asRecord(agent)
  if (caller === undefined) return false
  const header = asRecord(asRecord(caller['session'])?.['header'])
  if (header?.['origin'] === 'subagent') return true

  const agents = readService(ctx, 'agents')
  const id = idOf(caller)
  const get = asRecord(agents)?.['get']
  if (id !== undefined && typeof get === 'function') {
    let live
    try {
      live = get.call(agents, id)
    } catch {
      live = undefined
    }
    if (live !== agent) return false
  }

  const roots = asRecord(agents) === undefined ? undefined : rootsOf(agents)
  if (roots !== undefined) return !roots.includes(agent)

  const subagents = readService(ctx, 'subagents')
  const rootOf = asRecord(subagents)?.['rootOf']
  if (typeof rootOf === 'function') {
    try {
      const root = rootOf.call(subagents, agent)
      if (asRecord(root) !== undefined) return root !== agent
    } catch {
      return false
    }
  }
  return false
}

function isNoopStatement(statement) {
  return NOOP_COMMAND_PATTERN.test(statement) || COMMENT_COMMAND_PATTERN.test(statement)
}

/**
 * A command is a pure wait only when every statement waits or is harmless;
 * any real work must pass through.
 */
export function isPureSleepCommand(command) {
  if (typeof command !== 'string') return false
  const statements = command
    .split(/;|&&|\n/u)
    .map(statement => statement.trim())
    .filter(statement => statement.length > 0)
  if (statements.length === 0) return false
  let sawWait = false
  for (const statement of statements) {
    if (WAIT_COMMAND_PATTERN.test(statement)) {
      sawWait = true
      continue
    }
    if (!isNoopStatement(statement)) return false
  }
  return sawWait
}

/**
 * Host generations expose scoped and unscoped list signatures; try them in
 * compatibility order and accept the first defined result.
 */
function callList(fn, self, agent, scoped = true) {
  if (typeof fn !== 'function') return undefined
  const attempts = scoped ? [[agent, 'children'], [agent], []] : [[], [agent]]
  for (const args of attempts) {
    try {
      const listed = fn.apply(self, args)
      if (listed !== undefined) return listed
    } catch {
    }
  }
  return undefined
}

function entriesOf(listed) {
  if (Array.isArray(listed)) return listed.filter(entry => asRecord(entry) !== undefined)
  const record = asRecord(listed)
  if (record === undefined) return []
  const entries = []
  for (const key of ['children', 'agents', 'entries', 'list']) {
    const candidate = record[key]
    if (!Array.isArray(candidate)) continue
    for (const entry of candidate) {
      if (asRecord(entry) !== undefined) entries.push(entry)
    }
  }
  return entries
}

function injectedHasRunningChildren(ctx) {
  if (asRecord(ctx) === undefined) return undefined
  let injected
  try {
    injected = ctx['hasRunningChildren']
  } catch {
    return undefined
  }
  return typeof injected === 'function' ? injected : undefined
}

function sessionIdOf(agent) {
  return idOf(asRecord(asRecord(agent)?.['session'])?.['header'])
}

/**
 * Any running direct child denies a foreground wait. Every unreadable probe
 * returns false because this check may only add a denial.
 */
export function hasRunningChildSubagent(agent, ctx) {
  const caller = asRecord(agent)
  if (caller === undefined) return false

  const injected = injectedHasRunningChildren(ctx)
  if (injected !== undefined) {
    try {
      return injected(agent) === true
    } catch {
      return false
    }
  }

  const subagents = readService(ctx, 'subagents')
  if (asRecord(subagents) !== undefined) {
    const listed = callList(asRecord(subagents)?.['list'], subagents, agent)
    if (entriesOf(listed).some(entry => entry['status'] === 'running')) return true
  }

  const agents = readService(ctx, 'agents')
  if (asRecord(agents) !== undefined) {
    const listed = callList(asRecord(agents)?.['list'], agents, agent, false)
    const parentIds = new Set()
    const ownId = idOf(caller)
    if (ownId !== undefined) parentIds.add(ownId)
    const headerId = sessionIdOf(caller)
    if (headerId !== undefined) parentIds.add(headerId)
    const running = entriesOf(listed).some((entry) => {
      const active = entry['status'] === 'running' || entry['running'] === true
      if (!active) return false
      const directParent = typeof entry['parent'] === 'string'
        ? entry['parent']
        : asRecord(asRecord(entry['session'])?.['header'])?.['parentSession']
      return typeof directParent === 'string' && parentIds.has(directParent)
    })
    if (running) return true
  }

  return false
}

function delegatedCallerDenial(toolName) {
  return `DELEGATED_CALLER: "${toolName}" is a dispatch-level tool and a delegated subagent must not call it directly. `
    + 'Report back to the dispatcher instead: include status: "hand_back" or status: "blocked" '
    + 'and the unresolved question or decision in your report, and let the dispatcher act on it.'
}

function activeChildSleepDenial() {
  return 'ACTIVE_CHILD_SLEEP_FORBIDDEN: a child subagent is still running, so sleeping to wait for it is not allowed. '
    + 'End your turn now and let the built-in subagent completion notification wake you.'
}

export function dispatchDenialReason(input) {
  const {
    agent, toolName, args, ctx,
    coordinatorTools = DEFAULT_COORDINATOR_TOOLS,
    shellTools = DEFAULT_SHELL_TOOLS,
    hasRunningChildren,
  } = asRecord(input) ?? {}
  if (typeof toolName !== 'string') return undefined

  if (asArray(coordinatorTools).includes(toolName) && isDelegatedCaller(agent, ctx)) {
    return delegatedCallerDenial(toolName)
  }

  if (asArray(shellTools).includes(toolName)) {
    const command = asRecord(args)?.['command']
    const background = asRecord(args)?.['run_in_background'] === true
    // Background commands do not block the caller, so they are not waits.
    if (!background && isPureSleepCommand(command)) {
      let running = false
      try {
        running = typeof hasRunningChildren === 'function'
          ? hasRunningChildren(agent) === true
          : hasRunningChildSubagent(agent, ctx)
      } catch {
        running = false
      }
      if (running) return activeChildSleepDenial()
    }
  }

  return undefined
}

export function installDispatchGuard(ctx, config = {}) {
  let tools
  try {
    tools = asRecord(ctx)?.['tools']
  } catch {
    tools = undefined
  }
  const register = asRecord(tools)?.['guard']
  if (typeof register !== 'function') return undefined
  const coordinatorTools = Array.isArray(config?.coordinatorTools)
    ? config.coordinatorTools
    : DEFAULT_COORDINATOR_TOOLS
  const shellTools = Array.isArray(config?.shellTools) ? config.shellTools : DEFAULT_SHELL_TOOLS
  const dispose = register.call(tools, execution => dispatchDenialReason({
    agent: execution?.agent,
    toolName: execution?.name,
    args: execution?.arguments,
    ctx,
    coordinatorTools,
    shellTools,
  }))
  return typeof dispose === 'function' ? dispose : () => undefined
}

/**
 * The row's `enabled` key is the off switch; guards are composition policy,
 * not settings-card features.
 */
export function apply(ctx, config = {}) {
  if (config?.enabled === false) return
  ctx.effect(
    () => installDispatchGuard(ctx, config) ?? (() => undefined),
    'liangshen: dispatch execution guard',
  )
}
