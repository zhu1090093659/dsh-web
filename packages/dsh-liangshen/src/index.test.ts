
import { existsSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { PresetDefinition } from '@deepseek-ai/dsh-agent-preset-registry'
import { homedir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { dshHome } from './dsh-home.ts'
import { Config, DEFAULT_CONFIG, LIANGSHEN_WORKFLOW_SERVICE, apply, bundledPresetDir, inject, resolveConfig } from './index.ts'

async function settleMicrotasks(): Promise<void> {
  for (let turn = 0; turn < 32; turn += 1) await Promise.resolve()
}

function guardRowConfig(definition: PresetDefinition): Record<string, unknown> | undefined {
  const row = definition.plugins.find(entry => (entry as { id?: string }).id === 'dispatch-guard') as
    { config?: Record<string, unknown> } | undefined
  return row?.config
}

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
      enabled: false,
      announceToAgent: true,
      presentation: 'ptc',
      dispatcher: true,
      pagedToolPatterns: '',
      idleReclaimSteps: 0,
      autoEnterPlanMode: true,
      planApprovalGuard: true,
      planApprovalThreshold: 0.5,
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

  it('operator gets plan workflow defaults and live volatile updates', () => {
    // Given the shipped schema and volatile references, When reads run before and
    // after simulated commits, Then defaults are true/true/0.5 and reads follow refs.
    expect(DEFAULT_CONFIG).toMatchObject({ autoEnterPlanMode: true, planApprovalGuard: true, planApprovalThreshold: 0.5 })
    expect(resolveConfig(Config({}))).toMatchObject({ autoEnterPlanMode: true, planApprovalGuard: true, planApprovalThreshold: 0.5 })

    let autoEnter = false
    let guard = false
    let threshold = 0.25
    const config = {
      autoEnterPlanMode: { get: () => autoEnter },
      planApprovalGuard: { get: () => guard },
      planApprovalThreshold: { get: () => threshold },
    }
    expect(resolveConfig(config)).toMatchObject({ autoEnterPlanMode: false, planApprovalGuard: false, planApprovalThreshold: 0.25 })
    autoEnter = true
    guard = true
    threshold = 0.75
    expect(resolveConfig(config)).toMatchObject({ autoEnterPlanMode: true, planApprovalGuard: true, planApprovalThreshold: 0.75 })
  })

  it('operator marks the three plan workflow fields volatile in the schema', () => {
    // Given the Config schema object, When field metadata is inspected, Then each
    // plan workflow field is volatile with threshold default 0.5 and bounds 0.1-0.9.
    const dict = (Config as unknown as { dict: Record<string, { meta: Record<string, unknown> }> }).dict
    expect(dict['autoEnterPlanMode']?.meta['volatile']).toBe(true)
    expect(dict['planApprovalGuard']?.meta['volatile']).toBe(true)
    expect(dict['planApprovalThreshold']?.meta['volatile']).toBe(true)
    expect(dict['planApprovalThreshold']?.meta['default']).toBe(0.5)
    expect(dict['planApprovalThreshold']?.meta['min']).toBe(0.1)
    expect(dict['planApprovalThreshold']?.meta['max']).toBe(0.9)
  })

  it('operator accepts inclusive threshold bounds and rejects invalid thresholds via schema', () => {
    // Given boundary and invalid threshold candidates, When Config validates them,
    // Then 0.1 and 0.9 resolve while out-of-range and non-number values throw.
    expect(resolveConfig(Config({ planApprovalThreshold: 0.1 })).planApprovalThreshold).toBe(0.1)
    expect(resolveConfig(Config({ planApprovalThreshold: 0.9 })).planApprovalThreshold).toBe(0.9)
    for (const value of [0, 0.09, 0.0999, 0.9001, 0.91, 1, -1, Infinity, -Infinity, '0.5', true]) {
      expect(() => Config({ planApprovalThreshold: value as number }), String(value)).toThrow()
    }
  })
})

