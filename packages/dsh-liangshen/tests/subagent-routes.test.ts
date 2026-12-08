import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_EXPLICIT_TOOLS,
  DEFAULT_INHERIT_TOOLS,
  POLICY_EVENT,
  apply,
  authorizedRoutesFor,
  delegationDenialReason,
  delegationModeOf,
  inheritedRouteOf,
  inject,
  installSubagentRoutes,
  name,
  namedRouteOf,
  parseAllowedRoutes,
  policyRoutesOf,
  routeParameterProbe,
  routesInclude,
} from '../presets/liangshen/subagent-routes.mjs'

const ROUTES = [{ provider: 'alpha', model: 'a1' }, { provider: 'beta', model: 'b1' }]
const PARENT_ROUTE = { provider: 'alpha', model: 'a1' }
const OFF_LIST_ROUTE = { provider: 'gamma', model: 'g1' }

function policedSession(routes = ROUTES) {
  return { events: [{ type: POLICY_EVENT, data: { allowedModels: routes } }] }
}

function unpolicedSession() {
  return { events: [{ type: 'plan/mode', data: { mode: 'off' } }] }
}

function agentAt(route, session = policedSession()) {
  return { session, options: route, headerRoute: undefined }
}

function agentWithHeader(route, session = policedSession()) {
  return {
    session: { ...session, requestHeader: () => ({ config: route }) },
    options: OFF_LIST_ROUTE,
  }
}

function callArgs(route) {
  return route === undefined ? {} : { provider: route.provider, model: route.model }
}

