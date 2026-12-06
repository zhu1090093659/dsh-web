/**
 * Resolve credentials in store, configured environment variable, then `GH_TOKEN` order; never return the value to browser surfaces.
 */
import { credentialRef, isCredentialRefName } from '@deepseek-ai/dsh-credentials'
import type { Context } from '@deepseek-ai/cordis'
import type { GitHubCredentialStatus } from '../core/setup.ts'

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

export async function describeGitHubCredential(
  ctx: Context,
  envName: string,
  env: Record<string, string | undefined> = process.env,
): Promise<GitHubCredentialStatus> {
  const face = resolveCredentialFace(ctx)
  let info: CredentialInfo | undefined
  if (face !== undefined && isCredentialRefName(envName)) {
    try {
      info = await face.describe(credentialRef(envName))
    } catch {
      info = undefined
    }
  }
  const ambient = ambientToken(env, envName)
  if (info !== undefined && info.configured) {
    return { configured: true, writable: info.writable, envName, ...(info.source === undefined ? {} : { source: info.source }) }
  }
  if (ambient !== undefined) {
    return {
      configured: true,
      writable: info?.writable ?? false,
      envName,
      source: 'environment',
      ...(info !== undefined && !info.writable ? { reason: 'the environment shadows this reference' } : {}),
    }
  }
  return { configured: false, writable: info?.writable ?? face !== undefined, envName, ...(face === undefined ? { reason: 'this deployment serves no credential store' } : {}) }
}

export async function resolveGitHubToken(
  ctx: Context,
  envName: string,
  env: Record<string, string | undefined> = process.env,
): Promise<string | undefined> {
  const face = resolveCredentialFace(ctx)
  if (face !== undefined && isCredentialRefName(envName)) {
    try {
      const resolved = await face.resolve(credentialRef(envName))
      if (resolved?.value !== undefined && resolved.value.trim() !== '') return resolved.value.trim()
    } catch {
      // An unreadable store falls through to the environment.
    }
  }
  return ambientToken(env, envName)
}

export async function setGitHubToken(ctx: Context, envName: string, token: string): Promise<void> {
  const face = resolveCredentialFace(ctx)
  if (face === undefined) throw new Error('this deployment serves no credential store; set the token through the environment instead')
  if (!isCredentialRefName(envName)) throw new Error(`"${envName}" is not a valid credential reference name`)
  await face.set(credentialRef(envName), token)
}

export async function clearGitHubToken(ctx: Context, envName: string): Promise<void> {
  const face = resolveCredentialFace(ctx)
  if (face === undefined) throw new Error('this deployment serves no credential store')
  if (!isCredentialRefName(envName)) throw new Error(`"${envName}" is not a valid credential reference name`)
  await face.unset(credentialRef(envName))
}

function ambientToken(env: Record<string, string | undefined>, envName: string): string | undefined {
  for (const name of [envName, 'GH_TOKEN']) {
    const value = env[name]
    if (typeof value === 'string' && value.trim() !== '') return value.trim()
  }
  return undefined
}
