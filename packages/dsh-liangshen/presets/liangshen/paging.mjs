/**
 * Activation state replays from durable events. Idle expiry is applied only
 * at activation or compaction boundaries so reclaim never adds a prompt-prefix
 * cache rebuild.
 */

export const DEFAULT_PAGED_TOOL_PATTERNS = ['mcp__*', 'browser_*', 'task_board_*', 'team_*', 'squad*', 'ui_*', 'ssh_*']

export const DEFAULT_MAX_ACTIVE_NAMESPACES = 3

export const DEFAULT_IDLE_RECLAIM_STEPS = 0

export const TOOL_ACTIVATE_NAME = 'tool_activate'

/**
 * Official on-demand MCP loaders manage their own progressive loading and
 * must stay resident instead of being paged twice.
 */
export const MCP_ON_DEMAND_LOADER_RE = /^mcp__(.+)__load_tools$/

export function mcpOnDemandServerOf(name) {
  if (typeof name !== 'string') return undefined
  const match = MCP_ON_DEMAND_LOADER_RE.exec(name)
  return match !== null && match[1].length > 0 ? match[1] : undefined
}

export function isMcpOnDemandLoader(name) {
  return mcpOnDemandServerOf(name) !== undefined
}

export function integerAtLeast(plugin, value, field, minimum, fallback) {
  if (value === undefined) return fallback
  if (!Number.isInteger(value) || value < minimum) {
    throw new TypeError(`${plugin}: ${field} must be an integer >= ${minimum}`)
  }
  return value
}

/** Reject a head-less `*`; namespace derivation requires a literal family head. */
export function validatePagedToolPatterns(plugin, value, fallback = DEFAULT_PAGED_TOOL_PATTERNS) {
  if (value === undefined) return fallback
  if (!Array.isArray(value)) {
    throw new TypeError(`${plugin}: pagedToolPatterns must be an array of prefix patterns`)
  }
  return value.map((entry) => {
    if (typeof entry !== 'string' || entry.trim() === '') {
      throw new TypeError(`${plugin}: pagedToolPatterns entries must be non-empty strings`)
    }
    if (!entry.endsWith('*') || entry.slice(0, -1).includes('*') || entry.slice(0, -1).trim() === '') {
      throw new TypeError(`${plugin}: pagedToolPatterns entries must be prefix patterns ending in one trailing "*"`)
    }
    return entry
  })
}

/**
 * MCP heads ending in `__` use the first tool-name segment; other heads drop
 * one trailing `_` and name the plugin family literally.
 */
export function patternNamespace(name, pattern) {
  if (typeof name !== 'string' || typeof pattern !== 'string' || !pattern.endsWith('*')) return undefined
  if (isMcpOnDemandLoader(name)) return undefined
  const prefix = pattern.slice(0, -1)
  if (!name.startsWith(prefix)) return undefined
  const rest = name.slice(prefix.length)
  if (rest === '') return undefined
  const namespace = prefix.endsWith('__')
    ? rest.split('__')[0]
    : prefix.endsWith('_') ? prefix.slice(0, -1) : prefix
  return namespace === '' ? undefined : namespace
}

export function namespaceOf(name, patterns) {
  for (const pattern of Array.isArray(patterns) ? patterns : []) {
    const namespace = patternNamespace(name, pattern)
    if (namespace !== undefined) return namespace
  }
  return undefined
}

/** Sort inactive namespaces so identical surfaces render byte-identical text. */
export function partitionWireTools(tools, patterns, activeNamespaces) {
  const resident = []
  const inactive = new Map()
  const active = activeNamespaces instanceof Set ? activeNamespaces : new Set(activeNamespaces ?? [])
  const list = Array.isArray(tools) ? tools : []
  const onDemandMcpServers = new Set()
  for (const tool of list) {
    const server = mcpOnDemandServerOf(tool?.name)
    if (server !== undefined) onDemandMcpServers.add(server)
  }
  for (const tool of list) {
    const toolName = tool?.name
    if (typeof toolName === 'string' && toolName.startsWith('mcp__')) {
      const server = toolName.slice('mcp__'.length).split('__')[0]
      if (server !== '' && onDemandMcpServers.has(server)) {
        resident.push(tool)
        continue
      }
    }
    const namespace = namespaceOf(toolName, patterns)
    if (namespace === undefined || active.has(namespace)) {
      resident.push(tool)
      continue
    }
    let group = inactive.get(namespace)
    if (group === undefined) {
      group = []
      inactive.set(namespace, group)
    }
    group.push(tool)
  }
  const sorted = new Map([...inactive.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)))
  return { resident, inactive: sorted }
}

