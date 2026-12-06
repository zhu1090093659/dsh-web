/** Admits loopback, Host-admitted connections, and the legacy paired-device cookie service; without either service the fence stays loopback-only. */
import type { IncomingMessage } from 'node:http'
import { isLoopbackRequest } from './loopback.ts'

interface PairingAccess {
  isPairedDevice(request: IncomingMessage): boolean
}

interface ConnectionAdmitAccess {
  admit(request: IncomingMessage): { readonly peer?: unknown; readonly rejection?: unknown }
}

/** Structural context keeps shared sources independent of @deepseek-ai; production Context supplies get. */
interface LookupCtx {
  get?(name: string, strict?: boolean): unknown
  connection?: ConnectionAdmitAccess
  remoteWebUiPairing?: PairingAccess
}

export function isPairedOrLoopbackAllowed(ctx: LookupCtx, request: IncomingMessage): boolean {
  if (isLoopbackRequest(request)) return true
  if (admittedByConnection(ctx, request)) return true
  return lookupPairing(ctx)?.isPairedDevice(request) === true
}

function admittedByConnection(ctx: LookupCtx, request: IncomingMessage): boolean {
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

/**
 * Uses non-strict get so an unloaded service returns undefined, then falls back to a direct property for bare test contexts.
 * A property read of an un-injected cordis service throws, so the fence treats it as not paired.
 */
function lookupPairing(ctx: LookupCtx): PairingAccess | undefined {
  if (typeof ctx.get === 'function') {
    const viaGet = ctx.get('remoteWebUiPairing', false)
    return isPairingAccess(viaGet) ? viaGet : undefined
  }
  try {
    const viaProperty = ctx.remoteWebUiPairing
    return isPairingAccess(viaProperty) ? viaProperty : undefined
  } catch {
    return undefined
  }
}

function isPairingAccess(value: unknown): value is PairingAccess {
  return value !== undefined
    && value !== null
    && typeof (value as PairingAccess).isPairedDevice === 'function'
}