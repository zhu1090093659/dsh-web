import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { describe, expect, it } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { parseFrontmatter } from '../src/frontmatter.ts'
import { setProviderSkillEnabled, readProviderTogglesSync } from '../src/provider-toggles.ts'
import { ROUTES, makeRoutes } from '../src/routes.ts'
import {
  filterSkillCatalogText,
  installSkillGate,
  resolveSkillGatePolicy,
  skillsChosenOff,
  type SkillSummaryLike,
  type SkillGateHandle,
} from '../src/skill-gate.ts'

interface GuardExec {
  name: string
  arguments?: unknown
  agent?: unknown
}

interface ScopedRestrictor {
  restrict(filter: { allow?: string[]; deny?: string[] }): () => void
}

function createToolsEnv() {
  const baseTools = ['skill', 'bash', 'read']
  const filtersByContext = new Map<object, Array<{ deny?: Set<string>; allow?: Set<string> }>>()
  const guards: Array<(exec: GuardExec) => string | undefined> = []
  const counters = { restrictInstalls: 0, restrictDisposals: 0 }

  const toolsRoot = {
    guard(fn: (exec: GuardExec) => string | undefined) {
      guards.push(fn)
      return () => {
        const index = guards.indexOf(fn)
        if (index >= 0) guards.splice(index, 1)
      }
    },
  }

  const scopedFor = (agentCtx: object): ScopedRestrictor => ({
    restrict(filter: { allow?: string[]; deny?: string[] }) {
      counters.restrictInstalls += 1
      const compiled = {
        ...(filter.allow === undefined ? {} : { allow: new Set(filter.allow) }),
        ...(filter.deny === undefined ? {} : { deny: new Set(filter.deny) }),
      }
      const list = filtersByContext.get(agentCtx) ?? []
      list.push(compiled)
      filtersByContext.set(agentCtx, list)
      return () => {
        counters.restrictDisposals += 1
        const index = list.indexOf(compiled)
        if (index >= 0) list.splice(index, 1)
      }
    },
  })

  const catalogNames = (agentCtx: object) => {
    const list = filtersByContext.get(agentCtx) ?? []
    return baseTools.filter((name) => list.every((filter) =>
      !(filter.deny?.has(name) ?? false) && (filter.allow === undefined || filter.allow.has(name))
    )).sort()
  }

  const runGuard = (exec: GuardExec) => {
    for (const guard of guards) {
      const denial = guard(exec)
      if (denial !== undefined) return denial
    }
    return undefined
  }

  return { toolsRoot, scopedFor, catalogNames, runGuard, counters }
}

function createCtxMock(toolsRoot: unknown, agents: unknown[]) {
  const listeners = new Map<string, Array<{ fn: (...args: never[]) => unknown; prepend: boolean }>>()
  const warnings: string[] = []
  const ctx = {
    get(name: string, _strict?: boolean) {
      if (name === 'tools') return toolsRoot
      if (name === 'agents') return { list: () => agents }
      return undefined
    },
    on(event: string, fn: (...args: never[]) => unknown, options?: { prepend?: boolean }) {
      const list = listeners.get(event) ?? []
      const entry = { fn, prepend: options?.prepend === true }
      list.push(entry)
      listeners.set(event, list)
      return () => {
        const index = list.indexOf(entry)
        if (index >= 0) list.splice(index, 1)
      }
    },
    effect(fn: () => unknown) {
      const dispose = fn()
      return typeof dispose === 'function' ? dispose : () => {}
    },
    logger: { warn(message: string) { warnings.push(message) } },
  }

  const runPreStep = async (agent: unknown, messages: unknown[]) => {
    const chain = [...(listeners.get('agent/pre-step') ?? [])].sort((a, b) => Number(b.prepend) - Number(a.prepend))
    const run = async (index: number): Promise<{ kind: string; messages: unknown[] }> => {
      if (index >= chain.length) return { kind: 'enter', messages }
      const next = () => run(index + 1)
      return (chain[index].fn as unknown as (payload: unknown, nextFn: () => Promise<unknown>) => Promise<{ kind: string; messages: unknown[] }>)({ agent }, next)
    }
    return run(0)
  }

  return { ctx: ctx as unknown as Context, warnings, runPreStep }
}

