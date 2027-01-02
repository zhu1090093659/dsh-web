import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { isAgentsError } from '../src/core/errors.ts'
import { OBJECTIVE_OUTPUT_TAIL_MAX, runObjectivesForDebrief } from '../src/host/objectives.ts'

const runScript = (name: string): string => '"' + process.execPath + '" "' + name + '"'

let root = ''
let ws = ''

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'dsh-agents-objectives-'))
  ws = join(root, 'workspace')
  mkdirSync(join(ws, 'packages', 'a'), { recursive: true })
  writeFileSync(join(ws, 'pass.mjs'), "import { readFileSync } from 'node:fs'; process.exit(readFileSync('marker.txt', 'utf8') === 'ok' ? 0 : 9)\n")
  writeFileSync(join(ws, 'fail.mjs'), "process.stderr.write('REAL_TEST_FAILURE_DETAIL'); process.exit(7)\n")
  writeFileSync(join(ws, 'hang.mjs'), "setInterval(function(){}, 1000)\n")
  writeFileSync(join(ws, 'marker.txt'), 'ok', 'utf8')
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

describe('real objective execution', () => {
  it('operator debrief runs real test processes in their workspace dirs and reports exit codes and tails', async () => {
    // Given one passing objective and one failing objective in real directories, When debrief runs, Then only exit 0 passes and stderr tail is captured.
    const runs = await runObjectivesForDebrief([
      { command: runScript('pass.mjs') },
      { command: runScript('fail.mjs') },
    ], { workspaceRoot: ws, timeoutMs: 15_000 })

    expect(runs).toHaveLength(2)
    expect(runs[0]?.ok).toBe(true)
    expect(runs[0]?.exitCode).toBe(0)
    expect(runs[1]?.ok).toBe(false)
    expect(runs[1]?.exitCode).toBe(7)
    expect(runs[1]?.tail).toContain('REAL_TEST_FAILURE_DETAIL')
  })

  it('operator subdirectories use their own cwd for objectives', async () => {
    // Given a script living in packages/a reading a sibling file, When run with dir packages/a, Then it runs inside that directory.
    writeFileSync(join(ws, 'packages', 'a', 'local.txt'), 'local-ok', 'utf8')
    writeFileSync(join(ws, 'packages', 'a', 'local-check.mjs'), "import { readFileSync } from 'node:fs'; process.exit(readFileSync('local.txt', 'utf8') === 'local-ok' ? 0 : 3)\n")
    const runs = await runObjectivesForDebrief([{ command: runScript('local-check.mjs'), dir: 'packages/a' }], { workspaceRoot: ws })
    expect(runs[0]?.ok).toBe(true)
    expect(runs[0]?.cwd).toBe(join(ws, 'packages', 'a'))
  })

  it('operator timeout and missing directory fail objectives instead of passing or crashing', async () => {
    // Given a hanging command with tiny timeout and a non-existent objective dir, When run, Then timeout flags and missing dir fails cleanly.
    const runs = await runObjectivesForDebrief([
      { command: runScript('hang.mjs') },
      { command: 'echo never-run', dir: 'packages/does-not-exist' },
    ], { workspaceRoot: ws, timeoutMs: 400 })

    expect(runs).toHaveLength(2)
    expect(runs[0]?.ok).toBe(false)
    expect(runs[0]?.timedOut).toBe(true)
    expect(runs[0]?.exitCode).toBeNull()
    expect(runs[1]?.ok).toBe(false)
    expect(runs[1]?.tail).toContain('does not exist')
  })

  it('operator output tail stays memory-bounded even when a test command floods stdout', async () => {
    // Given a script printing 100 KB, When the objective runs, Then captured tail never exceeds the cap.
    writeFileSync(join(ws, 'flood.mjs'), "process.stdout.write('z'.repeat(100000))\n")
    const runs = await runObjectivesForDebrief([{ command: runScript('flood.mjs') }], { workspaceRoot: ws })
    expect(runs[0]?.ok).toBe(true)
    expect(runs[0]?.tail.length).toBe(OBJECTIVE_OUTPUT_TAIL_MAX)
  })
})

describe('workspace containment preflight', () => {
  it('operator traversal in a later objective refuses the whole debrief before any command spawns', async () => {
    // Given objective 1 writing a marker file and objective 2 escaping via .., When debrief starts, Then nothing runs and error code is objective-outside-workspace.
    writeFileSync(join(ws, 'write-marker.mjs'), "import { writeFileSync } from 'node:fs'; writeFileSync('ran-marker.txt', 'yes')\n")
    let code = ''
    try {
      await runObjectivesForDebrief([
        { command: runScript('write-marker.mjs') },
        { command: 'echo bad', dir: '../outside' },
      ], { workspaceRoot: ws })
    } catch (error) {
      code = isAgentsError(error) ? error.code : 'not-agents-error'
    }
    expect(code).toBe('objective-outside-workspace')
    expect(existsSync(join(ws, 'ran-marker.txt'))).toBe(false)
  })

  it('operator symlink escaping workspace root is refused before spawning objectives', async () => {
    // Given an in-workspace symlink pointing outside the workspace, When used as objective dir, Then preflight rejects it and runs nothing.
    const outside = join(root, 'outside')
    mkdirSync(outside, { recursive: true })
    let linked = true
    try {
      symlinkSync(outside, join(ws, 'escape-link'), 'dir')
    } catch {
      linked = false
    }
    if (!linked) return
    writeFileSync(join(ws, 'write-marker.mjs'), "import { writeFileSync } from 'node:fs'; writeFileSync('ran-marker.txt', 'yes')\n")
    let code = ''
    try {
      await runObjectivesForDebrief([
        { command: runScript('write-marker.mjs') },
        { command: 'echo bad', dir: 'escape-link' },
      ], { workspaceRoot: ws })
    } catch (error) {
      code = isAgentsError(error) ? error.code : 'not-agents-error'
    }
    expect(code).toBe('objective-outside-workspace')
    expect(existsSync(join(ws, 'ran-marker.txt'))).toBe(false)
  })

  it('operator non-existent workspace root is refused by name', async () => {
    // Given a workspace root that does not exist on disk, When debrief runs, Then workspace-unknown is thrown and nothing executes.
    let code = ''
    try {
      await runObjectivesForDebrief([{ command: 'echo hi' }], { workspaceRoot: join(root, 'missing-ws') })
    } catch (error) {
      code = isAgentsError(error) ? error.code : 'other'
    }
    expect(code).toBe('workspace-unknown')
  })
})