describe('liangshen-subagent-routes', () => {
  it('operator sees the plugin register under its loader name', () => {
    // Given the preset row, When the plugin loads, Then it carries the name the
    // Given the preset row, When the plugin loads, Then it carries the name the
    // Given the preset row, When the plugin loads, Then it carries the name the
    expect(name).toBe('liangshen-subagent-routes')
    // `tools` must be injected; an undeclared read fails the preset load audit.
    expect(inject).toEqual(['tools'])
    expect(DEFAULT_EXPLICIT_TOOLS).toEqual(['subagent'])
    expect(DEFAULT_INHERIT_TOOLS).toEqual(['subagent_fork'])
  })

  it('operator parses only a well-formed allowedModels payload', () => {
    // Given policy payloads, When they are parsed, Then a complete route list
    // Given policy payloads, When they are parsed, Then a complete route list
    // Given policy payloads, When they are parsed, Then a complete route list
    expect(parseAllowedRoutes({ allowedModels: ROUTES })).toEqual(ROUTES)
    expect(parseAllowedRoutes({ allowedModels: [] })).toEqual([])
    expect(parseAllowedRoutes({ allowedModels: [{ provider: 'alpha' }] })).toBeUndefined()
    expect(parseAllowedRoutes({ allowedModels: [null] })).toBeUndefined()
    expect(parseAllowedRoutes(undefined)).toBeUndefined()
  })

  it('operator reads the policy from either durable log shape', () => {
    // Given a policy event, When the log is read through the events array and
    // Given a policy event, When the log is read through the events array and
    // through the seq reader, Then both report the same routes.
    expect(policyRoutesOf(policedSession())).toEqual(ROUTES)
    const bySeq = {
      eventAt: (seq: number) => [{ type: 'turn/start', data: {} }, { type: POLICY_EVENT, data: { allowedModels: ROUTES } }][seq],
    }
    expect(policyRoutesOf(bySeq)).toEqual(ROUTES)
    expect(policyRoutesOf(unpolicedSession())).toBeUndefined()
    expect(policyRoutesOf({})).toBeUndefined()
  })

  it('operator inherits the nearest ancestor allowlist through the delegation chain', () => {
    // Given a child session created by a delegation, When the guard resolves its
    // Given a child session created by a delegation, When the guard resolves its
    // policy, Then it walks to the parent that recorded one.
    const parent = policedSession()
    const child = { events: [], header: { origin: 'subagent', parentSession: 'parent-1' } }
    const sessions = { get: (id: string) => (id === 'parent-1' ? parent : undefined) }
    expect(authorizedRoutesFor({ session: child }, sessions)).toEqual(ROUTES)
    const unrelated = { events: [], header: { origin: 'user', parentSession: 'parent-1' } }
    expect(authorizedRoutesFor({ session: unrelated }, sessions)).toBeUndefined()
    expect(authorizedRoutesFor({ session: child }, undefined)).toBeUndefined()
  })

  it('operator reads the inherited route from the header before the creation options', () => {
    // Given a mid-session model switch, When the inherited route is read, Then
    // Given a mid-session model switch, When the inherited route is read, Then
    // Given a mid-session model switch, When the inherited route is read, Then
    expect(inheritedRouteOf(agentWithHeader(OFF_LIST_ROUTE))).toEqual({ ...OFF_LIST_ROUTE, reasoningEffort: undefined })
    expect(inheritedRouteOf(agentAt(PARENT_ROUTE))).toEqual({ ...PARENT_ROUTE, reasoningEffort: undefined })
    const headerless = { session: { requestHeader: () => ({ config: {} }) }, options: PARENT_ROUTE }
    expect(inheritedRouteOf(headerless).provider).toBe(PARENT_ROUTE.provider)
  })

  it('operator leaves every delegation alone while no policy was recorded', () => {
    // Given an unpoliced session, When each delegation shape is checked, Then
    // Given an unpoliced session, When each delegation shape is checked, Then
    // Given an unpoliced session, When each delegation shape is checked, Then
    const agent = agentAt(OFF_LIST_ROUTE, unpolicedSession())
    for (const toolName of ['subagent', 'subagent_fork']) {
      expect(delegationDenialReason({ agent, toolName, args: {}, sessions: undefined })).toBeUndefined()
    }
    expect(delegationDenialReason({ agent, toolName: 'read', args: {}, sessions: undefined })).toBeUndefined()
  })

  it('operator forks on the inherited route while it is authorized', () => {
    // Given a policy that authorizes the caller's own route, When a fork names
    // Given a policy that authorizes the caller's own route, When a fork names
    // no route, Then it runs: the guard polices the route, not the tool.
    expect(delegationDenialReason({
      agent: agentAt(PARENT_ROUTE), toolName: 'subagent_fork', args: {}, sessions: undefined,
    })).toBeUndefined()
  })

  it('operator cannot fork away from an unauthorized inherited route', () => {
    // Given a policy that excludes the caller's route, When a fork names no
    // Given a policy that excludes the caller's route, When a fork names no
    // route, Then it is refused with the routes that would work, because its
    const denial = delegationDenialReason({
      agent: agentAt(OFF_LIST_ROUTE), toolName: 'subagent_fork', args: {}, sessions: undefined,
    })
    expect(denial).toContain('"gamma/g1"')
    expect(denial).toContain('cannot be re-routed')
    expect(denial).toContain('"alpha/a1"')
  })

  it('operator cannot name a route on a fork', () => {
    // Given an authorized inherited route, When a fork call tries to name a
    // Given an authorized inherited route, When a fork call tries to name a
    // route anyway, Then the override attempt is refused: the tool exists to
    const denial = delegationDenialReason({
      agent: agentAt(PARENT_ROUTE), toolName: 'subagent_fork', args: callArgs(ROUTES[1]), sessions: undefined,
    })
    expect(denial).toContain('cannot be selected through it')
    expect(denial).toContain('"beta/b1"')
  })

  it('operator must name an authorized pair on an explicit delegation tool', () => {
    // Given a policy, When the explicit tool is called bare, Then the child
    // Given a policy, When the explicit tool is called bare, Then the child
    // Given a policy, When the explicit tool is called bare, Then the child
    const bare = delegationDenialReason({
      agent: agentAt(PARENT_ROUTE), toolName: 'subagent', args: {}, sessions: undefined,
    })
    expect(bare).toContain('names no provider or model')
    expect(bare).toContain('"alpha/a1"')
    const half = delegationDenialReason({
      agent: agentAt(PARENT_ROUTE), toolName: 'subagent', args: { provider: 'alpha' }, sessions: undefined,
    })
    expect(half).toContain('names only provider')
    expect(delegationDenialReason({
      agent: agentAt(PARENT_ROUTE), toolName: 'subagent', args: callArgs(OFF_LIST_ROUTE), sessions: undefined,
    })).toContain('is not on the Session allowlist')
    expect(delegationDenialReason({
      agent: agentAt(PARENT_ROUTE), toolName: 'subagent', args: callArgs(ROUTES[1]), sessions: undefined,
    })).toBeUndefined()
  })

  it('operator sees a tool mounted without route fields policed through the inherited route', () => {
    // Given a composition that mounted the delegation tool with neither route
    // field, When it is called, Then the guard polices the inherited route
    // field, When it is called, Then the guard polices the inherited route
    const denial = delegationDenialReason({
      agent: agentAt(OFF_LIST_ROUTE), toolName: 'subagent', args: {}, sessions: undefined,
      probe: () => false,
    })
    expect(denial).toContain('cannot be re-routed')
    expect(delegationDenialReason({
      agent: agentAt(PARENT_ROUTE), toolName: 'subagent', args: {}, sessions: undefined, probe: () => false,
    })).toBeUndefined()
    expect(delegationDenialReason({
      agent: agentAt(PARENT_ROUTE), toolName: 'subagent', args: {}, sessions: undefined, probe: () => undefined,
    })).toContain('names no provider or model')
  })

  it('operator keeps a complete authorized pair even when the probe reports no route fields', () => {
    // An unreadable registry probe must not create a denial no call can satisfy.
    // Given a registry view that cannot see this preset's delegation registration
    // (the probe answers false), When the call names an authorized pair, Then the
    // (the probe answers false), When the call names an authorized pair, Then the
    expect(delegationDenialReason({
      agent: agentAt(PARENT_ROUTE), toolName: 'subagent', args: callArgs(PARENT_ROUTE), sessions: undefined,
      probe: () => false,
    })).toBeUndefined()
    expect(delegationDenialReason({
      agent: agentAt(PARENT_ROUTE), toolName: 'subagent', args: callArgs(OFF_LIST_ROUTE), sessions: undefined,
      probe: () => false,
    })).toContain('is not on the Session allowlist')
  })

  it('operator sees an empty recorded allowlist refuse every delegation', () => {
    // Given a recorded but empty list, When a delegation runs, Then nothing is
    // Given a recorded but empty list, When a delegation runs, Then nothing is
    // Given a recorded but empty list, When a delegation runs, Then nothing is
    const agent = agentAt(PARENT_ROUTE, policedSession([]))
    const denial = delegationDenialReason({ agent, toolName: 'subagent', args: callArgs(PARENT_ROUTE), sessions: undefined })
    expect(denial).toContain('the Session allowlist is empty')
    expect(delegationDenialReason({ agent, toolName: 'subagent_fork', args: {}, sessions: undefined }))
      .toContain('the Session allowlist is empty')
  })

  it('operator gets the tool name, route pair and mode read off the shipped shapes', () => {
    // Given the shipped defaults, When the helpers are exercised, Then the mode
    // Given the shipped defaults, When the helpers are exercised, Then the mode
    // Given the shipped defaults, When the helpers are exercised, Then the mode
    expect(delegationModeOf('subagent', DEFAULT_EXPLICIT_TOOLS, DEFAULT_INHERIT_TOOLS)).toBe('explicit')
    expect(delegationModeOf('subagent_fork', DEFAULT_EXPLICIT_TOOLS, DEFAULT_INHERIT_TOOLS)).toBe('inherit')
    expect(delegationModeOf('read', DEFAULT_EXPLICIT_TOOLS, DEFAULT_INHERIT_TOOLS)).toBeUndefined()
    expect(delegationModeOf('spawn_teammate', DEFAULT_EXPLICIT_TOOLS, DEFAULT_INHERIT_TOOLS)).toBeUndefined()
    expect(namedRouteOf({ provider: 'alpha', model: 'a1' })).toEqual({ provider: 'alpha', model: 'a1' })
    expect(namedRouteOf(undefined)).toEqual({ provider: undefined, model: undefined })
    expect(routesInclude(ROUTES, 'alpha', 'a1')).toBe(true)
    expect(routesInclude(ROUTES, 'alpha', 'a2')).toBe(false)
  })

  it('operator gets the guard registered only where the registry exposes the seam', () => {
    // Given a context with the guard seam, When the row mounts, Then one guard
    // Given a context with the guard seam, When the row mounts, Then one guard
    // Given a context with the guard seam, When the row mounts, Then one guard
    const registered: ((exec: unknown) => string | undefined)[] = []
    const tools = {
      guard: (fn: (exec: unknown) => string | undefined) => { registered.push(fn); return () => { registered.pop() } },
      definitions: () => [{ name: 'subagent', parameters: { provider: {}, model: {}, prompt: {} } }],
    }
    const ctx = {
      tools, get: (key: string) => (key === 'sessions' ? { get: () => undefined } : undefined),
      effect: (fn: () => () => void) => { fn() },
    }
    apply(ctx, {})
    expect(registered).toHaveLength(1)
    expect(registered[0]({ name: 'read', arguments: {} })).toBeUndefined()
    expect(registered[0]({ name: 'subagent', arguments: {}, agent: agentAt(OFF_LIST_ROUTE) }))
      .toContain('names no provider or model')
    expect(installSubagentRoutes({})).toBeUndefined()
    expect(routeParameterProbe({ definitions: () => [] }, undefined, 'subagent')).toBeUndefined()
  })

  function treeWithSiblingRegistry(): { root: Context; registered: unknown[] } {
    const root = new Context()
    const registered: unknown[] = []
    root.plugin({
      name: 'host-tools',
      apply(provider) {
        provider.provide('tools' as never, {
          guard: (fn: unknown) => { registered.push(fn); return () => undefined },
        } as never)
      },
    })
    return { root, registered }
  }

  it('operator gets the guard installed on a real cordis tree, and no guard from a row without the declaration', async () => {
    // Given a real cordis tree whose `tools` service is provided by a sibling
    // fiber, When the row mounts with its declared `inject`, Then it reads the
    // fiber, When the row mounts with its declared `inject`, Then it reads the
    const declared = treeWithSiblingRegistry()
    declared.root.plugin({ name, inject, apply })
    await vi.waitFor(() => { expect(declared.registered).toHaveLength(1) })

    const undeclared = treeWithSiblingRegistry()
    const errors: unknown[] = []
    ;(undeclared.root as unknown as { logger: unknown }).logger = {
      error: (error: unknown) => { errors.push(error) },
      warn: () => undefined,
      info: () => undefined,
      debug: () => undefined,
    }
    undeclared.root.plugin({ name: `${name}-undeclared`, apply })
    await vi.waitFor(() => {
      expect(errors.map(String).join('\n')).toContain('cannot get property "tools" without inject')
    })
    expect(undeclared.registered).toHaveLength(0)
  })

  it('operator can switch the guard off from the row configuration', () => {
    // Given the row switched off, When the preset mounts it, Then no guard is
    // Given the row switched off, When the preset mounts it, Then no guard is
    // Given the row switched off, When the preset mounts it, Then no guard is
    let calls = 0
    const ctx = {
      tools: { guard: () => { calls += 1; return () => undefined } },
      effect: (fn: () => () => void) => { fn() },
    }
    apply(ctx, { enabled: false })
    expect(calls).toBe(0)
  })

  it('operator sees the guard enforce routes from the live subagentModelSelection service when mounted', () => {
    // Given an agent whose Session has no recorded policy event, and a live
    const agent = agentAt(OFF_LIST_ROUTE, unpolicedSession())
    const modelSelection = { allowedRoutes: () => ROUTES }
    // When explicit and inherit delegations are evaluated against the live service
    const badExplicit = delegationDenialReason({ agent, toolName: 'subagent', args: callArgs(OFF_LIST_ROUTE), modelSelection })
    const goodExplicit = delegationDenialReason({ agent, toolName: 'subagent', args: callArgs(PARENT_ROUTE), modelSelection })
    const badInherit = delegationDenialReason({ agent, toolName: 'subagent_fork', args: {}, modelSelection })
    // Then disallowed explicit and inherited calls are refused, and authorized ones pass
    expect(badExplicit).toContain('gamma/g1')
    expect(goodExplicit).toBeUndefined()
    expect(badInherit).toContain('gamma/g1')
  })

  it('operator sees live undefined override legacy policy events without falling back', () => {
    // Given a Session carrying a stale policy event while the live service
    const agent = agentAt(OFF_LIST_ROUTE, policedSession(ROUTES))
    const modelSelection = { allowedRoutes: () => undefined }
    // When the guard evaluates both explicit and inherit delegations
    const explicit = delegationDenialReason({ agent, toolName: 'subagent', args: callArgs(OFF_LIST_ROUTE), modelSelection })
    const inherit = delegationDenialReason({ agent, toolName: 'subagent_fork', args: {}, modelSelection })
    // Then both allow directly without consulting the legacy session event
    expect(explicit).toBeUndefined()
    expect(inherit).toBeUndefined()
  })

  it('operator sees a throwing live subagentModelSelection service fail open so official errors surface', () => {
    // Given a live service throwing INVALID_MODEL_SELECTION_SETTINGS and a legacy event
    const agent = agentAt(OFF_LIST_ROUTE, policedSession(ROUTES))
    const modelSelection = {
      allowedRoutes: () => {
        throw new Error('INVALID_MODEL_SELECTION_SETTINGS')
      },
    }
    // When the guard evaluates a delegation call
    const denial = delegationDenialReason({ agent, toolName: 'subagent', args: callArgs(OFF_LIST_ROUTE), modelSelection })
    // Then it fails open instead of masking the harness settings error
    expect(denial).toBeUndefined()
  })

  it('operator falls back to durable session policy events when subagentModelSelection is absent and picks up live service when provided', async () => {
    // Given a real Cordis tree whose sibling provides tools (first without subagentModelSelection)
    const { root, registered } = treeWithSiblingRegistry()
    root.plugin({ name, inject, apply })
    await vi.waitFor(() => { expect(registered).toHaveLength(1) })
    const guard = registered[0] as (exec: unknown) => string | undefined

    // When subagentModelSelection is absent and a Session carries a legacy policy event
    const legacyDenial = guard({
      agent: agentAt(OFF_LIST_ROUTE, policedSession(ROUTES)),
      name: 'subagent',
      arguments: callArgs(OFF_LIST_ROUTE),
    })
    const legacyAllowSecond = guard({
      agent: agentAt(ROUTES[1], policedSession(ROUTES)),
      name: 'subagent',
      arguments: callArgs(ROUTES[1]),
    })
    // Then the legacy session event enforces ROUTES
    expect(legacyDenial).toContain('gamma/g1')
    expect(legacyAllowSecond).toBeUndefined()

    root.plugin({
      name: 'host-subagent-model-selection',
      apply(provider) {
        provider.provide('subagentModelSelection' as never, { allowedRoutes: () => [PARENT_ROUTE] } as never)
      },
    })
    await vi.waitFor(() => {
      expect(guard({
        agent: agentAt(ROUTES[1], policedSession(ROUTES)),
        name: 'subagent',
        arguments: callArgs(ROUTES[1]),
      })).toContain('beta/b1')
    })
    expect(registered).toHaveLength(1)
  })

  it('operator configuring a default subagent model on the Plugins page allows bare calls when the default is authorized', () => {
    // Given an allowlist plus a configured default child model inside that allowlist (#9373)
    const agent = agentAt(OFF_LIST_ROUTE, unpolicedSession())
    const authorizedDefault = { allowedRoutes: () => ROUTES, defaultRoute: () => ROUTES[1] }
    const unauthorizedDefault = { allowedRoutes: () => ROUTES, defaultRoute: () => OFF_LIST_ROUTE }

    // When the model omits both provider and model
    const allowedBare = delegationDenialReason({ agent, toolName: 'subagent', args: { prompt: 'do work' }, modelSelection: authorizedDefault })
    const deniedHalf = delegationDenialReason({ agent, toolName: 'subagent', args: { provider: 'alpha' }, modelSelection: authorizedDefault })
    const deniedOffListDefault = delegationDenialReason({ agent, toolName: 'subagent', args: { prompt: 'do work' }, modelSelection: unauthorizedDefault })

    // Then an authorized default route passes, while a half-named pair or unauthorized default is still refused
    expect(allowedBare).toBeUndefined()
    expect(deniedHalf).toContain('names only provider')
    expect(deniedOffListDefault).toContain('names no provider or model')
  })

  it('operator running on DSH 0.2.3-alpha.3+ probes route fields from execution.definition without tools.definitions()', () => {
    // Given a 0.2.3-alpha.3+ tool registry without tools.definitions() where ToolExecution carries definition
    const guards: Array<(exec: unknown) => string | undefined> = []
    const ctx = {
      tools: {
        guard: (fn: (exec: unknown) => string | undefined) => { guards.push(fn); return () => {} },
        get: () => undefined,
      },
      get: (key: string) => (key === 'subagentModelSelection' ? { allowedRoutes: () => ROUTES } : undefined),
    }
    installSubagentRoutes(ctx)
    const guard = guards[0]!

    // When a delegation tool without provider/model parameters runs on an authorized parent route
    const inheritOk = guard({
      agent: agentAt(PARENT_ROUTE, unpolicedSession()),
      name: 'subagent',
      arguments: { prompt: 'check' },
      definition: { name: 'subagent', parameters: { type: 'object', properties: { prompt: { type: 'string' } } } },
    })
    const explicitDenied = guard({
      agent: agentAt(PARENT_ROUTE, unpolicedSession()),
      name: 'subagent',
      arguments: { prompt: 'check' },
      definition: { name: 'subagent', parameters: { type: 'object', properties: { prompt: { type: 'string' }, provider: { type: 'string' }, model: { type: 'string' } } } },
    })

    // Then execution.definition decides parameter presence cleanly
    expect(inheritOk).toBeUndefined()
    expect(explicitDenied).toContain('names no provider or model')
  })
})