function catalogMessageFor(names: readonly string[]) {
  return {
    role: 'user',
    source: { kind: 'skill-catalog', form: 'catalog', entries: names.map(name => ({ name, description: `Desc ${name}` })) },
    content: [{
      type: 'text',
      text: [
        '<system-reminder>',
        'A skill is a reusable set of task-specific instructions.',
        '',
        '<available_skills>',
        ...names.map(name => '- ' + String.fromCharCode(96) + name + String.fromCharCode(96) + ': Desc ' + name),
        '</available_skills>',
        '',
        'If the user names a skill, call the `skill` tool with the exact skill name.',
        '</system-reminder>',
      ].join('\n'),
    }],
  }
}

function post(routes: ReturnType<typeof makeRoutes>, path: string, body: unknown) {
  const route = routes.find(entry => entry.path === path)
  if (route === undefined) throw new Error(`missing route ${path}`)
  const state = { status: 0, body: '' }
  const req = {
    url: path,
    method: 'POST',
    socket: { remoteAddress: '127.0.0.1' },
    headers: { host: 'localhost:3080', 'content-type': 'application/json' },
    async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify(body)) },
  } as unknown as IncomingMessage
  const res = {
    writeHead(status: number) { state.status = status },
    end(text: string) { state.body = text },
  } as unknown as ServerResponse
  return Promise.resolve(route.handler(req, res)).then(() => ({ status: state.status, body: JSON.parse(state.body) as Record<string, unknown> }))
}

describe('skill gate policy', () => {
  it('user clearing skills or choosing default none turns off the skill tool while explicit lists keep only enabled names', () => {
    // Given a skill catalog with alpha enabled and beta disabled in frontmatter,
    // When policies are resolved for cleared, default none, explicit whitelist and provider-disabled inputs,
    // Then each mode yields the exact whitelist and catalog-removal flag.
    const skills: SkillSummaryLike[] = [
      { name: 'alpha', provider: 'filesystem', invocation: { modelInvocable: true } },
      { name: 'beta', provider: 'filesystem', invocation: { modelInvocable: false } },
    ]
    expect(skillsChosenOff([], 'auto')).toBe(true)
    expect(skillsChosenOff(undefined, 'none')).toBe(true)
    expect(skillsChosenOff(undefined, 'auto')).toBe(false)
    expect(skillsChosenOff(['alpha'], 'none')).toBe(false)

    expect(resolveSkillGatePolicy({ selection: [], defaultSelection: 'auto', skills })).toEqual({
      allowedNames: [],
      removeSkillTool: true,
    })
    expect(resolveSkillGatePolicy({ selection: undefined, defaultSelection: 'none', skills })).toEqual({
      allowedNames: [],
      removeSkillTool: true,
    })
    expect(resolveSkillGatePolicy({ selection: ['alpha', 'beta'], defaultSelection: 'auto', skills })).toEqual({
      allowedNames: ['alpha'],
      removeSkillTool: false,
    })
    expect(resolveSkillGatePolicy({
      skills: [...skills, { name: 'image-gen', provider: 'orca', invocation: { modelInvocable: true } }],
      disabledProviders: [{ name: 'image-gen', provider: 'orca' }],
    })).toEqual({ allowedNames: ['alpha'], removeSkillTool: false })
  })

  it('operator catalog text filter removes non-whitelist bullets and stays idempotent without touching source data', () => {
    // Given a rendered skill catalog with two bullets,
    // When filtering for one allowed skill or for an empty whitelist,
    // Then non-whitelist entries disappear and empty mode states the tool is unavailable.
    const message = catalogMessageFor(['alpha', 'image-gen'])
    const text = message.content[0].text
    const narrowed = filterSkillCatalogText(text, new Set(['alpha']), false)
    expect(narrowed).toContain('- ' + String.fromCharCode(96) + 'alpha' + String.fromCharCode(96) + ': Desc alpha')
    expect(narrowed).not.toContain('image-gen')
    expect(filterSkillCatalogText(narrowed, new Set(['alpha']), false)).toBe(narrowed)
    const empty = filterSkillCatalogText(text, new Set(), true)
    expect(empty).toContain('<available_skills>\n</available_skills>')
    expect(empty).not.toContain('- `alpha`')
  })
})

