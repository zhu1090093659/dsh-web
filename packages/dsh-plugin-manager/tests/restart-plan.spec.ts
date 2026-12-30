
import { describe, expect, it, vi } from 'vitest'
import {
  performRestart,
  planRestart,
  RESTART_EXIT_DELAY_MS,
  type DesktopRelaunchJob,
  type RelaunchCommand,
  type RestartFacts,
} from '../src/host/restart.ts'

function facts(overrides: Partial<RestartFacts> = {}): RestartFacts {
  return {
    env: {},
    execPath: '/usr/local/bin/node',
    argv: ['/opt/homebrew/lib/node_modules/@deepseek-ai/dsh/lib/bin.js', 'web'],
    execArgv: [],
    cwd: '/Users/example/work',
    interactive: true,
    ...overrides,
  }
}

describe('restart planning', () => {
  it('operator on a packaged Desktop host whose shell replaces a stopped host: the shell carries the restart', () => {
    // Given a host the packaged Desktop launcher booted, with the shell's
    const launch = facts({ desktop: true, env: { DSH_SHELL_RESTARTS_HOST: '1' } })

    // When the restart is planned
    const plan = planRestart(launch)

    // Then this process only stops: the shell brings a fresh host back
    expect(plan.mode).toBe('shell')
    expect(plan.command).toBeUndefined()
  })

  it('operator on a packaged Desktop host without the restart guarantee: an external helper relaunches the app', () => {
    // Given a packaged macOS Desktop host whose shell has no host respawn bridge
    const launch = facts({
      desktop: true,
      platform: 'darwin',
      execPath: '/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness',
      env: { ELECTRON_RUN_AS_NODE: '1' },
      pid: 1002,
      ppid: 1001,
      fileExists: () => true,
    })

    // When the restart is planned
    const plan = planRestart(launch)

    // Then a desktop relaunch plan targets both the parent main process and this host
    expect(plan.mode).toBe('desktop')
    expect(plan.desktop).toEqual({
      mainPid: 1001,
      hostPid: 1002,
      launch: {
        execPath: '/usr/bin/open',
        argv: ['/Applications/DeepSeek Harness.app'],
        cwd: expect.any(String),
        env: {},
      },
    })
  })

  it('operator on a packaged Desktop host with incomplete relaunch facts: falls back to manual', () => {
    // Given a packaged Desktop launch whose app bundle or open binary is missing, or whose parent pid is init
    const base = {
      desktop: true,
      platform: 'darwin' as const,
      execPath: '/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness',
      pid: 1002,
      ppid: 1001,
    }

    // When plans are computed with missing files or an unsafe parent pid
    const missingFiles = planRestart(facts({ ...base, fileExists: () => false }))
    const initParent = planRestart(facts({ ...base, ppid: 1, fileExists: () => true }))
    const unpackaged = planRestart(facts({ ...base, execPath: '/usr/local/bin/electron', fileExists: () => true }))

    // Then every unprovable relaunch stays manual instead of stopping anything
    expect(missingFiles).toEqual({ mode: 'manual' })
    expect(initParent).toEqual({ mode: 'manual' })
    expect(unpackaged).toEqual({ mode: 'manual' })
  })

  it('operator on a Linux AppImage Desktop host without restart guarantee: relaunches the AppImage without ELECTRON_RUN_AS_NODE', () => {
    // Given an AppImage-backed Linux Desktop host
    const launch = facts({
      desktop: true,
      platform: 'linux',
      execPath: '/tmp/.mount_xyz/electron',
      env: { APPIMAGE: '/opt/DeepSeek.AppImage', ELECTRON_RUN_AS_NODE: '1' },
      pid: 22,
      ppid: 11,
      fileExists: (p) => p === '/opt/DeepSeek.AppImage',
    })

    // When the restart is planned
    const plan = planRestart(launch)

    // Then the AppImage is the relaunch target and node mode is not forced onto it
    expect(plan.mode).toBe('desktop')
    expect(plan.desktop?.launch.execPath).toBe('/opt/DeepSeek.AppImage')
    expect(plan.desktop?.launch.argv).toEqual([])
    expect(plan.desktop?.launch.env.ELECTRON_RUN_AS_NODE).toBeUndefined()
  })

  it('operator on an Electron-spawned host with the restart guarantee gets the shell restart', () => {
    // Given a host whose environment marks it as an Electron child of a shell
    const launch = facts({
      env: { ELECTRON_RUN_AS_NODE: '1', DSH_SHELL_RESTARTS_HOST: '1' },
      interactive: false,
    })

    // When the restart is planned
    const plan = planRestart(launch)

    // Then the shell owns it, not a detached respawn
    expect(plan.mode).toBe('shell')
  })

  it('operator on an Electron-spawned host without the restart guarantee: the host keeps serving', () => {
    // Given a host whose environment only marks it as an Electron child
    const launch = facts({ env: { ELECTRON_RUN_AS_NODE: '1' }, interactive: false })

    // When the restart is planned
    const plan = planRestart(launch)

    // Then it does not stop itself for a shell that never promised a respawn
    expect(plan.mode).toBe('manual')
  })

  it('operator on a terminal launch: the host re-executes its own command line', () => {
    // Given an interactive CLI run with an extra runtime flag
    const launch = facts({ execArgv: ['--enable-source-maps'] })

    // When the restart is planned
    const plan = planRestart(launch)

    // Then the replacement runs the same interpreter, script and arguments
    expect(plan.mode).toBe('relaunch')
    expect(plan.command).toEqual({
      execPath: '/usr/local/bin/node',
      argv: [
        '--enable-source-maps',
        '/opt/homebrew/lib/node_modules/@deepseek-ai/dsh/lib/bin.js',
        'web',
      ],
      cwd: '/Users/example/work',
      env: {},
    } satisfies RelaunchCommand)
  })

  it('operator restarting a launch with inspector flags: they are dropped from the replacement', () => {
    // Given a launch carrying inspector flags
    const launch = facts({ execArgv: ['--inspect=127.0.0.1:9229', '--trace-warnings'] })

    // When the restart is planned
    const plan = planRestart(launch)

    // Then the port-binding flags are gone and everything else survives
    expect(plan.command?.argv).toEqual([
      '--trace-warnings',
      '/opt/homebrew/lib/node_modules/@deepseek-ai/dsh/lib/bin.js',
      'web',
    ])
  })

  it('operator on a supervised launch without a terminal: nothing is restarted', () => {
    // Given a host started by something that watches it (piped stdio)
    const launch = facts({ interactive: false })

    // When the restart is planned
    const plan = planRestart(launch)

    // Then no replacement is created and this process keeps serving
    expect(plan.mode).toBe('manual')
  })

  it('operator on a systemd user service without a terminal: systemd restarts the unit', () => {
    // Given a host systemd started as a user service, so it has no terminal of
    const launch = facts({ interactive: false, systemd: { unit: 'dsh-web.service', scope: 'user' } })

    // When the restart is planned
    const plan = planRestart(launch)

    // Then the manager carries the restart and the plan names the unit it asks
    expect(plan).toEqual({ mode: 'systemd', unit: 'dsh-web.service' })
  })

  it('operator on a Windows packaged Desktop host without restart guarantee: relaunches its executable without node mode', () => {
    // Given a Windows packaged Desktop host with an absolute executable and a distinct parent pid
    const execPath = '/opt/desktop/DeepSeek Harness.exe'
    const launch = facts({
      desktop: true,
      platform: 'win32',
      execPath,
      env: { ELECTRON_RUN_AS_NODE: '1' },
      pid: 202,
      ppid: 101,
      fileExists: (p) => p === execPath,
    })

    // When the restart is planned
    const plan = planRestart(launch)

    // Then the desktop executable itself is relaunched with no extra args or node mode env
    expect(plan.mode).toBe('desktop')
    expect(plan.desktop?.launch.execPath).toBe(execPath)
    expect(plan.desktop?.launch.argv).toEqual([])
    expect(plan.desktop?.launch.env.ELECTRON_RUN_AS_NODE).toBeUndefined()
  })

  it('operator on a packaged Desktop host that is also a systemd service: the shell still owns it', () => {
    // Given a packaged Desktop launch, which the shell owns, that systemd also
    const launch = facts({
      desktop: true,
      interactive: false,
      env: { DSH_SHELL_RESTARTS_HOST: '1' },
      systemd: { unit: 'dsh-web.service', scope: 'user' },
    })

    // When the restart is planned
    const plan = planRestart(launch)

    // Then the party that owns the process tree is unchanged: the shell restarts
    expect(plan).toEqual({ mode: 'shell' })
  })

  it('operator on a system-scope service: nothing is restarted', () => {
    // Given a service the system manager owns, which this process cannot ask
    const launch = facts({ interactive: false, systemd: { unit: 'dsh-web.service', scope: 'system' } })

    // When the restart is planned
    const plan = planRestart(launch)

    // Then the answer stays manual, exactly like any other supervised launch
    expect(plan).toEqual({ mode: 'manual' })
  })

  it('operator on a launch with no script in argv: nothing is restarted', () => {
    // Given a host whose argv carries no entry script
    const launch = facts({ argv: [] })

    // When the restart is planned
    const plan = planRestart(launch)

    // Then there is no command line to re-execute
    expect(plan).toEqual({ mode: 'manual' })
  })
})

