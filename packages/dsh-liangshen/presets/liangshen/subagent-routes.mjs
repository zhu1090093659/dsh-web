/**
 * Enforce the session route allowlist for explicit, inherited, and forked
 * delegations. Missing policy, registry, or probe data fails open.
 */

import { sessionEvents } from './paging.mjs'

export const name = 'liangshen-subagent-routes'

/**
 * `tools` must be injected because the row reads its guard seam and definition
 * probe; an undeclared read fails the preset load.
 */
export const inject = ['tools']

export const POLICY_EVENT = 'subagent/model-selection-policy'

export const DEFAULT_EXPLICIT_TOOLS = ['subagent']

/** `subagent_fork` exposes no route fields, so it is policed as inherit-only. */
export const DEFAULT_INHERIT_TOOLS = ['subagent_fork']

export const MAX_ANCESTOR_DEPTH = 8

export const MAX_POLICY_SCAN = 256

function asString(value) {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function asRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value : undefined
}

export function parseAllowedRoutes(data) {
  const record = asRecord(data)
  if (record === undefined) return undefined
  const entries = record['allowedModels']
  if (!Array.isArray(entries)) return undefined
  const routes = []
  for (const entry of entries) {
    const route = asRecord(entry)
    const provider = asString(route?.['provider'])
    const model = asString(route?.['model'])
    if (provider === undefined || model === undefined) return undefined
    routes.push({ provider, model })
  }
  return routes
}

/**
 * Scan only the early durable events for policy. An unreadable or absent log
 * means no policy, which is the fail-open result.
 */
export function policyRoutesOf(session) {
  if (session === undefined || session === null) return undefined
  if (typeof session.eventAt === 'function') {
    for (let seq = 0; seq < MAX_POLICY_SCAN; seq += 1) {
      let event
      try {
        event = session.eventAt(seq)
      } catch {
        return undefined
      }
      if (event === undefined) return undefined
      if (event?.type !== POLICY_EVENT) continue
      const routes = parseAllowedRoutes(event.data)
      if (routes !== undefined) return routes
    }
    return undefined
  }
  for (const event of sessionEvents(session).slice(0, MAX_POLICY_SCAN)) {
    if (event?.type !== POLICY_EVENT) continue
    const routes = parseAllowedRoutes(event.data)
    if (routes !== undefined) return routes
  }
  return undefined
}

function normalizeRoutes(entries) {
  if (!Array.isArray(entries)) return undefined
  const routes = []
  for (const entry of entries) {
    const route = asRecord(entry)
    const provider = asString(route?.['provider'])
    const model = asString(route?.['model'])
    if (provider === undefined || model === undefined) return undefined
    routes.push({ provider, model })
  }
  return routes
}

/** A mounted live service is authoritative; its failure fails open without stale-event fallback. */
export function liveServiceRoutes(service) {
  if (typeof service?.allowedRoutes !== 'function') {
    return { handled: false, routes: undefined }
  }
  let raw
  try {
    raw = service.allowedRoutes()
  } catch {
    return { handled: true, routes: undefined }
  }
  if (raw === undefined) return { handled: true, routes: undefined }
  return { handled: true, routes: normalizeRoutes(raw) }
}

export function liveServiceDefaultRoute(service) {
  if (typeof service?.defaultRoute !== 'function') return undefined
  let raw
  try {
    raw = service.defaultRoute()
  } catch {
    return undefined
  }
  const route = asRecord(raw)
  const provider = asString(route?.['provider'])
  const model = asString(route?.['model'])
  return provider !== undefined && model !== undefined ? { provider, model } : undefined
}

/**
 * Walk only delegation-created parent links so an unrelated parent session
 * cannot impose an allowlist on this agent.
 */
export function authorizedRoutesFor(agent, sessions) {
  let session = agent?.session
  for (let depth = 0; depth < MAX_ANCESTOR_DEPTH && session !== undefined; depth += 1) {
    const recorded = policyRoutesOf(session)
    if (recorded !== undefined) return recorded
    const header = asRecord(session?.header)
    if (header?.['origin'] !== 'subagent') return undefined
    const parentId = asString(header['parentSession'])
    if (parentId === undefined || typeof sessions?.get !== 'function') return undefined
    try {
      session = sessions.get(parentId)
    } catch {
      return undefined
    }
  }
  return undefined
}

