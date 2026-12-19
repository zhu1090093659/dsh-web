import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
import type { WebRoute } from '@deepseek-ai/dsh-host-webserver'
import { connectionAdmits, type HostConnectionReader } from './host/connection-trust.ts'
import { isConnectionOrLoopbackAllowed } from './host/pair-access.ts'
import { RUNTIME_ROUTE } from './core/contract.ts'

export const DEFAULT_ASSET_PATH = join(dirname(fileURLToPath(import.meta.url)), 'assets', 'mermaid.min.js')

export interface DiagramRouteDeps {
  assetPath?: string
  connection?: HostConnectionReader
}

const ALLOWED_METHODS = new Set(['GET', 'HEAD'])

function writeError(res: ServerResponse, status: number, message: string): void {
  res.statusCode = status
  res.setHeader('Content-Type', 'application/json; charset=utf-8')
  res.end(JSON.stringify({ error: message }))
}

export function makeRoutes(ctx: Context, deps: DiagramRouteDeps = {}): WebRoute[] {
  const assetPath = deps.assetPath ?? DEFAULT_ASSET_PATH
  // Cache the immutable asset; null records absence so repeated 404s do not re-read or re-warn.
  let cached: Buffer | null | undefined

  const readAsset = (): Buffer | null => {
    if (cached !== undefined) return cached
    try {
      cached = readFileSync(assetPath)
    } catch (error) {
      cached = null
      ctx.logger.warn(`diagrams: mermaid runtime asset is missing (${assetPath}): ${error instanceof Error ? error.message : String(error)}`)
    }
    return cached
  }

  const runtimeRoute: WebRoute = {
    kind: 'exact',
    path: RUNTIME_ROUTE,
    // The host must not authenticate this route before the shared loopback and official connection fence runs.
    auth: 'anonymous',
    handler: (req: IncomingMessage, res: ServerResponse): void => {
      if (!connectionAdmits(deps.connection?.(), req) && !isConnectionOrLoopbackAllowed(ctx, req)) {
        writeError(res, 403, 'forbidden: loopback-only')
        return
      }
      if (!ALLOWED_METHODS.has(req.method ?? '')) {
        writeError(res, 405, `method not allowed: ${req.method ?? ''}`)
        return
      }
      const asset = readAsset()
      if (asset === null) {
        writeError(res, 404, 'mermaid runtime asset unavailable')
        return
      }
      res.statusCode = 200
      res.setHeader('Content-Type', 'text/javascript; charset=utf-8')
      res.setHeader('Content-Length', String(asset.byteLength))
      // The runtime is immutable for a package version, so responses use a one-year cache.
      res.setHeader('Cache-Control', 'public, max-age=31536000, immutable')
      res.setHeader('X-Content-Type-Options', 'nosniff')
      if ((req.method ?? '') === 'HEAD') {
        res.end()
        return
      }
      res.end(asset)
    },
  }
  return [runtimeRoute]
}
