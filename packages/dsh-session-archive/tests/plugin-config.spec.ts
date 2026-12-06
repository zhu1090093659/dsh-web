// @vitest-environment node

import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { WebRoute } from '@deepseek-ai/dsh-host-webserver'
import { Config, apply } from '../src/index.ts'
import { DEFAULT_AUTO_CONFIG, readArchiveConfig, resolveAutoConfig, type SessionArchiveConfigFields } from '../src/core/config.ts'

const DOCUMENTED_DEFAULTS = {
  enabled: true,
  autoArchiveEnabled: false,
  autoArchiveDays: 7,
  autoDeleteEnabled: false,
  autoDeleteDays: 7,
  recordManualArchive: false,
  checkIntervalMin: 60,
}

const ROUTE_PATHS = [
  '/api/dsh-session-archive/inventory',
  '/api/dsh-session-archive/preview',
  '/api/dsh-session-archive/archive',
  '/api/dsh-session-archive/unarchive',
  '/api/dsh-session-archive/delete',
  '/api/dsh-session-archive/auto/preview',
  '/api/dsh-session-archive/auto/run',
]

function volatileField<T>(value: T): { get(): T; set(next: T): void } {
  let current = value
  return {
    get: () => current,
    set: (next) => { current = next },
  }
}

interface HostMount {
  routes: WebRoute[]
  commitVolatile(paths?: readonly (readonly string[])[]): void
  dispose(): void
}

function mountHost(config: SessionArchiveConfigFields): HostMount {
  const routes: WebRoute[] = []
  const disposers: Array<() => void> = []
  let volatileListener: ((paths: readonly (readonly string[])[]) => void) | undefined
  const ctx = {
    effect: (run: () => unknown) => {
      const dispose = run()
      if (typeof dispose === 'function') disposers.push(dispose as () => void)
      return () => {}
    },
    on: (name: string, listener: never) => {
      if (name === 'loader/volatile-update') volatileListener = listener
      return () => {}
    },
    get: () => undefined,
    webServer: {
      register: (route: WebRoute) => {
        routes.push(route)
        return () => {
          const index = routes.indexOf(route)
          if (index >= 0) routes.splice(index, 1)
        }
      },
    },
  }
  apply(ctx as never, config)
  return {
    routes,
    commitVolatile: (paths = [['enabled']]) => { volatileListener?.(paths) },
    dispose: () => {
      for (const dispose of disposers.reverse()) dispose()
    },
  }
}

function routePaths(mount: HostMount): string[] {
  return mount.routes.map((route) => route.path)
}

function formFields(): Record<string, { meta?: { volatile?: boolean } } | undefined> {
  const json = Config.toJSON() as unknown as {
    uid: number
    refs?: Record<string, { meta?: { volatile?: boolean }; dict?: Record<string, number> }>
  }
  const root = json.refs?.[String(json.uid)]
  const fields: Record<string, { meta?: { volatile?: boolean } } | undefined> = {}
  for (const [field, id] of Object.entries(root?.dict ?? {})) fields[field] = json.refs?.[String(id)]
  return fields
}

let previousHome: string | undefined

beforeEach(() => {
  previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'dsh-session-archive-plugin-'))
})

afterEach(() => {
  if (previousHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = previousHome
})

describe('host activation settings', () => {
  it('admin sees every documented setting served by the plugin schema with its default', () => {
    // Given the plugin Config schema the Host serves as this entry's settings page
    const dict = formFields()

    // When the schema fields and the values the Host hands the activation are read
    const fields = Object.keys(dict)
    const effective = readArchiveConfig(Config({}) as SessionArchiveConfigFields)

    // Then every documented field is live-editable and defaults to the documented value
    expect(fields).toEqual(Object.keys(DOCUMENTED_DEFAULTS))
    for (const field of fields) expect(dict[field]?.meta?.volatile).toBe(true)
    expect(effective).toEqual(DOCUMENTED_DEFAULTS)
  })

  it('operator switching the plugin off unmounts the archive routes without a remount', () => {
    // Given a running activation with its management routes registered
    const enabled = volatileField(true)
    const mount = mountHost({ enabled })
    expect(routePaths(mount)).toEqual(ROUTE_PATHS)

    // When the Host commits the user's write to `enabled: false` and the loader announces it
    enabled.set(false)
    mount.commitVolatile([['enabled']])

    // Then the whole management surface is gone
    expect(routePaths(mount)).toEqual([])

    enabled.set(true)
    mount.commitVolatile([['enabled']])
    expect(routePaths(mount)).toEqual(ROUTE_PATHS)

    mount.dispose()
  })

  it('operator sees the plugin serve nothing when it is activated already switched off', () => {
    // Given a row whose committed settings have the plugin disabled
    const mount = mountHost({ enabled: volatileField(false) })

    // When the activation is inspected
    // Then no route, and therefore no session mutation surface, was mounted
    expect(routePaths(mount)).toEqual([])

    mount.dispose()
  })
})

describe('recordManualArchive setting', () => {
  it('admin sees the backfill switch served off by default', () => {
    // Given the plugin Config schema the Host serves as this entry's settings page
    const dict = formFields()

    // When the raw activation values are read and resolved
    const effective = readArchiveConfig(Config({}) as SessionArchiveConfigFields)
    const resolved = resolveAutoConfig(effective)

    // Then the switch exists, is live-editable, and defaults to off
    expect(dict['recordManualArchive']?.meta?.volatile).toBe(true)
    expect(resolved.recordManualArchive).toBe(false)
    expect(DEFAULT_AUTO_CONFIG.recordManualArchive).toBe(false)
  })

  it('admin switching the backfill on reaches the resolved policy unchanged', () => {
    // Given an activation whose committed settings turn the backfill on
    const field = volatileField(false)
    const before = resolveAutoConfig(readArchiveConfig({ recordManualArchive: field } as SessionArchiveConfigFields))

    // When the Host commits the user's write to `recordManualArchive: true`
    field.set(true)
    const after = resolveAutoConfig(readArchiveConfig({ recordManualArchive: field } as SessionArchiveConfigFields))

    // Then the switch is off while unwritten and follows the committed value
    expect(before.recordManualArchive).toBe(false)
    expect(after.recordManualArchive).toBe(true)
    expect(after).toEqual({ ...DEFAULT_AUTO_CONFIG, recordManualArchive: true })
  })
})
