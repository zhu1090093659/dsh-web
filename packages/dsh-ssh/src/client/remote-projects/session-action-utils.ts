import { tt } from '../panel/helpers.ts'
import type { SshKey } from '../locales.ts'
import type { RemoteArchiveActivityItem } from './controller.ts'

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function wsLabel(
  ctx: unknown,
  key: string,
  values: Record<string, string | number> | undefined,
  fallbackKey: SshKey,
  fallbackValues?: Record<string, string | number>,
): string {
  try {
    const locale = (ctx as { locale?: { bind?: (ns: string) => (k: string, p?: Record<string, string | number>) => string } } | null | undefined)?.locale
    const bound = typeof locale?.bind === 'function' ? locale.bind('workspace') : undefined
    if (typeof bound === 'function') {
      const out = bound(key, values)
      if (typeof out === 'string' && out !== '' && out !== key) return out
    }
  } catch {
    // Official workspace dictionary is absent in isolated tests or minimal shells.
  }
  return tt(fallbackKey, fallbackValues ?? values)
}

export function errorCodeOf(error: unknown): string | undefined {
  if (!isRecord(error)) return undefined
  if (typeof error.code === 'string' && error.code !== '') return error.code
  if (isRecord(error.rpcError) && typeof error.rpcError.code === 'string' && error.rpcError.code !== '') return error.rpcError.code
  return undefined
}

export function errorDetailsOf(error: unknown): Record<string, unknown> | undefined {
  if (!isRecord(error)) return undefined
  if (isRecord(error.details)) return error.details
  if (isRecord(error.rpcError) && isRecord(error.rpcError.details)) return error.rpcError.details
  return undefined
}

export function errorMessageOf(error: unknown): string {
  if (error instanceof Error) return error.message
  if (isRecord(error) && typeof error.message === 'string' && error.message !== '') return error.message
  return String(error)
}

export function toRpcError(error: unknown): { code: string; message: string; details?: Record<string, unknown> } {
  const details = errorDetailsOf(error)
  return {
    code: errorCodeOf(error) ?? 'gateway/internal',
    message: errorMessageOf(error),
    ...(details !== undefined ? { details } : {}),
  }
}

export function activeArchiveFailure(error: unknown): { activity: RemoteArchiveActivityItem[] } | undefined {
  if (errorCodeOf(error) !== 'workspace/session-active') return undefined
  const details = errorDetailsOf(error)
  const raw = details !== undefined && Array.isArray(details.activity) ? details.activity : []
  const activity: RemoteArchiveActivityItem[] = []
  for (const item of raw) {
    if (!isRecord(item)) continue
    const kind = typeof item.kind === 'string' && item.kind !== '' ? item.kind : 'other'
    const items = Array.isArray(item.items)
      ? item.items.filter(isRecord).map(entry => ({
        ...(typeof entry.id === 'string' ? { id: entry.id } : {}),
        ...(typeof entry.label === 'string' ? { label: entry.label } : {}),
      }))
      : undefined
    activity.push({ kind, ...(items !== undefined ? { items } : {}) })
  }
  return { activity }
}

export function toWorkspaceArchiveError(error: unknown, sessionId: string): Error {
  const code = errorCodeOf(error) ?? 'gateway/internal'
  if (code !== 'workspace/session-active') return error instanceof Error ? error : new Error(errorMessageOf(error))
  const failure = activeArchiveFailure(error)
  const err = new Error(errorMessageOf(error))
  err.name = 'WorkspaceArchiveError'
  ;(err as Error & { rpcError?: unknown }).rpcError = {
    code,
    message: errorMessageOf(error),
    details: {
      sessionId,
      activity: failure?.activity ?? [],
    },
  }
  return err
}
