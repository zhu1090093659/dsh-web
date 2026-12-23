import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { AgentsError } from '../src/core/errors.ts'
import type { HarnessAdapter } from '../src/host/harness-adapter.ts'
import type { HarnessStdio } from '../src/host/harness-driver.ts'
import type { HarnessSshFace } from '../src/host/harness-ssh.ts'
import { createHarnessSessionTransport } from '../src/host/harness-session-transport.ts'
import type { HarnessProfile } from '../src/protocol.ts'
import { fakeProfile, fakeRemoteHome, makeFakeSshFace } from './harness-helpers.ts'

const roots: string[] = []

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-agents-session-transport-'))
  roots.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function echoAdapter(command: string, args: string[] = []): HarnessAdapter {
  return {
    id: 'echo',
    label: 'Echo',
    description: 'An echo protocol adapter',
    defaultCommand: command,
    invocation: () => ({ argv: [command, ...args] }),
    interpret: () => ({ ok: true, text: '' }),
    protocol: { kind: 'acp', launch: profile => ({ argv: [profile.command?.trim() || command, ...(profile.args ?? []), ...args] }) },
  }
}

function readLine(stdio: HarnessStdio): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    let buffer = ''
    const off = stdio.onData((chunk) => {
      buffer += chunk.toString('utf8')
      if (buffer.includes('\n')) { off(); resolve(buffer) }
    })
    stdio.onExit((info) => {
      if (!buffer.includes('\n')) { off(); reject(new Error('the command exited before answering: ' + String(info.code))) }
    })
  })
}

const nodeReader = 'const readline=require("node:readline");readline.createInterface({input:process.stdin}).on("line",line=>console.log(line+"|"+process.cwd()+"|"+process.env.FAKE_HARNESS_ENV))'

describe('harness session transport', () => {
  it('operator opens a local persistent stdio process in the resolved cwd with the profile env', async () => {
    // Given a local profile with a relative cwd and one env entry, When the transport opens, Then stdio reflects cwd, env and stays usable for two reads.
    const base = tempDir()
    mkdirSync(join(base, 'sub'))
    const adapter = echoAdapter(process.execPath, ['-e', nodeReader])
    const profile: HarnessProfile = fakeProfile({ cwd: 'sub', env: { FAKE_HARNESS_ENV: 'local-env' } })
    const transport = createHarnessSessionTransport({})
    const opened = await transport.open(profile, adapter, { baseCwd: base })
    expect(opened.cwd).toBe(join(base, 'sub'))
    const first = readLine(opened.stdio)
    opened.stdio.write('ping\n')
    const line = await first
    expect(line).toContain('ping|')
    expect(line).toContain(join(base, 'sub'))
    expect(line).toContain('local-env')
    await opened.stdio.close()
    expect(opened.stdio.exited).toBe(true)
  })

  it('operator opens a remote persistent channel through dsh-ssh, uploads its session script and cleans up on close', async () => {
    // Given an ssh profile and a fake dsh-ssh face, When the transport opens, Then the remote cwd and env apply and closing removes the remote session directory.
    const dir = tempDir()
    const home = join(dir, 'home')
    mkdirSync(join(home, 'work'), { recursive: true })
    const calls: string[] = []
    const face = makeFakeSshFace({ home, hosts: ['dev'], calls })
    const adapter = echoAdapter(process.execPath, ['-e', nodeReader])
    const profile = fakeProfile({ transport: 'ssh', sshHost: 'dev', cwd: 'work', env: { FAKE_HARNESS_ENV: 'remote-env' } })
    const transport = createHarnessSessionTransport({ ssh: () => face })
    const opened = await transport.open(profile, adapter, { baseCwd: dir })
    expect(opened.cwd).toBe(fakeRemoteHome(home) + '/work')
    expect(calls.some(call => call.includes('umask 077'))).toBe(true)
    expect(calls.some(call => call.includes('upload'))).toBe(true)
    const first = readLine(opened.stdio)
    opened.stdio.write('remote-ping\n')
    const line = await first
    expect(line).toContain('remote-ping|')
    expect(line).toContain(join(home, 'work'))
    expect(line).toContain('remote-env')
    await opened.stdio.close()
    expect(opened.stdio.exited).toBe(true)
    const sessionsDir = join(home, '.dsh', 'dsh-agents', 'harness-sessions')
    expect(existsSync(sessionsDir) ? readdirSync(sessionsDir) : []).toEqual([])
    expect(calls.some(call => call.includes('rm -rf'))).toBe(true)
  })

  it('operator refuses an ssh transport whose face lacks the interactive channel or names an unknown host', async () => {
    // Given a face without openChannel and a profile naming an unknown host, When opened, Then each failure carries its stable harness code.
    const dir = tempDir()
    const home = join(dir, 'home')
    mkdirSync(home, { recursive: true })
    const adapter = echoAdapter(process.execPath, ['-e', 'process.exit(0)'])
    const withoutChannel: HarnessSshFace = makeFakeSshFace({ home, hosts: ['dev'], calls: [] })
    delete (withoutChannel as { openChannel?: unknown }).openChannel
    const transport = createHarnessSessionTransport({ ssh: () => withoutChannel })
    const profile = fakeProfile({ transport: 'ssh', sshHost: 'dev' })
    await expect(transport.open(profile, adapter, { baseCwd: dir })).rejects.toMatchObject({ code: 'harness-ssh-unavailable' })
    const withChannel = createHarnessSessionTransport({ ssh: () => makeFakeSshFace({ home, hosts: ['dev'], calls: [] }) })
    await expect(withChannel.open(fakeProfile({ transport: 'ssh', sshHost: 'nope' }), adapter, { baseCwd: dir })).rejects.toMatchObject({ code: 'harness-ssh-host-unknown' })
    try {
      await withChannel.open(fakeProfile({ transport: 'ssh', sshHost: 'nope' }), adapter, { baseCwd: dir })
    } catch (error) {
      expect(error).toBeInstanceOf(AgentsError)
    }
  })
})
