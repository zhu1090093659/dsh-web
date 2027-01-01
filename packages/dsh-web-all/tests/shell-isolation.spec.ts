import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { PACKAGE_DIR, HOST_BOOT_URL, dshIt, runBootScript } from './boot-harness.ts'
import { apply, _resetDegradedRouteForTest } from '../src/shell.ts'

function runBootScenario(rows: unknown[]): { ok: boolean; output: string; error?: string } {
  const script = [
    `const { boot } = await import(${JSON.stringify(HOST_BOOT_URL)})`,
    `const rows = ${JSON.stringify(rows)}`,
    `try {`,
    `  const ctx = await boot('shell-it', '__DIR__/cordis.yml', rows)`,
    `  const loader = ctx.get('loader')`,
    `  const include = [...loader.entries()][0]`,
    `  const entries = [...include.subtree.entries()].map(e => ({ id: e.options.id, state: e.fiber ? e.fiber.state : null }))`,
    `  await new Promise(r => setTimeout(r, 100))`,
    `  console.log(JSON.stringify({ ok: true, entries, goodSvc: ctx.get('goodSvc') ?? null, regs: globalThis.__REGS ?? null }))`,
    `} catch (error) {`,
    `  console.log(JSON.stringify({ ok: false, error: String(error.message).slice(0, 160) }))`,
    `}`,
  ].join('\n')
  return runBootScript(script)
}