/** The latest request header owns the inherited route after a model switch. */
export function inheritedRouteOf(agent) {
  let header
  try {
    header = typeof agent?.session?.requestHeader === 'function' ? agent.session.requestHeader() : undefined
  } catch {
    header = undefined
  }
  const config = asRecord(header?.config)
  const provider = asString(config?.['provider'])
  const model = asString(config?.['model'])
  if (provider !== undefined || model !== undefined) {
    return { provider, model, reasoningEffort: asString(config?.['reasoningEffort']) }
  }
  return { provider: asString(agent?.options?.provider), model: asString(agent?.options?.model) }
}

export function routesInclude(routes, provider, model) {
  return (Array.isArray(routes) ? routes : [])
    .some(route => route.provider === provider && route.model === model)
}

export function authorizedRoutesText(routes) {
  const list = Array.isArray(routes) ? routes : []
  if (list.length === 0) return 'no route is authorized (the Session allowlist is empty)'
  return list.map(route => `"${route.provider}/${route.model}"`).join(', ')
}

export function namedRouteOf(args) {
  const record = asRecord(args) ?? {}
  return { provider: asString(record['provider']), model: asString(record['model']) }
}

export function delegationModeOf(toolName, explicitToolNames, inheritToolNames) {
  if ((Array.isArray(inheritToolNames) ? inheritToolNames : []).includes(toolName)) return 'inherit'
  if ((Array.isArray(explicitToolNames) ? explicitToolNames : DEFAULT_EXPLICIT_TOOLS).includes(toolName)) return 'explicit'
  return undefined
}

function definitionDeclaresRouteFields(definition) {
  const parameters = asRecord(definition?.parameters)
  if (parameters === undefined) return undefined
  const properties = asRecord(parameters['properties'])
  if (properties !== undefined) {
    return properties['provider'] !== undefined || properties['model'] !== undefined
  }
  return parameters['provider'] !== undefined || parameters['model'] !== undefined
}

/**
 * Probe route fields per call because HMR can remount a tool. Prefer the
 * execution definition, then current root lookup, then the legacy registry API.
 */
export function routeParameterProbe(tools, agent, toolName, executionDefinition) {
  if (executionDefinition !== undefined) {
    const fromExec = definitionDeclaresRouteFields(executionDefinition)
    if (fromExec !== undefined) return fromExec
  }
  if (typeof tools?.get === 'function') {
    try {
      const definition = tools.get(toolName, agent)
      const fromGet = definitionDeclaresRouteFields(definition)
      if (fromGet !== undefined) return fromGet
    } catch {
    }
  }
  if (typeof tools?.definitions !== 'function') return undefined
  let definitions
  try {
    definitions = tools.definitions(agent)
  } catch {
    return undefined
  }
  const definition = (Array.isArray(definitions) ? definitions : []).find(entry => entry?.name === toolName)
  return definitionDeclaresRouteFields(definition)
}

export function overrideReason(toolName, provider, model, allowed) {
  return `subagent model selection: "${toolName}" keeps its child on the calling agent's route and has no provider/model fields, `
    + `so the route "${provider}/${model}" cannot be selected through it. Use a delegation tool that exposes `
    + `provider and model and pass one of ${authorizedRoutesText(allowed)}.`
}

export function inheritedReason(toolName, inherited, allowed) {
  const route = inherited.provider === undefined || inherited.model === undefined
    ? 'the calling agent\'s route'
    : `"${inherited.provider}/${inherited.model}"`
  return `subagent model selection: "${toolName}" keeps its child on ${route}, which this Session's allowlist `
    + `does not authorize, so it is unavailable for now. Its child cannot be re-routed, so either delegate through a `
    + `tool that exposes provider and model — passing one of ${authorizedRoutesText(allowed)} — or continue on an `
    + `authorized model for this Session, after which "${toolName}" works again.`
}

/** An unreadable inherited route is left to the harness rather than guessed. */
export function inheritedRouteDenial(agent, toolName, allowed) {
  const inherited = inheritedRouteOf(agent)
  if (inherited.provider !== undefined && inherited.model !== undefined
    && routesInclude(allowed, inherited.provider, inherited.model)) return undefined
  return inheritedReason(toolName, inherited, allowed)
}

