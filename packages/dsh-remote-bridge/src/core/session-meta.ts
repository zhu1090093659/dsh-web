
import { failureText } from './gateway-errors.ts'

export interface LiveSessionFace {
  readonly id: string
}

export interface SessionStoreFace {
  get(id: string): LiveSessionFace | undefined
}

export interface SessionTitleFace {
  get(session: LiveSessionFace): { readonly title: string } | undefined
}

export interface ArchiveSetFace {
  readonly archivedSessionIds: readonly string[]
}

export interface WorkspaceFace {
  readonly id: string
  readonly path: string
  readonly title: string
  readonly createdAt?: string
  readonly updatedAt?: string
}

export interface WorkspaceRowFace {
  readonly id: string
  readonly path?: string | undefined
  readonly defaultEnvironmentId?: string | undefined
  readonly title: string
  readonly createdAt?: string
  readonly updatedAt?: string
}

export interface WorkspacesFace extends ArchiveSetFace {
  list(): readonly WorkspaceRowFace[]
  readonly environments?: { mainDirectory?(id: string): string } | undefined
  readonly pinnedSessionIds: readonly string[]
  readonly canDeleteSessions?: boolean | undefined
}

function resolveWorkspacePath(registry: WorkspacesFace, workspace: WorkspaceRowFace): string {
  if (typeof workspace.path === 'string' && workspace.path !== '') return workspace.path
  const envId = workspace.defaultEnvironmentId
  if (typeof envId !== 'string' || envId === '') return ''
  const mainDirectory = registry.environments?.mainDirectory
  if (typeof mainDirectory !== 'function') return ''
  try {
    const resolved = mainDirectory.call(registry.environments, envId)
    return typeof resolved === 'string' ? resolved : ''
  } catch {
    return ''
  }
}

export interface WorkspaceListAnswer {
  readonly workspaces: readonly WorkspaceFace[]
  readonly archivedSessionIds: readonly string[]
  readonly pinnedSessionIds: readonly string[]
  readonly capabilities?: { readonly sessionDelete: boolean }
}

export interface SessionMetaFaces {
  readonly sessions?: SessionStoreFace | undefined
  readonly titles?: SessionTitleFace | undefined
  readonly archive?: ArchiveSetFace | undefined
  readonly workspaces?: WorkspacesFace | undefined
}

export const TITLES_MAX_IDS = 100
export const TITLE_CACHE_TTL_MS = 10_000
export const TITLE_CACHE_LIMIT = 512

interface CacheEntry {
  readonly title: string
  readonly at: number
}

// Use a short TTL because title changes have no invalidation event; each batch read is a refresh point.
export class SessionMeta {
  readonly #faces: () => SessionMetaFaces
  readonly #now: () => number
  readonly #log: (message: string) => void
  readonly #ttlMs: number
  readonly #titles = new Map<string, CacheEntry>()

  constructor(faces: () => SessionMetaFaces, now: () => number, log: (message: string) => void, ttlMs = TITLE_CACHE_TTL_MS) {
    this.#faces = faces
    this.#now = now
    this.#log = log
    this.#ttlMs = ttlMs
  }

  title(id: string): string {
    const now = this.#now()
    const cached = this.#titles.get(id)
    if (cached !== undefined && now - cached.at < this.#ttlMs) return cached.title
    const title = this.#resolve(id)
    this.#titles.delete(id)
    this.#titles.set(id, { title, at: now })
    this.#evict()
    return title
  }

  cachedTitle(id: string): string | undefined {
    const cached = this.#titles.get(id)
    if (cached === undefined || this.#now() - cached.at >= this.#ttlMs) return undefined
    return cached.title
  }

  forget(id: string): void {
    this.#titles.delete(id)
  }

  // Omit archived when the registry is unavailable instead of reporting false.
  archiveSet(): ReadonlySet<string> | undefined {
    try {
      const ids = this.#faces().archive?.archivedSessionIds
      return ids === undefined ? undefined : new Set(ids)
    } catch (error) {
      this.#log(`the session archive set could not be read: ${failureText(error)}`)
      return undefined
    }
  }

  // An unmounted workspace registry is unavailable, not an empty workspace list.














  canDeleteSessions(): boolean | undefined {
    const value = this.#faces().workspaces?.canDeleteSessions
    return typeof value === 'boolean' ? value : undefined
  }

  workspaceList(): WorkspaceListAnswer | undefined {
    const registry = this.#faces().workspaces
    if (registry === undefined) return undefined
    const canDelete = typeof registry.canDeleteSessions === 'boolean' ? registry.canDeleteSessions : undefined
    return {
      workspaces: registry.list().map(workspace => ({
        id: workspace.id,
        path: resolveWorkspacePath(registry, workspace),
        title: workspace.title,
        ...(workspace.createdAt === undefined ? {} : { createdAt: workspace.createdAt }),
        ...(workspace.updatedAt === undefined ? {} : { updatedAt: workspace.updatedAt }),
      })),
      archivedSessionIds: [...registry.archivedSessionIds],
      pinnedSessionIds: [...registry.pinnedSessionIds],
      ...(canDelete === undefined ? {} : { capabilities: { sessionDelete: canDelete } }),
    }
  }


  #resolve(id: string): string {
    try {
      const faces = this.#faces()
      const session = faces.sessions?.get(id)
      if (session === undefined) return ''
      return faces.titles?.get(session)?.title ?? ''
    } catch (error) {


      this.#log(`the title of session "${id}" could not be read: ${failureText(error)}`)
      return ''
    }
  }


  #evict(): void {
    while (this.#titles.size > TITLE_CACHE_LIMIT) {
      const oldest = this.#titles.keys().next()
      if (oldest.done === true) return
      this.#titles.delete(oldest.value)
    }
  }
}
