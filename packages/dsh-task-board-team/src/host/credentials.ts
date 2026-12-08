/** Keep the Host Token in the credential store; expose status only and never include the value in snapshots, summaries, or agent payloads. */
import { credentialRef, isCredentialRefName } from '@deepseek-ai/dsh-credentials'
import type { Context } from '@deepseek-ai/cordis'

export const DEFAULT_TOKEN_REF = 'DSH_TEAM_HUB_TOKEN'

interface CredentialInfo {
  configured: boolean
  source?: string
  writable: boolean
}

export interface CredentialFace {
  resolve(ref: unknown): Promise<{ value: string; source?: string } | undefined>
  describe(ref: unknown): Promise<CredentialInfo>
  set(ref: unknown, value: string): Promise<void>
  unset(ref: unknown): Promise<void>
}

/** Resolve the credential service optionally so environment fallback keeps working without it. */
export function resolveCredentialFace(ctx: Context): CredentialFace | undefined {
  try {
    const get = (ctx as { get?: (name: string) => unknown }).get
    if (typeof get !== 'function') return undefined
    const face = get.call(ctx, 'credentials') as CredentialFace | undefined
    if (face === undefined) return undefined
    const usable = typeof face.resolve === 'function'
      && typeof face.describe === 'function'
      && typeof face.set === 'function'
      && typeof face.unset === 'function'
    return usable ? face : undefined
  } catch {
    return undefined
  }
}

function ambientToken(env: Record<string, string | undefined>, ref: string): string | undefined {
  const value = env[ref]
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

export async function describeHostToken(
  ctx: Context,
  ref: string,
  env: Record<string, string | undefined> = process.env,
): Promise<{ configured: boolean; writable: boolean; source?: string; ref: string }> {
  const face = resolveCredentialFace(ctx)
  let info: CredentialInfo | undefined
  if (face !== undefined && isCredentialRefName(ref)) {
    try {
      info = await face.describe(credentialRef(ref))
    } catch {
      info = undefined
    }
  }
  const ambient = ambientToken(env, ref)
  if (info !== undefined && info.configured) {
    return {
      configured: true,
      writable: info.writable,
      ref,
      ...(info.source === undefined ? {} : { source: info.source }),
    }
  }
  if (ambient !== undefined) {
    return { configured: true, writable: info?.writable ?? false, ref, source: 'environment' }
  }
  return { configured: false, writable: info?.writable ?? face !== undefined, ref }
}

export async function resolveHostToken(
  ctx: Context,
  ref: string,
  env: Record<string, string | undefined> = process.env,
): Promise<string | undefined> {
  if (ref.trim() === '') return undefined
  const face = resolveCredentialFace(ctx)
  if (face !== undefined && isCredentialRefName(ref)) {
    try {
      const resolved = await face.resolve(credentialRef(ref))
      if (resolved?.value !== undefined && resolved.value.trim() !== '') return resolved.value.trim()
    } catch {
      // An unreadable credential store falls back to the environment.
    }
  }
  return ambientToken(env, ref)
}

/** Store a pasted token; throws when no credential store can accept it. */
export async function setHostToken(ctx: Context, ref: string, token: string): Promise<void> {
  const face = resolveCredentialFace(ctx)
  if (face === undefined) throw new Error('this deployment serves no credential store; set the Host Token through the environment instead')
  if (!isCredentialRefName(ref)) throw new Error('"' + ref + '" is not a valid credential reference name')
  await face.set(credentialRef(ref), token)
}

/** Clear a stored token; absent values are a no-op, but a missing credential store throws. */
export async function clearHostToken(ctx: Context, ref: string): Promise<void> {
  const face = resolveCredentialFace(ctx)
  if (face === undefined) throw new Error('this deployment serves no credential store')
  if (!isCredentialRefName(ref)) throw new Error('"' + ref + '" is not a valid credential reference name')
  await face.unset(credentialRef(ref))
}
