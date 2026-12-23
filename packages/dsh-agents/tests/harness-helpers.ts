import { copyFileSync, mkdirSync, statSync, writeFileSync } from 'node:fs'
import type { HarnessSshExecChannel } from '../src/host/harness-ssh.ts'
import { dirname, join } from 'node:path'
import type { HarnessAdapter } from '../src/host/harness-adapter.ts'
import type { HarnessSshExecResult, HarnessSshFace } from '../src/host/harness-ssh.ts'
import type { HarnessProfile } from '../src/protocol.ts'
import { posixPathForShell, posixShellEnv, posixShellPath, resolvePosixShell, spawnPosixSh } from '../../../shared/testing/posix-shell.ts'

export const FAKE_CLI_SOURCE = [
  "import { readFileSync } from 'node:fs'",
  "const args = process.argv.slice(2)",
  "if (args.includes('--version')) { console.log('fake-cli 1.2.3'); process.exit(0) }",
  "if (args.includes('--fail')) { console.error('boom from fake'); process.exit(2) }",
  "if (args.includes('--fail-json')) { console.log(JSON.stringify({ ok: false, text: '', error: 'reported failure' })); process.exit(0) }",
  "if (args.includes('--version-fail')) { console.error('no version here'); process.exit(3) }",
  "if (args.includes('--hang')) { setInterval(() => {}, 1000); process.stdin.resume(); } else {",
  "  const prompt = readFileSync(0, 'utf8')",
  "  if (args.includes('--slow')) { setTimeout(() => { console.log(JSON.stringify({ ok: true, text: 'slow:' + prompt })); process.exit(0) }, 40); }",
  "  else if (args.includes('--cwd')) { console.log(JSON.stringify({ ok: true, text: process.cwd() })); process.exit(0) }",
  "  else if (args.includes('--env')) { console.log(JSON.stringify({ ok: true, text: process.env.FAKE_HARNESS_ENV ?? '' })); process.exit(0) }",
  "  else if (args.includes('--big')) { console.log(JSON.stringify({ ok: true, text: 'b'.repeat(2500000) })); process.exit(0) }",
  "  else {",
  "    const modelAt = args.indexOf('--model')",
  "    const model = modelAt >= 0 ? args[modelAt + 1] : ''",
  "    console.log(JSON.stringify({ ok: true, text: 'echo:' + prompt + '|model:' + model }))",
  "    process.exit(0)",
  "  }",
  "}",
].join('\n')

export function writeFakeCli(dir: string): string {
  const file = join(dir, 'fake-cli.mjs')
  writeFileSync(file, FAKE_CLI_SOURCE, 'utf8')
  return file
}

/** A node-script adapter: stdout is one JSON envelope { ok, text, error }. */
export function nodeAdapter(scriptPath: string, id = 'fake'): HarnessAdapter {
  return {
    id,
    label: 'Fake CLI',
    description: 'A node script that speaks one JSON envelope.',
    defaultCommand: process.execPath,
    defaultArgs: [scriptPath],
    versionArgs: [scriptPath, '--version'],
    invocation: (profile, input) => {
      const command = profile.command?.trim() || process.execPath
      const argv = [command, scriptPath]
      if (profile.model !== undefined && profile.model !== '') argv.push('--model', profile.model)
      argv.push(...(profile.args ?? []))
      return { argv, stdin: input.prompt }
    },
    interpret: ({ stdout, stderr }) => {
      const line = stdout.trim().split(/\r?\n/).pop() ?? ''
      if (line === '') return { ok: false, text: '', error: stderr.trim() || 'the fake CLI printed nothing' }
      try {
        const parsed = JSON.parse(line) as { ok?: unknown; text?: unknown; error?: unknown }
        const text = typeof parsed.text === 'string' ? parsed.text : ''
        if (parsed.ok === true) return { ok: true, text }
        return { ok: false, text, error: typeof parsed.error === 'string' ? parsed.error : (stderr.trim() || 'the fake CLI reported a failure') }
      } catch {
        return { ok: false, text: '', error: stderr.trim() || line }
      }
    },
  }
}

export function fakeProfile(overrides: Partial<HarnessProfile> = {}): HarnessProfile {
  return {
    id: 'fake',
    name: 'Fake CLI',
    adapter: 'fake',
    enabled: true,
    transport: 'local',
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  }
}

export function fakeRemoteHome(home: string): string {
  if (process.platform !== 'win32') return home
  const slashed = posixPathForShell(home)
  return '/' + slashed[0].toLowerCase() + slashed.slice(2)
}

