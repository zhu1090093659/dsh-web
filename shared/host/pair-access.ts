/** Admits loopback or requests verified by the official Host connection service; everything else is refused. */
import type { IncomingMessage } from 'node:http'
import { isLoopbackRequest } from './loopback.ts'

interface ConnectionAdmitAccess {
  admit(request: IncomingMessage): { readonly peer?: unknown; readonly rejection?: unknown }
}

/** Structural context keeps shared sources independent of @deepseek-ai; production Context supplies get. */
interface LookupCtx {
  get?(name: string, strict?: boolean): unknown
  connection?: ConnectionAdmitAccess
}

export function isConnectionOrLoopbackAllowed(ctx: LookupCtx, request: IncomingMessage): boolean {
  if (isLoopbackRequest(request)) return true
  try {
    const candidate = typeof ctx.get === 'function'
      ? ctx.get('connection', false)
      : ctx.connection
    if (candidate === undefined || candidate === null || typeof (candidate as ConnectionAdmitAccess).admit !== 'function') {
      return false
    }
    const admission = (candidate as ConnectionAdmitAccess).admit(request)
    return admission !== undefined && admission !== null && admission.rejection === undefined && admission.peer !== undefined
  } catch {
    return false
  }
}
