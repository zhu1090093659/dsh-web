import { describe, expect, it } from 'vitest'
import {
  AGENTS_PERMISSIONS,
  BRIEF_MAX_LENGTH,
  DSH_AGENTS_API_PREFIX,
  DSH_AGENTS_ROUTE_PATHS,
  FIRST_MESSAGE_MAX_LENGTH,
  DESCRIBE_INTENT_MAX_LENGTH,
  HARNESS_PROMPT_MAX_LENGTH,
  NAME_MAX_LENGTH,
  gateMemberDraft,
  gateMemberRequestBody,
  gateTeamDraft,
  gateTeamRequestBody,
  isAgentsPermission,
  parseDescribeRequestBody,
  parseHarnessRunBody,
  parseMemberDeleteRequestBody,
  parseMemberDraft,
  parseMemberRequestBody,
  parseRunRequestBody,
  parseTeamDeleteRequestBody,
  parseTeamDraft,
  parseTeamRequestBody,
} from '../src/protocol.ts'

describe('frozen route contract', () => {
  it('operator serves exactly the twenty-six contract paths under the root-absolute prefix', () => {
    // Given the frozen contract plus the harness and native launch routes, When the route list is read, Then it is exactly those API paths.
    expect(DSH_AGENTS_API_PREFIX).toBe('/dsh-agents/api')
    expect([...DSH_AGENTS_ROUTE_PATHS]).toEqual([
      '/dsh-agents/api/state',
      '/dsh-agents/api/asks',
      '/dsh-agents/api/asks/answer',
      '/dsh-agents/api/team',
      '/dsh-agents/api/team/delete',
      '/dsh-agents/api/member',
      '/dsh-agents/api/member/delete',
      '/dsh-agents/api/run',
      '/dsh-agents/api/squad/run',
      '/dsh-agents/api/squad/design',
      '/dsh-agents/api/squad/formations',
      '/dsh-agents/api/squad/formations/start',
      '/dsh-agents/api/squad/formations/read',
      '/dsh-agents/api/squad/formations/step',
      '/dsh-agents/api/squad/formations/debrief',
      '/dsh-agents/api/describe',
      '/dsh-agents/api/harness',
      '/dsh-agents/api/harness/delete',
      '/dsh-agents/api/harness/discover',
      '/dsh-agents/api/harness/probe',
      '/dsh-agents/api/harness/options',
      '/dsh-agents/api/harness/configure',
      '/dsh-agents/api/harness/run',
      '/dsh-agents/api/harness/live',
      '/dsh-agents/api/harness/message',
      '/dsh-agents/api/harness/cancel',
      '/dsh-agents/api/harness/permission',
      '/dsh-agents/api/harness/close',
      '/dsh-agents/api/native/launch',
      '/dsh-agents/api/native-mirror/ids',
      '/dsh-agents/api/native-mirror/prompt',
      '/dsh-agents/api/native-mirror/cancel',
      '/dsh-agents/api/native-mirror/permission',
      '/dsh-agents/api/native-mirror/configure',
      '/dsh-agents/api/native-mirror/switch',
      '/dsh-agents/api/native-mirror/status',
      '/dsh-agents/api/native-mirror/close',
    ])
  })

  it('operator accepts the three DSH sandbox modes as member permissions and nothing else', () => {
    // Given the DSH permission presets, When a member permission is gated, Then only the three sandbox modes pass.
    expect([...AGENTS_PERMISSIONS]).toEqual(['read-only', 'workspace-write', 'danger-full-access'])
    expect(isAgentsPermission('read-only')).toBe(true)
    expect(isAgentsPermission('auto')).toBe(false)
    expect(isAgentsPermission(undefined)).toBe(false)
  })
})

