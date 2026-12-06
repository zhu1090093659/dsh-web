/**
 * Activation is a durable call replayed by the catalog and working context.
 * The tool validates one namespace, applies LRU eviction, and reports it.
 */

import {
  DEFAULT_IDLE_RECLAIM_STEPS,
  DEFAULT_MAX_ACTIVE_NAMESPACES,
  integerAtLeast,
  namespaceOf,
  projectActivation,
  sessionEvents,
  validatePagedToolPatterns,
} from './paging.mjs'
import { pagedNamespacesFor } from './tool-catalog.mjs'

export const name = 'liangshen-tool-activate'

export const inject = ['tools']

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

  const scopedToolsOf = (agent) => {
    const agentCtx = agent?.ctx
    if (agentCtx === undefined || agentCtx === null) return undefined
    if (typeof agentCtx.get === 'function') {
      const bound = agentCtx.get('tools')
      if (bound !== undefined) return bound
    }
    try {
      return agentCtx.tools
    } catch {
      return undefined
    }
  }

  /** Read current schemas through the root-aware API, with legacy fallbacks. */
  const schemasFor = (agent) => {
    const candidates = [scopedToolsOf(agent), ctx.tools, ctx.get('tools')]
    for (const tools of candidates) {
      if (tools === undefined) continue
      if (typeof tools?.getAll === 'function') {
        try {
          const scoped = tools.getAll(agent)
          if (Array.isArray(scoped)) {
            const nonTransport = scoped.filter(entry => entry?.name && entry.name !== 'run_code')
            if (nonTransport.length > 0) return nonTransport
            // A PTC root scopes `getAll(agent)` to `run_code`; the unscoped root still
            // exposes the registrations paging covers.
            if (scoped.some(entry => entry?.name === 'run_code')) {
              const globalEntries = tools.getAll()
              if (Array.isArray(globalEntries)) {
                return globalEntries.filter(entry => entry?.name && entry.name !== 'run_code')
              }
            }
            return []
          }
        } catch {
        }
      }
      for (const method of ['schemas', 'sdkSchemas']) {
        if (typeof tools?.[method] !== 'function') continue
        try {
          const schemas = tools[method](agent)
          if (Array.isArray(schemas)) return schemas
        } catch {
        }
      }
    }
    return []
  }

  /**
   * Prefer the catalog's pre-restriction partition; scoped schema reads already
   * omit the paged names the activation tool must offer.
   */
  const pagedToolsOf = (agent) => {
    const paged = new Map()
    const published = pagedNamespacesFor(agent)
    if (published !== undefined && published.size > 0) {
      for (const [namespace, group] of published) {
        paged.set(namespace, group.map(tool => tool?.name).filter(toolName => typeof toolName === 'string').sort())
      }
      return paged
    }
    for (const schema of schemasFor(agent)) {
      const toolName = schema?.name
      if (typeof toolName !== 'string' || toolName === 'tool_activate') continue
      const owner = namespaceOf(toolName, pagedToolPatterns)
      if (owner === undefined) continue
      let group = paged.get(owner)
      if (group === undefined) {
        group = []
        paged.set(owner, group)
      }
      group.push(toolName)
    }
    for (const group of paged.values()) group.sort()
    return paged
  }

  ctx.tools.register({
    name: 'tool_activate',
    // This log-only meta-tool stays callable inside remote SSH execution environments.
    environment: 'independent',
    description: [
      `Load one paged tool namespace back into this session's reach — onto the wire, and the generated SDK along with it. The session catalog summarizes the paged namespaces; activating one makes its tools callable from the next request on.`,
      `At most ${maxActiveNamespaces} namespaces stay active at once: activating beyond the cap evicts the least recently used namespace back to the catalog summary.`,
      ...(idleReclaimSteps > 0 ? [`Idle namespaces (no successful call for ${idleReclaimSteps} steps) are reclaimed at the next activation or compaction, never mid-turn; a reclaimed namespace returns to the catalog summary and can be activated again.`] : []),
      'The target must be a paged, currently inactive namespace exactly as the catalog names it.',
    ].join('\n'),
    parameters: {
      type: 'object',
      properties: {
        namespace: {
          type: 'string',
          description: 'The paged namespace to activate, exactly as the catalog names it (for example "codegraph" for mcp__codegraph__* tools, or "task_board" for task_board_* tools).',
        },
      },
      required: ['namespace'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          text: { type: 'string' },
        },
        required: ['text'],
      },
      render: (_args, value) => [{ type: 'text', text: value.text }],
    },
    /** The handler only reads and reports; durable replay makes overlapping activations safe. */
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const namespace = args.namespace
      const agent = exec?.agent

      // Sort tool names so activation reports are deterministic.
      const paged = pagedToolsOf(agent)

      if (!paged.has(namespace)) {
        const available = [...paged.keys()].sort()
        throw new Error(`unknown paged namespace "${namespace}" — paged namespaces in this session: ${available.map(ns => `"${ns}"`).join(', ') || '(none)'}`)
      }

      // The harness logs the call before execution, so replay must exclude this
      // event when deciding whether the namespace is already active.
      const selfCallId = exec?.callId
      const events = sessionEvents(agent?.session).filter(event => !(
        event?.type === 'tool/call'
        && selfCallId !== undefined
        && event.data?.name === 'tool_activate'
        && String(event.data?.callId) === String(selfCallId)
      ))
      const projection = projectActivation(events, maxActiveNamespaces, pagedToolPatterns, namespace, idleReclaimSteps)
      if (projection.wasActive) {
        throw new Error(`namespace "${namespace}" is already active; its tools are on the wire`)
      }

      const tools = paged.get(namespace)
      const lines = [
        `Activated namespace "${namespace}" (${tools.length} tool${tools.length === 1 ? '' : 's'}): ${tools.join(', ')}.`,
        'Its tools are on the wire from the next request; call them directly by name.',
      ]
      for (const evicted of projection.evicted) {
        lines.push(`Least recently used namespace "${evicted}" was paged out (capacity ${maxActiveNamespaces}); its summary stays in the catalog and tool_activate can reload it.`)
      }
      for (const reclaimed of projection.reclaimed) {
        lines.push(`Idle namespace "${reclaimed}" was reclaimed (no successful call for ${idleReclaimSteps} steps); its summary stays in the catalog and tool_activate can reload it.`)
      }
      return { text: lines.join(' ') }
    },
  })
}
