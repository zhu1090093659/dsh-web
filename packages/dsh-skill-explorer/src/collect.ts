
import { existsSync } from 'node:fs'
import { mkdir, readdir, readFile, rename, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, join, resolve, sep } from 'node:path'
import { parseFrontmatter } from './frontmatter.ts'
// Type-only: the store owns the identity type, so importing it cannot pull
// the persistence module (which imports isSkillName back from here) into a cycle.
import type { ProviderSkillIdentity } from './provider-toggles.ts'

export interface SourceGroup {
  key: string
  title: string
  hint: string
}

export const SOURCE_GROUPS: SourceGroup[] = [
  { key: 'bundled', title: 'System bundled', hint: 'Global skills shipped with DSH and its plugins' },
  { key: 'project-dsh', title: 'Project skills (.dsh/skills)', hint: 'Located in the project directory, scoped to its workspace' },
  { key: 'project-agents', title: 'Project skills (.agents/skills)', hint: 'Located in the project directory, scoped to its workspace' },
  { key: 'custom', title: 'Custom directories', hint: 'customSkillDirs config' },
  { key: 'user-dsh', title: 'User skills (~/.dsh/skills)', hint: 'Global skills shared by all projects on this machine' },
  { key: 'user-agents', title: 'User skills (~/.agents/skills)', hint: 'Global skills shared by all projects on this machine' },
  { key: 'runtime', title: 'Runtime registered', hint: 'Skills registered at runtime by plugins' },
]

export const REGISTRY_SOURCE_LEVEL: ReadonlyMap<string, string> = new Map(SOURCE_GROUPS.map((group) => [group.key, group.key]))

/**
 * The official skill-name grammar.
 *
 * One definition serves both this scan and the write routes, so a name the
 * panel accepts is one the official registry loads: lowercase alphanumeric
 * segments joined by single hyphens, never a leading, trailing or doubled
 * hyphen. Mirrors isSkillName in @deepseek-ai/dsh-skill.
 */
const SKILL_NAME_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/

export function isSkillName(name: string): boolean {
  return SKILL_NAME_PATTERN.test(name)
}

export const SKILL_SOURCE_RANK: ReadonlyMap<string, number> = new Map([
  ['project-dsh', 100],
  ['project-agents', 200],
  ['runtime', 250],
  ['custom', 300],
  ['user-dsh', 400],
  ['user-agents', 500],
  ['bundled', 600],
])

const UNKNOWN_SOURCE_RANK = 999

export function rankOf(level: string): number {
  return SKILL_SOURCE_RANK.get(level) ?? UNKNOWN_SOURCE_RANK
}

/**
 * How the panel classifies what backs a skill locally.
 *
 * - `editable`: a filesystem scan resolved the SKILL.md, so the entry carries
 *   the `path` the write routes accept.
 * - `provider-file`: the official registry reports a real instruction file
 *   (`SkillSummary.path`) that this panel's scan did not resolve. The file
 *   exists — saying otherwise is issue #1842 — but it is not a path the write
 *   routes trust, so no row control may be offered for it.
 * - `virtual`: the registry reports no instruction file at all; "no local
 *   file" is the accurate statement.
 */
export type SkillFileState = 'editable' | 'provider-file' | 'virtual'

export interface SkillEntry {
  name: string
  description: string
  whenToUse?: string
  provider?: string
  level: string
  path?: string
  fileState: SkillFileState
  /** True when the skill was discovered through a symlink entry (deletion is not allowed). */
  linked?: boolean
  modelInvocable: boolean
  userInvocable: boolean
  workspaceRoot?: string
  workspaceName?: string
  isActiveWorkspace?: boolean
}

export interface RegistrySkill {
  name: string
  description: string
  whenToUse?: string
  provider?: string
  source: string
  path?: string
  resourceBase?: { kind: string; path?: string }
  invocation?: { modelInvocable?: boolean; userInvocable?: boolean }
}

export interface CollectOptions {
  cwd: string
  projectRoots?: string[]
  customSkillDirs?: string[]
  dshHome: string
  agentsHome: string
  registry: { snapshot(options: { cwd: string }): Promise<{ skills: RegistrySkill[]; complete: boolean }> }
  providerDisabledSkills?: readonly ProviderSkillIdentity[]
}

export interface CollectResult {
  skills: SkillEntry[]
  complete: boolean
}

export interface GroupPayload {
  key: string
  title: string
  hint: string
  skills: SkillEntry[]
}

export interface WorkspaceItem {
  root: string
  name: string
  active: boolean
}

