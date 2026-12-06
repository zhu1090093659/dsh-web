// Only the npm package name changes; runtime row ids, settings ids, paths and storage keys stay frozen.
export const LEGACY_AGGREGATE = '@linxin666/dsh-web-ui-all'

export const CURRENT_AGGREGATE = '@linxin666/dsh-web-all'

export interface LegacyAggregateMigration {
  from: string
  to: string
}

export const LEGACY_AGGREGATE_MIGRATION: LegacyAggregateMigration = {
  from: LEGACY_AGGREGATE,
  to: CURRENT_AGGREGATE,
}

export function isLegacyAggregate(name: string): boolean {
  return name === LEGACY_AGGREGATE
}

export function isCurrentAggregate(name: string): boolean {
  return name === CURRENT_AGGREGATE
}

export function legacyMigrationFor(name: string): LegacyAggregateMigration | undefined {
  return isLegacyAggregate(name) ? LEGACY_AGGREGATE_MIGRATION : undefined
}

// Local links keep the checkout source; other specs migrate to the published package version.
export function targetSpecForLegacy(sourceSpec: string, familyVersion: string): string | undefined {
  const raw = sourceSpec.trim()
  if (raw.startsWith('link:') || raw.startsWith('file:')) {
    const prefix = raw.slice(0, raw.indexOf(':'))
    const target = raw.slice(prefix.length + 1)
    const oldSegment = 'dsh-web-ui-all'
    const index = target.lastIndexOf(oldSegment)
    if (index === -1) return undefined
    const rewritten = target.slice(0, index) + 'dsh-web-all' + target.slice(index + oldSegment.length)
    return `${prefix}:${rewritten}`
  }
  if (familyVersion === '') return undefined
  return `${CURRENT_AGGREGATE}@${familyVersion}`
}
