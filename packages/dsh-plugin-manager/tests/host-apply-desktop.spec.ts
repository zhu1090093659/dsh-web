import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import type { WebRoute } from '@deepseek-ai/dsh-host-webserver'
import { apply } from '../src/index.ts'

const ROUTES = [
  '/api/plugin-manager/check-updates',
  '/api/plugin-manager/failures',
  '/api/plugin-manager/install',
  '/api/plugin-manager/list',
  '/api/plugin-manager/mode',
  '/api/plugin-manager/remove',
  '/api/plugin-manager/restart',
  '/api/plugin-manager/set-enabled',
  '/api/plugin-manager/status',
  '/api/plugin-manager/update',
  '/api/plugin-manager/updates',
]

function desktopArgv(profileDir: string): string[] {
  return [
    '/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness',
    '/Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/index.js',
    '/Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh',
    profileDir,
    '/Applications/DeepSeek Harness.app/Contents/Resources/runtime/primary-runtime',
    '/Applications/DeepSeek Harness.app/Contents/Resources/runtime/pnpm/bin/pnpm.mjs',
    '/Applications/DeepSeek Harness.app/Contents/Resources/runtime/bin',
  ]
}

const PLAIN_ARGV = ['/usr/local/bin/node', '/usr/local/lib/node_modules/@deepseek-ai/dsh/lib/bin.js']

function publishedContext(profileDir: string): Record<string, string> {
  return { name: 'desktop', dir: profileDir, patchPath: join(profileDir, 'cordis.patch.yml') }
}

interface Case {
  publish: boolean
  desktopArgv: boolean
  realizeProfile: boolean
}

async function applyOn(shape: Case): Promise<string[]> {
  const home = mkdtempSync(join(tmpdir(), 'dsh-desktop-launch-'))
  const profileDir = join(home, 'profiles', 'desktop')
  const registered = new Map<string, WebRoute>()
  const disposers: Array<() => void> = []
  // Neutralize persisted Desktop selection so the case cannot inherit machine state.
  const saved = {
    argv: process.argv,
    profile: process.env.DSH_PROFILE,
    home: process.env.DSH_HOME,
    envHome: process.env.HOME,
    appData: process.env.APPDATA,
    xdg: process.env.XDG_CONFIG_HOME,
    desktopDefault: process.env.DSH_DESKTOP_DEFAULT_PROFILE,
  }
  try {
    if (shape.realizeProfile) {
      mkdirSync(profileDir, { recursive: true })
      writeFileSync(join(profileDir, 'package.json'), JSON.stringify({ name: 'dsh-profile-desktop', private: true }), 'utf8')
      writeFileSync(join(profileDir, 'cordis.patch.yml'), '[]\n', 'utf8')
    }
    const ctx = {
      get: (name: string) => (name === 'profileContext' && shape.publish ? publishedContext(profileDir) : undefined),
      effect: (fn: () => unknown) => {
        const disposer = fn()
        disposers.push(typeof disposer === 'function' ? disposer as () => void : () => {})
        return disposer
      },
      webServer: {
        register: (route: WebRoute) => {
          registered.set(route.path, route)
          return () => { registered.delete(route.path) }
        },
      },
    } as unknown as Context

    process.argv = shape.desktopArgv ? desktopArgv(profileDir) : PLAIN_ARGV
    delete process.env.DSH_PROFILE
    process.env.DSH_HOME = home
    process.env.HOME = home
    delete process.env.APPDATA
    delete process.env.XDG_CONFIG_HOME
    delete process.env.DSH_DESKTOP_DEFAULT_PROFILE
    await apply(ctx)
    return [...registered.keys()].sort()
  } finally {
    process.argv = saved.argv
    if (saved.profile === undefined) delete process.env.DSH_PROFILE
    else process.env.DSH_PROFILE = saved.profile
    if (saved.home === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = saved.home
    if (saved.envHome === undefined) delete process.env.HOME
    else process.env.HOME = saved.envHome
    if (saved.appData === undefined) delete process.env.APPDATA
    else process.env.APPDATA = saved.appData
    if (saved.xdg === undefined) delete process.env.XDG_CONFIG_HOME
    else process.env.XDG_CONFIG_HOME = saved.xdg
    if (saved.desktopDefault === undefined) delete process.env.DSH_DESKTOP_DEFAULT_PROFILE
    else process.env.DSH_DESKTOP_DEFAULT_PROFILE = saved.desktopDefault
    for (const disposer of disposers.reverse()) disposer()
    rmSync(home, { recursive: true, force: true })
  }
}

describe('plugin-manager host half on the packaged Desktop launcher', () => {
  it('operator: registers every gateway route from the published launched profile', async () => {
    // Given the packaged Desktop argv and the profileContext the runtime publishes
    // When the host half applies
    // Then every gateway route the browser half calls is registered
    const routes = await applyOn({ publish: true, desktopArgv: true, realizeProfile: true })
    expect(routes).toEqual(ROUTES)
  })

  it('operator: registers every gateway route from the argv fact when no service is published', async () => {
    // Given a runtime that publishes NO profileContext, whose Desktop argv
    // When the host half applies
    // Then the routes are still registered, so an older runtime is not a 404
    const routes = await applyOn({ publish: false, desktopArgv: true, realizeProfile: true })
    expect(routes).toEqual(ROUTES)
  })

  it('operator: leaves the routes unregistered when no launcher fact names a profile', async () => {
    // Given an ordinary CLI argv, no published service, and no persisted selection
    // When the host half applies
    // Then it stays dormant instead of mounting against a guessed profile
    const routes = await applyOn({ publish: false, desktopArgv: false, realizeProfile: true })
    expect(routes).toEqual([])
  })

  it('operator: leaves the routes unregistered when the named profile is not initialized', async () => {
    // Given the Desktop argv naming a directory that carries no package.json
    // When the host half applies
    // Then the gateway declines to mount on an uninitialized profile
    const routes = await applyOn({ publish: true, desktopArgv: true, realizeProfile: false })
    expect(routes).toEqual([])
  })
})
