/**
 * Bridges to the Host admission decision; a missing or throwing bridge fails closed so callers retain their own fence.
 */

import type { IncomingMessage } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'

export interface HostConnectionService {
  admit?: (request: IncomingMessage) => { readonly peer?: unknown; readonly rejection?: unknown }
}

export type HostConnectionReader = () => HostConnectionService | undefined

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

export function connectionAdmits(connection: HostConnectionService | undefined, request: IncomingMessage): boolean {
  if (connection === undefined || typeof connection.admit !== 'function') return false
  try {
    const admission = connection.admit(request)
    return admission.rejection === undefined && 'peer' in admission && admission.peer !== undefined
  } catch {
    return false
  }
}

/**
 * Captures connection in a scope that injects connection.authentication, because admit(request) resolves it through the calling fiber.
 * Falls back to an optional bare lookup when that service is absent.
 */
export function captureConnection(ctx: Context, effectName: string): HostConnectionReader {
  let captured: HostConnectionService | undefined
  const inject = (ctx as { inject?: (names: readonly string[], callback: (scoped: Context) => unknown) => unknown }).inject
  if (typeof inject === 'function') {
    inject.call(ctx, ['connection', 'connection.authentication'], (scoped: Context) => {
      scoped.effect(() => {
        captured = resolveConnection(scoped)
        return () => {
          captured = undefined
        }
      }, effectName)
    })
  }
  return () => captured ?? resolveConnection(ctx)
}