export function fakeLocalPath(remotePath: string): string {
  if (process.platform !== 'win32' || !/^\/[A-Za-z]\//.test(remotePath)) return remotePath
  return remotePath[1].toUpperCase() + ':' + remotePath.slice(2)
}

function fakeSshEnv(home: string): NodeJS.ProcessEnv {
  const remoteHome = fakeRemoteHome(home)
  if (process.platform !== 'win32') return posixShellEnv({ HOME: remoteHome })
  const ambient = { ...process.env }
  delete ambient.DSH_TEST_POSIX_SH
  for (const key of Object.keys(ambient)) {
    if (key.toLowerCase() === 'path') ambient[key] = String(ambient[key]).split(';').filter(entry => !entry.toLowerCase().includes('win-bash')).join(';')
  }
  const git = resolvePosixShell(ambient)
  const dirs = [...new Set([dirname(posixShellPath()), git?.usrBin, git?.binDir].filter((dir): dir is string => dir !== undefined && dir !== ''))]
  return posixShellEnv({ HOME: remoteHome, USERPROFILE: home, ...(dirs.length === 0 ? {} : { PATH: dirs.join(';') }) })
}

export interface FakeSshHost {
  readonly home: string
  readonly hosts: readonly string[]
  readonly calls: string[]
}

function runShell(command: string, home: string, timeoutMs: number): Promise<HarnessSshExecResult> {
  return new Promise((resolve) => {
    const started = Date.now()
    const child = spawnPosixSh(command, {
      env: fakeSshEnv(home),
    })
    const out: Buffer[] = []
    const err: Buffer[] = []
    let timedOut = false
    let settled = false
    const timer = setTimeout(() => {
      timedOut = true
      try { child.kill('SIGKILL') } catch { /* Already gone. */ }
    }, Math.max(50, timeoutMs))
    const finish = (exitCode: number | null, failure?: string): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({
        success: exitCode === 0 && !timedOut,
        exitCode,
        timedOut,
        stdout: Buffer.concat(out).toString('utf8'),
        stderr: Buffer.concat(err).toString('utf8'),
        ...(failure === undefined ? {} : { error: failure }),
        durationMs: Date.now() - started,
      } as HarnessSshExecResult)
    }
    child.stdout?.on('data', (chunk: Buffer) => { out.push(chunk) })
    child.stderr?.on('data', (chunk: Buffer) => { err.push(chunk) })
    child.on('error', error => { finish(null, error.message) })
    child.on('close', code => { finish(code) })
  })
}

/** A dsh-ssh face that executes each command on this machine with HOME pointed at a temp dir. */
export function makeFakeSshFace(host: FakeSshHost): HarnessSshFace {
  return {
    hosts: {
      list: () => host.hosts.map(alias => ({ alias })),
      find: alias => host.hosts.includes(alias) ? { alias } : undefined,
    },
    exec: async (alias, command, options) => {
      host.calls.push(alias + ' :: ' + command)
      return await runShell(command, host.home, options?.timeoutMs ?? 10_000)
    },
    upload: async (alias, localPath, remotePath) => {
      host.calls.push(alias + ' :: upload ' + remotePath)
      const localRemote = fakeLocalPath(remotePath)
      const normalizedRemote = posixPathForShell(localRemote)
      const normalizedHome = posixPathForShell(host.home)
      if (!normalizedRemote.toLowerCase().startsWith(normalizedHome.toLowerCase())) throw new Error('the fake ssh face uploads only under its home: ' + remotePath)
      mkdirSync(dirname(localRemote), { recursive: true })
      copyFileSync(localPath, localRemote)
      return { bytes: statSync(localRemote).size, files: 1 }
    },
    openChannel: async (alias, command) => {
      host.calls.push(alias + ' :: channel ' + command)
      return openFakeChannel(command, host.home)
    },
  }
}

function openFakeChannel(command: string, home: string): HarnessSshExecChannel {
  // Git's setsid starts a fresh MSYS process without the fake HOME, so take the plain sh branch.
  const launch = process.platform === 'win32' ? command.replace('if setsid --wait true', 'if false') : command
  const child = spawnPosixSh(launch, {
    env: fakeSshEnv(home),
  })
  const dataListeners = new Set<(chunk: Buffer) => void>()
  const stderrListeners = new Set<(chunk: Buffer) => void>()
  const errorListeners = new Set<(error: Error) => void>()
  const closeListeners = new Set<(code: number | null) => void>()
  let closed = false
  const finish = (code: number | null): void => {
    if (closed) return
    closed = true
    for (const listener of [...closeListeners]) listener(code)
  }
  child.stdout?.on('data', (chunk: Buffer) => { for (const listener of [...dataListeners]) listener(chunk) })
  child.stderr?.on('data', (chunk: Buffer) => { for (const listener of [...stderrListeners]) listener(chunk) })
  child.stdin?.on('error', () => { /* The fake command may exit before reading stdin. */ })
  child.on('error', (error: Error) => { for (const listener of [...errorListeners]) listener(error); finish(null) })
  child.on('close', (code: number | null) => { finish(code) })
  return {
    write: (data) => {
      if (closed) throw new Error('the fake channel is closed')
      return child.stdin?.write(data) ?? false
    },
    end: () => { try { child.stdin?.end() } catch { /* ignore */ } },
    close: () => {
      try { child.stdin?.end() } catch { /* ignore */ }
      try { child.kill('SIGTERM') } catch { /* ignore */ }
    },
    get closed() { return closed },
    onData: (listener) => { dataListeners.add(listener) },
    onStderr: (listener) => { stderrListeners.add(listener) },
    onError: (listener) => { errorListeners.add(listener) },
    onClose: (listener) => { closeListeners.add(listener); if (closed) listener(null) },
  }
}
