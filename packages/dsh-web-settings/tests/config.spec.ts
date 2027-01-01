import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as hostEntry from '../src/index.ts'

const tempDirs: string[] = []
const liveApps: Context[] = []

afterEach(async () => {
  for (const app of liveApps.splice(0)) await app.fiber.dispose()
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('web-ui-settings host entry', () => {
  it('operator host plugin activates without webServer or settings services and registers no routes', async () => {
    // Given a Cordis context with no webServer and no settings service mounted
    const app = new Context()
    liveApps.push(app)
    const routes: unknown[] = []

    // When the host entry loads as a plugin with legacy proxy config
    const fiber = app.plugin(hostEntry, { trustedProxyHosts: ['proxy.example.test'] } as never)
    await fiber

    // Then it activates with zero route registrations and no required inject gate
    expect(fiber.isReady).toBe(true)
    expect(routes).toEqual([])
    expect('Config' in hostEntry).toBe(false)
    expect('inject' in hostEntry).toBe(false)
    expect('DEFAULT_PROXY_TOKEN_ENV' in hostEntry).toBe(false)
    expect('resolveProxyAccess' in hostEntry).toBe(false)
    await fiber.dispose()
    expect(routes).toEqual([])
  })

  it('operator host plugin never reads or renames legacy settings YAML under DSH_HOME', async () => {
    // Given a DSH_HOME holding legacy settings.yaml and an imported rename candidate
    const dir = mkdtempSync(join(tmpdir(), 'web-ui-settings-home-'))
    tempDirs.push(dir)
    const legacy = join(dir, 'settings.yaml')
    const imported = join(dir, 'settings.yaml.imported')
    writeFileSync(legacy, 'web_settings_namespaces:\n  - task-board\n')
    writeFileSync(imported, 'web_settings_namespaces:\n  - pet\n')
    const previousHome = process.env.DSH_HOME
    process.env.DSH_HOME = dir
    const app = new Context()
    liveApps.push(app)
    const routes: unknown[] = []
    app.provide('webServer', { register: (route: unknown) => { routes.push(route); return () => {} } })

    try {
      // When the host entry activates and later disposes
      const fiber = app.plugin(hostEntry)
      await fiber
      await fiber.dispose()
    } finally {
      if (previousHome === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = previousHome
    }

    // Then no route was mounted and both legacy files remain untouched on disk
    expect(routes).toEqual([])
    expect(readFileSync(legacy, 'utf8')).toContain('task-board')
    expect(readFileSync(imported, 'utf8')).toContain('pet')
  })
})
