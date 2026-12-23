import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, promises as fsPromises, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { killVerifiedTestProcess, posixPathForShell, posixShellEnv, runPosixSh, spawnPosixSh } from '../../../shared/testing/posix-shell.ts'
import { parseHeadlessEventLine } from '../src/remote-projects/session-parser.ts'
import {
  buildActiveRemoteTurnsCommand,
  buildRemoteTurnCancelCommand,
  buildRemoteTurnCommand,
  buildRemoteTurnStdin,
  satisfiesDshVersionRange,
} from '../src/remote-projects/remote-scripts.ts'

type FakeScenario = 'happy' | 'error-turn' | 'approval' | 'image' | 'slow'

const tempDirs: string[] = []

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
})

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function writeExecutable(filePath: string, content: string): void {
  mkdirSync(dirname(filePath), { recursive: true })
  writeFileSync(filePath, content, 'utf8')
  chmodSync(filePath, 0o755)
}

function fakeDshScript(version: string, scenario: FakeScenario, markerFile = ''): string {
  const script = [
    '#!' + process.execPath,
    "const fs = require('node:fs');",
    "const readline = require('node:readline');",
    'const VERSION = ' + JSON.stringify(version) + ';',
    'const MARKER = ' + JSON.stringify(markerFile) + ';',
    'const SCENARIO = ' + JSON.stringify(scenario) + ';',
    'const argv = process.argv.slice(2);',
    "if (argv.includes('--version')) { process.stdout.write(VERSION + '\\n'); process.exit(0); }",
    "if (MARKER) fs.writeFileSync(MARKER, VERSION);",
    "const recordBase = process.env.FAKE_DSH_RECORD;",
    "fs.writeFileSync(recordBase + '.start.json', JSON.stringify({ argv, cwd: process.cwd(), dshHome: process.env.DSH_HOME }));",
    'const patches = [];',
    'for (let i = 0; i < argv.length; i += 1) {',
    "  if (argv[i] === '--patch' && argv[i + 1]) patches.push({ path: argv[i + 1], content: fs.readFileSync(argv[i + 1], 'utf8') });",
    '}',
    "fs.writeFileSync(recordBase + '.patches.json', JSON.stringify(patches));",
    'let currentSession = \'\';',
    'let waitId = null;',
    'let turnEnded = false;',
    "function send(obj) { process.stdout.write(JSON.stringify(obj) + '\\n'); }",
    'function reply(id, result) { send({ jsonrpc: \'2.0\', id, result }); }',
    'function notifyEvent(sessionId, type, data) { send({ jsonrpc: \'2.0\', method: \'session.event\', params: { sessionId, event: { type, seq: 1, data } } }); }',
    'function emitSuccessTurn() {',
    '  turnEnded = true;',
    "  notifyEvent(currentSession, 'assistant/message', { message: { content: [{ type: 'reasoning', text: 'reasoning trace' }, { type: 'text', text: 'Pong from preset' }] } });",
    "  notifyEvent(currentSession, 'tool/call', { callId: 'call-1', name: 'bash', arguments: { command: 'echo ok' } });",
    "  notifyEvent(currentSession, 'tool/result', { message: { toolCallId: 'call-1', content: [{ type: 'text', text: 'ok out' }], isError: false } });",
    "  notifyEvent(currentSession, 'turn/end', { reason: { kind: 'completed' } });",
    "  notifyEvent('session-other', 'turn/end', { reason: { kind: 'error', error: { message: 'unrelated session failure' } } });",
    '}',
    'function maybeFinishWait() {',
    "  if (waitId !== null && ((SCENARIO !== 'approval' && SCENARIO !== 'slow') || turnEnded)) { reply(waitId, {}); waitId = null; }",
    '}',
    "const rl = readline.createInterface({ input: process.stdin });",
    "rl.on('line', (line) => {",
    '  if (!line.trim()) return;',
    '  const msg = JSON.parse(line);',
    "  fs.appendFileSync(recordBase + '.rpc.jsonl', JSON.stringify(msg) + '\\n');",
    '  if (msg.method === undefined) {',
    "    if (msg.id === 'srv-approval' && msg.result && msg.result.outcome === 'allowed-once') {",
    "      fs.writeFileSync(recordBase + '.approval.txt', msg.result.outcome);",
    '      emitSuccessTurn();',
    '      maybeFinishWait();',
    '    }',
    '    return;',
    '  }',
    "  if (msg.method === 'initialize') {",
    "    if (Number(process.env.FAKE_DSH_INIT_DELAY_MS)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(process.env.FAKE_DSH_INIT_DELAY_MS));",
    "    reply(msg.id, { serverInfo: { name: 'deepseek-harness-sdk-runtime', version: '0.0.1' } });",
    "  } else if (msg.method === 'session/resume') {",
    '    reply(msg.id, {});',
    "  } else if (msg.method === 'session/prompt') {",
    '    currentSession = msg.params.sessionId;',
    "    reply(msg.id, { messageId: 'msg-1' });",
    "    if (SCENARIO === 'happy') {",
    '      emitSuccessTurn();',
    '      maybeFinishWait();',
    "    } else if (SCENARIO === 'error-turn') {",
    '      turnEnded = true;',
    "      notifyEvent(currentSession, 'turn/end', { reason: { kind: 'error', error: { code: 'UPSTREAM', message: 'provider quota exhausted' } } });",
    '      maybeFinishWait();',
    "    } else if (SCENARIO === 'approval') {",
    "      send({ jsonrpc: '2.0', id: 'srv-approval', method: 'approval/request', params: { sessionId: currentSession, toolName: 'bash' } });",
    "    } else if (SCENARIO === 'slow') {",
    '      setTimeout(() => { emitSuccessTurn(); maybeFinishWait(); }, Number(process.env.FAKE_DSH_SLOW_MS) || 220);',
    '    } else if (SCENARIO === \'image\') {',
    '      turnEnded = true;',
    "      notifyEvent(currentSession, 'assistant/message', { message: { content: [{ type: 'text', text: 'saw image' }] } });",
    "      notifyEvent(currentSession, 'turn/end', { reason: { kind: 'completed' } });",
    '      maybeFinishWait();',
    '    }',
    "  } else if (msg.method === 'session/wait') {",
    '    waitId = msg.id;',
    '    maybeFinishWait();',
    "  } else if (msg.method === 'shutdown') {",
    "    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }) + '\\n', () => process.exit(0));",
    '  }',
    '});',
  ].join('\n') + '\n'
  return script
}

