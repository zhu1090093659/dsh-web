/**
 * skill-explorer — host half. Serves the skill center data source: the
 * /api/dsh-skill-explorer route family (list grouped by source, set enabled,
 * create, delete, health) over the shared trust fence (loopback or an
 * officially admitted Host connection). The browser half
 * (./client) renders the skill center panel.
 *
 * Ported from the local dsh-skill-explorer plugin; everything rides official
 * NPM SDK packages — no dsh source changes.
 */

import { homedir } from 'node:os'
import { sep } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-host-webserver'
import { captureConnection } from './access.ts'
import { makeRoutes, ROUTES } from './routes.ts'
import { customSkillDirsFromLoader, normalizeSkillRoots, type CollectOptions, type LoaderEntryLike } from './collect.ts'
import { mountOnce } from './mount-once.ts'
import { installSkillGate } from './skill-gate.ts'

export const name = 'skill-explorer'

export const inject = ['webServer', 'skills', 'sessions']

export { ROUTES }

interface SkillContext {
  webServer: Context['webServer']
  skills: CollectOptions['registry']
  sessions: unknown
}

interface SessionList {
  list?: () => Array<{ header?: { cwd?: string } }>
}

interface LoaderSurface {
  entries?: () => Iterable<LoaderEntryLike>
}

export interface Config {
  enabled?: boolean
  customSkillDirs?: string[]
  dshHome?: string
  agentsHome?: string
  /**
   * Skill selection when a session never explicitly chose skills: 'auto' keeps
   * every enabled skill, 'none' removes the skill tool until skills are enabled.
   */
  defaultSkillSelection?: 'auto' | 'none'
}

/**
 * Mount the skill center routes over the loopback or official connection fence.
 * @param ctx - host plugin context carrying webServer/skills/sessions.
 * @param config - resolved plugin config.
 */
function applyImpl(ctx: Context, config?: Config): void {
  if (config?.enabled === false) return
  const skillCtx = ctx as unknown as SkillContext
  const dshHome = config?.dshHome ?? process.env.DSH_HOME ?? homedir() + sep + '.dsh'
  const envAgentsHome = process.env.DSH_AGENTS_HOME?.trim()
  const expandedEnvAgentsHome = envAgentsHome !== undefined && envAgentsHome !== ''
    ? (envAgentsHome === '~'
        ? homedir()
        : (envAgentsHome.startsWith('~/') || envAgentsHome.startsWith('~\\')
            ? homedir() + sep + envAgentsHome.slice(2)
            : envAgentsHome))
    : undefined
  const agentsHome = config?.agentsHome ?? expandedEnvAgentsHome ?? homedir() + sep + '.agents'
  /**
   * Every custom skill root the panel should scan: this plugin's own config
   * plus whatever the live `skill-filesystem` rows declare. The official
   * documented placement is the provider row (a profile patch), not this
   * plugin, so reading only `config.customSkillDirs` left those skills
   * listed with no editable path — the "Custom directories" group rendered
   * without controls and every write route answered 404.
   */
  const customSkillDirs = (): string[] => {
    const own = Array.isArray(config?.customSkillDirs) ? config.customSkillDirs : []
    let fromRows: string[] = []
    try {
      // must degrade to the plugin's own config instead of failing the mount.
      const loader = (ctx as unknown as { get(name: string, strict?: boolean): unknown }).get('loader', false) as LoaderSurface | undefined
      if (typeof loader?.entries === 'function') fromRows = customSkillDirsFromLoader(loader.entries())
    } catch {
      fromRows = []
    }
    return normalizeSkillRoots([...own, ...fromRows])
  }

  const activeSessionCwds = (): string[] => {
    try {
      const sessions = skillCtx.sessions as SessionList | undefined
      if (typeof sessions?.list !== 'function') return []
      return sessions
        .list()
        .map((session) => session.header?.cwd)
        .filter((cwd): cwd is string => typeof cwd === 'string' && cwd !== '')
    } catch {
      return []
    }
  }

  const connection = captureConnection(ctx)
  const gate = installSkillGate(ctx, {
    dshHome,
    registry: skillCtx.skills,
    defaultSelection: config?.defaultSkillSelection === 'none' ? 'none' : 'auto',
  })
  const routes = makeRoutes(ctx, {
    dshHome,
    agentsHome,
    customSkillDirs,
    registry: skillCtx.skills,
    activeSessionCwds,
    logger: { warn: (error: unknown) => ctx.logger.warn(error) },
    connection,
    afterSkillChange: () => gate.refresh(),
  })

  ctx.effect(() => {
    const disposers = routes.map((route) => ctx.webServer.register(route))
    return () => {
      for (const dispose of disposers) dispose()
    }
  }, 'skill-explorer: routes')
}

export const apply = mountOnce('@linxin666/dsh-client-ui-skill-explorer', applyImpl)
