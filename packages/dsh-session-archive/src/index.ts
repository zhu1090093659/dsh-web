import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-host-webserver'
import type {} from '@deepseek-ai/dsh-api-session-controller'
import type {} from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-workspace'
import z from '@deepseek-ai/schemastery'
import { mountOnce } from './mount-once.ts'
import { tryRunAsFiberTask } from './host/fiber-lifecycle.ts'
import { ArchiveService } from './host/janitor.ts'
import { makeArchiveRoutes } from './host/routes.ts'
import { captureConnection } from './host/connection-trust.ts'
import { readArchiveConfig, resolveAutoConfig, type SessionArchiveConfigFields } from './core/config.ts'

declare module '@deepseek-ai/cordis' {
  interface Events {
    /**
     * Volatile config values were committed into the running fiber without a
     * remount; dispatched to the owning fiber only. The settings surface edits
     * this plugin's own Config through the profile entry, so this is the edge
     * that re-arms the runtime after the user changes a setting.
     * @param paths - changed config paths as key arrays.
     * @mode emit
     */
    'loader/volatile-update'(paths: readonly (readonly string[])[]): void
  }
}

export const name = 'dsh-session-archive'
export const inject = ['webServer', 'workspaceRegistry']

export const Config = z.object({
  enabled: z.boolean().default(true).volatile(),
  autoArchiveEnabled: z.boolean().default(false).volatile(),
  autoArchiveDays: z.number().min(1).max(3650).default(7).volatile(),
  autoDeleteEnabled: z.boolean().default(false).volatile(),
  autoDeleteDays: z.number().min(1).max(3650).default(7).volatile(),
  recordManualArchive: z.boolean().default(false).volatile(),
  checkIntervalMin: z.number().min(15).max(1440).default(60).volatile(),
})

export const apply = mountOnce('@linxin666/dsh-session-archive', (ctx: Context, config?: SessionArchiveConfigFields): void => {
  const connection = captureConnection(ctx, 'dsh-session-archive: connection trust')
  let service: ArchiveService | undefined
  let disposeRoutes: (() => void) | undefined

  const rearm = (): void => {
    const value = readArchiveConfig(config)
    if (!resolveAutoConfig(value).enabled) {
      service?.stop()
      service = undefined
      disposeRoutes?.()
      disposeRoutes = undefined
      return
    }
    if (service === undefined) {
      const next = new ArchiveService(ctx)
      service = next
      void next.start()
      const disposers = makeArchiveRoutes(next, connection).map((route) => ctx.webServer.register(route))
      disposeRoutes = () => {
        for (const dispose of disposers) {
          try {
            dispose()
          } catch {
          }
        }
      }
    }
    service?.applyConfig(value)
  }

  ctx.on('loader/volatile-update', () => {
    rearm()
  })

  ctx.effect(() => {
    rearm()
    const offDeleted = typeof (ctx as { on?: unknown }).on === 'function'
      ? (ctx as unknown as { on(event: string, listener: (payload: unknown) => void): unknown }).on('workspace/session-deleted', (payload: unknown) => {
          const current = service
          if (current === undefined || payload === null || typeof payload !== 'object') return
          const sessionIds = (payload as { sessionIds?: unknown }).sessionIds
          if (!Array.isArray(sessionIds)) return
          void tryRunAsFiberTask(ctx, () => current.handleExternalSessionsDeleted(sessionIds))
        })
      : undefined
    return () => {
      if (typeof offDeleted === 'function') offDeleted()
      disposeRoutes?.()
      service?.stop()
      service = undefined
    }
  }, 'dsh-session-archive: runtime')
})
