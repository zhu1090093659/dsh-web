/**
 * Skill-center trust fence: loopback (the desktop) always passes; a live
 * paired-device cookie is an additional allow path when remote-web-ui is
 * loaded; requests admitted by the host connection service (trusted-host / proxy)
 * pass directly. The plugin never depends on that plugin — without the service
 * the fence stays loopback-only. The decision logic lives in the generated
 * pair-access.ts copy (shared by pet / skill-explorer).
 */
import type { IncomingMessage } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
import { isPairedOrLoopbackAllowed } from './pair-access.ts'

export interface HostConnectionService {
  admit?: (request: IncomingMessage) => { readonly peer?: unknown; readonly rejection?: unknown }
}

function resolveConnection(ctx: Context): HostConnectionService | undefined {
  try {
    const candidate = typeof ctx.get === 'function'
      ? (ctx.get('connection', false) ?? ctx.get('connection'))
      : (ctx as { connection?: HostConnectionService }).connection
    return candidate !== undefined && candidate !== null && typeof candidate.admit === 'function'
      ? candidate
      : undefined
  } catch {
    return undefined
  }
}

/**
 * Whether the host connection service admits this request.
 *
 * `admit(request)` reads `connection.authentication` through the CALLING
 * context: a context that injected only `connection` throws "cannot get
 * property \"connection.authentication\" without inject" out of the request
 * handler. A bridge that cannot answer is not an admission — it keeps the
 * paired or loopback fence below instead of failing the route.
 * @param connection - the resolved host connection service.
 * @param request - the incoming HTTP request.
 * @returns true when the service admitted the request as a live Peer.
 */
function connectionAdmits(connection: HostConnectionService, request: IncomingMessage): boolean {
  if (typeof connection.admit !== 'function') return false
  try {
    const admission = connection.admit(request)
    return admission.rejection === undefined && 'peer' in admission && admission.peer !== undefined
  } catch {
    return false
  }
}

/**
 * Whether this request may enter any /api/dsh-skill-explorer route.
 * @param ctx - host context; may expose remoteWebUiPairing or connection.
 * @param request - the incoming HTTP request.
 * @returns true for loopback, a live paired-device cookie, or an admitted host connection.
 */
export function isSkillExplorerAllowed(
  ctx: Context,
  request: IncomingMessage,
  connection: HostConnectionService | undefined = resolveConnection(ctx),
): boolean {
  if (connection !== undefined && connectionAdmits(connection, request)) return true
  return isPairedOrLoopbackAllowed(ctx, request)
}

export function captureConnection(ctx: Context): () => HostConnectionService | undefined {
  let captured: HostConnectionService | undefined
  const inject = (ctx as { inject?: (names: readonly string[], callback: (scoped: Context) => unknown) => unknown }).inject
  if (typeof inject === 'function') {
    inject.call(ctx, ['connection', 'connection.authentication'], (scoped: Context) => {
      scoped.effect(() => {
        captured = resolveConnection(scoped)
        return () => {
          captured = undefined
        }
      }, 'skill-explorer: connection trust')
    })
  }
  return () => captured ?? resolveConnection(ctx)
}
