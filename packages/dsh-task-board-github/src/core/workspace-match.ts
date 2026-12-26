/** Match only equal repository and directory names; every miss keeps the board's existing inheritance. */

export interface WorkspaceMatchCandidate {
  readonly id: string
  readonly path?: string
  readonly name?: string
  readonly title?: string
  readonly defaultEnvironmentId?: string
}

export const MAX_REPOSITORY_NAME_CHARS = 100

export function directoryName(path: string): string {
  const trimmed = path.trim().replace(/[/\\]+$/u, '')
  if (trimmed === '') return ''
  const cut = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'))
  return cut < 0 ? trimmed : trimmed.slice(cut + 1)
}

/** Normalize separators for equality only; never score similarity. */
export function comparableName(value: string): string {
  return value.trim().toLowerCase().replace(/[._-]+/gu, '-')
}

export function workspaceMatchCandidateOf(
  environments: { mainDirectory(id: string): string } | undefined,
  row: WorkspaceMatchCandidate,
): WorkspaceMatchCandidate {
  let dir = typeof row.path === 'string' && row.path !== '' ? row.path : undefined
  if (dir === undefined && environments !== undefined && typeof row.defaultEnvironmentId === 'string' && row.defaultEnvironmentId !== '') {
    try {
      const main = environments.mainDirectory(row.defaultEnvironmentId)
      if (typeof main === 'string' && main !== '') dir = main
    } catch {
    }
  }
  const name = typeof row.name === 'string' ? row.name : (typeof row.title === 'string' ? row.title : undefined)
  return {
    id: row.id,
    ...(dir === undefined ? {} : { path: dir }),
    ...(name === undefined ? {} : { name }),
  }
}

export function workspaceIdForRepository(
  repository: string,
  workspaces: readonly WorkspaceMatchCandidate[],
): string | undefined {
  const name = comparableName(repository.slice(0, MAX_REPOSITORY_NAME_CHARS))
  if (name === '') return undefined
  const matches: string[] = []
  for (const workspace of workspaces) {
    for (const candidate of [workspace.path, workspace.name]) {
      if (candidate === undefined) continue
      const directory = comparableName(directoryName(candidate))
      if (directory !== '' && directory === name && !matches.includes(workspace.id)) matches.push(workspace.id)
    }
  }
    // An ambiguous match is a miss because only the user can choose between duplicate checkouts.
  return matches.length === 1 ? matches[0] : undefined
}