describe('liangshenWorkflow service and plan guard composition', () => {
  it('operator reads live workflow values from Cordis and service unregisters on fiber dispose', async () => {
    // Given a real Cordis context mounting apply with volatile references, When
    // references change and the fiber later disposes, Then get() tracks the refs
    // with only the two external keys and the service disappears after dispose.
    const root = new Context()
    let autoEnter = true
    let threshold = 0.5
    const fiber = root.plugin({
      name: 'liangshen-workflow-live-test',
      apply: (ctx: Context) => {
        apply(ctx, {
          autoEnterPlanMode: { get: () => autoEnter },
          planApprovalThreshold: { get: () => threshold },
        })
      },
    })
    try {
      await fiber.await()
      const service = root.get(LIANGSHEN_WORKFLOW_SERVICE)
      expect(service?.get()).toEqual({ autoEnterPlanMode: true, planApprovalThreshold: 0.5 })
      expect(Object.keys(service?.get() ?? {}).sort()).toEqual(['autoEnterPlanMode', 'planApprovalThreshold'])

      autoEnter = false
      threshold = 0.2
      expect(service?.get()).toEqual({ autoEnterPlanMode: false, planApprovalThreshold: 0.2 })
      expect(root.liangshenWorkflow?.get()).toEqual({ autoEnterPlanMode: false, planApprovalThreshold: 0.2 })

      await fiber.dispose()
      expect(root.get(LIANGSHEN_WORKFLOW_SERVICE)).toBeUndefined()
    } finally {
      await fiber.dispose()
      await root.fiber.dispose()
    }
  })

  it('operator forces workflow autoEnterPlanMode false while master enabled is off without affecting threshold', async () => {
    // Given volatile enabled, autoEnterPlanMode and planApprovalThreshold refs on a
    // real Cordis mount, When enabled flips false then back to true, Then snapshot
    // autoEnterPlanMode follows enabled && autoEnterPlanMode while threshold stays live.
    const root = new Context()
    let enabled = true
    let autoEnter = true
    let threshold = 0.4
    const fiber = root.plugin({
      name: 'liangshen-workflow-master-switch-test',
      apply: (ctx: Context) => {
        apply(ctx, {
          enabled: { get: () => enabled },
          autoEnterPlanMode: { get: () => autoEnter },
          planApprovalThreshold: { get: () => threshold },
        })
      },
    })
    try {
      await fiber.await()
      const service = root.get(LIANGSHEN_WORKFLOW_SERVICE)
      expect(service?.get()).toEqual({ autoEnterPlanMode: true, planApprovalThreshold: 0.4 })

      threshold = 0.7
      enabled = false
      expect(service?.get()).toEqual({ autoEnterPlanMode: false, planApprovalThreshold: 0.7 })
      expect(root.liangshenWorkflow?.get().autoEnterPlanMode).toBe(false)

      threshold = 0.35
      expect(service?.get()).toEqual({ autoEnterPlanMode: false, planApprovalThreshold: 0.35 })

      enabled = true
      expect(service?.get()).toEqual({ autoEnterPlanMode: true, planApprovalThreshold: 0.35 })

      autoEnter = false
      expect(service?.get()).toEqual({ autoEnterPlanMode: false, planApprovalThreshold: 0.35 })
    } finally {
      await fiber.dispose()
      await root.fiber.dispose()
    }
  })

  it('operator keeps Liangshen mounting without liangshenWorkflow and exposes it optionally via ctx.get', async () => {
    // Given a host where liangshenWorkflow is absent and Liangshen does not inject
    // it, When the bare context is queried and apply mounts with a plain ctx without
    // provide(), Then lookup returns undefined and mount/declaration still succeed.
    expect(inject).toEqual(['systemPrompt'])
    const bare = new Context()
    try {
      expect(bare.get(LIANGSHEN_WORKFLOW_SERVICE)).toBeUndefined()
    } finally {
      await bare.fiber.dispose()
    }

    const declarations: PresetDefinition[] = []
    const effects: (() => unknown)[] = []
    const plainCtx = {
      effect: (fn: () => () => unknown) => { effects.push(fn()) },
      on: () => () => {},
      inject: () => {},
      get: (name: string) => name === 'agentPresets'
        ? { register: async (definition: PresetDefinition) => { declarations.push(definition); return async () => {} } }
        : undefined,
      logger: { warn: () => {}, info: () => {} },
    }
    apply(plainCtx as never, {})
    try {
      await settleMicrotasks()
      expect(declarations).toHaveLength(1)
      expect(guardRowConfig(declarations[0]!)?.['planApprovalEnabled']).toBe(true)
    } finally {
      for (const dispose of effects.splice(0).reverse()) await dispose()
    }
  })

  it('operator injects planApprovalGuard into dispatch-guard and re-declares it on volatile commit', async () => {
    // Given a real Cordis context with an agentPresets recorder and a volatile
    // planApprovalGuard reference, When the value commits false and loader emits
    // volatile-update, Then dispatch-guard receives planApprovalEnabled false while
    // liangshenWorkflow keeps returning only autoEnterPlanMode and threshold.
    const root = new Context()
    const declared: PresetDefinition[] = []
    root.provide('agentPresets' as never, {
      register: async (definition: PresetDefinition) => {
        declared.push(definition)
        return async () => {}
      },
    } as never)
    let planGuard = true
    let autoEnter = false
    let threshold = 0.4
    const fiber = root.plugin({
      name: 'liangshen-plan-guard-override-test',
      apply: (ctx: Context) => {
        apply(ctx, {
          planApprovalGuard: { get: () => planGuard },
          autoEnterPlanMode: { get: () => autoEnter },
          planApprovalThreshold: { get: () => threshold },
        })
      },
    })
    try {
      await fiber.await()
      await settleMicrotasks()
      expect(declared.length).toBeGreaterThanOrEqual(1)
      expect(guardRowConfig(declared.at(-1)!)?.['planApprovalEnabled']).toBe(true)
      expect(root.get('liangshenWorkflow')?.get()).toEqual({ autoEnterPlanMode: false, planApprovalThreshold: 0.4 })
      const beforeCommitCount = declared.length

      planGuard = false
      threshold = 0.65
      root.emit('loader/volatile-update', [['planApprovalGuard']])
      await settleMicrotasks()

      expect(declared.length).toBeGreaterThan(beforeCommitCount)
      expect(guardRowConfig(declared.at(-1)!)?.['planApprovalEnabled']).toBe(false)
      expect(root.get('liangshenWorkflow')?.get()).toEqual({ autoEnterPlanMode: false, planApprovalThreshold: 0.65 })
    } finally {
      await fiber.dispose()
      await root.fiber.dispose()
    }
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
