export interface RemoteProjectsTogglePreference {
  get(): boolean
  subscribe(listener: () => void): () => void
}
