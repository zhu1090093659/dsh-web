
import { privateIPv4 } from './lan.ts'
import { isLoopbackBind } from './host-bind-capability.ts'

export interface StartupFacts {
  host?: string
  port?: number
}

export interface LanBindCapability {
  wildcardSupported: boolean
  candidates: string[]
}

export type ForwardStopReason =
  | 'off'
  | 'host-bind'
  | 'no-address'

export interface ForwardPlan {
  host: string | undefined
  reason: ForwardStopReason | undefined
}

export function privateLanCandidates(addresses: readonly string[], current?: string): string[] {
  const eligible = addresses.filter(privateIPv4)
  if (current === undefined || !eligible.includes(current)) return eligible
  return [current, ...eligible.filter(ip => ip !== current)]
}

// Yield when the host already binds a non-loopback address; otherwise use one concrete LAN address, never a wildcard.
export function forwardPlanOf(
  lanBind: boolean | undefined,
  startupHost: string | undefined,
  capability: LanBindCapability,
): ForwardPlan {
  if (lanBind !== true) return { host: undefined, reason: 'off' }
  if (typeof startupHost === 'string' && startupHost !== '' && isLanReachableBind(startupHost)) {
    return { host: undefined, reason: 'host-bind' }
  }
  const host = capability.candidates[0]
  return host === undefined ? { host: undefined, reason: 'no-address' } : { host, reason: undefined }
}

export function isLanReachableBind(host: string | undefined): boolean {
  return !isLoopbackBind(host)
}

export interface AppliedFirewallState {
  enabled: boolean
  port: number
}

export const DEFAULT_MANAGED_PROFILE = 'web'

export function resolveManagedProfile(
  configured: string | undefined,
  launched: string | undefined,
  env: string | undefined,
): string {
  return configured ?? launched ?? env ?? DEFAULT_MANAGED_PROFILE
}

export function firewallActionNeeded(
  previous: AppliedFirewallState | undefined,
  next: AppliedFirewallState | undefined,
): boolean {
  if (next === undefined) return false
  if (previous === undefined) return true
  return previous.enabled !== next.enabled || previous.port !== next.port
}
