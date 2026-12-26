import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const FIXTURES_DIR = join(dirname(fileURLToPath(import.meta.url)), 'fixtures')

export interface FixtureEnvelope<T> {
  readonly minCases: number
  readonly cases: readonly T[]
}

export interface FixtureLoadOptions {
  readonly minimum: number
  readonly dir?: string
}

export function loadFixtureCases<T extends Record<string, unknown> = Record<string, unknown>>(
  name: string,
  options: FixtureLoadOptions,
): FixtureEnvelope<T> {
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name)) {
    throw new Error(`fixture name must be kebab-case, got ${JSON.stringify(name)}`)
  }
  if (!Number.isInteger(options.minimum) || options.minimum < 1) {
    throw new Error(`fixture ${name} minimum must be a positive integer, got ${String(options.minimum)}`)
  }
  const path = join(options.dir ?? FIXTURES_DIR, `${name}.cases.json`)
  const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'))
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error(`fixture ${name} must be a JSON object`)
  }
  const record = parsed as Record<string, unknown>
  const minCases = record.minCases
  if (typeof minCases !== 'number' || !Number.isInteger(minCases) || minCases < 2) {
    throw new Error(`fixture ${name} minCases must be an integer >= 2, got ${String(minCases)}`)
  }
  const cases = record.cases
  if (!Array.isArray(cases)) {
    throw new Error(`fixture ${name} cases must be an array`)
  }
  if (cases.length === 0) {
    throw new Error(`fixture ${name} cases must not be empty`)
  }
  if (cases.length < minCases || cases.length < options.minimum) {
    throw new Error(`fixture ${name} has ${cases.length} cases, below required floor ${String(Math.max(minCases, options.minimum))}`)
  }
  const seen = new Set<string>()
  for (const entry of cases) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      throw new Error(`fixture ${name} entries must be objects`)
    }
    const id = (entry as Record<string, unknown>).id
    if (typeof id !== 'string' || id === '') {
      throw new Error(`fixture ${name} entries must carry a non-empty string id`)
    }
    if (seen.has(id)) throw new Error(`fixture ${name} repeats case id ${id}`)
    seen.add(id)
  }
  return { minCases, cases: cases as T[] }
}