describe('skill gate runtime with skill-explorer routes', () => {
  function mountFull(opts: { defaultSelection?: 'auto' | 'none'; selectionFor?: (agent: unknown) => unknown } = {}) {
    const tmp = mkdtempSync(join(tmpdir(), 'skill-gate-spec-'))
    const dshHome = join(tmp, 'home')
    const alphaFile = join(dshHome, 'skills', 'alpha', 'SKILL.md')
    mkdirSync(join(dshHome, 'skills', 'alpha'), { recursive: true })
    writeFileSync(alphaFile, '---\nname: alpha\ndescription: Alpha skill\n---\n# Alpha\n', 'utf8')
    const alphaInvocable = () => parseFrontmatter(readFileSync(alphaFile, 'utf8')).disableModelInvocation !== true
    const registry = {
      snapshot: async () => ({
        skills: [
          { name: 'alpha', description: 'Alpha skill', source: 'user-dsh', provider: 'filesystem', path: alphaFile, invocation: { modelInvocable: alphaInvocable(), userInvocable: true } },
          { name: 'image-gen', description: 'Image generation', source: 'bundled', provider: 'orca', path: join(tmp, 'provider-orca', 'image-gen', 'SKILL.md'), invocation: { modelInvocable: true, userInvocable: true } },
        ],
        complete: true,
      }),
    }
    const toolsEnv = createToolsEnv()
    const agents: unknown[] = []
    const { ctx, warnings, runPreStep } = createCtxMock(toolsEnv.toolsRoot, agents)
    const agentCtx: { tools?: ScopedRestrictor; get: (name: string) => unknown } = { get: () => undefined }
    const scoped = toolsEnv.scopedFor(agentCtx)
    agentCtx.tools = scoped
    agentCtx.get = (name: string) => (name === 'tools' ? scoped : undefined)
    const agent = { id: 's-1', ctx: agentCtx, session: { id: 's-1', header: { id: 's-1', cwd: tmp } } }
    agents.push(agent)
    const gate: SkillGateHandle = installSkillGate(ctx, {
      dshHome,
      registry,
      defaultSelection: opts.defaultSelection ?? 'auto',
      ...(opts.selectionFor === undefined ? {} : { selectionFor: opts.selectionFor }),
    })
    const routes = makeRoutes(ctx, {
      dshHome,
      agentsHome: join(tmp, 'agents'),
      customSkillDirs: [],
      registry,
      activeSessionCwds: () => [tmp],
      logger: { warn: () => {} },
      afterSkillChange: () => gate.refresh(),
    })
    return { tmp, dshHome, alphaFile, toolsEnv, warnings, gate, routes, agent, runPreStep, agentCtx }
  }

  it('user disabling every skill removes skill from the turn catalog and blocks all named loads until re-enabled', async () => {
    // Given a session where alpha is file-backed and image-gen is provider-backed,
    // When the user disables image-gen via provider toggle and alpha via frontmatter, then re-enables alpha,
    // Then skill leaves and re-enters the catalog accordingly and non-whitelist loads stay refused.
    const h = mountFull()
    try {
      await h.gate.refresh()
      expect(h.toolsEnv.catalogNames(h.agentCtx)).toEqual(['bash', 'read', 'skill'])
      expect(h.toolsEnv.runGuard({ name: 'skill', arguments: { name: 'image-gen' }, agent: h.agent })).toBeUndefined()

      const offProvider = await post(h.routes, ROUTES.setProviderEnabled, { name: 'image-gen', provider: 'orca', enabled: false })
      expect(offProvider.status).toBe(200)
      expect(h.toolsEnv.runGuard({ name: 'skill', arguments: { name: 'image-gen' }, agent: h.agent })).toContain('SKILL_DISABLED')
      expect(h.toolsEnv.catalogNames(h.agentCtx)).toEqual(['bash', 'read', 'skill'])

      const offAlpha = await post(h.routes, ROUTES.setEnabled, { name: 'alpha', path: h.alphaFile, enabled: false })
      expect(offAlpha.status).toBe(200)
      expect(h.toolsEnv.catalogNames(h.agentCtx)).toEqual(['bash', 'read'])
      for (const name of ['alpha', 'image-gen', 'unknown-skill']) {
        const denial = h.toolsEnv.runGuard({ name: 'skill', arguments: { name }, agent: h.agent })
        expect(typeof denial).toBe('string')
        expect(denial?.length ?? 0).toBeGreaterThan(0)
      }
      expect(h.toolsEnv.runGuard({ name: 'bash', arguments: {}, agent: h.agent })).toBeUndefined()

      const installsWhileOff = h.toolsEnv.counters.restrictInstalls
      await h.gate.refresh()
      expect(h.toolsEnv.counters.restrictInstalls).toBe(installsWhileOff)

      const catalogMsg = catalogMessageFor(['alpha', 'image-gen'])
      const step = await h.runPreStep(h.agent, [catalogMsg])
      const stepMsg = step.messages[0] as ReturnType<typeof catalogMessageFor>
      expect(stepMsg.source).toBe(catalogMsg.source)
      expect(stepMsg.content[0].text).not.toContain('Desc alpha')
      expect(stepMsg.content[0].text).toContain('skill tool is unavailable')

      const onAlpha = await post(h.routes, ROUTES.setEnabled, { name: 'alpha', path: h.alphaFile, enabled: true })
      expect(onAlpha.status).toBe(200)
      expect(h.toolsEnv.catalogNames(h.agentCtx)).toEqual(['bash', 'read', 'skill'])
      expect(h.toolsEnv.runGuard({ name: 'skill', arguments: { name: 'alpha' }, agent: h.agent })).toBeUndefined()
      expect(h.toolsEnv.runGuard({ name: 'skill', arguments: { name: 'image-gen' }, agent: h.agent })).toContain('SKILL')
      expect(h.warnings).toEqual([])
    } finally {
      h.gate.dispose()
      rmSync(h.tmp, { recursive: true, force: true })
    }
  })

  it('operator default none and session whitelist enforce per-session skill admission', async () => {
    // Given two enabled skills where session selection or default none narrows admission,
    // When guard checks by-name loads and restrict syncs the catalog,
    // Then only whitelist names pass and empty whitelist removes skill from the catalog.
    const noneH = mountFull({ defaultSelection: 'none' })
    try {
      await noneH.gate.refresh()
      expect(noneH.toolsEnv.catalogNames(noneH.agentCtx)).toEqual(['bash', 'read'])
      expect(noneH.toolsEnv.runGuard({ name: 'skill', arguments: { name: 'alpha' }, agent: noneH.agent })).toContain('SKILL_NOT_IN_WHITELIST')
    } finally {
      noneH.gate.dispose()
      rmSync(noneH.tmp, { recursive: true, force: true })
    }

    let selected: readonly string[] | undefined = ['image-gen']
    const listH = mountFull({ selectionFor: () => selected })
    try {
      await listH.gate.refresh()
      expect(listH.toolsEnv.catalogNames(listH.agentCtx)).toEqual(['bash', 'read', 'skill'])
      expect(listH.toolsEnv.runGuard({ name: 'skill', arguments: { name: 'image-gen' }, agent: listH.agent })).toBeUndefined()
      expect(listH.toolsEnv.runGuard({ name: 'skill', arguments: { name: 'alpha' }, agent: listH.agent })).toContain('SKILL_NOT_IN_WHITELIST')

      selected = []
      await listH.gate.refresh()
      expect(listH.toolsEnv.catalogNames(listH.agentCtx)).toEqual(['bash', 'read'])
      expect(listH.toolsEnv.runGuard({ name: 'skill', arguments: { name: 'image-gen' }, agent: listH.agent })).toContain('SKILL_NOT_IN_WHITELIST')
    } finally {
      listH.gate.dispose()
      rmSync(listH.tmp, { recursive: true, force: true })
    }
  })

  it('operator provider toggles written through the store are visible to the synchronous reader immediately', async () => {
    // Given an empty temp DSH home,
    // When a provider toggle is persisted and read synchronously right after,
    // Then the disabled record is returned without waiting for watcher or timer.
    const tmp = mkdtempSync(join(tmpdir(), 'skill-gate-sync-'))
    try {
      await setProviderSkillEnabled(tmp, { name: 'image-gen', provider: 'orca' }, false)
      expect(readProviderTogglesSync(tmp).disabled).toEqual([{ name: 'image-gen', provider: 'orca' }])
      await setProviderSkillEnabled(tmp, { name: 'image-gen', provider: 'orca' }, true)
      expect(readProviderTogglesSync(tmp).disabled).toEqual([])
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })
})
