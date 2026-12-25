/**
 * Deny coordinator-only tools to delegated children, foreground waits while
 * their children run, and execution or dispatch tools before plan approval.
 * `ctx.tools.guard()` keeps the declared tool surface and prompt prefix stable;
 * unreadable host facts fail open.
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

/**
 * Read-only, clarification, plan-review, and outer PTC shell names admitted
 * while plan mode is active. Every other tool name is refused by default;
 * `str_replace_editor` additionally passes only for `command: 'view'`.
 */
export const DEFAULT_PLAN_READONLY_TOOLS = Object.freeze([
  'run_code',
  'read',
  'read_image',
  'grep',
  'glob',
  'web_search',
  'web_fetch',
  'skill',
  'session_search',
  'session_event_search',
  'session_trace',
  'session_event_trace',
  'session_event_read',
  'list_agents',
  'cache_warmup_result',
  'fact_register',
  'dispatch_ledger',
  'ask_user_question',
  'exit_plan_mode',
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

function agentContextOf(agent) {
  const caller = asRecord(agent)
  if (caller === undefined) return undefined
  try {
    return caller['ctx']
  } catch {
    return undefined
  }
}

function readPlanModeOn(contextLike) {
  const context = asRecord(contextLike)
  if (context === undefined) return undefined
  const viaGet = readService(context, 'planMode')
  if (asRecord(viaGet) !== undefined) return viaGet
  try {
    const direct = context['planMode']
    return asRecord(direct) !== undefined ? direct : undefined
  } catch {
    return undefined
  }
}

/**
 * Preset planMode lives in an isolated group realm that ordinary ctx/agent.ctx
 * lookup does not enter; agentPresets.serviceFor reaches the preset controller
 * that owns LiangShen /plan and exit_plan_mode pending intents.
 */
function presetPlanModeService(agent, ctx) {
  if (asRecord(agent) === undefined) return undefined
  const presets = readService(ctx, 'agentPresets') ?? readService(agentContextOf(agent), 'agentPresets')
  const serviceFor = asRecord(presets)?.['serviceFor']
  if (typeof serviceFor !== 'function') return undefined
  try {
    const service = presets.serviceFor(agent, 'planMode')
    return asRecord(service) !== undefined ? service : undefined
  } catch {
    return undefined
  }
}

function effectiveStateOf(source, agent) {
  try {
    if (asRecord(source) === undefined || typeof source['get'] !== 'function') return undefined
    const state = asRecord(source['get'](agent))
    if (state === undefined) return undefined
    if (typeof state['pending'] === 'boolean') return state['pending']
    if (typeof state['active'] === 'boolean') return state['active']
    return undefined
  } catch {
    return undefined
  }
}

/**
 * Source order: preset-isolated planMode, agent.ctx, then ctx.get. Each source
 * computes its own pending ?? active and the first valid boolean wins; pending
 * flags are never compared across sources because Host and preset controllers
 * keep separate pendingIntents that can hold opposite stale values. Unreadable
 * sources fall through to the next source, and all-unreadable fails open.
 */
export function planModeEffectiveActive(agent, ctx) {
  const sources = [
    presetPlanModeService(agent, ctx),
    readPlanModeOn(agentContextOf(agent)),
    readPlanModeOn(ctx),
  ]
  const seen = []
  for (const source of sources) {
    if (asRecord(source) === undefined || seen.includes(source)) continue
    seen.push(source)
    const effective = effectiveStateOf(source, agent)
    if (effective !== undefined) return effective
  }
  return undefined
}

function planToolAllowed(toolName, args, readonlyTools) {
  if (toolName === 'str_replace_editor') {
    return asRecord(args)?.['command'] === 'view'
  }
  return asArray(readonlyTools).includes(toolName)
}

function planApprovalDenial(toolName) {
  return `PLAN_APPROVAL_REQUIRED: "${toolName}" is refused while plan mode is active before plan approval. `
    + 'Use read-only inspection tools (str_replace_editor only with command "view"), ask_user_question, or exit_plan_mode. '
    + 'Write, shell, worktree, terminal, and delegation or team tools unlock after exit_plan_mode is approved or the user switches plan mode off.'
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
    planReadonlyTools = DEFAULT_PLAN_READONLY_TOOLS,
    planApprovalGate = true,
    hasRunningChildren,
  } = asRecord(input) ?? {}
  if (typeof toolName !== 'string') return undefined

  if (asArray(coordinatorTools).includes(toolName) && isDelegatedCaller(agent, ctx)) {
    return delegatedCallerDenial(toolName)
  }

  if (planApprovalGate !== false && planModeEffectiveActive(agent, ctx) === true && !planToolAllowed(toolName, args, planReadonlyTools)) {
    return planApprovalDenial(toolName)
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
  const planReadonlyTools = Array.isArray(config?.planReadonlyTools)
    ? config.planReadonlyTools
    : DEFAULT_PLAN_READONLY_TOOLS
  const planApprovalGate = config?.planApprovalGate !== false
  const dispose = register.call(tools, execution => dispatchDenialReason({
    agent: execution?.agent,
    toolName: execution?.name,
    args: execution?.arguments,
    ctx,
    coordinatorTools,
    shellTools,
    planReadonlyTools,
    planApprovalGate,
  }))
  return typeof dispose === 'function' ? dispose : () => undefined
}

/**
 * The row's `enabled` key turns off the whole guard. `planApprovalGate: false`
 * lifts only the plan-approval check; delegated-caller and sleep guards stay on.
 */
export function apply(ctx, config = {}) {
  if (config?.enabled === false) return
  ctx.effect(
    () => installDispatchGuard(ctx, config) ?? (() => undefined),
    'liangshen: dispatch execution guard',
  )
}