describe('team draft gate', () => {
  it('user writes a team draft that arrives trimmed and carrying only what was set', () => {
    // Given a minimal draft, When it is gated, Then the name is trimmed and no optional field is invented.
    expect(parseTeamDraft({ name: '  研究小队  ' })).toEqual({ name: '研究小队' })
    // Given every optional field, When it is gated, Then all of them survive, and blank text collapses to absent.
    expect(parseTeamDraft({ name: 'A', description: 'why', workspaceId: 'ws-1', order: 3 }))
      .toEqual({ name: 'A', description: 'why', workspaceId: 'ws-1', order: 3 })
    expect(parseTeamDraft({ name: 'A', description: '   ' })).toEqual({ name: 'A' })
    expect(parseTeamDraft({ name: 'A', leadHarness: 'claude' })).toEqual({ name: 'A', leadHarness: 'claude' })
    expect(parseTeamDraft({ name: 'A', leadPreset: 'xundong' })).toEqual({ name: 'A', leadPreset: 'xundong' })
  })

  it('operator refuses a lead harness that is malformed or paired with a lead preset', () => {
    // Given a squad draft, When the lead harness is invalid or both runtime pins are present, Then it is refused.
    expect(parseTeamDraft({ name: 'A', leadHarness: 'Claude Code' })).toBeUndefined()
    expect(parseTeamDraft({ name: 'A', leadHarness: 'claude', leadPreset: 'xundong' })).toBeUndefined()
  })

  it('operator refuses a team draft that carries a field the Host mints itself', () => {
    // Given a draft carrying a timestamp or a member list, When it is gated, Then the whole request is refused.
    expect(parseTeamDraft({ name: 'A', createdAt: 1 })).toBeUndefined()
    expect(parseTeamDraft({ name: 'A', members: [] })).toBeUndefined()
  })

  it('operator refuses an empty name, an over-long name, and a non-integer order', () => {
    // Given unusable definition fields, When the draft is gated, Then nothing reaches the ledger.
    expect(parseTeamDraft({ name: '   ' })).toBeUndefined()
    expect(parseTeamDraft({ name: 'x'.repeat(NAME_MAX_LENGTH + 1) })).toBeUndefined()
    expect(parseTeamDraft({ name: 'A', order: 1.5 })).toBeUndefined()
    expect(parseTeamDraft({ name: 'A', order: '1' })).toBeUndefined()
    expect(parseTeamDraft(null)).toBeUndefined()
    expect(parseTeamDraft([])).toBeUndefined()
  })

  it('operator reads the team body by its one key and keeps the addressing id', () => {
    // Given a team body, When it is gated, Then only the exact one-key shape passes and the id rides along.
    expect(parseTeamRequestBody({ team: { name: 'A' } })).toEqual({ team: { name: 'A' } })
    expect(parseTeamRequestBody({ team: { name: 'A' }, extra: true })).toBeUndefined()
    expect(parseTeamRequestBody({ team: { name: 'A', id: 'team-1' } })).toEqual({ team: { name: 'A', id: 'team-1' } })
    expect(parseTeamRequestBody({})).toBeUndefined()
  })
})

describe('member draft gate', () => {
  it('user writes a member draft with its preset, permission, model pin, effort and brief', () => {
    // Given a full member draft, When it is gated, Then every field reaches the ledger unchanged.
    const draft = {
      name: '寻冬',
      preset: 'xundong',
      permission: 'workspace-write' as const,
      model: 'deepseek/deepseek-chat',
      reasoningEffort: 'high',
      brief: '你是寻冬。',
    }
    expect(parseMemberDraft(draft)).toEqual(draft)
  })

  it('operator refuses a permission outside the three sandbox modes', () => {
    // Given a session-scoped permission such as auto, When a member pins it, Then the draft is refused.
    expect(parseMemberDraft({ name: 'A', permission: 'auto' })).toBeUndefined()
  })

  it('operator refuses an over-long brief or pin, which would bloat the system prompt', () => {
    // Given text past its cap, When the draft is gated, Then it is refused rather than truncated.
    expect(parseMemberDraft({ name: 'A', brief: 'x'.repeat(BRIEF_MAX_LENGTH + 1) })).toBeUndefined()
    expect(parseMemberDraft({ name: 'A', model: 'x'.repeat(201) })).toBeUndefined()
  })

  it('operator keeps a well-formed member id and refuses a blank or non-text one', () => {
    // Given a draft addressing an existing member, When it is gated, Then the id survives or the draft is refused.
    expect(parseMemberDraft({ name: 'A', id: 'member-1' })).toEqual({ name: 'A', id: 'member-1' })
    expect(parseMemberDraft({ name: 'A', id: '   ' })).toBeUndefined()
    expect(parseMemberDraft({ name: 'A', id: 7 })).toBeUndefined()
  })

  it('operator reads the member body, which always names the team it belongs to', () => {
    // Given a member body, When it is gated, Then a missing team id or member fails the whole request.
    expect(parseMemberRequestBody({ teamId: 'team-1', member: { name: 'A' } })).toEqual({ teamId: 'team-1', member: { name: 'A' } })
    expect(parseMemberRequestBody({ member: { name: 'A' } })).toBeUndefined()
    expect(parseMemberRequestBody({ teamId: 'team-1' })).toBeUndefined()
  })
})

