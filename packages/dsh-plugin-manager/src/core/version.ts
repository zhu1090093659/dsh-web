// Keep semver out of this shared module; the browser parses one version and the host evaluates full ranges.
export interface DshVersion {
  major: number
  minor: number
  patch: number
  prerelease: readonly (number | string)[]
}

const VERSION_PATTERN = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/

export function parseDshVersion(value: string): DshVersion | undefined {
  const match = VERSION_PATTERN.exec(value.trim())
  if (match === null) return undefined
  const prereleaseParts = match[4] === undefined ? [] : match[4].split('.')
  if (prereleaseParts.some(part => part === '')) return undefined
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: prereleaseParts.map(part => /^\d+$/.test(part) ? Number(part) : part),
  }
}

export function compareVersions(left: string, right: string): number | undefined {
  const a = parseDshVersion(left)
  const b = parseDshVersion(right)
  if (a === undefined || b === undefined) return undefined
  for (const key of ['major', 'minor', 'patch'] as const) {
    if (a[key] !== b[key]) return a[key] < b[key] ? -1 : 1
  }
  return comparePrerelease(a.prerelease, b.prerelease)
}

// Semver orders numeric prerelease identifiers before alphanumeric ones.
function comparePrerelease(left: readonly (number | string)[], right: readonly (number | string)[]): number {
  if (left.length === 0 && right.length === 0) return 0
  if (left.length === 0) return 1
  if (right.length === 0) return -1
  const length = Math.max(left.length, right.length)
  for (let index = 0; index < length; index += 1) {
    const a = left[index]
    const b = right[index]
    if (a === undefined) return -1
    if (b === undefined) return 1
    if (typeof a === 'number' && typeof b === 'number') {
      if (a !== b) return a < b ? -1 : 1
    } else if (typeof a === 'number') {
      return -1
    } else if (typeof b === 'number') {
      return 1
    } else if (a !== b) {
      return a < b ? -1 : 1
    }
  }
  return 0
}

const MINIMUM_RANGE_PATTERN = /^>=\s*(v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/

// Only a bare >= floor is shortened; the browser does not evaluate other range forms.
export function displayMinimumVersion(minimum: string): string {
  const match = MINIMUM_RANGE_PATTERN.exec(minimum.trim())
  return match === null ? minimum.trim() : match[1].replace(/^v/, '')
}

// Match the boot gate's precedence: dsh.engines.dsh, engines.dsh, then the DSH peer range.
export function dshRequirementOf(manifest: { dsh?: unknown; engines?: unknown; peerDependencies?: unknown }): string | undefined {
  const dshEngines = (manifest.dsh as { engines?: unknown } | undefined)?.engines as { dsh?: unknown } | undefined
  const engines = (manifest.engines as { dsh?: unknown } | undefined)?.dsh
  const peers = (manifest.peerDependencies as Record<string, unknown> | undefined)?.['@deepseek-ai/dsh']
  const value = dshEngines?.dsh ?? engines ?? peers
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}
