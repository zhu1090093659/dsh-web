
import type { GroupPayload, SkillEntry } from './api.ts'

export type SkillMark = 'linked' | 'provider-file' | 'no-file'

export type SkillStatus = 'all' | 'enabled' | 'disabled'

export interface SkillListFilter {
  workspace: string
  query: string
  levels?: readonly string[]
  status?: SkillStatus
  marks?: readonly SkillMark[]
}

export function matchRank(skill: SkillEntry, needle: string): 0 | 1 | undefined {
  if (needle === '') return 0
  if (skill.name.toLowerCase().includes(needle)) return 0
  if (skill.description.toLowerCase().includes(needle)) return 1
  return undefined
}

/**
 * The marks a row carries. "Provided by plugin" and "No local file" are the
 * two halves of one classification (a file the panel cannot write versus no
 * file at all), so at most one of them ever applies; a symlinked skill is a
 * separate fact and can carry either.
 * @param skill - the row's entry.
 * @returns every mark that applies to the row.
 */
export function marksOf(skill: SkillEntry): SkillMark[] {
  const marks: SkillMark[] = []
  if (skill.fileState === 'provider-file') marks.push('provider-file')
  else if (skill.fileState === 'virtual') marks.push('no-file')
  if (skill.linked === true) marks.push('linked')
  return marks
}

function inMarks(skill: SkillEntry, marks: readonly SkillMark[] | undefined): boolean {
  if (marks === undefined || marks.length === 0) return true
  const carried = marksOf(skill)
  return marks.some(mark => carried.includes(mark))
}

function inStatus(skill: SkillEntry, status: SkillStatus | undefined): boolean {
  if (status === undefined || status === 'all') return true
  return status === 'enabled' ? skill.modelInvocable : !skill.modelInvocable
}

function inWorkspace(skill: SkillEntry, workspace: string): boolean {
  if (workspace === 'all') return true
  return skill.workspaceRoot === undefined || skill.workspaceRoot === workspace
}

export function selectGroups(groups: readonly GroupPayload[], filter: SkillListFilter): GroupPayload[] {
  const needle = filter.query.trim().toLowerCase()
  const levels = filter.levels ?? []
  return groups
    .filter(group => levels.length === 0 || levels.includes(group.key))
    .map((group) => {
      const ranked = group.skills
        .filter(skill => inWorkspace(skill, filter.workspace)
          && inStatus(skill, filter.status)
          && inMarks(skill, filter.marks))
        .map(skill => ({ skill, rank: matchRank(skill, needle) }))
        .filter((row): row is { skill: SkillEntry; rank: 0 | 1 } => row.rank !== undefined)
      if (needle !== '') ranked.sort((left, right) => left.rank - right.rank)
      return { ...group, skills: ranked.map(row => row.skill) }
    })
    .filter(group => group.skills.length > 0)
}
