import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { HarnessAdapter } from '../src/host/harness-adapter.ts'
import type { HarnessStdio } from '../src/host/harness-driver.ts'
import type { HarnessHostFace } from '../src/host/harness-service.ts'
import { createHarnessSessionTransport } from '../src/host/harness-session-transport.ts'
import type { NativeAgentMirror } from '../src/host/native-mirror.ts'
import { buildRemoteHarnessProfile, createAgentsHarnessNativeFace, type AgentsHarnessNativeFace, type AgentsRemoteHarnessTarget } from '../src/host/remote-harness.ts'
import type { HarnessOptionSet, HarnessProfile, HarnessProfileDraft } from '../src/protocol.ts'
import { fakeProfile, fakeRemoteHome, makeFakeSshFace } from './harness-helpers.ts'

const roots: string[] = []

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-agents-remote-harness-'))
  roots.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function adapterInfo(id: string, label: string, kind: 'acp' | 'claude-stream-json' | 'codex-app-server' | null = 'acp') {
  return {
    id,
    label,
    description: label + ' adapter',
    defaultCommand: id,
    defaultArgs: [],
    ...(kind === null ? {} : { protocol: kind }),
  }
}

const DEFAULT_ADAPTERS = [
  adapterInfo('claude-code', 'Claude Code', 'claude-stream-json'),
  adapterInfo('codex', 'Codex', 'codex-app-server'),
  adapterInfo('antigravity', 'Antigravity', 'acp'),
  adapterInfo('kimi-code', 'Kimi Code', 'acp'),
  adapterInfo('one-shot-only', 'One Shot', null),
]

function fakeHarnessFace(options: {
  adapters?: ReturnType<typeof adapterInfo>[]
  profiles?: HarnessProfile[]
  supportsProtocol?: boolean
  optionsResult?: HarnessOptionSet
} = {}) {
  const profiles = options.profiles ?? []
  const optionsSpy = vi.fn(async (_draft: HarnessProfileDraft, _model?: string, _refresh?: boolean, _signal?: AbortSignal): Promise<HarnessOptionSet> => options.optionsResult ?? { models: [], efforts: [], modes: [], agents: [], authMethods: [], cliProfiles: [] })
  const face: HarnessHostFace = {
    profiles: () => profiles,
    adapterInfos: () => options.adapters ?? DEFAULT_ADAPTERS,
    get: id => profiles.find(profile => profile.id === id),
    save: draft => fakeProfile({ ...draft, id: draft.id ?? 'saved' }),
    delete: () => undefined,
    probe: async () => '1.0.0',
    options: optionsSpy,
    startRun: async () => { throw new Error('not implemented') },
    supportsProtocol: () => options.supportsProtocol ?? true,
    openSession: async () => ({ id: 'hs-1', profileId: 'fake', status: 'idle' } as never),
    message: () => ({ accepted: true } as never),
    sshHosts: () => ['mac'],
    toolNameFor: () => 'subagent_fake',
    adapterLabel: () => undefined,
    onChange: () => () => undefined,
  }
  return { face, optionsSpy }
}

type LaunchTargetInput = AgentsRemoteHarnessTarget & Parameters<AgentsHarnessNativeFace['launch']>[0]

function baseTarget(patch: Partial<LaunchTargetInput> = {}): LaunchTargetInput {
  return {
    sshHost: 'mac',
    cwd: '/Users/zcl/code/project',
    source: { kind: 'adapter', adapter: 'claude-code' },
    ...patch,
  }
}

function fakeMirror() {
  const open = vi.fn(async (_input: { profile: HarnessProfile; title: string; baseCwd: string }) => ({ sessionId: 'session-mirror-1' }))
  const prompt = vi.fn(async (_input: { localSessionId: string; text: string; requestId?: string }) => ({ accepted: true as const }))
  const discard = vi.fn(async (_sessionId: string) => undefined)
  const mirror = { open, prompt, discard } as unknown as NativeAgentMirror
  return { mirror, open, prompt, discard }
}

function readFirstLine(stdio: HarnessStdio): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    let text = ''
    let settled = false
    let offExit: () => void = () => undefined
    const offData = stdio.onData((chunk) => {
      if (settled) return
      text += chunk.toString('utf8')
      if (text.includes('\n')) {
        settled = true
        offData()
        offExit()
        resolve(text)
      }
    })
    offExit = stdio.onExit((info) => {
      if (settled) return
      settled = true
      offData()
      reject(new Error('the remote command exited before printing a line: ' + String(info.code)))
    })
  })
}

