import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-host-webserver'
import type {} from '@deepseek-ai/dsh-tools'
import { BrowserViewService } from './host/service.ts'
import { makeRoutes } from './host/routes.ts'
import { createBrowserTools, type DurableImageRef } from './host/tools.ts'
import { effectiveConfig, type Config as RuntimeConfig } from './host/config.ts'

export { Config } from './host/config.ts'
export type { ConfigInput, ResolvedConfig } from './host/config.ts'

declare module '@deepseek-ai/cordis' {
  interface Events {
    'loader/volatile-update'(paths: readonly (readonly string[])[]): void
  }
}

export const name = 'browser-view'

export const inject = ['webServer', 'tools']

interface AttachmentStoreLike {
  saveImage(input: { data: Uint8Array; mediaType: string; name?: string }): Promise<DurableImageRef>
}

interface EntryUrlCandidate {
  readonly url?: string
  readonly open?: boolean
}

export interface AuthenticatedUrlContext {
  get?(name: string): unknown
  readonly webServer?: unknown
  emit?(subject: unknown, event: string, baseUrl: string, entries: EntryUrlCandidate[]): unknown
}

function readWebServer(ctx: AuthenticatedUrlContext): unknown {
  if (ctx.webServer !== undefined) return ctx.webServer
  if (typeof ctx.get !== 'function') return undefined
  try {
    return ctx.get('webServer')
  } catch {
    return undefined
  }
}

/**
 * Resolve the authenticated entry URL through the Host's webserver/entry-url event.
 */
export function resolveAuthenticatedUrl(ctx: AuthenticatedUrlContext, url: string): string | undefined {
  const webServer = readWebServer(ctx)
  if (webServer === undefined || typeof ctx.emit !== 'function') return undefined
  const entries: EntryUrlCandidate[] = []
  try {
    ctx.emit(webServer, 'webserver/entry-url', url, entries)
  } catch {
    return undefined
  }
  const preferred = entries.find((entry) => entry.open === true && typeof entry.url === 'string' && entry.url.length > 0)
  if (preferred?.url !== undefined) return preferred.url
  const fallback = entries.find((entry) => typeof entry.url === 'string' && entry.url.length > 0)
  return fallback?.url
}

export function apply(ctx: Context, config?: RuntimeConfig): void {
  const service = new BrowserViewService({
    resolveConfig: () => {
      const value = effectiveConfig(config)
      return value.realBrowserEnabled
        ? { mode: 'cdp', cdpEndpoint: value.cdpEndpoint }
        : { mode: 'isolated' }
    },
    // Read per sweep so an idle-window edit applies without reconnecting the browser.
    idleCloseDays: () => effectiveConfig(config).idleCloseDays,
    // Resolve per navigation because the service may mount later; absence disables auth top-up.
    authenticatedUrl: (url: string) => resolveAuthenticatedUrl(ctx, url),
    // Read per navigation so a late-bound listener can identify this Host's own refusal.
    hostOrigin: () => {
      try {
        return ctx.webServer.getOrigin()
      } catch {
        return undefined
      }
    },
  })

  // Resolve per call so the screenshot tool sees an attachment service mounted later.
  const saveImage = async (input: { data: Uint8Array; mediaType: 'image/png' | 'image/jpeg'; name?: string }): Promise<DurableImageRef> => {
    const attachments = ctx.get('attachments') as AttachmentStoreLike | undefined
    if (attachments === undefined || typeof attachments.saveImage !== 'function') {
      throw new Error('browser_screenshot needs the host attachment service to store the image; this host mounts none')
    }
    return await attachments.saveImage(input)
  }

  const { routes, upgrade } = makeRoutes({ backend: service })
  let toolDisposers: Array<() => void> = []
  const registerTools = (): void => {
    for (const dispose of toolDisposers) dispose()
    const tools = createBrowserTools({
      service,
      saveImage,
      exposeDebugTools: effectiveConfig(config).exposeDebugTools,
    })
    toolDisposers = tools.map(tool => ctx.tools.register(tool))
  }

  ctx.effect(() => {
    const disposers = routes.map(route => ctx.webServer.register(route))
    const upgradeDisposer = ctx.webServer.registerUpgrade(upgrade)
    return () => {
      for (const dispose of disposers) dispose()
      upgradeDisposer()
    }
  }, 'browser-view: routes')

  ctx.effect(() => {
    registerTools()
    return () => {
      for (const dispose of toolDisposers) dispose()
      toolDisposers = []
    }
  }, 'browser-view: tools')

  // Volatile edits replace only the browser attachment or diagnostic tool set; the next action lazily uses the new source.
  ctx.effect(() => {
    const dispose = ctx.on('loader/volatile-update', paths => {
      if (paths.some(path => path[0] === 'realBrowserEnabled' || path[0] === 'cdpEndpoint')) {
        void service.reconfigure().catch(() => undefined)
      }
      if (paths.some(path => path[0] === 'exposeDebugTools')) {
        registerTools()
      }
    })
    return () => { dispose() }
  }, 'browser-view: settings')

  ctx.effect(() => () => { void service.dispose() }, 'browser-view: browser')
}
