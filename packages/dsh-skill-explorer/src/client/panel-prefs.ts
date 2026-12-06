/**
 * Persisted list-view preferences (pure, browser half).
 *
 * The skills tab's facets and its per-group collapse state must outlive a
 * panel remount and a page refresh, so they live in localStorage rather than
 * in component state — the layout unmounts a keyed page as soon as another
 * panel takes the center column. Storage is treated as untrusted input (it can
 * be corrupt, written by an older version, or hold something else entirely):
 * anything unrecognized degrades to the defaults instead of breaking the tab,
 * and a browser that refuses storage keeps working without persistence.
 *
 * The collapse state stores only what the user decided per group. A group with
 * no recorded decision falls back to `defaultExpanded`, so a source group this
 * build did not know about still opens or closes by its own kind instead of
 * inheriting a stale decision.
 */

import type { SkillMark, SkillStatus } from './skill-filter.ts'

export const LIST_VIEW_STORAGE_KEY = 'dsh-skill-explorer:list-view:v1'

export const DEFAULT_EXPANDED_LEVELS: readonly string[] = [
  'project-dsh',
  'project-agents',
  'user-dsh',
  'user-agents',
]

export type CollapseState = Readonly<Record<string, boolean>>

export interface ListViewPrefs {
  levels: string[]
  status: SkillStatus
  marks: SkillMark[]
  collapsed: CollapseState
}

export interface StorageLike {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
}

const MAX_LIST_ENTRIES = 64
const MAX_STORAGE_BYTES = 8 * 1024

const STATUSES: readonly SkillStatus[] = ['all', 'enabled', 'disabled']
const MARKS: readonly SkillMark[] = ['linked', 'provider-file', 'no-file']

export function defaultListPrefs(): ListViewPrefs {
  return { levels: [], status: 'all', marks: [], collapsed: {} }
}

function stringList(value: unknown, allowed?: readonly string[]): string[] {
  if (!Array.isArray(value)) return []
  const out: string[] = []
  for (const entry of value) {
    if (typeof entry !== 'string' || entry === '') continue
    if (allowed !== undefined && !allowed.includes(entry)) continue
    if (out.includes(entry)) continue
    out.push(entry)
    if (out.length >= MAX_LIST_ENTRIES) break
  }
  return out
}

function collapseMap(value: unknown): CollapseState {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {}
  const out: Record<string, boolean> = {}
  let kept = 0
  for (const [key, decision] of Object.entries(value)) {
    if (typeof decision !== 'boolean' || key === '') continue
    out[key] = decision
    kept += 1
    if (kept >= MAX_LIST_ENTRIES) break
  }
  return out
}

/**
 * Read the stored preferences, falling back to the defaults for a missing,
 * unreadable, oversized or malformed document. Every field is validated on its
 * own, so one bad field never discards the rest of the user's view.
 * @param storage - storage to read, or undefined when none is available.
 * @returns the preferences the tab should start from.
 */
export function loadListPrefs(storage: StorageLike | undefined): ListViewPrefs {
  const defaults = defaultListPrefs()
  if (storage === undefined) return defaults
  let raw: string | null
  try {
    raw = storage.getItem(LIST_VIEW_STORAGE_KEY)
  } catch {
    return defaults
  }
  if (raw === null || raw === '' || raw.length > MAX_STORAGE_BYTES) return defaults
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return defaults
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return defaults
  const document = parsed as Record<string, unknown>
  const status = document.status
  return {
    levels: stringList(document.levels),
    status: typeof status === 'string' && (STATUSES as readonly string[]).includes(status)
      ? status as SkillStatus
      : defaults.status,
    marks: stringList(document.marks, MARKS) as SkillMark[],
    collapsed: collapseMap(document.collapsed),
  }
}

/**
 * Persist the preferences. A browser that refuses storage (private mode, a
 * sandboxed frame, a full quota) is not an error: the view still works for
 * this page load, it just does not survive a refresh.
 * @param storage - storage to write, or undefined when none is available.
 * @param prefs - the preferences to store.
 * @returns whether the document was persisted.
 */
export function saveListPrefs(storage: StorageLike | undefined, prefs: ListViewPrefs): boolean {
  if (storage === undefined) return false
  try {
    storage.setItem(LIST_VIEW_STORAGE_KEY, JSON.stringify(prefs))
    return true
  } catch {
    return false
  }
}

export function isGroupExpanded(key: string, collapsed: CollapseState): boolean {
  const recorded = collapsed[key]
  return recorded === undefined ? DEFAULT_EXPANDED_LEVELS.includes(key) : !recorded
}

export function toggleGroupCollapsed(key: string, collapsed: CollapseState): CollapseState {
  return { ...collapsed, [key]: isGroupExpanded(key, collapsed) }
}
