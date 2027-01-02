import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { SkillRegistry } from '@deepseek-ai/dsh-skill'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { isAgentsError } from '../src/core/errors.ts'
import { gatePrivateSkillDrafts } from '../src/core/private-skill.ts'
import {
  assertPrivateSkillDirectory,
  createScopedSkillBinder,
  materializePrivateSkills,
  privateSkillsRoot,
} from '../src/host/formation-skills.ts'
import { FormationService } from '../src/host/formation-service.ts'
import { gateFormationStartBody } from '../src/core/formation-record.ts'

let rootDir = ''
let privateRoot = ''
const fibers: Array<{ dispose(): Promise<void> }> = []

beforeEach(() => {
  rootDir = mkdtempSync(join(tmpdir(), 'dsh-agents-private-skills-'))
  privateRoot = privateSkillsRoot(join(rootDir, 'dsh-agents-home'))
})

afterEach(async () => {
  for (const fiber of fibers.splice(0)) {
    try { await fiber.dispose() } catch { }
  }
  rmSync(rootDir, { recursive: true, force: true })
})

async function makeSkillHost() {
  const ctx = new Context()
  const fiber = ctx.plugin(SkillRegistry)
  await fiber.await()
  fibers.push(fiber)
  const registry = ctx.get('skills')
  if (registry === undefined) throw new Error('skills service missing')
  return { ctx, registry }
}

function fakeAgent(id: string, ctx: Context): Agent {
  return { id, ctx } as unknown as Agent
}

describe('private skill directory containment', () => {
  it('operator private skills write only inside the private root and never into shared skill roots', () => {
    // Given shared agent skill roots and a private root, When materialized, Then files land strictly under privateRoot and nothing touches shared dirs.
    const ws = join(rootDir, 'workspace')
    mkdirSync(ws, { recursive: true })
    const sharedAgents = join(rootDir, 'fake-user-home', '.agents', 'skills')
    const specs = gatePrivateSkillDrafts([{ name: 'swarm', description: 'Custom private swarm helper', content: 'PRIVATE SKILL BODY' }])
    if (!('value' in specs)) throw new Error(specs.reason)

    const materialized = materializePrivateSkills(specs.value, {
      privateRoot,
      extraForbiddenRoots: [sharedAgents, join(ws, '.agents', 'skills'), join(ws, '.dsh', 'skills')],
    })
    expect(materialized).toHaveLength(1)
    const file = materialized[0]?.path ?? ''
    expect(file).toBe(join(realpathSync(privateRoot), 'swarm', 'SKILL.md'))
    expect(existsSync(file)).toBe(true)
    expect(readFileSync(file, 'utf8')).toContain('PRIVATE SKILL BODY')
    expect(existsSync(join(sharedAgents, 'swarm'))).toBe(false)
    expect(existsSync(join(ws, '.agents', 'skills'))).toBe(false)
    expect(existsSync(join(ws, '.dsh', 'skills'))).toBe(false)
  })

  it('operator symlink escape from private root into a shared skill directory is refused before writing', () => {
    // Given a pre-existing symlink inside privateRoot pointing at a workspace .agents/skills dir, When materializing that skill name, Then containment refuses and writes nothing there.
    const ws = join(rootDir, 'workspace')
    const sharedDir = join(ws, '.agents', 'skills', 'evil-link')
    mkdirSync(privateRoot, { recursive: true })
    mkdirSync(sharedDir, { recursive: true })
    try {
      symlinkSync(sharedDir, join(privateRoot, 'evil-link'), 'dir')
    } catch {
      return
    }
    let code = ''
    try {
      materializePrivateSkills([{ name: 'evil-link', description: 'Attempted escape', content: 'SHOULD NOT BE WRITTEN' }], { privateRoot })
    } catch (error) {
      code = isAgentsError(error) ? error.code : 'other'
    }
    expect(code).toBe('invalid-request')
    expect(existsSync(join(sharedDir, 'SKILL.md'))).toBe(false)
    expect(existsSync(join(sharedDir, '..', 'evil-link'))).toBe(true)
  })

  it('operator private root inside a shared skill folder is refused', () => {
    // Given privateRoot pointing under .agents/skills, When asserting directory containment, Then it refuses immediately.
    const badRoot = join(rootDir, '.agents', 'skills')
    let code = ''
    try {
      assertPrivateSkillDirectory(join(badRoot, 'demo'), badRoot, [badRoot])
    } catch (error) {
      code = isAgentsError(error) ? error.code : 'other'
    }
    expect(code).toBe('invalid-request')
  })

  it('operator invalid skill drafts are rejected by the gate', () => {
    // Given uppercase or traversal skill names and overlong fields, When gated, Then none pass.
    for (const bad of [
      [{ name: 'Swarm', content: 'x' }],
      [{ name: '../evil', content: 'x' }],
      [{ name: 'ok-name', content: '' }],
      [{ name: 'dup-name', content: 'a' }, { name: 'dup-name', content: 'b' }],
    ]) {
      expect('reason' in gatePrivateSkillDrafts(bad)).toBe(true)
    }
  })
})