/**
 * The restriction uses the wire partition and never withholds the reserved
 * transport, so paging cannot remove `run_code`.
 */
export function withheldToolNames(tools, patterns, activeNamespaces, reserved = ['run_code']) {
  const blocked = new Set(reserved)
  const names = []
  for (const group of partitionWireTools(tools, patterns, activeNamespaces).inactive.values()) {
    for (const tool of group) {
      if (typeof tool?.name !== 'string' || tool.name === '') continue
      if (blocked.has(tool.name)) continue
      names.push(tool.name)
    }
  }
  return names.sort()
}

export function inactiveNamespaces(tools, patterns, activeNamespaces) {
  return partitionWireTools(tools, patterns, activeNamespaces).inactive
}

function callArguments(data) {
  let args = data?.arguments
  if (typeof args === 'string') {
    try {
      args = JSON.parse(args)
    } catch {
      return undefined
    }
  }
  return args !== null && typeof args === 'object' ? args : undefined
}

/** One failure predicate keeps replay and phase logic from disagreeing. */
export function resultIsError(data) {
  if (data?.error !== undefined && data?.error !== null) return true
  const message = data?.message
  if (message?.isError === true) return true
  const blocks = Array.isArray(message?.content) ? message.content : []
  return blocks.some(block => block?.isError === true)
}

export function erroredCallId(event) {
  if (event?.type !== 'tool/result' || !resultIsError(event.data)) return undefined
  const callId = event.data?.message?.source?.callId ?? event.data?.callId
  return callId === undefined ? undefined : String(callId)
}

function failedCallIdsOf(events) {
  const errored = new Set()
  for (const event of events) {
    const callId = erroredCallId(event)
    if (callId !== undefined) errored.add(callId)
  }
  return errored
}

/**
 * Replay and activation projection share one fold. Expiry applies only at an
 * activation touch or `compaction/end`; logs without `step/start` never reclaim.
 */
function pagingFold(capacity, patterns, idleReclaimSteps, errored) {
  const active = []
  const evicted = []
  const reclaimed = []
  const lastUse = new Map()
  let step = 0

  const reclaimExpired = () => {
    if (idleReclaimSteps <= 0) return
    for (let index = 0; index < active.length;) {
      const namespace = active[index]
      const used = lastUse.get(namespace)
      if (used !== undefined && step - used >= idleReclaimSteps) {
        reclaimed.push(namespace)
        active.splice(index, 1)
      } else {
        index += 1
      }
    }
  }
  const reorder = (namespace) => {
    const index = active.indexOf(namespace)
    if (index >= 0) active.splice(index, 1)
    active.push(namespace)
  }
  const activate = (namespace) => {
    // Refresh the activated namespace before reclaim so it cannot expire itself.
    lastUse.set(namespace, step)
    reclaimExpired()
    reorder(namespace)
    while (active.length > capacity) evicted.push(active.shift())
  }
  const use = (namespace) => {
    // Ordinary use refreshes recency only; reclaim here would add a prefix rebuild.
    lastUse.set(namespace, step)
    reorder(namespace)
  }
  const applyEvent = (event) => {
    if (event?.type === 'step/start') {
      step += 1
      return
    }
    if (event?.type === 'compaction/end') {
      reclaimExpired()
      return
    }
    // PTC records nested calls as `tool/ptc-dispatch`; replay both that shape and
    // top-level `tool/call`, including recency refreshes for active families.
    if (event?.type === 'tool/ptc-dispatch') {
      const dispatch = event.data
      if (dispatch?.isError === true) return
      if (dispatch?.name === TOOL_ACTIVATE_NAME) {
        const namespace = callArguments(dispatch)?.namespace
        if (typeof namespace === 'string' && namespace !== '') activate(namespace)
        return
      }
      const namespace = namespaceOf(dispatch?.name, patterns)
      if (namespace !== undefined && active.includes(namespace)) use(namespace)
      return
    }
    if (event?.type !== 'tool/call') return
    const data = event.data
    if (data?.callId !== undefined && errored.has(String(data.callId))) return
    if (data?.name === TOOL_ACTIVATE_NAME) {
      const namespace = callArguments(data)?.namespace
      if (typeof namespace === 'string' && namespace !== '') activate(namespace)
      return
    }
    const namespace = namespaceOf(data?.name, patterns)
    if (namespace !== undefined && active.includes(namespace)) use(namespace)
  }
  return { active, evicted, reclaimed, activate, applyEvent }
}

