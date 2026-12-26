import { existsSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve, sep } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createScope } from '@deepseek-ai/dsh-scope'
import { AgentsError } from '../core/errors.ts'
import type { FormationSkillSpec } from '../core/private-skill.ts'
import { isPrivateSkillName } from '../core/private-skill.ts'
import { agentsHomeDirectory, resolveDshHome } from './home.ts'

export const PRIVATE_SKILLS_DIRECTORY = 'private-skills'

export interface MaterializedPrivateSkill {
  readonly name: string
  readonly description: string
  readonly content: string
  readonly dir: string
  readonly path: string
}

export interface PrivateSkillBinder {
  bind(agent: Agent, skills: readonly MaterializedPrivateSkill[]): () => void
}

function realPathNearest(target: string): string {
  const abs = resolve(target)
  let cursor = abs
  const tail: string[] = []
  for (let depth = 0; depth < 64; depth += 1) {
    if (existsSync(cursor)) {
      const realBase = realpathSync(cursor)
      return tail.length === 0 ? realBase : resolve(realBase, ...tail)
    }
    const parent = dirname(cursor)
    if (parent === cursor) break
    const segment = cursor.slice(parent.endsWith(sep) ? parent.length : parent.length + 1)
    tail.unshift(segment)
    cursor = parent
  }
  return abs
}

function inside(childReal: string, parentReal: string): boolean {
  return childReal === parentReal || childReal.startsWith(parentReal + sep)
}

export function privateSkillsRoot(homeDir?: string): string {
  return join(resolve(homeDir ?? agentsHomeDirectory()), PRIVATE_SKILLS_DIRECTORY)
}

export function sharedSkillRoots(env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string[] {
  return [
    join(resolveDshHome(env, home), 'skills'),
    join(home, '.agents', 'skills'),
    join(home, '.claude', 'skills'),
    join(home, '.gemini', 'skills'),
    join(home, '.codex', 'skills'),
  ]
}

export function assertPrivateSkillDirectory(
  dir: string,
  privateRoot: string,
  forbiddenRoots: readonly string[],
): string {
  const rootReal = realPathNearest(privateRoot)
  const dirReal = realPathNearest(dir)
  const forbiddenAll = [...sharedSkillRoots(), ...forbiddenRoots]
  for (const root of forbiddenAll) {
    const forbiddenReal = realPathNearest(root)
    if (inside(rootReal, forbiddenReal)) {
      throw new AgentsError('invalid-request', 'private skill root must not live inside a shared or agent skill directory: ' + rootReal)
    }
  }
  if (dirReal === rootReal || !inside(dirReal, rootReal)) {
    throw new AgentsError('invalid-request', 'private skill directory must sit inside the private skill root and never inside a shared skill folder')
  }
  for (const root of forbiddenAll) {
    const forbiddenReal = realPathNearest(root)
    if (inside(dirReal, forbiddenReal)) {
      throw new AgentsError('invalid-request', 'refusing to write a private skill into a shared or agent skill directory: ' + forbiddenReal)
    }
  }
  return dirReal
}

export function materializePrivateSkills(
  specs: readonly FormationSkillSpec[],
  options: { readonly privateRoot?: string; readonly extraForbiddenRoots?: readonly string[] } = {},
): MaterializedPrivateSkill[] {
  const privateRoot = options.privateRoot ?? privateSkillsRoot()
  const extraForbidden = options.extraForbiddenRoots ?? []
  const out: MaterializedPrivateSkill[] = []
  for (const spec of specs) {
    if (!isPrivateSkillName(spec.name)) throw new AgentsError('invalid-request', 'invalid private skill name: ' + spec.name)
    const candidate = join(privateRoot, spec.name)
    assertPrivateSkillDirectory(candidate, privateRoot, extraForbidden)
    mkdirSync(candidate, { recursive: true })
    const dirReal = assertPrivateSkillDirectory(candidate, privateRoot, extraForbidden)
    const path = join(dirReal, 'SKILL.md')
    const fileBody = [
      '---',
      'name: ' + spec.name,
      'description: ' + spec.description.replace(/\s+/gu, ' ').trim(),
      'user-invocable: false',
      '---',
      '',
      spec.content,
      '',
    ].join('\n')
    writeFileSync(path, fileBody, { encoding: 'utf8', mode: 0o644 })
    out.push({ name: spec.name, description: spec.description, content: spec.content, dir: dirReal, path })
  }
  return out
}

export function createScopedSkillBinder(ctx: Context): PrivateSkillBinder {
  return {
    bind(agent: Agent, skills: readonly MaterializedPrivateSkill[]): () => void {
      if (skills.length === 0) return () => undefined
      const agentCtx = (agent as { ctx?: Context }).ctx ?? ctx
      let scope: ReturnType<typeof createScope>
      try {
        scope = createScope(agentCtx, agent as unknown as object)
      } catch {
        try {
          scope = createScope(ctx, agent as unknown as object)
        } catch {
          return () => undefined
        }
      }
      const skillsService = scope.ctx.get('skills', false) as { register?: (skill: Record<string, unknown>) => () => void } | undefined
      if (skillsService === undefined || typeof skillsService.register !== 'function') {
        try { void scope.dispose() } catch { /* Best-effort scope cleanup. */ }
        return () => undefined
      }
      const disposers: Array<() => void> = []
      try {
        for (const skill of skills) {
          const dispose = skillsService.register({
            name: skill.name,
            description: skill.description,
            content: skill.content,
            source: 'bundled',
            provider: 'dsh-agents-private',
            path: skill.path,
            resourceBase: { kind: 'directory', path: skill.dir },
            invocation: { modelInvocable: true, userInvocable: false },
          })
          disposers.push(dispose)
        }
      } catch {
        for (const dispose of disposers.splice(0)) {
          try { dispose() } catch { /* Continue cleanup. */ }
        }
        try { void scope.dispose() } catch { /* Best-effort scope cleanup. */ }
        return () => undefined
      }
      let active = true
      return () => {
        if (!active) return
        active = false
        for (const dispose of disposers.splice(0)) {
          try { dispose() } catch { /* Disposal is best-effort. */ }
        }
        void scope.dispose().catch(() => undefined)
      }
    },
  }
}
