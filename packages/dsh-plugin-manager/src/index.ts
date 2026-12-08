// Official channels own writes when present; otherwise this host mounts the loopback gateway.

import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-host-webserver'
import { mountOnce } from './mount-once.ts'
import { findDshBinary, CliGateway, type NativePluginManager } from './host/gateway.ts'
import { launchedInstallAnchor, profileExists, resolveProfile, type LaunchedProfile } from './host/profile.ts'
import { makeGatewayRoutes } from './host/routes.ts'

// The cordis plugin name must stay unique in the loader's global id space.
export const name = 'ui-plugin-manager-update-check'

export const inject = ['webServer']

export const apply = mountOnce('@linxin666/dsh-client-ui-plugin-manager', applyImpl)

// profileContext is optional because only some launchers publish the running profile.
function launchedProfile(ctx: Context): LaunchedProfile | undefined {
  const facts = ctx.get('profileContext') as LaunchedProfile | undefined
  return facts === undefined || facts === null ? undefined : facts
}

// The official manager is an optional host service observed by contract, not imported.
function officialManager(ctx: Context): NativePluginManager | undefined {
  // Keep the context receiver intact because service lookup reads its own registry.
  const manager = (ctx as unknown as { get(name: string): unknown }).get('pluginManager')
  return manager === undefined || manager === null ? undefined : manager as NativePluginManager
}

function applyImpl(ctx: Context): void {
  // Gateway mode needs a resolved boot profile; otherwise the browser uses official channels.
  let facts
  const launched = launchedProfile(ctx)
  try {
    facts = resolveProfile(process.argv, process.env, launched)
  } catch (error) {
    console.error('[plugin-manager]', error instanceof Error ? error.message : String(error))
    return
  }
  if (!profileExists(facts.profileDir)) return

  const gateway = new CliGateway(facts, process.env, { nativeManager: () => officialManager(ctx) })
  const cliAvailable = (): boolean => findDshBinary() !== null
  // The installation manifest is the preferred version source because packaged Desktop may expose no CLI.
  const installAnchor = launchedInstallAnchor(launched)

  ctx.effect(() => {
    const disposers = makeGatewayRoutes({ facts, gateway, cliAvailable, installAnchor })
      .map(route => ctx.webServer.register(route))
    return () => {
      for (const dispose of disposers) dispose()
    }
  }, 'plugin-manager: gateway routes')

  // Renamed bundle rows leave stale profile names; repair them after composition settles.
  ctx.effect(() => {
    const timer = setTimeout(() => {
      void gateway.repairProfileRowNames().then((repaired) => {
        if (repaired.length === 0) return
        console.warn('[plugin-manager] 已修复 profile 中失效的行名：' + repaired.map(row => `${row.id}（${row.from} → ${row.to}）`).join('、'))
      }).catch((error: unknown) => {
        console.error('[plugin-manager] profile 行名修复失败：' + (error instanceof Error ? error.message : String(error)))
      })
    }, 1500)
    return () => { clearTimeout(timer) }
  }, 'plugin-manager: stale row name repair')
}