function cliAdapter(name: string): HarnessAdapter {
  return {
    id: 'fakecli',
    label: 'Fake CLI',
    description: 'Fake CLI',
    defaultCommand: name,
    invocation: () => ({ argv: [name] }),
    interpret: () => ({ ok: true, text: '' }),
    protocol: { kind: 'acp', launch: profile => ({ argv: [profile.command?.trim() || name] }) },
  }
}

function writeExecutable(path: string, body: string): void {
  writeFileSync(path, '#!/bin/sh\n' + body + '\n', { mode: 0o755 })
  chmodSync(path, 0o755)
}

describe('buildRemoteHarnessProfile', () => {
  it('operator builds an ssh streaming profile from an adapter source with auto permissions by default', () => {
    // Given the default fake harness host face
    const { face } = fakeHarnessFace()
    // When building from a bare adapter target
    const built = buildRemoteHarnessProfile(baseTarget(), face)
    // Then the profile targets the remote ssh host and project directory without overriding command
    expect(built.title).toBe('Claude Code')
    expect(built.protocolKind).toBe('claude-stream-json')
    expect(built.profile).toMatchObject({
      id: 'remote-harness',
      adapter: 'claude-code',
      name: 'Claude Code',
      enabled: true,
      transport: 'ssh',
      sshHost: 'mac',
      cwd: '/Users/zcl/code/project',
      permissions: 'auto',
    })
    expect(built.profile.command).toBeUndefined()
  })

  it('operator inherits settings and env from a saved profile on the same ssh host while applying overrides and remote cwd', () => {
    // Given a saved ssh profile with wrapper command, settingsPath, env.PATH and pins on host mac
    const saved = fakeProfile({
      id: 'claude-magpie',
      name: 'Claude Magpie',
      adapter: 'claude-code',
      transport: 'ssh',
      sshHost: 'mac',
      command: 'claude-magpie',
      args: ['--verbose-extra'],
      settingsPath: '/Users/zcl/.claude/magpie-settings.json',
      settings: { env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:3425' } },
      env: { PATH: '/usr/local/bin', MAGPIE_PROFILE: 'work' },
      agent: 'reviewer',
      model: 'saved-model',
      reasoningEffort: 'medium',
      permissions: 'manual',
      cwd: '/Users/zcl/other',
    })
    const { face } = fakeHarnessFace({ profiles: [saved] })
    // When building with explicit model, effort and permission overrides
    const built = buildRemoteHarnessProfile(baseTarget({
      source: { kind: 'profile', profileId: 'claude-magpie' },
      model: '  sonnet-4-6  ',
      reasoningEffort: 'high',
      permissions: 'auto',
    }), face)
    // Then portable fields carry over, env.PATH is dropped, cwd/sshHost are forced and pins win
    expect(built.title).toBe('Claude Magpie')
    expect(built.profile).toMatchObject({
      id: 'claude-magpie',
      command: 'claude-magpie',
      args: ['--verbose-extra'],
      settingsPath: '/Users/zcl/.claude/magpie-settings.json',
      agent: 'reviewer',
      model: 'sonnet-4-6',
      reasoningEffort: 'high',
      permissions: 'auto',
      cwd: '/Users/zcl/code/project',
      sshHost: 'mac',
    })
    expect(built.profile.env).toEqual({ PATH: '/usr/local/bin', MAGPIE_PROFILE: 'work' })
    expect(built.profile.settings).toEqual({ env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:3425' } })
  })

  it('operator strips machine-specific command paths, path env vars and appDataDir when reusing a profile across hosts', () => {
    // Given a local saved profile with absolute command, path-rooted env vars, appDataDir and a URL env var
    const saved = fakeProfile({
      id: 'cross-local',
      name: 'Cross Local',
      adapter: 'claude-code',
      transport: 'local',
      command: '/Users/zcl/.local/bin/claude',
      appDataDir: '/Users/zcl/.gemini/custom',
      settingsPath: '/Users/zcl/.claude/custom.json',
      env: {
        PATH: '/Users/zcl/bin',
        HOME: '/Users/zcl',
        CODEX_HOME: '/Users/zcl/.codex',
        CLAUDE_CONFIG_DIR: '/Users/zcl/.claude',
        NODE_OPTIONS: '--require=/Users/zcl/hook.cjs',
        ANTHROPIC_BASE_URL: 'http://127.0.0.1:3425',
      },
    })
    const bareSaved = fakeProfile({
      id: 'cross-bare',
      name: 'Cross Bare',
      adapter: 'claude-code',
      transport: 'local',
      command: 'claude-magpie',
      appDataDir: '/Users/zcl/appdata',
    })
    const { face } = fakeHarnessFace({ profiles: [saved, bareSaved] })
    // When adapting those profiles onto ssh host mac
    const cross = buildRemoteHarnessProfile(baseTarget({ source: { kind: 'profile', profileId: 'cross-local' } }), face)
    const bare = buildRemoteHarnessProfile(baseTarget({ source: { kind: 'profile', profileId: 'cross-bare' } }), face)
    // Then local-only command/settingsPath/appDataDir and path env keys are dropped while portable URL env survives
    expect(cross.profile.command).toBeUndefined()
    expect(cross.profile.settingsPath).toBeUndefined()
    expect(cross.profile.appDataDir).toBeUndefined()
    expect(cross.profile.env).toEqual({ ANTHROPIC_BASE_URL: 'http://127.0.0.1:3425' })
    expect(bare.profile.command).toBe('claude-magpie')
    expect(bare.profile.appDataDir).toBeUndefined()
  })

  it('operator drops settingsPath when adapting a profile from another machine and inherits its model pins by default', () => {
    // Given a local-only saved profile with a local settingsPath
    const saved = fakeProfile({
      id: 'local-claude',
      name: 'Local Claude',
      adapter: 'claude-code',
      transport: 'local',
      settingsPath: '/home/zcl/.claude/local.json',
      model: 'base-model',
      reasoningEffort: 'low',
    })
    const { face } = fakeHarnessFace({ profiles: [saved] })
    // When targeting host mac through that profile
    const built = buildRemoteHarnessProfile(baseTarget({ source: { kind: 'profile', profileId: 'local-claude' } }), face)
    // Then local settingsPath is not forwarded while model pins and remote cwd apply
    expect(built.profile.settingsPath).toBeUndefined()
    expect(built.profile.model).toBe('base-model')
    expect(built.profile.reasoningEffort).toBe('low')
    expect(built.profile.cwd).toBe('/Users/zcl/code/project')
  })

  it('operator scopes sessionMode to ACP adapters and treats an explicit empty model as clearing the base pin', () => {
    // Given the default adapter registry containing both ACP and Claude stream-json adapters
    const { face } = fakeHarnessFace()
    // When setting sessionMode on Antigravity and passing an empty model string
    const acp = buildRemoteHarnessProfile(baseTarget({ source: { kind: 'adapter', adapter: 'antigravity' }, sessionMode: 'plan' }), face)
    const cleared = buildRemoteHarnessProfile(baseTarget({ source: { kind: 'adapter', adapter: 'antigravity' }, model: '' }), face)
    // Then ACP keeps sessionMode, model clears, and Claude stream-json rejects sessionMode
    expect(acp.profile.sessionMode).toBe('plan')
    expect(cleared.profile.model).toBeUndefined()
    expect(() => buildRemoteHarnessProfile(baseTarget({ sessionMode: 'plan' }), face)).toThrowError(expect.objectContaining({ code: 'invalid-request' }))
  })

  it('operator rejects non-absolute or newline-bearing cwd, leading-dash or newline aliases and invalid permission modes', () => {
    // Given the default harness face and a table of hostile target values
    const { face } = fakeHarnessFace()
    // When each hostile value is passed to the builder
    // Then each rejects with invalid-request
    for (const cwd of ['relative/path', 'C:\\work', '', '  ', '/ok\nrm -rf /', '/tmp\n', '/a\u0000b', '/' + 'a'.repeat(1100)]) {
      expect(() => buildRemoteHarnessProfile(baseTarget({ cwd }), face)).toThrowError(expect.objectContaining({ code: 'invalid-request' }))
    }
    for (const sshHost of ['', '  ', '-evil', 'mac\n', 'mac\nother', 'a'.repeat(201)]) {
      expect(() => buildRemoteHarnessProfile(baseTarget({ sshHost }), face)).toThrowError(expect.objectContaining({ code: 'invalid-request' }))
    }
    expect(() => buildRemoteHarnessProfile(baseTarget({ permissions: 'root' as never }), face)).toThrowError(expect.objectContaining({ code: 'invalid-request' }))
  })

  it('operator rejects unknown adapters, one-shot-only adapters, missing or disabled profiles and unavailable ssh channels', () => {
    // Given a registry with one disabled profile and an ssh transport without openChannel
    const disabled = fakeProfile({ id: 'off-one', adapter: 'claude-code', enabled: false })
    const { face } = fakeHarnessFace({ profiles: [disabled] })
    const { face: noChannel } = fakeHarnessFace({ supportsProtocol: false })
    // When each unsupported source is built
    // Then each fails with its named harness code
    expect(() => buildRemoteHarnessProfile(baseTarget({ source: { kind: 'adapter', adapter: 'missing' } }), face)).toThrowError(expect.objectContaining({ code: 'harness-adapter-unavailable' }))
    expect(() => buildRemoteHarnessProfile(baseTarget({ source: { kind: 'adapter', adapter: 'one-shot-only' } }), face)).toThrowError(expect.objectContaining({ code: 'harness-adapter-unavailable' }))
    expect(() => buildRemoteHarnessProfile(baseTarget({ source: { kind: 'profile', profileId: 'missing' } }), face)).toThrowError(expect.objectContaining({ code: 'harness-not-found' }))
    expect(() => buildRemoteHarnessProfile(baseTarget({ source: { kind: 'profile', profileId: 'off-one' } }), face)).toThrowError(expect.objectContaining({ code: 'harness-disabled' }))
    expect(() => buildRemoteHarnessProfile(baseTarget(), noChannel)).toThrowError(expect.objectContaining({ code: 'harness-ssh-unavailable' }))
  })

  it('operator routes unsafe settings or wrapper conflicts through gateHarnessDraft fail-closed', () => {
    // Given an agy-magpie wrapper profile carrying custom settings that conflict with the wrapper
    const saved = fakeProfile({ id: 'agy-wrap', adapter: 'antigravity', command: 'agy-magpie', settings: { customModelsConfig: {} } })
    const { face } = fakeHarnessFace({ profiles: [saved] })
    // When building a remote target for that profile
    // Then gateHarnessDraft refuses it
    expect(() => buildRemoteHarnessProfile(baseTarget({ source: { kind: 'profile', profileId: 'agy-wrap' } }), face)).toThrowError(expect.objectContaining({ code: 'invalid-request' }))
  })
})

describe('createAgentsHarnessNativeFace', () => {
  it('operator reports availability and returns the host catalog for host consumers', () => {
    // Given a harness face with streaming adapters and one without adapters
    const { face } = fakeHarnessFace()
    const empty = fakeHarnessFace({ adapters: [] })
    const { mirror } = fakeMirror()
    // When constructing the native face on each
    const service = createAgentsHarnessNativeFace({ harness: face, mirror })
    const emptyService = createAgentsHarnessNativeFace({ harness: empty.face, mirror })
    // Then availability and catalog reflect the adapter registry
    expect(service.apiVersion).toBe(1)
    expect(service.available()).toBe(true)
    expect(service.catalog().adapters.map(item => item.id)).toContain('claude-code')
    expect(emptyService.available()).toBe(false)
  })

  it('operator probes options through the SSH harness draft and returns the probe result', async () => {
    // Given a harness options probe returning one model
    const optionSet = { models: [{ value: 'm1', label: 'Model 1' }], efforts: ['high'], modes: [], agents: [], authMethods: [], cliProfiles: [] }
    const { face, optionsSpy } = fakeHarnessFace({ optionsResult: optionSet })
    const { mirror } = fakeMirror()
    const service = createAgentsHarnessNativeFace({ harness: face, mirror })
    // When probing options for model m1 with refresh
    const result = await service.options(baseTarget({ model: 'm1' }), { refresh: true })
    // Then the probe result returns unchanged and the service received the ssh target
    expect(result).toEqual(optionSet)
    expect(optionsSpy).toHaveBeenCalledTimes(1)
    const draft = optionsSpy.mock.calls[0]![0] as unknown as HarnessProfile
    expect(draft).toMatchObject({ transport: 'ssh', sshHost: 'mac', cwd: '/Users/zcl/code/project', model: 'm1' })
    expect(optionsSpy.mock.calls[0]![1]).toBe('m1')
    expect(optionsSpy.mock.calls[0]![2]).toBe(true)
  })

  it('operator opens a native mirror with baseCwd at the remote project and delivers the first prompt with requestId', async () => {
    // Given a native mirror spy and a harness face
    const { face } = fakeHarnessFace()
    const { mirror, open, prompt, discard } = fakeMirror()
    const service = createAgentsHarnessNativeFace({ harness: face, mirror })
    // When launching with a first message and requestId
    const result = await service.launch(baseTarget({ firstMessage: '实现登录页', requestId: 'req-1' }))
    // Then mirror opens at the remote cwd and receives the prompt without rollback
    expect(result).toEqual({ sessionId: 'session-mirror-1' })
    expect(open).toHaveBeenCalledTimes(1)
    const openInput = open.mock.calls[0]![0] as unknown as { profile: HarnessProfile; title: string; baseCwd: string }
    expect(openInput.title).toBe('Claude Code')
    expect(openInput.baseCwd).toBe('/Users/zcl/code/project')
    expect(openInput.profile.sshHost).toBe('mac')
    expect(prompt).toHaveBeenCalledWith({ localSessionId: 'session-mirror-1', text: '实现登录页', requestId: 'req-1' })
    expect(discard).toHaveBeenCalledTimes(0)
  })

  it('operator discards the mirror when delivering the first prompt fails and validates firstMessage before opening', async () => {
    // Given a mirror whose prompt rejects and a fresh launch spy
    const { face } = fakeHarnessFace()
    const { mirror, open, prompt, discard } = fakeMirror()
    prompt.mockRejectedValueOnce(new Error('queue full'))
    const service = createAgentsHarnessNativeFace({ harness: face, mirror })
    // When prompt delivery fails and when invalid firstMessage bodies are supplied
    await expect(service.launch(baseTarget({ firstMessage: 'hello' }))).rejects.toThrow('queue full')
    open.mockClear()
    await expect(service.launch(baseTarget({ firstMessage: '   ' }))).rejects.toThrowError(expect.objectContaining({ code: 'invalid-request' }))
    await expect(service.launch(baseTarget({ firstMessage: 'x'.repeat(32_001) }))).rejects.toThrowError(expect.objectContaining({ code: 'invalid-request' }))
    // Then failed delivery discarded the mirror and invalid input never opened one
    expect(discard).toHaveBeenCalledWith('session-mirror-1')
    expect(open).toHaveBeenCalledTimes(0)
  })
})

describe('openSsh PATH bootstrap', () => {
  it('operator finds a CLI installed only in the remote $HOME/.local/bin even when host PATH lacks it', async () => {
    // Given a fake remote home with a CLI installed only under .local/bin
    const root = tempDir()
    const home = join(root, 'home')
    mkdirSync(join(home, '.local', 'bin'), { recursive: true })
    writeExecutable(join(home, '.local', 'bin', 'fake-user-cli'), 'read line; printf "found:%s\\n" "$line"')
    const face = makeFakeSshFace({ home, hosts: ['dev'], calls: [] })
    const transport = createHarnessSessionTransport({ ssh: () => face })
    // When opening an ssh transport session and sending a line
    const opened = await transport.open(
      fakeProfile({ transport: 'ssh', sshHost: 'dev', cwd: fakeRemoteHome(home) }),
      cliAdapter('fake-user-cli'),
      { baseCwd: home },
    )
    const pending = readFirstLine(opened.stdio)
    opened.stdio.write('ping\n')
    const reply = await pending
    await opened.stdio.close()
    // Then the remote session script found and ran the CLI from .local/bin
    expect(reply).toContain('found:ping')
    expect(opened.stdio.exited).toBe(true)
  })

  it('operator lets an explicit profile env.PATH override the bootstrapped PATH order', async () => {
    // Given two executables with the same name in .local/bin and custom-bin that print distinct markers
    const root = tempDir()
    const home = join(root, 'home')
    const customBin = join(root, 'custom-bin')
    mkdirSync(join(home, '.local', 'bin'), { recursive: true })
    mkdirSync(customBin, { recursive: true })
    writeExecutable(join(home, '.local', 'bin', 'which-one-cli'), 'printf "bootstrap-bin\\n"')
    writeExecutable(join(customBin, 'which-one-cli'), 'printf "env-path-bin\\n"')
    const face = makeFakeSshFace({ home, hosts: ['dev'], calls: [] })
    const transport = createHarnessSessionTransport({ ssh: () => face })
    // When opening with an explicit env.PATH pointing at custom-bin
    const opened = await transport.open(
      fakeProfile({ transport: 'ssh', sshHost: 'dev', cwd: fakeRemoteHome(home), env: { PATH: fakeRemoteHome(customBin) + ':/bin:/usr/bin' } }),
      cliAdapter('which-one-cli'),
      { baseCwd: home },
    )
    const reply = await readFirstLine(opened.stdio)
    await opened.stdio.close()
    // Then custom-bin wins over the bootstrapped .local/bin
    expect(reply).toContain('env-path-bin')
    expect(reply).not.toContain('bootstrap-bin')
  })
})
