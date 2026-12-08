/**
 * Write volatile fields through the Host settings surface using the revision just read; discover the entry id instead of assuming it.
 */
import type { Context } from '@deepseek-ai/cordis'
import { GITHUB_ENTRY_IDS, type GitHubProxySettings } from '../core/setup.ts'
import type { GitHubRepoConfig } from '../core/types.ts'

interface SettingsDescriptor {
  ns?: unknown
  value?: unknown
  revision?: unknown
}

type SettingsPathOp =
  | { op: 'set'; path: readonly string[]; value: unknown }
  | { op: 'unset'; path: readonly string[] }

export interface SettingsFace {
  readonly writable: boolean
  describe(options?: { redactSecrets?: boolean }): SettingsDescriptor[]
  mutate(ns: string, ops: readonly SettingsPathOp[], expectedRevision?: number): Promise<void>
}

export function resolveSettingsFace(ctx: Context): SettingsFace | undefined {
  try {
    const get = (ctx as { get?: (name: string) => unknown }).get
    if (typeof get !== 'function') return undefined
    const face = get.call(ctx, 'settings') as SettingsFace | undefined
    if (face === undefined) return undefined
    return typeof face.describe === 'function' && typeof face.mutate === 'function' ? face : undefined
  } catch {
    return undefined
  }
}

export function findGitHubSettingsEntry(face: SettingsFace): { ns: string; revision: number } | undefined {
  let descriptors: SettingsDescriptor[]
  try {
    descriptors = face.describe({ redactSecrets: true })
  } catch {
    return undefined
  }
  for (const wanted of GITHUB_ENTRY_IDS) {
    const hit = descriptors.find(descriptor => descriptor.ns === wanted)
    if (hit !== undefined) {
      const revision = typeof hit.revision === 'number' ? hit.revision : 0
      return { ns: wanted, revision }
    }
  }
  return undefined
}

/** A stale revision must be refused rather than overwrite a concurrent settings edit. */
export async function writeConfiguredRepositories(ctx: Context, repositories: readonly GitHubRepoConfig[]): Promise<void> {
  const face = resolveSettingsFace(ctx)
  if (face === undefined) throw new Error('this deployment serves no settings surface, so the repository list cannot be written')
  if (face.writable === false) throw new Error('this deployment serves configuration read-only')
  const entry = findGitHubSettingsEntry(face)
  if (entry === undefined) throw new Error('this deployment exposes no settings form for the GitHub extension')
  await face.mutate(entry.ns, [{ op: 'set', path: ['repositories'], value: repositories }], entry.revision)
}

/** Store mode and URL atomically against one revision so they cannot be split by a concurrent edit. */
export async function writeProxySettings(ctx: Context, settings: GitHubProxySettings): Promise<void> {
  const face = resolveSettingsFace(ctx)
  if (face === undefined) throw new Error('this deployment serves no settings surface, so the proxy settings cannot be written')
  if (face.writable === false) throw new Error('this deployment serves configuration read-only')
  const entry = findGitHubSettingsEntry(face)
  if (entry === undefined) throw new Error('this deployment exposes no settings form for the GitHub extension')
  await face.mutate(entry.ns, [
    { op: 'set', path: ['proxyMode'], value: settings.mode },
    { op: 'set', path: ['proxyUrl'], value: settings.url },
  ], entry.revision)
}
