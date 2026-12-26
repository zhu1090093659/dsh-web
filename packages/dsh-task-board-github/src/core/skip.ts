export const ISSUE_SKIP_MAX = 500

export interface IssueSkipEntry {
  owner: string
  repository: string
  issueNumber: number
  deletedAt: number
}

export function issueSkipKey(owner: string, repository: string, issueNumber: number): string {
  return owner.trim().toLowerCase() + '/' + repository.trim().toLowerCase() + '#' + String(issueNumber)
}

function isValidEntry(value: unknown): value is IssueSkipEntry {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const row = value as Record<string, unknown>
  return typeof row.owner === 'string' && row.owner.trim() !== ''
    && typeof row.repository === 'string' && row.repository.trim() !== ''
    && typeof row.issueNumber === 'number' && Number.isInteger(row.issueNumber) && row.issueNumber > 0
    && typeof row.deletedAt === 'number' && Number.isFinite(row.deletedAt)
}

export function normalizeIssueSkipList(value: unknown): IssueSkipEntry[] {
  if (!Array.isArray(value)) return []
  const byKey = new Map<string, IssueSkipEntry>()
  for (const item of value) {
    if (!isValidEntry(item)) continue
    const clean: IssueSkipEntry = {
      owner: item.owner.trim().toLowerCase(),
      repository: item.repository.trim().toLowerCase(),
      issueNumber: item.issueNumber,
      deletedAt: item.deletedAt,
    }
    const key = issueSkipKey(clean.owner, clean.repository, clean.issueNumber)
    const prev = byKey.get(key)
    if (prev === undefined || clean.deletedAt >= prev.deletedAt) byKey.set(key, clean)
  }
  const sorted = [...byKey.values()].sort((a, b) => a.deletedAt - b.deletedAt
    || (issueSkipKey(a.owner, a.repository, a.issueNumber) < issueSkipKey(b.owner, b.repository, b.issueNumber) ? -1 : 1))
  return sorted.slice(-ISSUE_SKIP_MAX)
}

export function addIssueSkip(list: readonly IssueSkipEntry[], entry: IssueSkipEntry): IssueSkipEntry[] {
  return normalizeIssueSkipList([...list, entry])
}

export function issueSkipKeys(list: readonly IssueSkipEntry[]): Set<string> {
  return new Set(list.map(entry => issueSkipKey(entry.owner, entry.repository, entry.issueNumber)))
}
