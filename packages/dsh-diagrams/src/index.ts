import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-host-webserver'
import { makeRoutes } from './routes.ts'
import { captureConnection } from './host/connection-trust.ts'
import { mountOnce } from './mount-once.ts'

export const name = 'diagrams'

export const inject = ['webServer']

export { RUNTIME_ROUTE } from './core/contract.ts'

function applyImpl(ctx: Context): void {
  const connection = captureConnection(ctx, 'diagrams: connection trust')
  const routes = makeRoutes(ctx, { connection })
  ctx.effect(() => {
    const disposers = routes.map(route => ctx.webServer.register(route))
    return () => {
      for (const dispose of disposers) dispose()
    }
  }, 'diagrams: vendor route')
}

// Aggregate and standalone mounts can coexist, so register the route only once.
export const apply = mountOnce('@linxin666/dsh-client-ui-diagrams', applyImpl)