describe('dsh-web-all fault-isolation shell (real boot)', () => {
  it('has a built shell artifact and a shell-pointing patch', () => {
    expect(existsSync(join(PACKAGE_DIR, 'lib/shell.js'))).toBe(true)
    const patch = await_import_patch()
    expect(patch).toContain("name: '@linxin666/dsh-web-all'")
    expect(patch).toMatch(/- id: web-ui-usage\n      name: '@linxin666\/dsh-usage'\n/)
    expect(existsSync(join(PACKAGE_DIR, 'lib/shells/shell.js'))).toBe(true)
    expect(patch).toMatch(/- id: web-ui-i18n\n      name: '@linxin666\/dsh-i18n'/)
  })

  dshIt('a family subpath row degrades alone exactly like the main-face shell', () => {
    const result = runBootScenario([
      { insert: [{ id: 'shell-subpath', name: '__PKG__/shells/shell.js', config: { plugin: '__DIR__/bad.mjs' } }] },
      { insert: [{ id: 'good-entry-d', name: '__DIR__/good.mjs' }] },
    ])
    expect(result.error).toBeUndefined()
    const facts = JSON.parse(result.output) as { ok: boolean; entries: Array<{ id: string; state: number }>; goodSvc: unknown }
    expect(facts.ok).toBe(true)
    expect(facts.entries.find(e => e.id === 'shell-subpath')?.state).toBe(2)
    expect(facts.entries.find(e => e.id === 'good-entry-d')?.state).toBe(2)
    expect(facts.goodSvc).toEqual({ ok: true })
  })

  dshIt('config-less row (the aggregate self row) mounts as a no-op, not an error', () => {
    const result = runBootScenario([
      { insert: [{ id: 'web-ui-compat', name: '__PKG__/index.js' }] },
      { insert: [{ id: 'good-entry', name: '__DIR__/good.mjs' }] },
    ])
    expect(result.error).toBeUndefined()
    const facts = JSON.parse(result.output) as { ok: boolean; entries: Array<{ id: string; state: number }>; goodSvc: unknown }
    expect(facts.ok).toBe(true)
    expect(facts.entries.find(e => e.id === 'web-ui-compat')?.state).toBe(2)
    expect(facts.entries.find(e => e.id === 'good-entry')?.state).toBe(2)
    expect(facts.goodSvc).toEqual({ ok: true })
  })

  dshIt('a row WITH config but no plugin name degrades loudly without killing the boot', () => {
    const result = runBootScenario([
      { insert: [{ id: 'shell-bad-config', name: '__PKG__/index.js', config: { notPlugin: true } }] },
      { insert: [{ id: 'good-entry', name: '__DIR__/good.mjs' }] },
    ])
    expect(result.error).toBeUndefined()
    const facts = JSON.parse(result.output) as { ok: boolean; entries: Array<{ id: string; state: number }>; goodSvc: unknown }
    expect(facts.ok).toBe(true)
    expect(facts.entries.find(e => e.id === 'shell-bad-config')?.state).toBe(2)
    expect(facts.entries.find(e => e.id === 'good-entry')?.state).toBe(2)
    expect(facts.goodSvc).toEqual({ ok: true })
  })

  dshIt('start-failing plugin degrades alone; healthy sibling mounts', () => {
    const result = runBootScenario([
      { insert: [{ id: 'shell-entry', name: '__PKG__/index.js', config: { plugin: '__DIR__/bad.mjs' } }] },
      { insert: [{ id: 'good-entry', name: '__DIR__/good.mjs' }] },
    ])
    expect(result.error).toBeUndefined()
    const facts = JSON.parse(result.output) as { ok: boolean; entries: Array<{ id: string; state: number }>; goodSvc: unknown }
    expect(facts.ok).toBe(true)
    const shell = facts.entries.find(e => e.id === 'shell-entry')
    const good = facts.entries.find(e => e.id === 'good-entry')
    expect(shell?.state).toBe(2)
    expect(good?.state).toBe(2)
    expect(facts.goodSvc).toEqual({ ok: true })
  })

  dshIt('import-failing plugin degrades alone; healthy sibling mounts', () => {
    const result = runBootScenario([
      { insert: [{ id: 'shell-bad-import', name: '__PKG__/index.js', config: { plugin: '__DIR__/missing-package.mjs' } }] },
      { insert: [{ id: 'good-entry-b', name: '__DIR__/good.mjs' }] },
    ])
    expect(result.error).toBeUndefined()
    const facts = JSON.parse(result.output) as { ok: boolean; entries: Array<{ id: string; state: number }>; goodSvc: unknown }
    expect(facts.ok).toBe(true)
    expect(facts.entries.find(e => e.id === 'shell-bad-import')?.state).toBe(2)
    expect(facts.entries.find(e => e.id === 'good-entry-b')?.state).toBe(2)
    expect(facts.goodSvc).toEqual({ ok: true })
  })

  dshIt('control: the alpha.2 native boot isolates a direct-mount failing plugin', () => {
    const result = runBootScenario([
      { insert: [{ id: 'bad-direct', name: '__DIR__/bad.mjs' }] },
      { insert: [{ id: 'good-entry-c', name: '__DIR__/good.mjs' }] },
    ])
    expect(result.error).toBeUndefined()
    const facts = JSON.parse(result.output || '{}') as { ok: boolean; entries: Array<{ id: string; state: number }>; goodSvc: unknown }
    expect(facts.ok).toBe(true)
    expect(facts.entries.find(e => e.id === 'bad-direct')?.state).toBe(3)
    expect(facts.entries.find(e => e.id === 'good-entry-c')?.state).toBe(2)
    expect(facts.goodSvc).toEqual({ ok: true })
  })

  dshIt('a late-provided webServer still gets the health route (boot ordering)', () => {
    const result = runBootScenario([
      { insert: [{ id: 'shell-late-web', name: '__PKG__/index.js', config: { plugin: '__DIR__/good.mjs' } }] },
      { insert: [{ id: 'late-web-provider', name: '__DIR__/late-web.mjs' }] },
    ])
    expect(result.error).toBeUndefined()
    const facts = JSON.parse(result.output) as { ok: boolean; entries: Array<{ id: string; state: number }>; regs: string[] | null }
    expect(facts.ok).toBe(true)
    expect(facts.entries.find(e => e.id === 'shell-late-web')?.state).toBe(2)
    expect(facts.regs).toContain('/api/dsh-web-all/degraded')
  })

  dshIt('shell without webServer still boots (optional degraded route skips)', () => {
    const result = runBootScenario([
      { insert: [{ id: 'shell-no-web', name: '__PKG__/index.js', config: { plugin: '__DIR__/bad.mjs' } }] },
    ])
    expect(result.error).toBeUndefined()
    const facts = JSON.parse(result.output) as { ok: boolean; entries: Array<{ id: string; state: number }> }
    expect(facts.ok).toBe(true)
    expect(facts.entries.find(e => e.id === 'shell-no-web')?.state).toBe(2)
  })

  it('multiple shell entries share the singleton degraded route without duplicate exact route error (#1363)', async () => {
    _resetDegradedRouteForTest()
    try {
      const routes = new Set<string>()
      let unregisters = 0
      const mockWebServer = {
        register: vi.fn((route: { path: string }) => {
          if (routes.has(route.path)) {
            throw new Error(`webserver: duplicate exact route "${route.path}"`)
          }
          routes.add(route.path)
          return () => {
            unregisters += 1
            routes.delete(route.path)
          }
        }),
      }

      const effects: Array<() => void> = []
      const pendingInject: Array<(scoped: unknown) => void> = []
      const createMockCtx = () => ({
        inject: (_deps: readonly string[], cb: (scoped: unknown) => void) => {
          pendingInject.push(cb)
        },
        effect: (fn: () => () => void) => {
          effects.push(fn())
        },
        on: vi.fn(),
        use: vi.fn(() => ({ dispose: async () => {} })),
      })

      for (let i = 0; i < 17; i++) {
        await apply(createMockCtx() as any, { plugin: 'node:events' })
      }
      expect(mockWebServer.register).not.toHaveBeenCalled()
      const scoped = {
        webServer: mockWebServer,
        effect: (fn: () => () => void) => {
          effects.push(fn())
        },
      }
      for (const cb of pendingInject.splice(0)) cb(scoped)

      expect(mockWebServer.register).toHaveBeenCalledTimes(1)
      expect(routes.has('/api/dsh-web-all/degraded')).toBe(true)

      for (let i = 0; i < 16; i++) {
        effects[i]?.()
      }
      expect(routes.has('/api/dsh-web-all/degraded')).toBe(true)
      expect(unregisters).toBe(0)

      effects[16]?.()
      expect(routes.has('/api/dsh-web-all/degraded')).toBe(false)
      expect(unregisters).toBe(1)
    } finally {
      _resetDegradedRouteForTest()
    }
  })

  it('operator mounts through ctx.use without ctx.plugin and ignores NOT_LIVE unload races during dynamic mount', async () => {
    // Given a context exposing Cordis 4.3.1 ctx.use and an already-inactive fiber
    const used: unknown[] = []
    const fallbackUsed: unknown[] = []
    const useFn = vi.fn((plugin: unknown) => { used.push(plugin); return { dispose: async () => {} } })
    const pluginFn = vi.fn((plugin: unknown) => { fallbackUsed.push(plugin); return { dispose: async () => {} } })
    const ctx = {
      inject: vi.fn(),
      effect: vi.fn(() => () => {}),
      on: vi.fn(),
      use: useFn,
      plugin: pluginFn,
    }
    // When mounting a valid module with ctx.use available
    await apply(ctx as any, { plugin: 'node:events' })
    // Then ctx.use receives the module while ctx.plugin stays unused
    expect(used).toHaveLength(1)
    expect(fallbackUsed).toHaveLength(0)

    // Given a context whose ctx.use rejects with NOT_LIVE while the shell fiber is still live
    const unloadingUsed: unknown[] = []
    const unloadingCtx = {
      inject: vi.fn(),
      effect: vi.fn(() => () => {}),
      on: vi.fn(),
      use: vi.fn((plugin: unknown) => { unloadingUsed.push(plugin); throw Object.assign(new Error('not live'), { code: 'NOT_LIVE' }) }),
    }
    // When mounting races with the fiber unload
    await apply(unloadingCtx as any, { plugin: 'node:events' })
    // Then ctx.use was attempted and its NOT_LIVE rejection was swallowed
    expect(unloadingUsed).toHaveLength(1)
  })
})

function await_import_patch(): string {
  return readFileSync(join(PACKAGE_DIR, 'cordis.patch.yml'), 'utf8')
}