function seedFakeDshHome(homeRoot: string, presetRange = '>=0.3.0-rc.4'): { dshHome: string; liangshenEntry: string } {
  const dshHome = join(homeRoot, 'dsh-home')
  const pkgDir = join(dshHome, 'profiles', 'web', 'node_modules', '@linxin666', 'dsh-liangshen')
  mkdirSync(join(pkgDir, 'lib'), { recursive: true })
  writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({
    name: '@linxin666/dsh-liangshen',
    version: '0.4.31',
    type: 'module',
    exports: { '.': './lib/index.js' },
    dsh: { engines: { dsh: presetRange } },
  }), 'utf8')
  const liangshenEntry = join(pkgDir, 'lib', 'index.js')
  writeFileSync(liangshenEntry, 'export const name = "fake-liangshen"\n', 'utf8')
  const headlessDir = join(dshHome, 'profiles', 'headless')
  mkdirSync(headlessDir, { recursive: true })
  writeFileSync(join(headlessDir, 'cordis.patch.yml'), '- id: fake-headless-mcp-marker\n', 'utf8')
  return { dshHome, liangshenEntry }
}

function launcherEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const merged = posixShellEnv(env)
  if (process.platform === 'win32' && merged.HOME !== undefined) {
    const home = merged.HOME
    const pathDirs = [join(home, '.local', 'bin'), join(home, '.local', 'share', 'pnpm'), join(home, '.local', 'share', 'pnpm', 'bin')]
    merged.PATH = [...pathDirs, merged.PATH ?? ''].join(';')
  }
  return merged
}

function injectNodeSpawnShim(source: string): string {
  const marker = "const cp = require('node:child_process');"
  if (!source.includes(marker)) return source
  const shim = [
    "const __nodeCp = require('node:child_process');",
    "function __spawnTarget(file, args) { return file === process.execPath ? { file, args } : { file: process.execPath, args: [file, ...args] }; }",
    "const cp = {",
    "  spawn(file, args, options) { const target = __spawnTarget(file, args); return __nodeCp.spawn(target.file, target.args, Object.assign({}, options, { windowsHide: true })); },",
    "  spawnSync(file, args, options) { const target = __spawnTarget(file, args); return __nodeCp.spawnSync(target.file, target.args, Object.assign({}, options, { windowsHide: true })); },",
    "};",
  ].join('\n')
  return source.replace(marker, shim)
}

function windowsLauncherScript(command: string): string {
  const embedded = /Buffer\.from\("([A-Za-z0-9+/=]+)","base64"\)/.exec(command)?.[1]
  if (embedded === undefined) throw new Error('launcher command does not embed a base64 runner')
  let source = Buffer.from(embedded, 'base64').toString('utf8')
  const nested = /const LAUNCHER_SOURCE = Buffer\.from\('([A-Za-z0-9+/=]+)', 'base64'\)\.toString\('utf8'\);/.exec(source)
  if (nested !== null) {
    const runner = Buffer.from(nested[1]!, 'base64').toString('utf8')
    source = source.replace(nested[0], 'const LAUNCHER_SOURCE = ' + JSON.stringify(injectNodeSpawnShim(runner)) + ';')
  }
  return injectNodeSpawnShim(source)
}

function writeLauncherScript(command: string): string {
  const dir = makeTempDir('dsh-launcher-windows-')
  const scriptPath = join(dir, 'launcher.cjs')
  writeFileSync(scriptPath, windowsLauncherScript(command), 'utf8')
  return scriptPath
}

