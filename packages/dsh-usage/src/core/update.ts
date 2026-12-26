export interface UsageUpdateView {
  current: string
  latest: string | null
  targetVersion?: string | null
  target?: string | null
  npmLatest?: string | null
  requiresDsh?: string
  hostVersion?: string
  prefetch?: UsagePrefetchState
  prefetchError?: string
  job?: UsageApplyJob | null
}

export type UsagePrefetchState = 'idle' | 'downloading' | 'ready' | 'failed'

export type UsageApplyPhase = 'running' | 'done' | 'error'

export interface UsageApplyJob {
  id: string
  phase: UsageApplyPhase
  target: string
  targetVersion: string
  landed?: string
  restartRequired?: boolean
  error?: string
  warning?: string
}

interface ReleaseVersion {
  core: readonly [string, string, string]
  prerelease: readonly { value: string; numeric: boolean }[]
}

const VERSION_PATTERN = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/

function parseReleaseVersion(value: string): ReleaseVersion | undefined {
  const match = VERSION_PATTERN.exec(value)
  if (match === null) return undefined
  const prerelease = match[4]?.split('.') ?? []
  if (prerelease.some((part) => part.length > 1 && part.startsWith('0') && /^\d+$/.test(part))) return undefined
  return {
    core: [match[1]!, match[2]!, match[3]!],
    prerelease: prerelease.map((value) => ({ value, numeric: /^\d+$/.test(value) })),
  }
}

export function isReleaseVersion(value: string): boolean {
  return parseReleaseVersion(value) !== undefined
}

function compareNumeric(left: string, right: string): number {
  if (left.length !== right.length) return left.length < right.length ? -1 : 1
  if (left === right) return 0
  return left < right ? -1 : 1
}

function compareVersions(left: ReleaseVersion, right: ReleaseVersion): number {
  for (let index = 0; index < 3; index += 1) {
    const compared = compareNumeric(left.core[index]!, right.core[index]!)
    if (compared !== 0) return compared
  }
  if (left.prerelease.length === 0 || right.prerelease.length === 0) {
    if (left.prerelease.length === right.prerelease.length) return 0
    return left.prerelease.length === 0 ? 1 : -1
  }
  for (let index = 0; index < Math.max(left.prerelease.length, right.prerelease.length); index += 1) {
    const a = left.prerelease[index]
    const b = right.prerelease[index]
    if (a === undefined || b === undefined) return a === undefined ? -1 : 1
    if (a.numeric && b.numeric) {
      const compared = compareNumeric(a.value, b.value)
      if (compared !== 0) return compared
    } else if (a.numeric !== b.numeric) {
      return a.numeric ? -1 : 1
    } else if (a.value !== b.value) {
      return a.value < b.value ? -1 : 1
    }
  }
  return 0
}

export function isNewerRelease(current: string, candidate: string): boolean {
  const left = parseReleaseVersion(current)
  const right = parseReleaseVersion(candidate)
  if (left === undefined || right === undefined) return false
  return compareVersions(left, right) < 0
}

export function compareReleaseVersions(left: string, right: string): number | undefined {
  const a = parseReleaseVersion(left)
  const b = parseReleaseVersion(right)
  if (a === undefined || b === undefined) return undefined
  return compareVersions(a, b)
}

function comparatorMatches(version: string, rawComparator: string): boolean {
  const token = rawComparator.trim()
  if (token === '') return true
  if (token === '*' || token === 'x') return true
  const match = /^(>=|<=|>|<|=|\^|~)?\s*(.+)$/.exec(token)
  if (match === null) return false
  const op = match[1] ?? '='
  const target = match[2]!.trim()
  if (target === '*' || target === 'x') return true
  const parsedTarget = parseReleaseVersion(target)
  if (parsedTarget === undefined) return false
  if (op === '^') {
    const cmp = compareReleaseVersions(version, target)
    if (cmp === undefined || cmp < 0) return false
    const major = Number(parsedTarget.core[0])
    const minor = Number(parsedTarget.core[1])
    const upper = major > 0 ? `${major + 1}.0.0` : minor > 0 ? `0.${minor + 1}.0` : `0.0.${Number(parsedTarget.core[2]) + 1}`
    return (compareReleaseVersions(version, upper) ?? 1) < 0
  }
  if (op === '~') {
    const cmp = compareReleaseVersions(version, target)
    if (cmp === undefined || cmp < 0) return false
    const upper = `${parsedTarget.core[0]}.${Number(parsedTarget.core[1]) + 1}.0`
    return (compareReleaseVersions(version, upper) ?? 1) < 0
  }
  const cmp = compareReleaseVersions(version, target)
  if (cmp === undefined) return false
  if (op === '>=') return cmp >= 0
  if (op === '<=') return cmp <= 0
  if (op === '>') return cmp > 0
  if (op === '<') return cmp < 0
  return cmp === 0
}

export function isDshRangeSatisfied(version: string, range: string): boolean {
  if (!isReleaseVersion(version) || range.trim() === '') return false
  return range.split(/\s*\|\|\s*/).some(branch => {
    const parts = branch.trim().split(/\s+/).filter(Boolean)
    if (parts.length === 0) return false
    return parts.every(part => comparatorMatches(version, part))
  })
}
