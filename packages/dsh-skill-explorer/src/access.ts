/** Skill-center trust fence: loopback or an officially admitted Host connection passes.
 * Without an admission the fence stays loopback-only; the shared decision lives in the generated copy.
 */
import type { IncomingMessage } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
import { isConnectionOrLoopbackAllowed } from './pair-access.ts'

export interface HostConnectionService {
  admit?: (request: IncomingMessage) => { readonly peer?: unknown; readonly rejection?: unknown }
}

function resolveConnection(ctx: Context): HostConnectionService | undefined {
  try {
    const lookup = (ctx as { get?: (name: string, strict?: boolean) => unknown }).get
    const candidate: unknown = typeof lookup === 'function'
      ? (lookup.call(ctx, 'connection', false) ?? lookup.call(ctx, 'connection'))
      : (ctx as { connection?: unknown }).connection
    if (candidate === undefined || candidate === null || typeof candidate !== 'object') return undefined
    const service = candidate as HostConnectionService
    return typeof service.admit === 'function' ? service : undefined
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
 * @param ctx - host context; may expose the official connection service.
 * @param request - the incoming HTTP request.
 * @returns true for loopback or an admitted host connection.
 */
export function isSkillExplorerAllowed(
  ctx: Context,
  request: IncomingMessage,
  connection: HostConnectionService | undefined = resolveConnection(ctx),
): boolean {
  if (connection !== undefined && connectionAdmits(connection, request)) return true
  return isConnectionOrLoopbackAllowed(ctx, request)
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
