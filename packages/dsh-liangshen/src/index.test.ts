
import { existsSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { homedir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { dshHome } from './dsh-home.ts'
import { Context } from '@deepseek-ai/cordis'
import { Config, DEFAULT_CONFIG, LIANGSHEN_WORKFLOW_SERVICE, apply, bundledPresetDir, resolveConfig } from './index.ts'
import type { CompositionRow } from './composition.ts'

function withEnv(values: Record<string, string | undefined>, body: () => void): void {
  const previous = new Map<string, string | undefined>()
  for (const [key, value] of Object.entries(values)) {
    previous.set(key, process.env[key])
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  try {
    body()
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}

describe('dshHome', () => {
  it('expands a bare tilde to the user home directory', () => {
    withEnv({ DSH_HOME: '~' }, () => {
      expect(dshHome()).toBe(homedir())
    })
  })

  it('expands ~/ and ~\\ prefixes to home-relative paths', () => {
    withEnv({ DSH_HOME: '~/liangshen-home' }, () => {
      expect(dshHome()).toBe(join(homedir(), 'liangshen-home'))
    })
    withEnv({ DSH_HOME: '~\\liangshen-home' }, () => {
      expect(dshHome()).toBe(join(homedir(), 'liangshen-home'))
    })
  })

  it('trims the override before expanding', () => {
    withEnv({ DSH_HOME: '  ~/liangshen-home  ' }, () => {
      expect(dshHome()).toBe(join(homedir(), 'liangshen-home'))
    })
  })

  it('falls back to ~/.dsh for a missing or blank override', () => {
    withEnv({ DSH_HOME: undefined }, () => {
      expect(dshHome()).toBe(join(homedir(), '.dsh'))
    })
    withEnv({ DSH_HOME: '   ' }, () => {
      expect(dshHome()).toBe(join(homedir(), '.dsh'))
    })
  })

  it('keeps absolute overrides untouched', () => {
    withEnv({ DSH_HOME: '/srv/dsh-home' }, () => {
      expect(dshHome()).toBe('/srv/dsh-home')
    })
  })

  it('resolves a relative override against the process cwd (shared contract)', () => {
    withEnv({ DSH_HOME: 'data/home' }, () => {
      expect(dshHome()).toBe(join(process.cwd(), 'data', 'home'))
    })
  })
})

describe('resolveConfig', () => {
  it('operator gets the schema defaults for an activation with no config', () => {
    // Given an activation the Host passed no config to, When the operator
    // Given an activation the Host passed no config to, When the operator
    // reads the effective settings, Then every field is the schema default.
    expect(resolveConfig(undefined)).toEqual(DEFAULT_CONFIG)
    expect(resolveConfig({})).toEqual(DEFAULT_CONFIG)
    expect(resolveConfig(Config({}))).toEqual(DEFAULT_CONFIG)
  })

  it('operator sees a committed volatile write through the held reference', () => {
    // Given a volatile field the Host hands over as a stable reference, When
    // Given a volatile field the Host hands over as a stable reference, When
    // the operator commits a write and reads again, Then the read moves with it.
    let committed = false
    const live = { get: () => committed }
    const config = { announceToAgent: live, enabled: { get: () => true } }
    expect(resolveConfig(config).announceToAgent).toBe(false)
    committed = true
    expect(resolveConfig(config).announceToAgent).toBe(true)
  })

  it('operator gets a plain profile-patch value as it is', () => {
    // Given a config written as plain values, When the operator reads the
    // Given a config written as plain values, When the operator reads the
    // effective settings, Then each one passes through unchanged.
    expect(resolveConfig({
      enabled: false,
      announceToAgent: true,
      presentation: 'ptc',
      dispatcher: true,
    })).toEqual({
      ...DEFAULT_CONFIG,
      enabled: false,
      announceToAgent: true,
      presentation: 'ptc',
      dispatcher: true,
    })
  })

  it('operator gets the dispatcher switch ON by default, as a volatile field', () => {
    // Given the shipped schema, When the operator reads the effective settings,
    // Given the shipped schema, When the operator reads the effective settings,
    // Then the dispatcher block is appended by default: a session that never
    expect(DEFAULT_CONFIG.dispatcher).toBe(true)
    expect(resolveConfig({}).dispatcher).toBe(true)
    expect(resolveConfig(Config({})).dispatcher).toBe(true)
    let committed = false
    expect(resolveConfig({ dispatcher: { get: () => committed } }).dispatcher).toBe(false)
    committed = true
    expect(resolveConfig({ dispatcher: { get: () => committed } }).dispatcher).toBe(true)
  })

  it('operator sees dispatcher and presentation as independent settings', () => {
    // Given the two orthogonal settings (dispatcher changes the PROMPT, its
    // When the operator reads every combination, Then each field resolves to
    // When the operator reads every combination, Then each field resolves to
    for (const presentation of ['ptc', 'native'] as const) {
      for (const dispatcher of [true, false]) {
        expect(resolveConfig({ presentation, dispatcher })).toMatchObject({ presentation, dispatcher })
      }
    }
    // Saved pre-0.2.1 profiles use `both`; normalize it to `ptc` at startup.
    expect(resolveConfig(Config({ presentation: 'both' })).presentation).toBe('ptc')
    expect(resolveConfig({ presentation: 'both' }).presentation).toBe('ptc')
  })
})

describe('bundledPresetDir', () => {
  it('operator has the bundled preset directory the declaration reads', () => {
    // Given the installed package, When the operator resolves the bundled
    // Given the installed package, When the operator resolves the bundled
    // preset directory, Then it holds the composition and its local plugins.
    const dir = bundledPresetDir()
    expect(existsSync(join(dir, 'agent.cordis.yml'))).toBe(true)
    expect(existsSync(join(dir, 'preset.yml'))).toBe(true)
    expect(existsSync(join(dir, 'minimal-prompt.mjs'))).toBe(true)
  })
})

describe('workflow toggles and liangshenWorkflow service', () => {
  it('operator gets the frozen workflow defaults and 1..3 integer schema bounds', () => {
    // Given the shipped schema and default table, When the operator reads schema
    // defaults, Then all five fields are volatile refs carrying the frozen defaults.
    expect(DEFAULT_CONFIG).toMatchObject({
      autoPlanEntry: true,
      planApprovalGate: true,
      promptPrediction: false,
      promptEnhancement: false,
      predictionCandidates: 3,
      predictionTiming: 'turn',
      enhancementModel: '',
    })
    const parsed = Config({})
    for (const key of ['autoPlanEntry', 'planApprovalGate', 'promptPrediction', 'promptEnhancement', 'predictionCandidates', 'predictionTiming', 'enhancementModel'] as const) {
      const ref = parsed[key] as { get?: () => unknown } | undefined
      expect(typeof ref?.get, key).toBe('function')
    }
    expect(resolveConfig(parsed)).toEqual(DEFAULT_CONFIG)
    for (const value of [0, -1, 4, 1.5, 2.5]) {
      expect(() => Config({ predictionCandidates: value }), String(value)).toThrow()
    }
    for (const value of [1, 2, 3]) {
      expect(resolveConfig(Config({ predictionCandidates: value })).predictionCandidates).toBe(value)
    }
    expect(() => Config({ predictionTiming: 'later' as never })).toThrow()
    expect(resolveConfig(Config({ predictionTiming: 'agentsJobs' })).predictionTiming).toBe('agentsJobs')
  })

  it('operator resolves plain and live volatile workflow overrides independently', () => {
    // Given independent volatile and plain workflow values, When the operator changes
    // them, Then resolveConfig tracks live refs and keeps predictionCandidates in 1..3.
    const live = { auto: false, gate: false, pred: true, enh: true, n: 2, timing: 'turn' as const, model: 'kimi-code/k3.2-flash' }
    const config = {
      autoPlanEntry: { get: () => live.auto },
      planApprovalGate: { get: () => live.gate },
      promptPrediction: { get: () => live.pred },
      promptEnhancement: { get: () => live.enh },
      predictionCandidates: { get: () => live.n },
      predictionTiming: { get: () => live.timing },
      enhancementModel: { get: () => live.model },
    }
    expect(resolveConfig(config)).toMatchObject({
      autoPlanEntry: false, planApprovalGate: false, promptPrediction: true, promptEnhancement: true, predictionCandidates: 2, predictionTiming: 'turn', enhancementModel: 'kimi-code/k3.2-flash',
    })
    live.auto = true
    live.gate = true
    live.pred = false
    live.enh = false
    live.n = 3
    expect(resolveConfig(config)).toMatchObject({
      autoPlanEntry: true, planApprovalGate: true, promptPrediction: false, promptEnhancement: false, predictionCandidates: 3,
    })
    for (const bad of [0, 4, 1.5, Number.NaN]) {
      expect(resolveConfig({ predictionCandidates: bad }).predictionCandidates).toBe(3)
    }
    expect(resolveConfig({
      autoPlanEntry: false, planApprovalGate: false, promptPrediction: true, promptEnhancement: true, predictionCandidates: 1,
    })).toMatchObject({
      autoPlanEntry: false, planApprovalGate: false, promptPrediction: true, promptEnhancement: true, predictionCandidates: 1,
    })
  })

  it('operator reads real-time liangshenWorkflow service and rewrites dispatch-guard row on commit', async () => {
    // Given the plugin mounted on a real Cordis context with live volatile refs,
    // When get() is read and a volatile update is emitted, Then the service answers
    // in real time and preset re-declaration writes planApprovalGate to dispatch-guard.
    const root = new Context()
    const declarations: CompositionRow[][] = []
    root.provide('agentPresets' as never, {
      register: async (definition: { plugins: CompositionRow[] }) => {
        declarations.push(definition.plugins)
        return async () => {}
      },
    } as never)
    root.provide('systemPrompt' as never, { section: () => () => {} } as never)
    const live = { autoPlanEntry: false, planApprovalGate: false, promptPrediction: true, promptEnhancement: true, predictionCandidates: 2 }
    const config = {
      autoPlanEntry: { get: () => live.autoPlanEntry },
      planApprovalGate: { get: () => live.planApprovalGate },
      promptPrediction: { get: () => live.promptPrediction },
      promptEnhancement: { get: () => live.promptEnhancement },
      predictionCandidates: { get: () => live.predictionCandidates },
    }
    const fiber = root.plugin({
      name: 'test-liangshen-workflow-service',
      inject: ['systemPrompt'],
      apply: (ctx: Context) => { apply(ctx, config) },
    })
    const guardConfigOf = (index: number): Record<string, unknown> | undefined =>
      declarations[index]?.find(row => row.id === 'dispatch-guard')?.config as Record<string, unknown> | undefined
    try {
      await fiber.await()
      for (let turn = 0; turn < 64; turn += 1) await Promise.resolve()
      const service = root.get('liangshenWorkflow')
      expect(LIANGSHEN_WORKFLOW_SERVICE).toBe('liangshenWorkflow')
      expect(service?.get()).toMatchObject(live)
      expect(guardConfigOf(0)).toEqual({ planApprovalGate: false })

      live.autoPlanEntry = true
      live.predictionCandidates = 1
      expect(service?.get()).toMatchObject({ autoPlanEntry: true, predictionCandidates: 1, planApprovalGate: false })

      live.planApprovalGate = true
      root.emit('loader/volatile-update', [])
      for (let turn = 0; turn < 64; turn += 1) await Promise.resolve()
      expect(declarations.length).toBe(2)
      expect(guardConfigOf(1)).toEqual({ planApprovalGate: true })
      const promptRow = declarations[1]?.find(row => row.id === 'minimal-prompt')
      expect((promptRow?.config as { dispatcher?: unknown } | undefined)?.dispatcher).toBe(true)

      await fiber.dispose()
      expect(root.get('liangshenWorkflow')).toBeUndefined()
    } finally {
      await root.fiber.dispose()
    }
  })
})

describe('predictionHistoryReference config contract', () => {
  it('operator gets independent volatile false default and explicit boolean overrides for history reference', () => {
    // Given: shipped schema defaults, volatile true ref, and plain boolean patches
    const parsedDefault = Config({})
    const parsedTrue = Config({ predictionHistoryReference: true })
    // When: defaults and overrides are resolved alongside promptPrediction
    const resolvedDefault = resolveConfig(parsedDefault)
    const resolvedTrue = resolveConfig(parsedTrue)
    const resolvedVolatile = resolveConfig({ promptPrediction: false, predictionHistoryReference: { get: () => true } })
    // Then: default is volatile false, independent of promptPrediction, and overrides resolve cleanly
    expect(DEFAULT_CONFIG.predictionHistoryReference).toBe(false)
    expect(resolvedDefault.predictionHistoryReference).toBe(false)
    expect(resolvedDefault.promptPrediction).toBe(false)
    expect(typeof (parsedDefault.predictionHistoryReference as { get?: unknown }).get).toBe('function')
    expect((parsedDefault.predictionHistoryReference as { get(): boolean }).get()).toBe(false)
    expect(resolvedTrue.predictionHistoryReference).toBe(true)
    expect(resolvedTrue.promptPrediction).toBe(false)
    expect(resolvedVolatile.predictionHistoryReference).toBe(true)
    expect(resolvedVolatile.promptPrediction).toBe(false)
  })
})