describe('a refused draft names the field that failed', () => {
  it('user learns which field of a member draft went over its cap, and by how much', () => {
    // Given a brief one character past its cap, When the draft is gated, Then the reason states both numbers.
    expect(gateMemberDraft({ name: 'A', brief: 'x'.repeat(BRIEF_MAX_LENGTH + 1) })).toEqual({
      reason: 'the brief is ' + (BRIEF_MAX_LENGTH + 1) + ' characters and the cap is ' + BRIEF_MAX_LENGTH,
    })
    // Given a pin past its cap, When the draft is gated, Then the reason names that pin.
    expect(gateMemberDraft({ name: 'A', model: 'x'.repeat(201) })).toEqual({
      reason: 'the model is 201 characters and the cap is 200',
    })
  })

  it('user learns which field the Host did not expect, instead of a bare refusal', () => {
    // Given a client that spells the effort field "effort", When the draft is gated, Then the reason names the stray field.
    expect(gateMemberDraft({ name: 'A', effort: 'max' })).toEqual({
      reason: 'the member draft carries a field this Host does not accept: effort',
    })
    // Given a body carrying a field outside the contract, When it is gated, Then the reason names it too.
    expect(gateMemberRequestBody({ teamId: 'team-1', member: { name: 'A' }, reason: 'x' })).toEqual({
      reason: 'the request carries a field this Host does not accept: reason',
    })
  })

  it('user learns that a name is blank and that a body names no squad', () => {
    // Given a whitespace name, When the draft is gated, Then the reason says it is blank rather than unusable.
    expect(gateMemberDraft({ name: '   ' })).toEqual({ reason: 'the name must not be blank' })
    // Given a name past its cap, When the draft is gated, Then the measured length travels with the refusal.
    expect(gateMemberDraft({ name: 'n'.repeat(NAME_MAX_LENGTH + 1) })).toEqual({
      reason: 'the name is ' + (NAME_MAX_LENGTH + 1) + ' characters and the cap is ' + NAME_MAX_LENGTH,
    })
    // Given a body with no team id, When it is gated, Then the reason names the missing squad id.
    expect(gateMemberRequestBody({ member: { name: 'A' } })).toEqual({
      reason: 'the request must name a squad id of at most 128 characters',
    })
  })

  it('operator keeps a usable draft intact and refuses a squad draft with its own reason', () => {
    // Given a usable member draft, When it is gated, Then the normalized draft is what the ledger receives.
    expect(gateMemberDraft({ name: ' A ', preset: ' ' })).toEqual({ value: { name: 'A' } })
    expect(gateTeamDraft({ name: 'A', description: 'x'.repeat(2_001) })).toEqual({
      reason: 'the description is 2001 characters and the cap is 2000',
    })
    expect(gateTeamRequestBody({ team: { name: 'A' } })).toEqual({ value: { team: { name: 'A' } } })
  })

  it('operator binds optional pet portraits by catalog id and clearing one omits the field', () => {
    // Given a member and a Lead referencing installed pet ids, When gated, Then the references survive normalization.
    expect(gateMemberDraft({ name: 'Reviewer', petId: 'starry-doll' })).toEqual({ value: { name: 'Reviewer', petId: 'starry-doll' } })
    expect(gateTeamDraft({ name: 'Squad', leadPetId: 'whale-refined' })).toEqual({ value: { name: 'Squad', leadPetId: 'whale-refined' } })
    // And clearing through a blank value removes the optional reference.
    expect(gateMemberDraft({ name: 'Reviewer', petId: '   ' })).toEqual({ value: { name: 'Reviewer' } })
    expect(gateTeamDraft({ name: 'Squad', leadPetId: '' })).toEqual({ value: { name: 'Squad' } })
    // But a value that could never be a catalog id is refused before it reaches the ledger.
    expect(gateMemberDraft({ name: 'Reviewer', petId: 'Bad Pet' })).toEqual({ reason: 'the pet id must be a lowercase catalog id' })
    expect(gateTeamDraft({ name: 'Squad', leadPetId: '../whale' })).toEqual({ reason: 'the lead pet id must be a lowercase catalog id' })
  })
})