export function replayActivations(events, capacity = DEFAULT_MAX_ACTIVE_NAMESPACES, patterns = DEFAULT_PAGED_TOOL_PATTERNS, failedCallIds, idleReclaimSteps = DEFAULT_IDLE_RECLAIM_STEPS) {
  const list = Array.isArray(events) ? events : []
  const errored = failedCallIds instanceof Set ? failedCallIds : failedCallIdsOf(list)
  const fold = pagingFold(capacity, patterns, idleReclaimSteps, errored)
  for (const event of list) fold.applyEvent(event)
  return { active: fold.active, evicted: fold.evicted }
}

/** Project the same transition the next replay applies so reports cannot diverge. */
export function projectActivation(events, capacity, patterns, namespace, idleReclaimSteps = DEFAULT_IDLE_RECLAIM_STEPS, failedCallIds) {
  const list = Array.isArray(events) ? events : []
  const errored = failedCallIds instanceof Set ? failedCallIds : failedCallIdsOf(list)
  const fold = pagingFold(capacity, patterns, idleReclaimSteps, errored)
  for (const event of list) fold.applyEvent(event)
  const wasActive = fold.active.includes(namespace)
  const evictedBefore = fold.evicted.length
  const reclaimedBefore = fold.reclaimed.length
  fold.activate(namespace)
  return {
    wasActive,
    active: fold.active,
    evicted: fold.evicted.slice(evictedBefore),
    reclaimed: fold.reclaimed.slice(reclaimedBefore),
  }
}

/** An unreadable event source contributes an empty log so the step can continue. */
export function sessionEvents(session) {
  if (Array.isArray(session?.events)) return session.events
  if (typeof session?.snapshotEvents === 'function') {
    try {
      const snapshot = session.snapshotEvents()
      if (Array.isArray(snapshot)) return snapshot
    } catch {
    }
  }
  return []
}

export function textOf(message) {
  const blocks = Array.isArray(message?.content) ? message.content : []
  return blocks
    .filter(block => block?.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('\n')
}

/** A logged but compacted message is published; visibility decides whether to resend it. */
export function latestVisiblePluginMessage(agent, matcher) {
  const session = agent?.session
  if (typeof matcher !== 'function') return { published: false }
  const events = sessionEvents(session)
  const nodes = session?.surface?.nodes
  let published = false
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event?.type !== 'user/message' || !matcher(event.data)) continue
    published = true
    const visible = !Array.isArray(nodes) || typeof event.seq !== 'number' || nodes.lastIndexOf(event.seq) !== -1
    if (visible) return { published, text: textOf(event.data) }
  }
  return { published }
}

/** Publish changes, keep the current copy, and remove stale duplicates exactly once. */
export function reconcileStepMessage(decision, history, candidate, createMessage, isMatch) {
  const messages = Array.isArray(decision?.messages) ? decision.messages : undefined
  if (messages === undefined || typeof isMatch !== 'function') return decision
  const existing = messages.find(isMatch)
  const drop = () => (existing === undefined
    ? decision
    : { ...decision, messages: messages.filter(message => message.id !== existing.id) })
  if (candidate === undefined || history?.text === candidate) return drop()
  if (existing !== undefined && textOf(existing) === candidate) return decision
  const message = typeof createMessage === 'function' ? createMessage() : undefined
  if (message === undefined || message === null) return drop()
  if (existing === undefined) return { ...decision, messages: [...messages, message] }
  return { ...decision, messages: messages.map(item => (item.id === existing.id ? message : item)) }
}

export function summarizeInactive(inactive, describe) {
  const summaries = []
  for (const [namespace, tools] of inactive instanceof Map ? inactive : []) {
    const sorted = [...tools].sort((a, b) => (a?.name < b?.name ? -1 : a?.name > b?.name ? 1 : 0))
    const first = sorted[0]
    summaries.push({
      namespace,
      count: sorted.length,
      sample: typeof first?.name === 'string' ? first.name : '',
      description: typeof describe === 'function' ? describe(first?.description) : '',
    })
  }
  return summaries
}