function runLauncher(command: string, stdin: string, env: NodeJS.ProcessEnv): { status: number | null; stdout: string; stderr: string } {
  if (process.platform === 'win32') {
    const res = spawnSync(process.execPath, [writeLauncherScript(command)], {
      input: stdin,
      env: launcherEnv(env),
      encoding: 'utf8',
      windowsHide: true,
      timeout: 30000,
      maxBuffer: 32 * 1024 * 1024,
    })
    if (res.error) throw res.error
    return { status: res.status, stdout: res.stdout ?? '', stderr: res.stderr ?? '' }
  }
  const shellEnv = { ...env, PATH: `${env.PATH ?? process.env.PATH ?? ''}:${dirname(process.execPath)}` }
  const res = runPosixSh(command, { input: stdin, env: shellEnv, timeoutMs: 30000 })
  return { status: res.status, stdout: res.stdout.toString('utf8'), stderr: res.stderr.toString('utf8') }
}

function spawnLauncher(command: string, env: NodeJS.ProcessEnv) {
  if (process.platform === 'win32') {
    return spawn(process.execPath, [writeLauncherScript(command)], { env: launcherEnv(env), stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
  }
  return spawnPosixSh('exec ' + command, { env })
}

function runControl(command: string): { status: number | null; stdout: string; stderr: string } {
  return runLauncher(command, '', {})
}

function decodeLines(stdout: string) {
  return stdout.split('\n').map(line => parseHeadlessEventLine(line)).filter(item => item !== undefined)
}

describe('sdk-preset remote turn launcher', () => {
  it('operator checking preset runtime ranges matches prerelease, caret, tilde, and disjunction comparators', () => {
    // Given a matrix of DSH runtime versions and plugin engine ranges
    const cases: Array<[string, string, boolean]> = [
      ['0.3.0-rc.3', '>=0.3.0-rc.4', false],
      ['0.3.0-rc.4', '>=0.3.0-rc.4', true],
      ['0.3.0-rc.5', '>=0.3.0-rc.4', true],
      ['0.3.0', '>=0.3.0-rc.4', true],
      ['0.2.9', '>=0.3.0-rc.4', false],
      ['0.3.0-alpha.2', '>=0.3.0-rc.4', false],
      ['0.3.0-rc.5', '^0.3.0-rc.4', true],
      ['0.4.0', '^0.3.0-rc.4', false],
      ['0.3.5', '~0.3.0', true],
      ['0.4.0', '~0.3.0', false],
      ['0.3.0', '>=0.3.0-rc.4 <0.4.0', true],
      ['0.4.0-rc.1', '>=0.3.0-rc.4 || ^0.4.0-rc.0', true],
      ['1.2.3', '>=1.2.0 <2.0.0 || >=3.0.0', true],
    ]

    // When evaluating each version against its range
    // Then every prerelease and comparator result matches semver semantics
    for (const [version, range, expected] of cases) {
      expect(satisfiesDshVersionRange(version, range)).toBe(expected)
    }
  })

  it('operator sending a preset prompt without host bridge resumes through sdk-preset JSON-RPC and maps events cleanly', () => {
    // Given a fake dsh home with liangshen installed and a fake dsh binary speaking the SDK protocol
    const root = makeTempDir('dsh-sdk-turn-happy-')
    const projectDir = join(root, 'project dir')
    mkdirSync(projectDir, { recursive: true })
    const { dshHome, liangshenEntry } = seedFakeDshHome(root)
    const recordBase = join(root, 'fake-record')
    const fakeDsh = join(root, 'bin', 'dsh')
    writeExecutable(fakeDsh, fakeDshScript('0.3.0-rc.4', 'happy'))
    const input = {
      cwd: projectDir,
      sessionId: 'session-liangshen-1',
      dshHome,
      dshBin: posixPathForShell(fakeDsh),
      permissionMode: 'danger-full-access',
      provider: 'magpie-anthropic',
      model: 'kimi/kimi-1218-preview',
      reasoningEffort: 'max',
      agentPreset: 'liangshen',
    }

    // When running the generated launcher command through POSIX sh
    const res = runLauncher(buildRemoteTurnCommand(input), buildRemoteTurnStdin(input, '还没搞定吗？'), {
      HOME: root,
      FAKE_DSH_RECORD: recordBase,
    })
    const decoded = decodeLines(res.stdout)
    const startInfo = JSON.parse(readFileSync(recordBase + '.start.json', 'utf8')) as { argv: string[]; dshHome: string }
    const patches = JSON.parse(readFileSync(recordBase + '.patches.json', 'utf8')) as Array<{ path: string; content: string }>
    const rpcFrames = readFileSync(recordBase + '.rpc.jsonl', 'utf8').trim().split('\n').map(line => JSON.parse(line))

    // Then the session turn completes, unrelated session events are ignored, and sdk-preset patches apply and clean up
    expect(res.status, `${res.stdout}\n${res.stderr}`).toBe(0)
    expect(startInfo.argv.slice(0, 2)).toEqual(['--profile', 'sdk-preset'])
    expect(startInfo.dshHome).toBe(dshHome)
    const finalFrame = decoded.find(item => item.final !== undefined)?.final
    expect(finalFrame).toEqual({ ok: true, text: 'Pong from preset' })
    expect(decoded.some(item => item.event?.kind === 'delta' && item.event.text === 'Pong from preset')).toBe(true)
    expect(decoded.some(item => item.event?.kind === 'delta' && item.event.reasoning === 'reasoning trace')).toBe(true)
    expect(decoded.some(item => item.event?.kind === 'tool_start' && item.event.name === 'bash' && item.event.callId === 'call-1')).toBe(true)
    expect(decoded.some(item => item.event?.kind === 'tool_end' && item.event.output === 'ok out')).toBe(true)
    const methods = rpcFrames.map(frame => frame.method).filter(method => typeof method === 'string')
    expect(methods).toEqual(['initialize', 'session/resume', 'session/prompt', 'session/wait', 'shutdown'])
    const resumeFrame = rpcFrames.find(frame => frame.method === 'session/resume')
    expect(resumeFrame.params).toEqual({ sessionId: 'session-liangshen-1', permissionMode: 'danger-full-access' })
    const promptFrame = rpcFrames.find(frame => frame.method === 'session/prompt')
    expect(promptFrame.params.contentBlocks).toEqual([{ type: 'text', text: '还没搞定吗？' }])
    const patchText = patches.map(patch => patch.content).join('\n')
    expect(patchText).toContain('fake-headless-mcp-marker')
    expect(patchText).toContain('model: "kimi/kimi-1218-preview"')
    expect(patchText).toContain('default: "liangshen"')
    expect(patchText).toContain('defaultPreset: "danger-full-access"')
    expect(patchText).toContain(JSON.stringify(liangshenEntry))
    const tempPatch = patches.find(patch => patch.path.includes('dsh-rp-sdk-'))
    expect(tempPatch?.path).toContain('dsh-rp-sdk-')
    expect(existsSync(dirname(tempPatch?.path ?? join(root, 'missing')))).toBe(false)
    expect(existsSync(join(dshHome, 'profiles', 'headless', 'cordis.patch.yml'))).toBe(true)
  })

  it('operator failing a preset turn with provider error receives a failed final outcome with the upstream message', () => {
    // Given a fake dsh binary whose turn ends with an upstream provider error
    const root = makeTempDir('dsh-sdk-turn-err-')
    mkdirSync(join(root, 'proj'), { recursive: true })
    const { dshHome } = seedFakeDshHome(root)
    const recordBase = join(root, 'err-record')
    const fakeDsh = join(root, 'bin', 'dsh')
    writeExecutable(fakeDsh, fakeDshScript('0.3.0-rc.4', 'error-turn'))
    const input = {
      cwd: join(root, 'proj'),
      sessionId: 'session-err-1',
      dshHome,
      dshBin: posixPathForShell(fakeDsh),
      provider: 'magpie-anthropic',
      model: 'kimi/kimi-1218-preview',
    }

    // When running the launcher against the failing runtime
    const res = runLauncher(buildRemoteTurnCommand(input), buildRemoteTurnStdin(input, 'trigger error'), {
      HOME: root,
      FAKE_DSH_RECORD: recordBase,
    })
    const decoded = decodeLines(res.stdout)

    // Then the final outcome reports ok=false with the provider message for the UI
    expect(decoded.find(item => item.final !== undefined)?.final).toMatchObject({
      ok: false,
      error: expect.stringContaining('provider quota exhausted'),
    })
  })

  it('operator running liangshen with an outdated PATH dsh skips it and picks a compatible newer dsh runtime', () => {
    // Given an older dsh in the highest-priority PATH dir and a compatible newer dsh next on PATH
    const root = makeTempDir('dsh-sdk-ver-')
    mkdirSync(join(root, 'proj'), { recursive: true })
    const { dshHome } = seedFakeDshHome(root)
    const oldMarker = join(root, 'old-started.txt')
    const newMarker = join(root, 'new-started.txt')
    writeExecutable(join(root, '.local', 'bin', 'dsh'), fakeDshScript('0.3.0-rc.3', 'happy', oldMarker))
    writeExecutable(join(root, '.local', 'share', 'pnpm', 'dsh'), fakeDshScript('0.3.0-rc.4', 'happy', newMarker))
    const recordBase = join(root, 'new-record')
    const input = {
      cwd: join(root, 'proj'),
      sessionId: 'session-ver-1',
      dshHome,
      provider: 'magpie-anthropic',
      model: 'kimi/kimi-1218-preview',
      agentPreset: 'liangshen',
    }

    // When running with default dshBin resolved from PATH
    const res = runLauncher(buildRemoteTurnCommand(input), buildRemoteTurnStdin(input, 'hi'), {
      HOME: root,
      FAKE_DSH_RECORD: recordBase,
    })

    // Then the compatible newer runtime runs sdk-preset while the outdated one only answers --version
    expect(res.status, `${res.stdout}\n${res.stderr}`).toBe(0)
    expect(existsSync(oldMarker)).toBe(false)
    expect(readFileSync(newMarker, 'utf8')).toBe('0.3.0-rc.4')
    const started = JSON.parse(readFileSync(recordBase + '.start.json', 'utf8')) as { argv: string[] }
    expect(started.argv.slice(0, 2)).toEqual(['--profile', 'sdk-preset'])
  })

  it('operator requesting a preset when no dsh runtime satisfies its engine range gets an explicit error line', () => {
    // Given a preset whose engine range cannot be satisfied by any installed dsh binary
    const root = makeTempDir('dsh-sdk-ver-none-')
    mkdirSync(join(root, 'proj'), { recursive: true })
    const { dshHome } = seedFakeDshHome(root, '>=99.0.0')
    const fakeDsh = join(root, 'bin', 'dsh')
    writeExecutable(fakeDsh, fakeDshScript('0.3.0-rc.4', 'happy'))
    const input = {
      cwd: join(root, 'proj'),
      sessionId: 'session-ver-none',
      dshHome,
      dshBin: posixPathForShell(fakeDsh),
      provider: 'magpie-anthropic',
      model: 'kimi/kimi-1218-preview',
      agentPreset: 'liangshen',
    }

    // When running the launcher with an impossible engine range
    const res = runLauncher(buildRemoteTurnCommand(input), buildRemoteTurnStdin(input, 'hi'), {
      HOME: root,
      FAKE_DSH_RECORD: join(root, 'none-record'),
    })

    // Then it exits non-zero and emits a structured error event naming the version constraint
    expect(res.status, `${res.stdout}\n${res.stderr}`).toBe(1)
    const lastLine = JSON.parse(res.stdout.trim().split('\n').at(-1) ?? '{}') as { type: string; message: string }
    expect(lastLine.type).toBe('error')
    expect(lastLine.message).toContain('no remote dsh runtime satisfies required version')
    expect(lastLine.message).toContain('>=99.0.0')
  })

  it('operator sending an image-only prompt to a new session passes native image blocks without a text sentinel', () => {
    // Given a tiny PNG and no sessionId (new session lazily created by sdk-preset)
    const root = makeTempDir('dsh-sdk-image-')
    mkdirSync(join(root, 'proj'), { recursive: true })
    const { dshHome } = seedFakeDshHome(root)
    const recordBase = join(root, 'img-record')
    const fakeDsh = join(root, 'bin', 'dsh')
    writeExecutable(fakeDsh, fakeDshScript('0.3.0-rc.4', 'image'))
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAEUlEQVR4nGM4YWODFTEMLQkAZZlQAVIPr1MAAAAASUVORK5CYII=', 'base64')
    const input = {
      cwd: join(root, 'proj'),
      dshHome,
      dshBin: posixPathForShell(fakeDsh),
      provider: 'anthropic',
      model: 'claude-4',
      agentPreset: 'standard',
    }

    // When running the launcher with an image-only prompt
    const res = runLauncher(buildRemoteTurnCommand(input), buildRemoteTurnStdin(input, '', [{ mediaType: 'image/png', data: png, name: 'shot.png' }]), {
      HOME: root,
      FAKE_DSH_RECORD: recordBase,
    })
    const rpcFrames = readFileSync(recordBase + '.rpc.jsonl', 'utf8').trim().split('\n').map(line => JSON.parse(line))
    const promptFrame = rpcFrames.find(frame => frame.method === 'session/prompt')

    // Then session/prompt carries the native image block without resume or sentinel text and the session id flows to stdout
    expect(res.status, `${res.stdout}\n${res.stderr}`).toBe(0)
    expect(rpcFrames.some(frame => frame.method === 'session/resume')).toBe(false)
    expect(promptFrame.params.contentBlocks).toEqual([{
      type: 'image',
      data: png.toString('base64'),
      mimeType: 'image/png',
      name: 'shot.png',
    }])
    expect(String(promptFrame.params.sessionId)).toMatch(/^session-/)
    const sessionEvent = decodeLines(res.stdout).find(item => item.event?.kind === 'session')
    expect(sessionEvent?.sessionId).toBe(promptFrame.params.sessionId)
  })

  it('operator running with danger-full-access approves runtime approval requests through stdio without hanging session/wait', () => {
    // Given a runtime that issues an approval/request RPC before completing the turn
    const root = makeTempDir('dsh-sdk-approval-')
    mkdirSync(join(root, 'proj'), { recursive: true })
    const { dshHome } = seedFakeDshHome(root)
    const recordBase = join(root, 'appr-record')
    const fakeDsh = join(root, 'bin', 'dsh')
    writeExecutable(fakeDsh, fakeDshScript('0.3.0-rc.4', 'approval'))
    const input = {
      cwd: join(root, 'proj'),
      sessionId: 'session-appr-1',
      dshHome,
      dshBin: posixPathForShell(fakeDsh),
      permissionMode: 'danger-full-access',
      provider: 'anthropic',
      model: 'claude-4',
      agentPreset: 'standard',
    }

    // When running the launcher through a turn that blocks on approval
    const res = runLauncher(buildRemoteTurnCommand(input), buildRemoteTurnStdin(input, 'run command'), {
      HOME: root,
      FAKE_DSH_RECORD: recordBase,
    })

    // Then approval is granted once, the turn completes, and the launcher exits cleanly
    expect(res.status, `${res.stdout}\n${res.stderr}`).toBe(0)
    expect(readFileSync(recordBase + '.approval.txt', 'utf8')).toBe('allowed-once')
    expect(decodeLines(res.stdout).find(item => item.final !== undefined)?.final).toMatchObject({ ok: true })
  })

  it('operator waiting through a long silent tool step receives heartbeat lines so the stream idle timer keeps resetting', () => {
    // Given a runtime whose turn stays silent longer than several heartbeat intervals
    const root = makeTempDir('dsh-sdk-heartbeat-')
    mkdirSync(join(root, 'proj'), { recursive: true })
    const { dshHome } = seedFakeDshHome(root)
    const recordBase = join(root, 'slow-record')
    const fakeDsh = join(root, 'bin', 'dsh')
    writeExecutable(fakeDsh, fakeDshScript('0.3.0-rc.4', 'slow'))
    const input = {
      cwd: join(root, 'proj'),
      sessionId: 'session-slow-1',
      dshHome,
      dshBin: posixPathForShell(fakeDsh),
      provider: 'magpie-anthropic',
      model: 'kimi/kimi-1218-preview',
    }

    // When the launcher runs with a short heartbeat interval override
    const res = runLauncher(buildRemoteTurnCommand(input), buildRemoteTurnStdin(input, 'long wait'), {
      HOME: root,
      FAKE_DSH_RECORD: recordBase,
      DSH_SSH_TURN_HEARTBEAT_MS: '30',
    })
    const rawLines = res.stdout.split('\n').filter(line => line.trim() !== '').map(line => JSON.parse(line) as { type?: string })

    // Then heartbeats flow during the silent step and the turn still finishes normally
    expect(res.status, `${res.stdout}\n${res.stderr}`).toBe(0)
    expect(rawLines.filter(line => line.type === 'heartbeat').length).toBeGreaterThanOrEqual(3)
    expect(decodeLines(res.stdout).find(item => item.final !== undefined)?.final).toEqual({ ok: true, text: 'Pong from preset' })
  })
})

async function waitForProcessExit(pid: number, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') return
      throw error
    }
    await new Promise<void>(resolve => setImmediate(resolve))
  }
  throw new Error('timed out waiting for the detached runner process to exit')
}

