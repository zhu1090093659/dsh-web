/** Ledger-wide label edits are idempotent; rename merges while preserving the surviving label's hint, and cleanup reuses the delete path. */

import { TAG_NAME_MAX_LENGTH, collectKnownTags, normalizeTags, type TaskRecord, type TaskTag } from '../tasks.ts'

export interface TagEditResult {
  tasks: readonly TaskRecord[]
  changed: boolean
  error?: string
}

function normalizeName(value: string): string {
  return value.trim()
}

function carries(tasks: readonly TaskRecord[], name: string): boolean {
  return collectKnownTags(tasks).some(tag => tag.name === name)
}

export function applyRenameTag(
  tasks: readonly TaskRecord[],
  from: string,
  to: string,
  now: number,
): TagEditResult {
  const source = normalizeName(from)
  const target = normalizeName(to)
  if (source === '') return { tasks, changed: false, error: 'a label name is required' }
  if (target === '') return { tasks, changed: false, error: 'a label name is required' }
  if (target.length > TAG_NAME_MAX_LENGTH) return { tasks, changed: false, error: 'label name is too long' }
  if (source === target) return { tasks, changed: false }
  if (!carries(tasks, source)) return { tasks, changed: false, error: 'label not found' }
  let changed = false
  const next = tasks.map(task => {
    const tags = task.tags
    if (tags === undefined || !tags.some(tag => tag.name === source)) return task
    changed = true
    const hasTarget = tags.some(tag => tag.name === target)
    const merged: TaskTag[] = []
    for (const tag of tags) {
      if (hasTarget && tag.name === source) continue
      const name = tag.name === source ? target : tag.name
      if (merged.some(entry => entry.name === name)) continue
      merged.push(name === tag.name ? tag : { ...tag, name })
    }
    return { ...task, tags: normalizeTags(merged), updatedAt: now }
  })
  return { tasks: changed ? next : tasks, changed }
}

export function applyDeleteTag(
  tasks: readonly TaskRecord[],
  name: string,
  now: number,
): TagEditResult {
  const target = normalizeName(name)
  if (target === '') return { tasks, changed: false, error: 'a label name is required' }
  let changed = false
  const next = tasks.map(task => {
    const tags = task.tags
    if (tags === undefined || !tags.some(tag => tag.name === target)) return task
    changed = true
    return { ...task, tags: normalizeTags(tags.filter(tag => tag.name !== target)), updatedAt: now }
  })
  return { tasks: changed ? next : tasks, changed }
}

export interface TagCleanupCandidate {
  name: string
  count: number
}

export function cleanupCandidates(tasks: readonly TaskRecord[], threshold: number): TagCleanupCandidate[] {
  if (!Number.isFinite(threshold)) return []
  const counts = new Map<string, number>()
  const unfinished = new Set<string>()
  for (const task of tasks) {
    const settled = task.status === 'done' || task.status === 'failed'
    for (const tag of task.tags ?? []) {
      counts.set(tag.name, (counts.get(tag.name) ?? 0) + 1)
      if (!settled) unfinished.add(tag.name)
    }
  }
  const candidates: TagCleanupCandidate[] = []
  for (const tag of collectKnownTags(tasks)) {
    const count = counts.get(tag.name) ?? 0
    if (count >= threshold || unfinished.has(tag.name)) continue
    candidates.push({ name: tag.name, count })
  }
  return candidates
}
