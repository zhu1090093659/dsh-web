/**
 * Carry the host-published summary beside the seats because seat props cannot transport it.
 */
import { useSyncExternalStore } from 'react'
import { GITHUB_EXTENSION_ID } from '../../core/types.ts'

export interface GitHubRepositorySummary {
  owner: string
  repository: string
  inclusionLabel: string
  prCreationEnabled: boolean
  hasCredential: boolean
}

export interface GitHubSummary {
  enabled?: boolean
  hasCredential?: boolean
  repositories?: GitHubRepositorySummary[]
}

// Treat a foreign payload as absent instead of rendering another provider's summary.
function decode(value: unknown): GitHubSummary | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  const repositories = Array.isArray(record.repositories)
    ? record.repositories.flatMap(entry => {
        if (typeof entry !== 'object' || entry === null) return []
        const repo = entry as Record<string, unknown>
        if (typeof repo.owner !== 'string' || typeof repo.repository !== 'string') return []
        return [{
          owner: repo.owner,
          repository: repo.repository,
          inclusionLabel: typeof repo.inclusionLabel === 'string' ? repo.inclusionLabel : '',
          prCreationEnabled: repo.prCreationEnabled === true,
          hasCredential: repo.hasCredential === true,
        }]
      })
    : undefined
  return {
    ...(typeof record.enabled === 'boolean' ? { enabled: record.enabled } : {}),
    ...(typeof record.hasCredential === 'boolean' ? { hasCredential: record.hasCredential } : {}),
    ...(repositories === undefined ? {} : { repositories }),
  }
}

let current: GitHubSummary | undefined
const listeners = new Set<() => void>()

export function acceptPublishedSummaries(published: Readonly<Record<string, unknown>>): void {
  setSummary(decode(published[GITHUB_EXTENSION_ID]))
}

// Skip notification when the published value is unchanged.
export function setSummary(next: GitHubSummary | undefined): void {
  if (current === next) return
  current = next
  for (const listener of [...listeners]) {
    try {
      listener()
    } catch {
      // A subscriber must never break the extension's own bookkeeping.
    }
  }
}

export function clearSummary(): void {
  setSummary(undefined)
}

export function getSummary(): GitHubSummary | undefined {
  return current
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export function useGitHubSummary(): GitHubSummary | undefined {
  return useSyncExternalStore(subscribe, getSummary, getSummary)
}