async function waitForFsCondition(dir: string, predicate: () => boolean, timeoutMs: number): Promise<void> {
  const signal = AbortSignal.timeout(timeoutMs)
  const watcher = fsPromises.watch(dir, { recursive: true, signal })
  try {
    while (!predicate()) {
      const next = await watcher.next().catch(() => ({ done: true as const, value: undefined }))
      if (next.done) {
        if (!predicate()) throw new Error('timed out waiting for filesystem condition')
        return
      }
    }
  } finally {
    await watcher.return?.(undefined).catch(() => undefined)
  }
}

describe('detached preset turn resilience', () => {
  it('operator losing the local follower mid-turn lets the detached preset turn finish cleanly', async () => {
    // Given a slow preset turn whose events are written to a remote run spool directory
    const root = makeTempDir('dsh-sdk-detach-live-')
    const projectDir = join(root, 'project')
    mkdirSync(projectDir, { recursive: true })
    const { dshHome } = seedFakeDshHome(root)
    const recordBase = join(root, 'detach-record')
    const rpcPath = recordBase + '.rpc.jsonl'
    const fakeDsh = join(root, 'bin', 'dsh')
    writeExecutable(fakeDsh, fakeDshScript('0.3.0-rc.4', 'slow'))
    const input = {
      runId: 'run-detach-follower-1',
      cwd: projectDir,
      sessionId: 'session-detached-1',
      dshHome,
      dshBin: posixPathForShell(fakeDsh),
      provider: 'magpie-anthropic',
      model: 'kimi/kimi-1218-preview',
    }
    const follower = spawnLauncher(buildRemoteTurnCommand(input), {
      ...process.env,
      HOME: root,
      FAKE_DSH_RECORD: recordBase,
      FAKE_DSH_SLOW_MS: '1500',
      DSH_SSH_TURN_HEARTBEAT_MS: '50',
    })
    follower.stdout.resume()
    follower.stderr.resume()
    follower.stdin.end(buildRemoteTurnStdin(input, 'long render wait'))

    // When the prompt is running and the local follower is killed abruptly
    await waitForFsCondition(root, () => existsSync(rpcPath) && readFileSync(rpcPath, 'utf8').includes('session/prompt'), 10_000)
    follower.kill('SIGKILL')
    await once(follower, 'close')

    // Then the detached launcher still completes session/wait and graceful shutdown with a completed final line
    await waitForFsCondition(root, () => existsSync(rpcPath) && readFileSync(rpcPath, 'utf8').includes('"method":"shutdown"'), 10_000)
    const eventsFile = join(dshHome, 'dsh-ssh-turns', input.runId, 'events.jsonl')
    const stderrFile = join(dshHome, 'dsh-ssh-turns', input.runId, 'stderr.log')
    const eventsRaw = readFileSync(eventsFile, 'utf8')
    if (process.platform !== 'win32') {
      expect(statSync(eventsFile).mode & 0o777).toBe(0o600)
      expect(statSync(stderrFile).mode & 0o777).toBe(0o600)
    }
    const decoded = decodeLines(eventsRaw)
    const rpcMethods = readFileSync(rpcPath, 'utf8').trim().split('\n').map(line => (JSON.parse(line) as { method: string }).method)
    expect(decoded.find(item => item.final !== undefined)?.final).toEqual({ ok: true, text: 'Pong from preset' })
    expect(rpcMethods).toEqual(['initialize', 'session/resume', 'session/prompt', 'session/wait', 'shutdown'])
    const statusPath = join(dshHome, 'dsh-ssh-turns', input.runId, 'status.json')
    await waitForFsCondition(join(dshHome, 'dsh-ssh-turns', input.runId), () => {
      try { return (JSON.parse(readFileSync(statusPath, 'utf8')) as { done?: boolean }).done === true } catch { return false }
    }, 10_000)
    const finished = JSON.parse(readFileSync(statusPath, 'utf8')) as { pid?: number; childPid?: number }
    if (typeof finished.pid === 'number') await waitForProcessExit(finished.pid, 10_000)
    if (typeof finished.childPid === 'number') await waitForProcessExit(finished.childPid, 10_000)
  })

  it('operator querying and cancelling detached runs through remote control commands controls only live runners', () => {
    // Given a live detached preset turn with a known runId and sessionId
    const root = makeTempDir('dsh-sdk-detach-cancel-')
    const projectDir = join(root, 'project')
    mkdirSync(projectDir, { recursive: true })
    const { dshHome } = seedFakeDshHome(root)
    const recordBase = join(root, 'cancel-record')
    const fakeDsh = join(root, 'bin', 'dsh')
    writeExecutable(fakeDsh, fakeDshScript('0.3.0-rc.4', 'slow'))
    const input = {
      runId: 'run-detach-cancel-1',
      cwd: projectDir,
      sessionId: 'session-detached-2',
      dshHome,
      dshBin: posixPathForShell(fakeDsh),
      provider: 'magpie-anthropic',
      model: 'kimi/kimi-1218-preview',
    }
    const follower = spawnLauncher(buildRemoteTurnCommand(input), {
      ...process.env,
      HOME: root,
      FAKE_DSH_RECORD: recordBase,
      FAKE_DSH_SLOW_MS: '60000',
      DSH_SSH_TURN_HEARTBEAT_MS: '50',
    })
    follower.stdout.resume()
    follower.stderr.resume()
    follower.stdin.end(buildRemoteTurnStdin(input, 'wait forever'))

    // When probing active runs and cancelling by runId
    return (async () => {
      const statusPath = join(dshHome, 'dsh-ssh-turns', input.runId, 'status.json')
      await waitForFsCondition(root, () => {
        try {
          const st = JSON.parse(readFileSync(statusPath, 'utf8')) as { pid?: unknown; sessionId?: unknown; done?: unknown }
          return typeof st.pid === 'number' && st.pid > 0 && st.sessionId === input.sessionId && st.done !== true
        } catch {
          return false
        }
      }, 10_000)
      const activeBefore = JSON.parse(runControl(buildActiveRemoteTurnsCommand({ dshHome })).stdout.trim()) as { sessions: Array<{ runId: string; sessionId: string }> }
      const cancelRes = runControl(buildRemoteTurnCancelCommand({ dshHome, runId: input.runId }))
      const [exitCode] = await once(follower, 'close', { signal: AbortSignal.timeout(10_000) })
      const activeAfter = JSON.parse(runControl(buildActiveRemoteTurnsCommand({ dshHome })).stdout.trim()) as { sessions: unknown[] }

      // Then active probe reports it before cancel, cancel signals it, and after exit it is no longer active
      expect(activeBefore.sessions.map(s => ({ runId: s.runId, sessionId: s.sessionId }))).toEqual([{ runId: input.runId, sessionId: input.sessionId }])
      expect(cancelRes.status).toBe(0)
      expect((JSON.parse(cancelRes.stdout.trim()) as { signalled: number[] }).signalled).toHaveLength(1)
      expect(exitCode).toBe(1)
      expect(activeAfter.sessions).toEqual([])
      expect(() => buildRemoteTurnCancelCommand({ dshHome, runId: '../bad' })).toThrow(/invalid runId/)
    })()
  })
  it('operator cancelling before the runner starts prevents any prompt from running via the cancel marker', () => {
    // Given a runId cancelled remotely before any follower or runner has been spawned
    const root = makeTempDir('dsh-sdk-pre-cancel-')
    const projectDir = join(root, 'project')
    mkdirSync(projectDir, { recursive: true })
    const { dshHome } = seedFakeDshHome(root)
    const recordBase = join(root, 'pre-cancel-record')
    const rpcPath = recordBase + '.rpc.jsonl'
    const fakeDsh = join(root, 'bin', 'dsh')
    writeExecutable(fakeDsh, fakeDshScript('0.3.0-rc.4', 'slow'))
    const input = {
      runId: 'run-pre-cancelled-1',
      cwd: projectDir,
      sessionId: 'session-pre-cancel',
      dshHome,
      dshBin: posixPathForShell(fakeDsh),
      provider: 'magpie-anthropic',
      model: 'kimi/kimi-1218-preview',
    }

    // When remote cancel runs first and the turn command is launched afterwards
    const cancelRes = runControl(buildRemoteTurnCancelCommand({ dshHome, runId: input.runId }))
    const res = runLauncher(buildRemoteTurnCommand(input), buildRemoteTurnStdin(input, 'must not start'), {
      ...process.env,
      HOME: root,
      FAKE_DSH_RECORD: recordBase,
      DSH_SSH_TURN_HEARTBEAT_MS: '50',
    })

    // Then the runner never prompts and the spool status records cancelled-before-start exit 130
    const status = JSON.parse(readFileSync(join(dshHome, 'dsh-ssh-turns', input.runId, 'status.json'), 'utf8')) as { done: boolean; exitCode: number }
    expect(cancelRes.status).toBe(0)
    expect(res.status).toBe(130)
    expect(!existsSync(rpcPath) || !readFileSync(rpcPath, 'utf8').includes('session/prompt')).toBe(true)
    expect(status).toMatchObject({ done: true, exitCode: 130 })
  })
})

