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

export function sessionRowMetaShowsDevice(mode: SessionRowMetaMode): boolean {
  return mode === 'both' || mode === 'device'
}

export function selectSessionRowMeta(
  mode: SessionRowMetaMode,
  meta: { branch?: string | null; device?: string | null },
): { branch: string | null; device: string | undefined } {
  return {
    branch: mode === 'both' || mode === 'branch' ? meta.branch || null : null,
    device: sessionRowMetaShowsDevice(mode) ? meta.device || undefined : undefined,
  }
}
