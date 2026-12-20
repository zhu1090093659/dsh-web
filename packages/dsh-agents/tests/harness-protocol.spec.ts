import { describe, expect, it } from 'vitest'
import {
  derivedHarnessToolName,
  gateHarnessDraft,
  gateMemberDraft,
  isHarnessId,
  isReservedHarnessToolName,
  parseHarnessDeleteRequestBody,
  parseHarnessLiveQuery,
  parseHarnessMessageBody,
  parseHarnessPermissionBody,
  parseHarnessProbeRequestBody,
  parseHarnessRequestBody,
  parseHarnessSessionActionBody,
} from '../src/protocol.ts'

describe('harness draft gate', () => {
  it('operator accepts a minimal local harness draft with enabled and transport defaults', () => {
    // Given a draft naming only a harness name and adapter, When it is gated, Then it passes with enabled true and local transport.
    const gated = gateHarnessDraft({ name: 'Claude local', adapter: 'claude-code' })
    expect('value' in gated).toBe(true)
    if ('value' in gated) {
      expect(gated.value).toMatchObject({ name: 'Claude local', adapter: 'claude-code', enabled: true, transport: 'local' })
      expect(gated.value.command).toBeUndefined()
    }
  })

  it('operator refuses drafts with unknown fields, blank names, bad ids or a reserved tool name', () => {
    // Given malformed drafts, When each is gated, Then every one of them is refused with a reason.
    expect('reason' in gateHarnessDraft({ name: 'A', adapter: 'x', extra: 1 })).toBe(true)
    expect('reason' in gateHarnessDraft({ name: '   ', adapter: 'x' })).toBe(true)
    expect('reason' in gateHarnessDraft({ name: 'A', adapter: 'x', id: 'Bad_Id' })).toBe(true)
    expect('reason' in gateHarnessDraft({ name: 'A', adapter: 'x', id: 'fork' })).toBe(true)
    expect('reason' in gateHarnessDraft({ name: 'A', adapter: 'x', transport: 'carrier' })).toBe(true)
  })

  it('operator requires an ssh host for the ssh transport and drops it for local', () => {
    // Given ssh and local drafts, When gated, Then ssh needs a host alias and local carries none.
    expect('reason' in gateHarnessDraft({ name: 'A', adapter: 'x', transport: 'ssh' })).toBe(true)
    const ssh = gateHarnessDraft({ name: 'A', adapter: 'x', transport: 'ssh', sshHost: 'dev' })
    expect('value' in ssh && ssh.value.sshHost).toBe('dev')
    const local = gateHarnessDraft({ name: 'A', adapter: 'x', transport: 'local', sshHost: 'dev' })
    expect('value' in local && local.value.sshHost).toBeUndefined()
  })

  it('operator bounds args, env keys, cwd and timeout values', () => {
    // Given extreme settings, When gated, Then valid ones survive trimmed and invalid ones carry a reason.
    const valid = gateHarnessDraft({
      name: 'A',
      adapter: 'x',
      args: ['--model', 'fast'],
      env: { FAKE_HARNESS_ENV: 'yes' },
      cwd: '/tmp',
      timeoutMs: 5_000,
      model: 'fast',
    })
    expect('value' in valid && valid.value.args).toEqual(['--model', 'fast'])
    expect('value' in valid && valid.value.env).toEqual({ FAKE_HARNESS_ENV: 'yes' })
    expect('reason' in gateHarnessDraft({ name: 'A', adapter: 'x', env: { '1BAD': 'v' } })).toBe(true)
    expect('reason' in gateHarnessDraft({ name: 'A', adapter: 'x', timeoutMs: 1 })).toBe(true)
    expect('reason' in gateHarnessDraft({ name: 'A', adapter: 'x', args: [1] })).toBe(true)
  })

  it('operator gates the permissions mode and carries it on the draft', () => {
    // Given drafts with and without a permission mode, When gated, Then auto and manual survive and any other value is refused.
    const auto = gateHarnessDraft({ name: 'A', adapter: 'x', permissions: 'auto' })
    expect('value' in auto && auto.value.permissions).toBe('auto')
    const manual = gateHarnessDraft({ name: 'A', adapter: 'x', permissions: 'manual' })
    expect('value' in manual && manual.value.permissions).toBe('manual')
    const omitted = gateHarnessDraft({ name: 'A', adapter: 'x' })
    expect('value' in omitted && omitted.value.permissions).toBeUndefined()
    expect('reason' in gateHarnessDraft({ name: 'A', adapter: 'x', permissions: 'always' })).toBe(true)
    expect('reason' in gateHarnessDraft({ name: 'A', adapter: 'x', permissions: 1 })).toBe(true)
  })

  it('operator parses the live query and the session action bodies within their bounds', () => {
    // Given valid and malformed live queries and action bodies, When parsed, Then only well-formed handles survive.
    expect(parseHarnessLiveQuery('?id=run-1')).toEqual({ id: 'run-1' })
    expect(parseHarnessLiveQuery('?callId=c1&parentSessionId=s1')).toEqual({ callId: 'c1', parentSessionId: 's1' })
    expect(parseHarnessLiveQuery('?runId=r1&profileId=p1')).toEqual({ runId: 'r1', profileId: 'p1' })
    expect(parseHarnessLiveQuery('')).toEqual({})
    expect(parseHarnessLiveQuery('?')).toEqual({})
    expect(parseHarnessLiveQuery('?unknown=1')).toBeUndefined()
    expect(parseHarnessLiveQuery('?id=')).toBeUndefined()
    expect(parseHarnessLiveQuery('?id=' + 'x'.repeat(257))).toBeUndefined()
    expect(parseHarnessLiveQuery('?id=a%00b')).toBeUndefined()
    expect(parseHarnessMessageBody({ id: 's1', text: 'hello' })).toEqual({ id: 's1', text: 'hello' })
    expect(parseHarnessMessageBody({ id: 's1', text: '   ' })).toBeUndefined()
    expect(parseHarnessMessageBody({ id: 's1', text: 'x'.repeat(32_001) })).toBeUndefined()
    expect(parseHarnessMessageBody({ id: 's1', text: 'hello', extra: true })).toBeUndefined()
    expect(parseHarnessMessageBody({ id: '', text: 'hello' })).toBeUndefined()
    expect(parseHarnessMessageBody({ id: 's1' })).toBeUndefined()
    expect(parseHarnessSessionActionBody({ id: 's1' })).toEqual({ id: 's1' })
    expect(parseHarnessSessionActionBody({ id: 's1', extra: 1 })).toBeUndefined()
    expect(parseHarnessSessionActionBody({ id: 2 })).toBeUndefined()
    expect(parseHarnessPermissionBody({ id: 's1', requestId: 'r1', optionId: 'allow-once' })).toEqual({ id: 's1', requestId: 'r1', optionId: 'allow-once' })
    expect(parseHarnessPermissionBody({ id: 's1', requestId: 'r1' })).toBeUndefined()
    expect(parseHarnessPermissionBody({ id: 's1', requestId: '', optionId: 'x' })).toBeUndefined()
    expect(parseHarnessPermissionBody({ id: 's1', requestId: 'r1', optionId: 'x', extra: 1 })).toBeUndefined()
  })

  it('operator refuses NUL bytes in every text field so an accepted draft cannot poison the ledger', () => {
    // Given drafts carrying a NUL byte in each text field, When each is gated, Then every one is refused with a reason.
    expect('reason' in gateHarnessDraft({ name: 'Bad\u0000', adapter: 'x' })).toBe(true)
    expect('reason' in gateHarnessDraft({ name: 'A', adapter: 'x\u0000' })).toBe(true)
    expect('reason' in gateHarnessDraft({ name: 'A', adapter: 'x', description: 'a\u0000b' })).toBe(true)
    expect('reason' in gateHarnessDraft({ name: 'A', adapter: 'x', command: 'c\u0000' })).toBe(true)
    expect('reason' in gateHarnessDraft({ name: 'A', adapter: 'x', model: 'm\u0000' })).toBe(true)
    expect('reason' in gateHarnessDraft({ name: 'A', adapter: 'x', cwd: '/a\u0000' })).toBe(true)
    expect('reason' in gateHarnessDraft({ name: 'A', adapter: 'x', args: ['a\u0000'] })).toBe(true)
    expect('reason' in gateHarnessDraft({ name: 'A', adapter: 'x', env: { K: 'v\u0000' } })).toBe(true)
  })

  it('operator derives lowercase snake tool names and never lets them shadow built-ins', () => {
    // Given slug ids, When tool names are derived, Then hyphens become underscores and the built-in names stay reserved.
    expect(derivedHarnessToolName('claude-code')).toBe('subagent_claude_code')
    expect(isHarnessId('claude-code')).toBe(true)
    expect(isHarnessId('claude_code')).toBe(false)
    expect(isReservedHarnessToolName('subagent_fork')).toBe(true)
    expect(isReservedHarnessToolName('subagent_claude')).toBe(false)
  })
})