export interface ListPayload {
  cwd: string
  projectRoots: string[]
  complete: boolean
  groups: GroupPayload[]
  workspaces?: WorkspaceItem[]
}

export function findProjectRoot(cwd: string): string {
  let current = cwd
  for (;;) {
    if (existsSync(join(current, '.git'))) return current
    const parent = dirname(current)
    if (parent === current) return cwd
    current = parent
  }
}

/**
 * Normalize a custom-root list: drop blanks, resolve each entry to an absolute
 * path, and de-duplicate.
 *
 * Two sources can name the same root — the plugin's own `customSkillDirs` and
 * the live `skill-filesystem` row config — and the official provider resolves
 * every configured root with `resolve()` before scanning it. Matching that
 * here keeps the scanned identity equal to the path the write routes later
 * re-resolve, so a toggle or delete addresses the file the panel displayed.
 * @param dirs - configured custom skill roots (possibly empty or duplicated).
 * @returns absolute, de-duplicated, non-empty roots in first-seen order.
 */
export function normalizeSkillRoots(dirs: readonly string[]): string[] {
  const seen = new Set<string>()
  const roots: string[] = []
  for (const dir of dirs) {
    if (typeof dir !== 'string' || dir.trim() === '') continue
    const root = resolve(dir)
    if (seen.has(root)) continue
    seen.add(root)
    roots.push(root)
  }
  return roots
}

export interface LoaderEntryLike {
  options?: { id?: unknown; name?: unknown; config?: unknown }
  fiber?: { config?: unknown }
}

const SKILL_FILESYSTEM_ROW = '@deepseek-ai/dsh-skill-filesystem'

function isSkillFilesystemRow(entry: LoaderEntryLike): boolean {
  const name = entry.options?.name
  if (typeof name !== 'string') return false
  return name === SKILL_FILESYSTEM_ROW || name.endsWith('/dsh-skill-filesystem')
}

function customSkillDirsOf(config: unknown): string[] {
  if (typeof config !== 'object' || config === null || Array.isArray(config)) return []
  const value = (config as { customSkillDirs?: unknown }).customSkillDirs
  if (!Array.isArray(value)) return []
  return value.filter((dir): dir is string => typeof dir === 'string')
}

/**
 * Collect the custom skill roots every live `skill-filesystem` loader row
 * declares.
 *
 * The official documentation mounts the provider as a profile row and puts
 * `customSkillDirs` on that row, not on this plugin. Without reading those
 * rows the panel shows the row's skills in the "Custom directories" group
 * (the registry reports their `source` as `custom`) while owning no scanned
 * path for them, so every row-level control answers 404. Both the row's raw
 * `options.config` and the resolved `fiber.config` are read: the loader
 * interpolates `!!js` expressions into the latter, and the shipped preset
 * row uses one for its bundled skills directory.
 * @param entries - live loader entries (any iterable).
 * @returns the declared custom roots, unnormalized.
 */
export function customSkillDirsFromLoader(entries: Iterable<LoaderEntryLike> | undefined): string[] {
  if (entries === undefined) return []
  const dirs: string[] = []
  try {
    for (const entry of entries) {
      if (!isSkillFilesystemRow(entry)) continue
      dirs.push(...customSkillDirsOf(entry.options?.config))
      dirs.push(...customSkillDirsOf(entry.fiber?.config))
    }
  } catch {
    return dirs
  }
  return dirs
}

