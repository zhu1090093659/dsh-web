export type SessionRowMetaMode = 'both' | 'branch' | 'device' | 'none'

export interface SessionRowMetaPreference {
  get(): SessionRowMetaMode
  subscribe(listener: () => void): () => void
}

export function normalizeSessionRowMetaMode(value: unknown): SessionRowMetaMode {
  return value === 'branch' || value === 'device' || value === 'none' ? value : 'both'
}

export function readSessionRowMetaMode(preference?: SessionRowMetaPreference): SessionRowMetaMode {
  return preference === undefined ? 'both' : normalizeSessionRowMetaMode(preference.get())
}

export function selectSessionRowMeta(
  mode: SessionRowMetaMode,
  meta: { branch?: string | null; device?: string | null },
): { branch: string | null; device: string | undefined } {
  return {
    branch: mode === 'both' || mode === 'branch' ? meta.branch || null : null,
    device: mode === 'both' || mode === 'device' ? meta.device || undefined : undefined,
  }
}