export function missingPairReason(toolName, named, inherited, allowed) {
  const half = named.provider === undefined && named.model === undefined
    ? 'names no provider or model'
    : `names only ${named.provider === undefined ? 'model' : 'provider'}`
  return `subagent model selection: the call to "${toolName}" ${half}, so the child would run on `
    + `${inherited.provider === undefined || inherited.model === undefined ? 'the parent route' : `"${inherited.provider}/${inherited.model}"`}, `
    + `which this Session's allowlist does not authorize. Pass an authorized provider and model — ${authorizedRoutesText(allowed)} — `
    + `with an optional reasoning_effort.`
}

export function unauthorizedReason(toolName, provider, model, allowed) {
  return `subagent model selection: the model this call to "${toolName}" selected ("${provider}/${model}") is not on the `
    + `Session allowlist. Pass an authorized provider and model — ${authorizedRoutesText(allowed)} — with an optional reasoning_effort.`
}

export function delegationDenialReason(input) {
  const {
    agent, toolName, args, sessions,
    modelSelection,
    getModelSelection,
    explicitToolNames = DEFAULT_EXPLICIT_TOOLS,
    inheritToolNames = DEFAULT_INHERIT_TOOLS,
    probe,
  } = input ?? {}
  const mode = delegationModeOf(toolName, explicitToolNames, inheritToolNames)
  if (mode === undefined) return undefined
  const liveService = typeof getModelSelection === 'function' ? getModelSelection() : modelSelection
  const live = liveServiceRoutes(liveService)
  const allowed = live.handled ? live.routes : authorizedRoutesFor(agent, sessions)
  if (allowed === undefined) return undefined
  const named = namedRouteOf(args)
  const complete = named.provider !== undefined && named.model !== undefined
  if (mode === 'inherit') {
    if (complete) return overrideReason(toolName, named.provider, named.model, allowed)
    return inheritedRouteDenial(agent, toolName, allowed)
  }
  // A complete pair must still face the allowlist even when the scoped probe
  // cannot see route fields; otherwise a visible routed tool becomes impossible to call.
  const declares = probe?.(agent, toolName)
  if (declares === false) {
    if (!complete) return inheritedRouteDenial(agent, toolName, allowed)
  }
  if (!complete) {
    // An omitted route may use the configured default child route only when that
    // route is authorized by the active allowlist.
    if (named.provider === undefined && named.model === undefined) {
      const defaultRoute = liveServiceDefaultRoute(liveService)
      if (defaultRoute !== undefined && routesInclude(allowed, defaultRoute.provider, defaultRoute.model)) {
        return undefined
      }
    }
    return missingPairReason(toolName, named, inheritedRouteOf(agent), allowed)
  }
  if (!routesInclude(allowed, named.provider, named.model)) {
    return unauthorizedReason(toolName, named.provider, named.model, allowed)
  }
  return undefined
}

export function installSubagentRoutes(ctx, config = {}) {
  const tools = ctx?.tools
  if (typeof tools?.guard !== 'function') return undefined
  const explicitToolNames = Array.isArray(config.explicitTools) ? config.explicitTools : DEFAULT_EXPLICIT_TOOLS
  const inheritToolNames = Array.isArray(config.inheritTools) ? config.inheritTools : DEFAULT_INHERIT_TOOLS
  const sessions = typeof ctx?.get === 'function' ? ctx.get('sessions') : undefined
  const getModelSelection = typeof ctx?.get === 'function' ? () => ctx.get('subagentModelSelection') : undefined
  return tools.guard(execution => delegationDenialReason({
    agent: execution?.agent,
    toolName: execution?.name,
    args: execution?.arguments,
    sessions,
    getModelSelection,
    explicitToolNames,
    inheritToolNames,
    probe: (agent, toolName) => routeParameterProbe(tools, agent, toolName, execution?.definition),
  }))
}

export function apply(ctx, config = {}) {
  if (config.enabled === false) return
  ctx.effect(() => {
    const dispose = installSubagentRoutes(ctx, config)
    // A host without the guard seam keeps the harness's delegation behavior.
    return dispose ?? (() => undefined)
  }, 'liangshen: subagent route guard')
}