async function scanSkillRoot(
  root: string,
  level: string,
  into: Map<string, SkillEntry>,
  workspaceInfo?: { root: string; name: string; active: boolean },
  skipSystem = false,
): Promise<void> {
  if (!existsSync(root)) return
  let entries
  try {
    entries = await readdir(root, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    const name = entry.name
    if (skipSystem && name === '.system') continue
    let file: string
    let linked = false
    if (entry.isDirectory()) {
      file = join(root, name, 'SKILL.md')
    } else if (entry.isFile() && name.endsWith('.md')) {
      file = join(root, name)
    } else if (entry.isSymbolicLink()) {
      // A symlink's dirent is neither a directory nor a file, so a plain
      // target with stat() (cross-platform: Windows symlink/junction, Linux and
      // macOS symlink all resolve the same way) to classify it, then resolve
      // the write route (set-enabled) reaches the linked target via the normal
      // A linked skill is mount-of-intent content, not created under this root:
      linked = true
      let linkedFile: string
      try {
        const target = await stat(join(root, name))
        if (target.isDirectory()) linkedFile = join(root, name, 'SKILL.md')
        else if (target.isFile() && name.endsWith('.md')) linkedFile = join(root, name)
        else continue
      } catch {
        continue
      }
      file = linkedFile
    } else {
      continue
    }
    if (!existsSync(file)) continue
    let content: string
    try {
      content = await readFile(file, 'utf8')
    } catch {
      continue
    }
    const parsed = parseFrontmatter(content)
    if (parsed.name === undefined || parsed.name === '') continue
    if (parsed.description === undefined || parsed.description === '') continue
    if (!isSkillName(parsed.name)) continue
    const priority = rankOf(level)
    const existing = into.get(parsed.name)
    if (existing !== undefined) {
      const existingPriority = rankOf(existing.level)
      if (existingPriority < priority) continue
      if (existingPriority === priority && existing.isActiveWorkspace && !workspaceInfo?.active) {
        continue
      }
    }
    into.set(parsed.name, {
      name: parsed.name,
      description: parsed.description,
      whenToUse: parsed.whenToUse,
      provider: 'filesystem',
      level,
      path: file,
      fileState: 'editable',
      linked,
      modelInvocable: parsed.disableModelInvocation !== true,
      userInvocable: parsed.userInvocable !== false,
      workspaceRoot: workspaceInfo?.root,
      workspaceName: workspaceInfo?.name,
      isActiveWorkspace: workspaceInfo?.active,
    })
  }
}

function serializeRegistry(skill: RegistrySkill): SkillEntry {
  // registry-only entry never carries a writable path: the write routes only
  // trust paths from a fresh filesystem scan, so exposing this one would show
  // toggle/delete controls that always answer 404. It is still the fact the
  const providerPath = typeof skill.path === 'string' && skill.path.trim() !== '' ? skill.path : undefined
  return {
    name: skill.name,
    description: skill.description,
    whenToUse: skill.whenToUse,
    provider: skill.provider,
    level: REGISTRY_SOURCE_LEVEL.get(skill.source) ?? `other:${skill.source}`,
    path: undefined,
    fileState: providerPath === undefined ? 'virtual' : 'provider-file',
    modelInvocable: skill.invocation?.modelInvocable ?? true,
    userInvocable: skill.invocation?.userInvocable ?? true,
  }
}

export function applyProviderToggles(skills: Iterable<SkillEntry>, disabled: readonly ProviderSkillIdentity[]): void {
  if (disabled.length === 0) return
  const keys = new Set(disabled.map((identity) => JSON.stringify([identity.provider, identity.name])))
  for (const skill of skills) {
    if (skill.fileState !== 'provider-file') continue
    if (!keys.has(JSON.stringify([skill.provider ?? '', skill.name]))) continue
    skill.modelInvocable = false
  }
}

export function buildPayload(skills: SkillEntry[], complete: boolean, cwd: string, projectRoots: string[]): ListPayload {
  const byLevel = new Map<string, SkillEntry[]>()
  for (const skill of skills) {
    const list = byLevel.get(skill.level) ?? []
    list.push(skill)
    byLevel.set(skill.level, list)
  }
  const known = new Set(SOURCE_GROUPS.map((group) => group.key))
  const groups: GroupPayload[] = SOURCE_GROUPS.map((group) => ({
    key: group.key,
    title: group.title,
    hint: group.hint,
    skills: (byLevel.get(group.key) ?? []).sort((a, b) => a.name.localeCompare(b.name)),
  })).filter((group) => group.skills.length > 0)
  const leftovers: GroupPayload[] = [...byLevel.entries()]
    .filter(([key]) => !known.has(key))
    .map(([key, list]) => ({
      key,
      title: key.startsWith('other:') ? `Other (${key.slice(6)})` : `Other (${key})`,
      hint: '',
      skills: list.sort((a, b) => a.name.localeCompare(b.name)),
    }))
  const activeRoot = findProjectRoot(cwd)
  const allRoots = new Set<string>(projectRoots.length > 0 ? [activeRoot, ...projectRoots] : [activeRoot])
  const workspaces: WorkspaceItem[] = [...allRoots].map((root) => ({
    root,
    name: basename(root) || root,
    active: root === activeRoot || root === cwd,
  }))

  return { cwd, projectRoots, complete, groups: [...groups, ...leftovers], workspaces }
}

export async function collectSkills(options: CollectOptions): Promise<CollectResult> {
  const { cwd, customSkillDirs, dshHome, agentsHome, registry } = options
  const byName = new Map<string, SkillEntry>()
  const activeProjectRoot = findProjectRoot(cwd)
  const roots = new Set<string>(options.projectRoots !== undefined && options.projectRoots.length > 0 ? [activeProjectRoot, ...options.projectRoots] : [activeProjectRoot])
  // Each root scans independently, in parallel (Map writes are atomic under the single thread).
  const scanTasks: Array<Promise<void>> = []
  for (const root of roots) {
    const isActive = root === activeProjectRoot || root === cwd
    const wsInfo = {
      root,
      name: basename(root) || root,
      active: isActive,
    }
    scanTasks.push(scanSkillRoot(join(root, '.dsh', 'skills'), 'project-dsh', byName, wsInfo))
    scanTasks.push(scanSkillRoot(join(root, '.agents', 'skills'), 'project-agents', byName, wsInfo))
  }
  for (const dir of normalizeSkillRoots(customSkillDirs ?? [])) scanTasks.push(scanSkillRoot(dir, 'custom', byName))
  scanTasks.push(scanSkillRoot(join(dshHome, 'skills'), 'user-dsh', byName, undefined, true))
  scanTasks.push(scanSkillRoot(join(agentsHome, 'skills'), 'user-agents', byName))
  await Promise.all(scanTasks)

  const snapshotCwds = new Set<string>([cwd, ...roots])
  let complete = true
  for (const snapshotCwd of snapshotCwds) {
    try {
      const snapshot = await registry.snapshot({ cwd: snapshotCwd })
      if (snapshot.complete !== true) complete = false
      for (const skill of snapshot.skills) {
        const existing = byName.get(skill.name)
        const serialized = serializeRegistry(skill)
        if (existing === undefined) {
          byName.set(skill.name, serialized)
          continue
        }
        if (rankOf(serialized.level) < rankOf(existing.level)) {
          byName.set(skill.name, serialized)
          continue
        }
        if (rankOf(serialized.level) > rankOf(existing.level)) continue
        if (serialized.whenToUse !== undefined) existing.whenToUse = serialized.whenToUse
        if (serialized.provider !== undefined) existing.provider = serialized.provider
        if (skill.invocation?.modelInvocable !== undefined) existing.modelInvocable = skill.invocation.modelInvocable
        if (skill.invocation?.userInvocable !== undefined) existing.userInvocable = skill.invocation.userInvocable
      }
    } catch {
      complete = false
    }
  }
  applyProviderToggles(byName.values(), options.providerDisabledSkills ?? [])
  return { skills: [...byName.values()], complete }
}

function yamlQuote(value: string): string {
  return `'${value.replace(/'/g, "''")}'`
}

export function buildSkillContent(name: string, description: string, whenToUse: string | undefined, content: string, disabled: boolean): string {
  const lines = ['---', `name: ${name}`, `description: ${yamlQuote(description.replace(/[\r\n]/gu, ' '))}`]
  if (typeof whenToUse === 'string' && whenToUse.trim() !== '') lines.push(`whenToUse: ${yamlQuote(whenToUse.replace(/[\r\n]/gu, ' '))}`)
  if (disabled === true) lines.push('disable-model-invocation: true')
  lines.push('---', '', content.trim(), '')
  return lines.join('\n')
}

export async function writeSkillFile(baseDir: string, name: string, description: string, whenToUse: string | undefined, content: string): Promise<string> {
  const targetDir = join(baseDir, name)
  const target = join(targetDir, 'SKILL.md')
  if (existsSync(target)) throw new Error(`skill ${name} already exists at ${target}`)
  await mkdir(targetDir, { recursive: true })
  await writeFile(target, buildSkillContent(name, description.trim(), whenToUse, content, false), 'utf8')
  return target
}

export async function overwriteSkillFile(path: string, name: string, description: string, whenToUse: string | undefined, content: string, disabled: boolean): Promise<string> {
  await writeFile(path, buildSkillContent(name, description.trim(), whenToUse, content, disabled), 'utf8')
  return path
}

export async function trashSkillFile(path: string): Promise<string> {
  const trashDir = join(dirname(path), '.trash')
  await mkdir(trashDir, { recursive: true })
  const trashTarget = join(trashDir, `${Date.now()}-SKILL.md`)
  await rename(path, trashTarget)
  return trashTarget
}

export function userSkillRoot(dshHome: string): string {
  return join(dshHome, 'skills')
}

export function agentsSkillRoot(agentsHome: string): string {
  return join(agentsHome, 'skills')
}

export function projectSkillRoot(projectRoot: string): string {
  return `${projectRoot}${sep}.dsh${sep}skills`
}