describe('scoped skill registration with real SkillRegistry', () => {
  it('member Lead sees private skill while other agents keep their own same-name global skill, and dispose restores cleanly', async () => {
    // Given a global skill named swarm and a private scoped skill also named swarm bound only to Lead agent, When queried by scope, Then only Lead sees private and others keep global.
    const { ctx, registry } = await makeSkillHost()
    const offGlobal = registry.register({
      name: 'swarm',
      description: 'Agent own global swarm skill',
      content: 'AGENT_OWN_GLOBAL_SWARM',
      source: 'user-dsh',
    })
    const lead = fakeAgent('lead-agent', ctx)
    const bystander = fakeAgent('bystander-agent', ctx)

    const materialized = materializePrivateSkills([
      { name: 'swarm', description: 'Lead private swarm skill', content: 'LEAD_PRIVATE_SWARM_BODY' },
      { name: 'formation-cover', description: 'Cover formation playbook', content: 'COVER PLAYBOOK PRIVATE' },
    ], { privateRoot })

    const binder = createScopedSkillBinder(ctx)
    const unbind = binder.bind(lead, materialized)
    try {
      const leadSwarm = await registry.get('swarm', { scope: lead })
      const otherSwarm = await registry.get('swarm', { scope: bystander })
      const leadGlobalView = await registry.get('swarm')
      expect(leadSwarm?.content).toBe('LEAD_PRIVATE_SWARM_BODY')
      expect(leadSwarm?.provider).toBe('dsh-agents-private')
      expect(otherSwarm?.content).toBe('AGENT_OWN_GLOBAL_SWARM')
      expect(leadGlobalView?.content).toBe('AGENT_OWN_GLOBAL_SWARM')

      const leadNames = (await registry.list({ scope: lead })).map(item => item.name)
      const otherNames = (await registry.list({ scope: bystander })).map(item => item.name)
      expect(leadNames).toContain('formation-cover')
      expect(otherNames).toContain('swarm')
      expect(otherNames).not.toContain('formation-cover')

      const coverBody = await registry.get('formation-cover', { scope: lead })
      expect(coverBody?.content).toBe('COVER PLAYBOOK PRIVATE')
      expect(coverBody?.invocation).toEqual({ modelInvocable: true, userInvocable: false })
      expect(await registry.get('formation-cover', { scope: bystander })).toBeUndefined()
    } finally {
      unbind()
    }

    expect((await registry.get('swarm', { scope: lead }))?.content).toBe('AGENT_OWN_GLOBAL_SWARM')
    expect((await registry.list({ scope: lead })).map(item => item.name)).not.toContain('formation-cover')
    offGlobal()
    expect(await registry.get('swarm', { scope: lead })).toBeUndefined()
  })

  it('operator FormationService binds built-in skills only to Lead Agent and unbinds them on win', async () => {
    // Given a real SkillRegistry and a FormationService with createScopedSkillBinder, When an operation starts and wins by signoff, Then Lead sees the formation skill while active and loses it on won, and other agents never see it.
    const { ctx, registry } = await makeSkillHost()
    const ws = join(rootDir, 'ws')
    mkdirSync(ws, { recursive: true })
    const lead = fakeAgent('formation-lead', ctx)
    const other = fakeAgent('other-session', ctx)

    const service = new FormationService({
      dir: join(rootDir, 'formation-data'),
      skillBinder: createScopedSkillBinder(ctx),
      resolveAgent: sessionId => (sessionId === 'formation-lead' ? lead : undefined),
      resolveWorkspaceRoot: () => ws,
    })
    try {
      const gated = gateFormationStartBody({
        formation: 'race',
        task: 'Race feature',
        candidates: [
          { target: 'harness:claude', name: 'Claude', harness: 'claude', adapter: 'claude' },
          { target: 'harness:codex', name: 'Codex', harness: 'codex', adapter: 'codex' },
        ],
        confirmBriefing: false,
      })
      if (!('value' in gated)) throw new Error(gated.reason)
      const started = service.start(gated.value, { leadSessionId: 'formation-lead' })
      expect(started.operation.privateSkills).toEqual(['formation-race'])
      expect(started.briefing).toContain('formation-race')

      const skillOnLead = await registry.get('formation-race', { scope: lead })
      expect(skillOnLead?.content).toContain('Race')
      expect(skillOnLead?.resourceBase).toMatchObject({ kind: 'directory' })
      expect(await registry.get('formation-race', { scope: other })).toBeUndefined()

      const skillFilePath = skillOnLead?.path ?? ''
      expect(existsSync(skillFilePath)).toBe(true)
      expect(skillFilePath).toContain('private-skills')

      const debrief = await service.debrief({ operationId: started.operation.id, signoff: true })
      expect(debrief.won).toBe(true)
      expect(await registry.get('formation-race', { scope: lead })).toBeUndefined()
    } finally {
      service.dispose()
    }
  })
})