describe('detached initialization resilience', () => {
  it('operator detaching follower during initialize still records new sessionId from runner and cancels by sessionId', async () => {
    // Given a new session (no cfg.sessionId) whose fake runtime blocks inside initialize for 2 seconds
    const root = makeTempDir('dsh-sdk-detach-init-')
    const projectDir = join(root, 'project')
    mkdirSync(projectDir, { recursive: true })
    const { dshHome } = seedFakeDshHome(root)
    const spoolRoot = join(dshHome, 'dsh-ssh-turns')
    mkdirSync(spoolRoot, { recursive: true })
    const recordBase = join(root, 'init-record')
    const fakeDsh = join(root, 'bin', 'dsh')
    writeExecutable(fakeDsh, fakeDshScript('0.3.0-rc.4', 'slow'))
    const input = {
      runId: 'run-detach-init-1',
      cwd: projectDir,
      dshHome,
      dshBin: posixPathForShell(fakeDsh),
      provider: 'magpie-anthropic',
      model: 'kimi/kimi-1218-preview',
    }
    const follower = spawnLauncher(buildRemoteTurnCommand(input), {
      ...process.env,
      HOME: root,
      FAKE_DSH_RECORD: recordBase,
      FAKE_DSH_INIT_DELAY_MS: '2000',
      FAKE_DSH_SLOW_MS: '60000',
      DSH_SSH_TURN_HEARTBEAT_MS: '50',
    })
    follower.stdout.resume()
    follower.stderr.resume()
    follower.stdin.end(buildRemoteTurnStdin(input, 'initialize slow turn'))
    const statusPath = join(spoolRoot, input.runId, 'status.json')
    const readSessionId = (): string | null => {
      try {
        const parsed = JSON.parse(readFileSync(statusPath, 'utf8')) as { sessionId?: unknown }
        return typeof parsed.sessionId === 'string' && parsed.sessionId.startsWith('session-') ? parsed.sessionId : null
      } catch {
        return null
      }
    }

    // When the runner has generated a sessionId but initialize is still pending and the follower is killed
    await waitForFsCondition(spoolRoot, () => readSessionId() !== null, 10_000)
    expect(typeof readSessionId()).toBe('string')
    follower.kill('SIGKILL')
    await once(follower, 'close')

    // Then active-run discovery finds the runner by its runner-written sessionId without bootstrap alive
    const activeOut = JSON.parse(runControl(buildActiveRemoteTurnsCommand({ dshHome })).stdout.trim()) as { sessions: Array<{ runId: string; sessionId: string }> }
    const found = activeOut.sessions.find(s => s.runId === input.runId)
    expect(found?.sessionId).toBe(readSessionId())

    // When cancelling by sessionId rather than runId
    const cancelRes = runControl(buildRemoteTurnCancelCommand({ dshHome, sessionId: found?.sessionId }))
    if (process.platform === 'win32') {
      const live = JSON.parse(readFileSync(statusPath, 'utf8')) as { pid?: number; childPid?: number }
      if (typeof live.pid === 'number') await waitForProcessExit(live.pid, 10_000)
      if (typeof live.childPid === 'number') {
        killVerifiedTestProcess(live.childPid, posixPathForShell(fakeDsh))
        await waitForProcessExit(live.childPid, 10_000)
      }
    } else {
      await waitForFsCondition(join(spoolRoot, input.runId), () => {
        try {
          return (JSON.parse(readFileSync(statusPath, 'utf8')) as { done?: boolean }).done === true
        } catch {
          return false
        }
      }, 10_000)
      const finished = JSON.parse(readFileSync(statusPath, 'utf8')) as { pid?: number }
      if (typeof finished.pid === 'number') await waitForProcessExit(finished.pid, 10_000)
    }
    const activeAfter = JSON.parse(runControl(buildActiveRemoteTurnsCommand({ dshHome })).stdout.trim()) as { sessions: unknown[] }

    // Then the runner is terminated cleanly and no longer reported active
    expect(cancelRes.status).toBe(0)
    expect((JSON.parse(cancelRes.stdout.trim()) as { signalled: number[] }).signalled).toHaveLength(1)
    expect(activeAfter.sessions).toEqual([])
  }, 30_000)
})