describe('harness member gate', () => {
  it('operator accepts a harness member with name, harness and brief only', () => {
    // Given a harness member draft, When it is gated, Then harness survives and no DSH pin is invented.
    const gated = gateMemberDraft({ name: 'Claude helper', harness: 'claude', brief: 'Review the diff' })
    expect('value' in gated && gated.value).toEqual({ name: 'Claude helper', harness: 'claude', brief: 'Review the diff' })
  })

  it('operator allows harness model overrides and refuses DSH preset or permission on a harness member', () => {
    // Given a harness member draft with model overrides and DSH-only pins, When gated, Then only CLI-level overrides pass.
    expect(gateMemberDraft({ name: 'A', harness: 'claude', model: 'sonnet', reasoningEffort: 'high' })).toEqual({ value: { name: 'A', harness: 'claude', model: 'sonnet', reasoningEffort: 'high' } })
    expect('reason' in gateMemberDraft({ name: 'A', harness: 'claude', preset: 'xundong' })).toBe(true)
    expect('reason' in gateMemberDraft({ name: 'A', harness: 'claude', permission: 'read-only' })).toBe(true)
    expect('reason' in gateMemberDraft({ name: 'A', harness: 'Bad_Id' })).toBe(true)
  })
})

describe('harness request gates', () => {
  it('operator parses one harness request body and rejects an unframed one', () => {
    // Given framed and unframed bodies, When parsed, Then only the framed valid draft is returned.
    const parsed = parseHarnessRequestBody({ harness: { name: 'A', adapter: 'x' } })
    expect(parsed === undefined ? undefined : parsed.harness.name).toBe('A')
    expect(parseHarnessRequestBody({ name: 'A' })).toBeUndefined()
    expect(parseHarnessRequestBody({ harness: { name: '', adapter: 'x' } })).toBeUndefined()
  })

  it('operator requires confirm true to delete a harness and one valid id to probe one', () => {
    // Given delete and probe bodies, When parsed, Then deletion needs confirm and both need a valid profile id.
    expect(parseHarnessDeleteRequestBody({ harnessId: 'claude', confirm: true })).toEqual({ harnessId: 'claude', confirm: true })
    expect(parseHarnessDeleteRequestBody({ harnessId: 'claude' })).toBeUndefined()
    expect(parseHarnessDeleteRequestBody({ harnessId: 'claude', confirm: false })).toBeUndefined()
    expect(parseHarnessProbeRequestBody({ harnessId: 'claude' })).toEqual({ harnessId: 'claude' })
    expect(parseHarnessProbeRequestBody({ harnessId: 'Bad_Id' })).toBeUndefined()
  })
})
