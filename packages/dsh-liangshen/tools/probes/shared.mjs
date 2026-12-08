import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export const EPISODE = 'episode.json'

/**
 * Keep the episode beside the simulator; in-process graders override the path
 * so one probe cannot read another run's state.
 */
export function episodePath() {
  return join(process.env.DSH_PROBE_EPISODE ?? '.', EPISODE)
}

export function loadEpisode(initial) {
  if (!existsSync(episodePath())) return initial()
  try {
    return JSON.parse(readFileSync(episodePath(), 'utf8'))
  } catch {
    return initial()
  }
}

export function saveEpisode(episode) {
  writeFileSync(episodePath(), JSON.stringify(episode, null, 2) + '\n', 'utf8')
}

export function emit(line, payload) {
  if (payload !== undefined) console.log(JSON.stringify(payload))
  if (line !== undefined) console.log(line)
}

export function parseArgs(argv) {
  const out = { _: [] }
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]
    if (!token.startsWith('--')) { out._.push(token); continue }
    const key = token.slice(2)
    const next = argv[index + 1]
    if (next === undefined || next.startsWith('--')) { out[key] = true; continue }
    out[key] = next
    index += 1
  }
  return out
}

export function listOf(value) {
  if (typeof value !== 'string') return []
  const seen = new Set()
  for (const part of value.split(',')) {
    const item = part.trim()
    if (item !== '') seen.add(item)
  }
  return [...seen]
}

export function report(result) {
  console.log(JSON.stringify({
    passed: result.passed === true,
    score: result.score ?? 0,
    metrics: result.metrics ?? {},
    detail: result.detail ?? null,
  }))
  process.exit(result.passed === true ? 0 : 1)
}
