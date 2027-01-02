/**
 * The /api/dsh-skill-explorer route family: list (grouped by source), read
 * (one skill's editable fields and body), set enabled (rewrites SKILL.md
 * frontmatter), set provider enabled (records a model-invocation switch in the
 * explorer store for a plugin-provided skill, which has no writable path), create, update (rewrites
 * an existing SKILL.md in place), delete (move to .trash), import (batch-create
 * skills from a directory or a .zip archive) and health. Every route carries
 * the shared trust fence (loopback or official Host connection admission) plus
 * browser same-origin markers — the write routes touch real skill files, so
 * remote clients without an admitted connection must not reach them, and
 * read/update only touch paths a fresh scan resolves. Import is the
 * one creation surface that reads a source outside the skill roots (see
 * import.ts): it writes only new files under the chosen root and never
 * mutates an existing one.
 */

import { readFileSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
import type { WebRoute } from '@deepseek-ai/dsh-host-webserver'
import { isSkillExplorerAllowed, type HostConnectionService } from './access.ts'
import { agentsSkillRoot, buildPayload, collectSkills, findProjectRoot, isSkillName, overwriteSkillFile, projectSkillRoot, trashSkillFile, userSkillRoot, writeSkillFile, type CollectOptions, type SkillEntry } from './collect.ts'
import { parseFrontmatter, setFrontmatterField, stripFrontmatter } from './frontmatter.ts'
import { readJsonBody, writeJson } from './http.ts'
import { IMPORT_LIMITS, ImportRequestError, importSkills, type ImportSource } from './import.ts'
import { providerSkillIdentity, readProviderToggles, setProviderSkillEnabled, type ProviderSkillIdentity } from './provider-toggles.ts'

export const ROUTES = {
  list: '/api/dsh-skill-explorer/list',
  read: '/api/dsh-skill-explorer/read',
  setEnabled: '/api/dsh-skill-explorer/set-enabled',
  setProviderEnabled: '/api/dsh-skill-explorer/set-provider-enabled',
  create: '/api/dsh-skill-explorer/create',
  update: '/api/dsh-skill-explorer/update',
  delete: '/api/dsh-skill-explorer/delete',
  import: '/api/dsh-skill-explorer/import',
  health: '/api/dsh-skill-explorer/health',
} as const

const IMPORT_BODY_MAX_BYTES = Math.ceil(IMPORT_LIMITS.archiveBytes / 3) * 4 + 64 * 1024

const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/u

function queryParam(url: URL, name: string): string | undefined {
  const value = url.searchParams.get(name)
  return value === null ? undefined : value
}

export interface SkillRoutesDeps {
  dshHome: string
  agentsHome: string
  customSkillDirs: string[] | (() => string[])
  registry: CollectOptions['registry']
  activeSessionCwds(): string[]
  logger: { warn(error: unknown): void }
  connection?: () => HostConnectionService | undefined
  afterSkillChange?: () => Promise<void>
}

export const DEFAULT_CWD = (): string => process.cwd()

function resolveImportSource(source: unknown): ImportSource | string {
  if (typeof source !== 'object' || source === null || Array.isArray(source)) {
    return 'source must be { kind: "directory", path } or { kind: "archive", data }'
  }
  const record = source as Record<string, unknown>
  if (record.kind === 'directory') {
    const path = record.path
    if (typeof path !== 'string' || path.trim() === '') return 'source.path is required for a directory import'
    return { kind: 'directory', path: path.trim() }
  }
  if (record.kind === 'archive') {
    const data = record.data
    if (typeof data !== 'string' || data === '') return 'source.data is required for an archive import'
    if (!BASE64_PATTERN.test(data)) return 'source.data must be a base64 string'
    const decoded = Buffer.from(data, 'base64')
    if (decoded.length === 0) return 'source.data decoded to an empty archive'
    if (decoded.length > IMPORT_LIMITS.archiveBytes) {
      return `archive exceeds the ${IMPORT_LIMITS.archiveBytes} byte import limit`
    }
    return { kind: 'archive', data: decoded }
  }
  return 'source.kind must be "directory" or "archive"'
}

export function makeRoutes(ctx: Context, deps: SkillRoutesDeps): WebRoute[] {
  const { dshHome, agentsHome, registry, activeSessionCwds, logger } = deps
  const connection = (): HostConnectionService | undefined => deps.connection?.()

  const resolveCustomSkillDirs = (): string[] => {
    try {
      const dirs = typeof deps.customSkillDirs === 'function' ? deps.customSkillDirs() : deps.customSkillDirs
      return Array.isArray(dirs) ? dirs : []
    } catch {
      return []
    }
  }

  const guard = (req: IncomingMessage, res: ServerResponse, method: string): boolean => {
    if (!isSkillExplorerAllowed(ctx, req, connection())) {
      writeJson(res, 403, { error: 'forbidden: loopback-only' })
      return false
    }
    if (req.method !== method) {
      writeJson(res, 405, { error: `method not allowed: ${req.method}` })
      return false
    }
    return true
  }

  const safeSessionCwds = (): string[] => {
    try {
      return activeSessionCwds()
    } catch {
      return []
    }
  }

  const sessionProjectRoots = (): string[] => {
    try {
      return safeSessionCwds().map((sessionCwd) => findProjectRoot(sessionCwd))
    } catch {
      return []
    }
  }

  /**
   * Collect options shared by list/set-enabled/set-provider-enabled/delete/
   * health handlers.
   *
   * The panel's provider-skill switches are read per request (not captured at
   * mount) so a toggle the user just made is honored by the very next list,
   * and a restart picks the stored set back up.
   */
  const collectOptions = async (cwd: string): Promise<CollectOptions> => ({
    cwd,
    projectRoots: sessionProjectRoots(),
    customSkillDirs: resolveCustomSkillDirs(),
    dshHome,
    agentsHome,
    registry,
    providerDisabledSkills: (await readProviderToggles(dshHome)).disabled,
  })

  /**
   * The workspace the panel is showing, resolved exactly like the list route:
   * an explicit override, then the active session workspace, then the process
   * cwd. The write routes used the process cwd alone, so on a host whose cwd
   * is the DSH install directory they scanned a different project root than
   * the list route had just served and reported 409 for a skill the panel was
   * displaying.
   */
  const panelCwd = (override?: string): string =>
    (override !== undefined && override.trim() !== '' ? override : undefined)
    ?? safeSessionCwds()[0]
    ?? DEFAULT_CWD()

  /** Find a skill by name from a fresh collection pass (trusts scanned paths only). */
  const findSkill = async (name: string, cwd: string): Promise<SkillEntry | undefined> => {
    const { skills } = await collectSkills(await collectOptions(cwd))
    return skills.find((candidate) => candidate.name === name)
  }

  /**
   * Drop host and preset-scoped skill registry caches and signal the client
   * slash-menu cache after any disk write commits (#2041). Never emits session
   * events or touches session history.
   */
  const notifySkillCatalogChanged = (): void => {
    const skillTargets = new Set<unknown>()
    try {
      const liveSkills = (ctx as unknown as {
        get?(name: string): unknown
      }).get?.('skills') ?? (ctx as unknown as { skills?: unknown }).skills ?? registry
      if (liveSkills !== undefined && liveSkills !== null) skillTargets.add(liveSkills)
    } catch {
      // Cache lookup stays best-effort after the skill file mutation succeeded.
    }
    try {
      const holder = ctx as unknown as Record<string | symbol, unknown>
      const store = ((holder[Symbol.for('cordis.services')] ?? holder['reflect']) as {
        store?: Record<symbol, { name?: string; value?: unknown }>
      } | undefined)?.store
      if (store !== undefined && store !== null) {
        for (const sym of Object.getOwnPropertySymbols(store)) {
          const entry = store[sym]
          if (entry?.name === 'skills' && entry.value !== undefined && entry.value !== null) {
            skillTargets.add(entry.value)
          }
        }
      }
    } catch {
      // Preset-scoped cache discovery stays best-effort.
    }
    for (const target of skillTargets) {
      try {
        ;(target as { invalidateCache?(): void }).invalidateCache?.()
      } catch {
        // Cache invalidation stays best-effort after the skill file mutation succeeded.
      }
    }
    try {
      ;(ctx as unknown as {
        emit?(event: string, payload: { reason: 'plugin' }): void
      }).emit?.('plugin-manager/changed', { reason: 'plugin' })
    } catch {
    }
  }

  const notifySkillStateChanged = async (): Promise<void> => {
    notifySkillCatalogChanged()
    if (deps.afterSkillChange === undefined) return
    try {
      await deps.afterSkillChange()
    } catch (error) {
      logger.warn(error)
    }
  }

  /**
   * Find a currently listed plugin-provided skill by its stable identity.
   *
   * The write route for the explorer provider switch has no path to certify, so it
   * uses the identity the panel displayed: a fresh collection must resolve the
   * same (provider, name) pair to a `provider-file` row. Anything else — an
   * editable row (its own switch rewrites the file), a virtual row (no file),
   * or a skill the panel never listed — is not a target.
   */
  const findProviderSkill = async (
    identity: ProviderSkillIdentity,
    cwd: string,
  ): Promise<SkillEntry | undefined> => {
    const { skills } = await collectSkills(await collectOptions(cwd))
    return skills.find((candidate) => candidate.fileState === 'provider-file'
      && candidate.name === identity.name
      && (candidate.provider ?? '') === identity.provider)
  }

  /** Resolve the exact file the panel showed, rejecting stale same-name fallbacks. */
  const resolveScannedSkill = async (
    name: string,
    expectedPath: string,
    cwd: string,
    res: ServerResponse,
  ): Promise<(SkillEntry & { path: string }) | undefined> => {
    const skill = await findSkill(name, cwd)
    if (skill?.path === undefined) {
      writeJson(res, 404, { error: `skill ${name} has no editable file` })
      return undefined
    }
    if (skill.path !== expectedPath) {
      writeJson(res, 409, { error: `skill ${name} changed since the panel loaded; refresh and retry` })
      return undefined
    }
    return skill as SkillEntry & { path: string }
  }

  const routes: WebRoute[] = [
    {
      kind: 'exact',
      path: ROUTES.list,
      handler: async (req: IncomingMessage, res: ServerResponse) => {
        if (!guard(req, res, 'GET')) return
        try {
          const url = new URL(req.url ?? '/', 'http://x')
          // write routes resolve their workspace through the same helper).
          const cwd = panelCwd(queryParam(url, 'cwd'))
          const projectRoots = sessionProjectRoots()
          const { skills, complete } = await collectSkills(await collectOptions(cwd))
          writeJson(res, 200, buildPayload(skills, complete, cwd, [...new Set(projectRoots)]))
        } catch (error) {
          logger.warn(error)
          writeJson(res, 500, { error: error instanceof Error ? error.message : String(error) })
        }
      },
    },
    {
      kind: 'exact',
      path: ROUTES.read,
      handler: async (req: IncomingMessage, res: ServerResponse) => {
        if (!guard(req, res, 'GET')) return
        try {
          const url = new URL(req.url ?? '/', 'http://x')
          const name = queryParam(url, 'name')
          const path = queryParam(url, 'path')
          if (name === undefined || !isSkillName(name) || path === undefined || path.trim() === '') {
            writeJson(res, 400, { error: 'expected ?name=<kebab-case>&path=<absolute SKILL.md>' })
            return
          }
          // The submitted path is only an identity claim: a fresh scan must
          const skill = await resolveScannedSkill(name, path, panelCwd(), res)
          if (skill === undefined) return
          const raw = readFileSync(skill.path, 'utf8')
          const frontmatter = parseFrontmatter(raw)
          writeJson(res, 200, {
            name,
            path: skill.path,
            description: frontmatter.description ?? skill.description,
            ...(frontmatter.whenToUse === undefined ? {} : { whenToUse: frontmatter.whenToUse }),
            content: stripFrontmatter(raw).trim(),
          })
        } catch (error) {
          logger.warn(error)
          writeJson(res, 500, { error: error instanceof Error ? error.message : String(error) })
        }
      },
    },
    {
      kind: 'exact',
      path: ROUTES.setEnabled,
      handler: async (req: IncomingMessage, res: ServerResponse) => {
        if (!guard(req, res, 'POST')) return
        try {
          const body = await readJsonBody(req, { maxBytes: 128 * 1024, objectOnly: true })
          if (body === null) {
            writeJson(res, 400, { error: 'invalid JSON body' })
            return
          }
          const payload = body as Record<string, unknown>
          const { name, path, enabled } = payload
          if (typeof name !== 'string' || !isSkillName(name) || typeof path !== 'string' || path.trim() === '' || typeof enabled !== 'boolean') {
            writeJson(res, 400, { error: 'expected { name, path, enabled }' })
            return
          }
          // The client path is only an identity claim: a fresh scan must
          const skill = await resolveScannedSkill(name, path, panelCwd(), res)
          if (skill === undefined) return
          const frontmatter = setFrontmatterField(skill.path, 'disable-model-invocation', !enabled)
          await notifySkillStateChanged()
          writeJson(res, 200, {
            name,
            enabled: frontmatter.disableModelInvocation !== true,
            modelInvocable: frontmatter.disableModelInvocation !== true,
            path: skill.path,
          })
        } catch (error) {
          logger.warn(error)
          writeJson(res, 500, { error: error instanceof Error ? error.message : String(error) })
        }
      },
    },
    {
      kind: 'exact',
      path: ROUTES.setProviderEnabled,
      handler: async (req: IncomingMessage, res: ServerResponse) => {
        if (!guard(req, res, 'POST')) return
        try {
          const body = await readJsonBody(req, { maxBytes: 8 * 1024, objectOnly: true })
          if (body === null) {
            writeJson(res, 400, { error: 'invalid JSON body' })
            return
          }
          const payload = body as Record<string, unknown>
          const { name, provider, enabled } = payload
          if (typeof name !== 'string' || typeof enabled !== 'boolean' || (provider !== undefined && typeof provider !== 'string')) {
            writeJson(res, 400, { error: 'expected { name, provider, enabled }' })
            return
          }
          const identity = providerSkillIdentity(name, provider)
          if (identity === undefined) {
            writeJson(res, 400, { error: 'name must be kebab-case (lowercase letters/digits first) and provider a short provider id' })
            return
          }
          if (enabled) {
            // while its record is still stored, and that record must remain
            await setProviderSkillEnabled(dshHome, identity, true)
            await notifySkillStateChanged()
            writeJson(res, 200, { ok: true, name: identity.name, provider: identity.provider, disabled: false })
            return
          }
          // file write routes follow, here with the identity instead of a path.
          const skill = await findProviderSkill(identity, panelCwd())
          if (skill === undefined) {
            writeJson(res, 404, { error: `skill ${identity.name} is not a plugin-provided skill with a local file` })
            return
          }
          await setProviderSkillEnabled(dshHome, identity, false)
          await notifySkillStateChanged()
          writeJson(res, 200, { ok: true, name: identity.name, provider: identity.provider, disabled: true })
        } catch (error) {
          logger.warn(error)
          writeJson(res, 500, { error: error instanceof Error ? error.message : String(error) })
        }
      },
    },
    {
      kind: 'exact',
      path: ROUTES.create,
      handler: async (req: IncomingMessage, res: ServerResponse) => {
        if (!guard(req, res, 'POST')) return
        try {
          const body = await readJsonBody(req, { maxBytes: 128 * 1024, objectOnly: true })
          if (body === null) {
            writeJson(res, 400, { error: 'invalid JSON body' })
            return
          }
          const payload = body as Record<string, unknown>
          const { root, name, description, whenToUse, content, cwd } = payload
          if (root !== 'user' && root !== 'project' && root !== 'agents') {
            writeJson(res, 400, { error: 'root must be user (~/.dsh/skills), agents (~/.agents/skills) or project (project .dsh/skills)' })
            return
          }
          if (typeof cwd !== 'string' || cwd.trim() === '') {
            writeJson(res, 400, { error: 'cwd is required (the workspace shown by the panel)' })
            return
          }
          if (typeof name !== 'string' || !isSkillName(name)) {
            writeJson(res, 400, { error: 'name must be kebab-case (lowercase letters/digits first)' })
            return
          }
          if (typeof description !== 'string' || description.trim() === '') {
            writeJson(res, 400, { error: 'description is required' })
            return
          }
          if (typeof content !== 'string' || content.trim() === '') {
            writeJson(res, 400, { error: 'content is required' })
            return
          }
          if (Buffer.byteLength(content, 'utf8') > 64 * 1024) {
            writeJson(res, 400, { error: 'content exceeds 64KB limit' })
            return
          }
          const baseDir = root === 'user'
            ? userSkillRoot(dshHome)
            : root === 'agents'
              ? agentsSkillRoot(agentsHome)
              : projectSkillRoot(findProjectRoot(cwd))
          const target = await writeSkillFile(baseDir, name, description, typeof whenToUse === 'string' ? whenToUse : undefined, content)
          await notifySkillStateChanged()
          writeJson(res, 200, { ok: true, name, path: target })
        } catch (error) {
          if (error instanceof Error && /already exists/.test(error.message)) {
            writeJson(res, 409, { error: error.message })
            return
          }
          logger.warn(error)
          writeJson(res, 500, { error: error instanceof Error ? error.message : String(error) })
        }
      },
    },
    {
      kind: 'exact',
      path: ROUTES.import,
      handler: async (req: IncomingMessage, res: ServerResponse) => {
        if (!guard(req, res, 'POST')) return
        try {
          const body = await readJsonBody(req, { maxBytes: IMPORT_BODY_MAX_BYTES, objectOnly: true })
          if (body === null) {
            writeJson(res, 400, { error: `invalid JSON body (or larger than ${IMPORT_BODY_MAX_BYTES} bytes)` })
            return
          }
          const payload = body as Record<string, unknown>
          const { root, cwd, source } = payload
          if (root !== 'user' && root !== 'project' && root !== 'agents') {
            writeJson(res, 400, { error: 'root must be user (~/.dsh/skills), agents (~/.agents/skills) or project (project .dsh/skills)' })
            return
          }
          if (typeof cwd !== 'string' || cwd.trim() === '') {
            writeJson(res, 400, { error: 'cwd is required (the workspace shown by the panel)' })
            return
          }
          const resolved = resolveImportSource(source)
          if (typeof resolved === 'string') {
            writeJson(res, 400, { error: resolved })
            return
          }
          const workspace = panelCwd(cwd)
          const targetLevel = root === 'user' ? 'user-dsh' : root === 'agents' ? 'user-agents' : 'project-dsh'
          const baseDir = root === 'user'
            ? userSkillRoot(dshHome)
            : root === 'agents'
              ? agentsSkillRoot(agentsHome)
              : projectSkillRoot(findProjectRoot(cwd))
          const { skills } = await collectSkills(await collectOptions(workspace))
          const report = await importSkills({ baseDir, targetLevel, source: resolved, existing: skills })
          await notifySkillStateChanged()
          writeJson(res, 200, { ok: true, ...report })
        } catch (error) {
          if (error instanceof ImportRequestError) {
            writeJson(res, 400, { error: error.message })
            return
          }
          logger.warn(error)
          writeJson(res, 500, { error: error instanceof Error ? error.message : String(error) })
        }
      },
    },
    {
      kind: 'exact',
      path: ROUTES.update,
      handler: async (req: IncomingMessage, res: ServerResponse) => {
        if (!guard(req, res, 'POST')) return
        try {
          const body = await readJsonBody(req, { maxBytes: 128 * 1024, objectOnly: true })
          if (body === null) {
            writeJson(res, 400, { error: 'invalid JSON body' })
            return
          }
          const payload = body as Record<string, unknown>
          const { name, path, description, whenToUse, content } = payload
          if (typeof name !== 'string' || !isSkillName(name) || typeof path !== 'string' || path.trim() === '') {
            writeJson(res, 400, { error: 'expected { name, path, description, content }' })
            return
          }
          if (typeof description !== 'string' || description.trim() === '') {
            writeJson(res, 400, { error: 'description is required' })
            return
          }
          if (typeof content !== 'string' || content.trim() === '') {
            writeJson(res, 400, { error: 'content is required' })
            return
          }
          if (Buffer.byteLength(content, 'utf8') > 64 * 1024) {
            writeJson(res, 400, { error: 'content exceeds 64KB limit' })
            return
          }
          const skill = await resolveScannedSkill(name, path, panelCwd(), res)
          if (skill === undefined) return
          // A linked skill lives behind a symlink: rewriting it would edit a
          // file outside this skill root, so the panel must not offer it.
          if (skill.linked === true) {
            writeJson(res, 400, { error: `skill ${name} is a linked skill and cannot be edited` })
            return
          }
          const disabled = parseFrontmatter(readFileSync(skill.path, 'utf8')).disableModelInvocation === true
          const target = await overwriteSkillFile(skill.path, name, description.trim(), typeof whenToUse === 'string' ? whenToUse : undefined, content, disabled)
          await notifySkillStateChanged()
          writeJson(res, 200, { ok: true, name, path: target, disabled })
        } catch (error) {
          logger.warn(error)
          writeJson(res, 500, { error: error instanceof Error ? error.message : String(error) })
        }
      },
    },
    {
      kind: 'exact',
      path: ROUTES.delete,
      handler: async (req: IncomingMessage, res: ServerResponse) => {
        if (!guard(req, res, 'POST')) return
        try {
          const body = await readJsonBody(req, { maxBytes: 128 * 1024, objectOnly: true })
          if (body === null) {
            writeJson(res, 400, { error: 'invalid JSON body' })
            return
          }
          const payload = body as Record<string, unknown>
          const { name, path } = payload
          if (typeof name !== 'string' || !isSkillName(name) || typeof path !== 'string' || path.trim() === '') {
            writeJson(res, 400, { error: 'expected { name, path }' })
            return
          }
          const skill = await resolveScannedSkill(name, path, panelCwd(), res)
          if (skill === undefined) return
          // A linked skill lives behind a symlink (mount-of-intent content, not
          if (skill.linked === true) {
            writeJson(res, 400, { error: `skill ${name} is a linked skill and cannot be deleted` })
            return
          }
          const moved = await trashSkillFile(skill.path)
          await notifySkillStateChanged()
          writeJson(res, 200, { ok: true, name, moved })
        } catch (error) {
          logger.warn(error)
          writeJson(res, 500, { error: error instanceof Error ? error.message : String(error) })
        }
      },
    },
    {
      kind: 'exact',
      path: ROUTES.health,
      handler: async (req: IncomingMessage, res: ServerResponse) => {
        if (!guard(req, res, 'GET')) return
        try {
          const { skills } = await collectSkills(await collectOptions(panelCwd()))
          writeJson(res, 200, { ok: true, plugin: 'skill-explorer', skills: skills.length })
        } catch (error) {
          logger.warn(error)
          writeJson(res, 500, { error: error instanceof Error ? error.message : String(error) })
        }
      },
    },
  ]
  // official connection, or loopback) and must opt out of webServer's auth: 'required' default.
  return routes.map((route): WebRoute => ({ ...route, auth: 'anonymous' }))
}
