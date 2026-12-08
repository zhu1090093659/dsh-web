import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { apply, inject, name } from '../src/index.ts'
import { resolveConfig } from '../src/config.ts'
import { RUNTIME_ROOT_ENV, resolveRuntime } from '../src/runtime.ts'

interface Recorded {
  readonly tools: { name: string }[]
  effectInstalled: boolean
  readonly logs: string[]
  readonly serviceReads: string[]
}

/** Isolate DSH_HOME so mount tests never publish into the runner's real cache. */
const HOME = mkdtempSync(join(tmpdir(), 'dsh-win-bash-mount-spec-'))

beforeAll(() => {
  process.env.DSH_HOME = HOME
  // Keep the isolated fallback inside the suite temp home as well.
  process.env[RUNTIME_ROOT_ENV] = join(HOME, 'isolated')
})

afterAll(() => {
  delete process.env.DSH_HOME
  delete process.env[RUNTIME_ROOT_ENV]
  rmSync(HOME, { recursive: true, force: true })
})

const runtime = resolveRuntime({ platform: process.platform, arch: process.arch })
const isWindowsX64 = process.platform === 'win32' && process.arch === 'x64'

function structuralContext(
  recorded: Recorded,
  options: {
    services?: Record<string, unknown>
    registerTool?: (tool: { name: string }) => void
  } = {},
): Context {
  const services = options.services ?? {}
  const registerTool = options.registerTool ?? ((tool: { name: string }) => { recorded.tools.push(tool) })
  return {
    logger: {
      info: (message: string) => { recorded.logs.push('info ' + message) },
      warn: (message: string) => { recorded.logs.push('warn ' + message) },
      error: (message: string) => { recorded.logs.push('error ' + message) },
    },
    get: (service: string) => {
      recorded.serviceReads.push(service)
      return services[service]
    },
    on: () => () => {},
    effect: (body: () => unknown) => {
      recorded.effectInstalled = true
      if (typeof body === 'function') body()
    },
    tools: { register: (tool: { name: string }) => { registerTool(tool); return () => {} } },
    subprocess: { spawn: () => { throw new Error('this host must never reach a spawn') } },
    inject: () => ({ dispose: () => {} }),
  } as unknown as Context
}

function mountOn(
  config: unknown,
  options: Parameters<typeof structuralContext>[1] = {},
): Recorded {
  const recorded: Recorded = { tools: [], effectInstalled: false, logs: [], serviceReads: [] }
  apply(structuralContext(recorded, options), config as never)
  return recorded
}

describe('the plugin entry surface', () => {
  it('operator mapping profile rows back to the plugin gets one name matching the package', () => {
    // Given the entry's exported cordis identity,
    // When it is compared with the row the bundle patch declares,
    // Then they agree, so a mounted row is never ambiguous.
    expect(name).toBe('dsh-win-bash')
    expect(inject).toEqual(['tools', 'subprocess'])
  })
})

describe('the win_bash platform contract', () => {
  it(
    isWindowsX64
      ? 'operator on a Windows x64 host resolves the vendored shell and nothing else'
      : 'operator on a host without the vendored payload is refused instead of falling back to PATH',
    () => {
      // Given the shipped payload resolution for this host,
      // When it is inspected,
      if (isWindowsX64) {
        // Then Windows x64 resolves the absolute vendored bash.
        expect('code' in runtime).toBe(false)
        if (!('code' in runtime)) expect(runtime.bash).toContain('win32-x64')
      } else {
        expect('code' in runtime).toBe(true)
        if ('code' in runtime) expect(runtime.message.length).toBeGreaterThan(0)
      }
    },
  )

  it('operator on a host without the payload is refused with a line saying so', () => {
    // Given a host that cannot serve the vendored shell,
    if (isWindowsX64) return
    // When the entry mounts with no config,
    const recorded = mountOn(undefined)
    // Then it registers nothing and says the mount was refused.
    expect(recorded.tools).toEqual([])
    expect(recorded.logs.join('\n')).toContain('was not mounted')
  })

  it('operator on any host never gets a tool named bash or pwsh from this package', () => {
    // Given the shipped entry,
    // When it mounts,
    const recorded = mountOn(undefined)
    // Then it claims no name the host's own bash-family tools already use:
    expect(recorded.tools.some(tool => tool.name === 'bash')).toBe(false)
    expect(recorded.tools.some(tool => tool.name === 'pwsh')).toBe(false)
  })
})

describe('the win_bash registration contract', () => {
  const registrationIt = isWindowsX64 ? it : it.skip

  registrationIt('operator on a supported host gets the win_bash tool with no preset registry present', () => {
    const recorded = mountOn(undefined)
    expect(recorded.tools.map(tool => tool.name)).toEqual(['win_bash'])
    expect(recorded.serviceReads).not.toContain('agentPresets')
  })

  registrationIt('operator whose deployment carries a registry that would fail still gets the tool', () => {
    const registry = { list: () => { throw new Error('the roster must never be read') } }
    const recorded = mountOn(undefined, { services: { agentPresets: registry } })
    expect(recorded.tools.map(tool => tool.name)).toEqual(['win_bash'])
    expect(recorded.serviceReads).not.toContain('agentPresets')
  })

  registrationIt('operator mounting a legacy row that still carries syncWithLiangShen gets the tool', () => {
    const legacy: Record<string, unknown> = { syncWithLiangShen: false }
    expect(() => resolveConfig(legacy as never)).not.toThrow()
    const recorded = mountOn(legacy)
    expect(recorded.tools.map(tool => tool.name)).toEqual(['win_bash'])
  })

  registrationIt('operator mounting a config the schema rejects gets no tool and one rejection', () => {
    const recorded: Recorded = { tools: [], effectInstalled: false, logs: [], serviceReads: [] }
    let threw = false
    try {
      apply(structuralContext(recorded), { timeoutMs: 1 })
    } catch {
      threw = true
    }
    expect(threw).toBe(true)
    expect(recorded.tools).toEqual([])
  })

  registrationIt('operator whose tool registry refuses the registration gets a registration error', () => {
    const recorded = mountOn(undefined, {
      registerTool: () => { throw new Error('tool id already claimed') },
    })
    expect(recorded.logs.join('\n')).toContain('could not be registered')
  })
})