describe('restart execution', () => {
  it('operator carrying out a manual plan: nothing is spawned and nothing exits', () => {
    // Given a manual verdict
    const exit = vi.fn()
    const schedule = vi.fn()

    // When it is carried out
    const mode = performRestart({ mode: 'manual' }, { exit, schedule })

    // Then nothing is spawned and nothing is scheduled to exit
    expect(mode).toBe('manual')
    expect(schedule).not.toHaveBeenCalled()
  })

  it('operator carrying out a shell plan: the process exits after the answer can flush', () => {
    // Given a shell verdict
    const exit = vi.fn()
    const schedule = vi.fn((run: () => void) => { run() })
    const startHelper = vi.fn(() => true)

    // When it is carried out
    const mode = performRestart({ mode: 'shell' }, { exit, schedule, startHelper })

    // Then the process exits on the restart delay, with no helper spawned
    expect(mode).toBe('shell')
    expect(startHelper).not.toHaveBeenCalled()
    expect(schedule).toHaveBeenCalledWith(expect.any(Function), RESTART_EXIT_DELAY_MS)
    expect(exit).toHaveBeenCalled()
  })

  it('operator carrying out a relaunch plan: the helper starts before the process exits', () => {
    // Given a relaunch verdict
    const command: RelaunchCommand = { execPath: '/usr/local/bin/node', argv: ['web'], cwd: '/work', env: {} }
    const exit = vi.fn()
    const startHelper = vi.fn(() => true)
    const schedule = vi.fn((run: () => void) => { run() })

    // When it is carried out
    const mode = performRestart({ mode: 'relaunch', command }, { exit, schedule, startHelper })

    // Then the helper was started with that command and the process exits
    expect(mode).toBe('relaunch')
    expect(startHelper).toHaveBeenCalledWith(command)
    expect(exit).toHaveBeenCalled()
  })

  it('operator carrying out a systemd plan: the unit is asked only after the answer can go out', () => {
    // Given a systemd verdict whose scheduled request is held back
    const exit = vi.fn()
    const requestUnit = vi.fn()
    const pending: (() => void)[] = []
    const schedule = vi.fn((run: () => void) => { pending.push(run) })

    // When it is carried out
    const mode = performRestart({ mode: 'systemd', unit: 'dsh-web.service' }, { exit, schedule, requestUnit })

    // Then the response can be written first: nothing has been asked of systemd
    expect(mode).toBe('systemd')
    expect(schedule).toHaveBeenCalledWith(expect.any(Function), RESTART_EXIT_DELAY_MS)
    expect(requestUnit).not.toHaveBeenCalled()
    expect(exit).not.toHaveBeenCalled()

    for (const run of pending) run()

    expect(requestUnit).toHaveBeenCalledWith('dsh-web.service')
  })

  it('operator carrying out a systemd plan whose request fails: the mode stays systemd', () => {
    // Given a systemd verdict and a request seam that reports failure
    const requestUnit = vi.fn(() => false)
    const schedule = vi.fn((run: () => void) => { run() })

    // When it is carried out
    const mode = performRestart({ mode: 'systemd', unit: 'dsh-web.service' }, { schedule, requestUnit })

    // Then the accepted request is what the browser is told: a failed delivery
    expect(mode).toBe('systemd')
    expect(requestUnit).toHaveBeenCalledWith('dsh-web.service')
  })

  it('operator carrying out a systemd plan that names no unit: it degrades to manual', () => {
    // Given a systemd verdict with no unit to ask
    const requestUnit = vi.fn()
    const schedule = vi.fn()

    // When it is carried out
    const mode = performRestart({ mode: 'systemd' }, { schedule, requestUnit })

    // Then nothing is scheduled and the answer says a human must restart
    expect(mode).toBe('manual')
    expect(schedule).not.toHaveBeenCalled()
  })

  it('operator carrying out a desktop relaunch plan: hands off to the external helper without exiting self', () => {
    // Given a desktop relaunch plan whose external helper starts
    const jobSpec = {
      mainPid: 1001,
      hostPid: 1002,
      launch: { execPath: '/usr/bin/open', argv: ['/Applications/DeepSeek Harness.app'], cwd: '/tmp', env: {} },
    }
    let captured: DesktopRelaunchJob | undefined
    const exit = vi.fn()
    const schedule = vi.fn()

    // When it is carried out
    const mode = performRestart(
      { mode: 'desktop', desktop: jobSpec },
      { exit, schedule, startDesktopRelaunch: (job) => { captured = job; return true } },
    )

    // Then the helper received the pids and launch command, and this process did not schedule its own exit
    expect(mode).toBe('desktop')
    expect(captured?.mainPid).toBe(1001)
    expect(captured?.hostPid).toBe(1002)
    expect(captured?.launch.execPath).toBe('/usr/bin/open')
    expect(typeof captured?.requestedAt).toBe('number')
    expect(exit).not.toHaveBeenCalled()
    expect(schedule).not.toHaveBeenCalled()
  })

  it('operator carrying out a desktop relaunch plan whose helper fails to start: degrades to manual without exiting', () => {
    // Given a desktop plan whose helper cannot be spawned
    const spec = {
      mainPid: 1001,
      hostPid: 1002,
      launch: { execPath: '/usr/bin/open', argv: ['/Applications/DeepSeek Harness.app'], cwd: '/tmp', env: {} },
    }
    const exit = vi.fn()

    // When carried out
    const mode = performRestart({ mode: 'desktop', desktop: spec }, { exit, startDesktopRelaunch: () => false })

    // Then the live process keeps serving and reports manual
    expect(mode).toBe('manual')
    expect(exit).not.toHaveBeenCalled()
    expect(performRestart({ mode: 'desktop' }, { startDesktopRelaunch: () => true })).toBe('manual')
  })

  it('operator carrying out a relaunch plan whose helper cannot start: it degrades to manual', () => {
    // Given a relaunch verdict whose helper cannot be created
    const command: RelaunchCommand = { execPath: '/usr/local/bin/node', argv: ['web'], cwd: '/work', env: {} }
    const exit = vi.fn()
    const schedule = vi.fn()

    // When it is carried out
    const mode = performRestart({ mode: 'relaunch', command }, { exit, schedule, startHelper: () => false })

    // Then this process stays up and reports that a human must restart
    expect(mode).toBe('manual')
    expect(schedule).not.toHaveBeenCalled()
  })
})
