import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

export const GOLDEN_UPDATE_ENV = 'DSH_UPDATE_GOLDEN'

export interface GoldenAssertion {
  readonly name: string
  readonly actual: string
  readonly goldenPath: string
  readonly updateEnv?: string
}

export function formatGoldenDiff(expected: string, actual: string, maxLines = 40): string {
  if (expected === actual) return '(identical)'
  const before = expected.split('\n')
  const after = actual.split('\n')
  let prefix = 0
  while (prefix < before.length && prefix < after.length && before[prefix] === after[prefix]) prefix += 1
  let suffix = 0
  while (
    suffix < before.length - prefix &&
    suffix < after.length - prefix &&
    before[before.length - 1 - suffix] === after[after.length - 1 - suffix]
  ) {
    suffix += 1
  }
  const removed = before.slice(prefix, before.length - suffix)
  const added = after.slice(prefix, after.length - suffix)
  const lines: string[] = [
    `@@ line ${String(prefix + 1)} (-${String(removed.length)} +${String(added.length)}) @@`,
  ]
  if (prefix > 0) lines.push(`  ${before[prefix - 1] ?? ''}`)
  for (const line of removed) lines.push(`- ${line}`)
  for (const line of added) lines.push(`+ ${line}`)
  if (suffix > 0) lines.push(`  ${before[before.length - suffix] ?? ''}`)
  if (lines.length > maxLines) {
    return [...lines.slice(0, maxLines), `... ${String(lines.length - maxLines)} more diff lines`].join('\n')
  }
  return lines.join('\n')
}

function envFlag(value: string | undefined): boolean {
  return value === '1' || value === 'true'
}

export function assertGolden(assertion: GoldenAssertion): void {
  const envName = assertion.updateEnv ?? GOLDEN_UPDATE_ENV
  const updateRequested = envFlag(process.env[envName])
  const ciValue = process.env.CI
  const isCI = ciValue !== undefined && ciValue !== '' && ciValue !== '0' && ciValue !== 'false'
  if (updateRequested && isCI) {
    throw new Error(`[golden] refusing to update ${assertion.name} in CI; unset ${envName} and review locally`)
  }
  const exists = existsSync(assertion.goldenPath)
  const expected = exists ? readFileSync(assertion.goldenPath, 'utf8') : undefined
  if (updateRequested) {
    mkdirSync(dirname(assertion.goldenPath), { recursive: true })
    writeFileSync(assertion.goldenPath, assertion.actual, 'utf8')
    const diff = expected === undefined ? `+ new golden (${String(assertion.actual.length)} bytes)` : formatGoldenDiff(expected, assertion.actual)
    process.stderr.write(`[golden] updated ${assertion.name} at ${assertion.goldenPath}; review git diff before committing:\n${diff}\n`)
    return
  }
  if (expected === undefined) {
    throw new Error(
      `[golden] missing golden file ${assertion.goldenPath} for ${assertion.name}; ` +
        `generate locally with ${envName}=1 and review the diff (golden never replaces an oracle or PBT)`,
    )
  }
  if (expected !== assertion.actual) {
    throw new Error(
      `[golden] differential mismatch in ${assertion.name} (${assertion.goldenPath}):\n` +
        `${formatGoldenDiff(expected, assertion.actual)}\n` +
        `If the new output is intended, run locally with ${envName}=1 and review git diff.`,
    )
  }
}
