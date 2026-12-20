import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative as relativePath } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { findHarnessCommand, resolveHarnessCommand } from '../src/host/harness-command.ts'
import { LocalHarnessRunner } from '../src/host/harness-local.ts'
import { fakeProfile, nodeAdapter, writeFakeCli } from './harness-helpers.ts'

const dirs: string[] = []

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-harness-command-'))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function writeNpmShim(dir: string, target: string): string {
  const bin = join(dir, 'shim-bin')
  mkdirSync(bin, { recursive: true })
  const shim = join(bin, 'fake-cli.cmd')
  const relative = relativePath(bin, target).replace(/\//g, '\\')
  writeFileSync(shim, ['@ECHO off', 'SETLOCAL', '"%dp0%\\' + relative + '" %*'].join('\r\n'), 'utf8')
  return shim
}

describe('Windows harness command resolution', () => {
  it('operator resolves an npm cmd shim to the current Node executable and its JavaScript entrypoint', () => {
    // Given a cmd shim pointing at a JavaScript CLI under the same directory, When it is resolved for Windows, Then Node runs the target directly with the original arguments.
    const dir = tempDir()
    const script = writeFakeCli(dir)
    const shim = writeNpmShim(dir, script)
    expect(resolveHarnessCommand([shim, '--version', 'two words'], process.env, 'win32')).toEqual({
      command: process.execPath,
      args: [script, '--version', 'two words'],
    })
  })

  it('operator sees direct and non-Windows commands left untouched', () => {
    // Given a native executable command, When it is resolved on another platform, Then neither command nor arguments change.
    expect(resolveHarnessCommand(['codex', '--version'], process.env, 'linux')).toEqual({ command: 'codex', args: ['--version'] })
  })

  it('operator discovers a CLI in a user install directory even when PATH is empty', () => {
    // Given an Antigravity-style executable under the user profile rather than PATH, When the Windows detector searches, Then it returns that executable and leaves an absent CLI missing.
    const home = tempDir()
    const bin = join(home, '.gemini', 'bin')
    mkdirSync(bin, { recursive: true })
    const executable = join(bin, 'agy.exe')
    writeFileSync(executable, '', 'utf8')
    const env = { USERPROFILE: home, HOME: home, PATH: '', PATHEXT: '.exe;.cmd' }
    expect(findHarnessCommand('agy', env, 'win32')?.toLowerCase()).toBe(executable.toLowerCase())
    expect(findHarnessCommand('kimi', env, 'win32')).toBeUndefined()
  })

  it.runIf(process.platform === 'win32')('operator probes an npm cmd shim through the local runner on Windows', async () => {
    // Given a Windows .cmd wrapper around the fake CLI, When the local runner probes it, Then the version comes back through the resolved Node process.
    const dir = tempDir()
    const script = writeFakeCli(dir)
    const shim = writeNpmShim(dir, script)
    const adapter = { ...nodeAdapter(script), defaultCommand: shim, versionArgs: ['--version'] }
    const outcome = await new LocalHarnessRunner().probe(fakeProfile(), adapter)
    expect(outcome).toEqual({ ok: true, version: 'fake-cli 1.2.3' })
  })
})