describe('delete and run bodies', () => {
  it('operator reads one team id from a delete body and refuses extra fields', () => {
    // Given a delete body, When it is gated, Then only a non-empty single team id passes.
    expect(parseTeamDeleteRequestBody({ teamId: 'team-1' })).toEqual({ teamId: 'team-1' })
    expect(parseTeamDeleteRequestBody({ teamId: '' })).toBeUndefined()
    expect(parseTeamDeleteRequestBody({ teamId: 'team-1', memberId: 'm' })).toBeUndefined()
  })

  it('operator reads one member of one team from a member delete body', () => {
    // Given a member delete body, When it is gated, Then both ids are required.
    expect(parseMemberDeleteRequestBody({ teamId: 't', memberId: 'm' })).toEqual({ teamId: 't', memberId: 'm' })
    expect(parseMemberDeleteRequestBody({ teamId: 't' })).toBeUndefined()
  })

  it('user sends an optional first message that stays bounded and never blank', () => {
    // Given a run body, When it is gated, Then a blank message is dropped and an over-long one is refused.
    expect(parseRunRequestBody({ teamId: 't', memberId: 'm' })).toEqual({ teamId: 't', memberId: 'm' })
    expect(parseRunRequestBody({ teamId: 't', memberId: 'm', firstMessage: 'go' })).toEqual({ teamId: 't', memberId: 'm', firstMessage: 'go' })
    expect(parseRunRequestBody({ teamId: 't', memberId: 'm', firstMessage: '   ' })).toEqual({ teamId: 't', memberId: 'm' })
    expect(parseRunRequestBody({ teamId: 't', memberId: 'm', firstMessage: 'x'.repeat(FIRST_MESSAGE_MAX_LENGTH + 1) })).toBeUndefined()
    expect(parseRunRequestBody({ teamId: 't', memberId: 'm', parentSessionId: 'session-1' })).toEqual({ teamId: 't', memberId: 'm', parentSessionId: 'session-1' })
    expect(parseRunRequestBody({ teamId: 't', memberId: 'm', parentSessionId: '' })).toBeUndefined()
    expect(parseRunRequestBody({ teamId: 't' })).toBeUndefined()
  })
})

describe('harness run body gate', () => {
  it('user wakes one harness with a non-blank task and optional parent session', () => {
    // Given a harness run body, When it is gated, Then the id, task and optional parent session survive within caps.
    expect(parseHarnessRunBody({ harnessId: 'claude', firstMessage: 'review the diff' }))
      .toEqual({ harnessId: 'claude', firstMessage: 'review the diff' })
    expect(parseHarnessRunBody({ harnessId: 'claude', firstMessage: 'go', parentSessionId: 'session-1' }))
      .toEqual({ harnessId: 'claude', firstMessage: 'go', parentSessionId: 'session-1' })
  })

  it('operator refuses a blank task, an invalid harness id or an unknown field', () => {
    // Given unusable harness run bodies, When they are gated, Then each is refused before any session starts.
    expect(parseHarnessRunBody({ harnessId: 'claude', firstMessage: '   ' })).toBeUndefined()
    expect(parseHarnessRunBody({ harnessId: 'claude', firstMessage: 'x'.repeat(HARNESS_PROMPT_MAX_LENGTH + 1) })).toBeUndefined()
    expect(parseHarnessRunBody({ harnessId: 'Claude', firstMessage: 'go' })).toBeUndefined()
    expect(parseHarnessRunBody({ harnessId: 'claude', firstMessage: 'go', extra: true })).toBeUndefined()
    expect(parseHarnessRunBody(null)).toBeUndefined()
  })
})

describe('description draft gate', () => {
  it('user asks for a description from a name, optionally with a rough intent', () => {
    // Given a describe body, When it is gated, Then the name is required and the intent is trimmed, blank-dropped and bounded.
    expect(parseDescribeRequestBody({ name: 'Squad one' })).toEqual({ name: 'Squad one' })
    expect(parseDescribeRequestBody({ name: '  Squad one  ', intent: '  architecture review ' })).toEqual({ name: 'Squad one', intent: 'architecture review' })
    expect(parseDescribeRequestBody({ name: 'Squad one', intent: '   ' })).toEqual({ name: 'Squad one' })
    expect(parseDescribeRequestBody({ name: 'Squad one', intent: 'x'.repeat(DESCRIBE_INTENT_MAX_LENGTH + 1) })).toBeUndefined()
    expect(parseDescribeRequestBody({ intent: 'architecture review' })).toBeUndefined()
    expect(parseDescribeRequestBody({ name: '   ' })).toBeUndefined()
  })

  it('operator refuses a describe body that smuggles a field this build does not read', () => {
    // Given a body naming a model route or an extra key, When it is gated, Then the request is refused rather than silently narrowed.
    expect(parseDescribeRequestBody({ name: 'Squad one', model: 'deepseek/chat' })).toBeUndefined()
    expect(parseDescribeRequestBody({ name: 'Squad one', intent: 'review', teamId: 'team-1' })).toBeUndefined()
  })
})
