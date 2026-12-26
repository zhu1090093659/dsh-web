import { FORMATION_PRESETS, type SquadFormation } from './formation.ts'

export const SKILL_NAME_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
export const SKILL_NAME_MAX_LENGTH = 64
export const SKILL_DESCRIPTION_MAX_LENGTH = 300
export const SKILL_CONTENT_MAX_LENGTH = 16_000
export const MAX_EXTRA_PRIVATE_SKILLS = 8

export interface FormationSkillSpec {
  readonly name: string
  readonly description: string
  readonly content: string
}

export function isPrivateSkillName(value: unknown): value is string {
  return typeof value === 'string' && value.length >= 1 && value.length <= SKILL_NAME_MAX_LENGTH && SKILL_NAME_PATTERN.test(value)
}

export function gatePrivateSkillDrafts(value: unknown): { value: FormationSkillSpec[] } | { reason: string } {
  if (value === undefined) return { value: [] }
  if (!Array.isArray(value)) return { reason: 'skills must be an array of { name, description?, content }' }
  if (value.length > MAX_EXTRA_PRIVATE_SKILLS) return { reason: 'skills exceed the cap of ' + String(MAX_EXTRA_PRIVATE_SKILLS) }
  const out: FormationSkillSpec[] = []
  const seen = new Set<string>()
  for (const item of value) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) return { reason: 'each skill must be an object with name and content' }
    const row = item as Record<string, unknown>
    for (const key of Object.keys(row)) {
      if (key !== 'name' && key !== 'description' && key !== 'content') return { reason: 'skill carries unknown field ' + key }
    }
    if (!isPrivateSkillName(row.name)) {
      return { reason: 'skill name must be lowercase kebab-case of at most ' + String(SKILL_NAME_MAX_LENGTH) + ' characters' }
    }
    if (seen.has(row.name)) return { reason: 'duplicate skill name ' + row.name }
    const description = row.description === undefined ? 'Private squad formation skill' : row.description
    if (typeof description !== 'string' || description.trim() === '' || description.trim().length > SKILL_DESCRIPTION_MAX_LENGTH || /[\r\n]/.test(description)) {
      return { reason: 'skill description must be single-line text of at most ' + String(SKILL_DESCRIPTION_MAX_LENGTH) + ' characters' }
    }
    if (typeof row.content !== 'string' || row.content.trim() === '' || row.content.length > SKILL_CONTENT_MAX_LENGTH) {
      return { reason: 'skill content must be non-blank text of at most ' + String(SKILL_CONTENT_MAX_LENGTH) + ' characters' }
    }
    seen.add(row.name)
    out.push({ name: row.name, description: description.trim(), content: row.content.trim() })
  }
  return { value: out }
}

export function builtinFormationSkillSpec(formation: SquadFormation): FormationSkillSpec {
  const preset = FORMATION_PRESETS[formation]
  const lines = [
    '# ' + preset.label + ' formation playbook',
    '',
    preset.play,
    '',
    '## Operating rules',
    '- The Host enforces formation gates through `squad_formation_step` and `squad_formation_debrief`; do not start members that the step tool did not claim.',
    '- Start claimed DSH members with `agents_delegate({ target, prompt })` so they become real Agent Teams teammates with the member brief applied by the Host.',
    '- Report finished tasks with `squad_formation_step` action `"report"`; send failures back to their owner with `send_message` and record a short lesson with action `"lesson"`.',
    '- Only `squad_formation_debrief` decides a win: it runs every objective command inside the workspace and passes only when all exit zero (or reviewer signoff when no objectives exist).',
    '- When spend exceeds budget the Host pauses the operation and opens a Unified Ask to the user; while paused, do not claim or start more work. Host messages carry the user decision.',
  ]
  if (formation === 'race') {
    lines.push('- Every race attempt runs in its own git worktree on branch `formation/<op>/<slotKey>`; never edit the shared checkout in parallel attempts, and never push to `main`.')
  }
  if (formation === 'pincer') {
    lines.push('- Each pincer engineer owns only its assigned area directory; never edit files owned by another area, and let the reviewer check the whole combined diff.')
  }
  if (formation === 'cover' || formation === 'relay') {
    lines.push('- Never start the next engineer until the current step has finished and the reviewer step after it has been reported done.')
  }
  return {
    name: 'formation-' + formation,
    description: 'Playbook and gates for the ' + preset.label + ' squad formation (' + formation + ').',
    content: lines.join('\n'),
  }
}
