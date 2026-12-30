import { spawn, type ChildProcess } from 'node:child_process'
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { startDesktopRelaunchHelper, type DesktopRelaunchJob } from '../src/host/restart.ts'
import { makeGatewayRoutes } from '../src/host/routes.ts'

interface TrackedChild {
  child: ChildProcess
  exited: Promise<unknown>
}

const tempDirs: string[] = []
const tracked: TrackedChild[] = []

function spawnFixture(scriptPath: string, dir: string): TrackedChild {
  const child = spawn(process.execPath, [scriptPath], {
    env: { ...process.env, FIXTURE_STATE_DIR: dir },
    stdio: 'ignore',
  })
  const exited = new Promise<void>((resolve) => { child.once('exit', () => resolve()) })
  const entry = { child, exited }
  tracked.push(entry)
  return entry
}

afterEach(async () => {
  const current = tracked.splice(0)
  for (const entry of current) {
    if (entry.child.exitCode === null && entry.child.signalCode === null) {
      try { entry.child.kill('SIGKILL') } catch {}
    }
  }
  await Promise.all(current.map(entry => entry.exited))
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

function makeFixtureDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-desktop-relaunch-test-'))
  tempDirs.push(dir)
  writeFileSync(join(dir, 'host.cjs'), [
    "const fs = require('node:fs')",
    "process.on('SIGTERM', () => { fs.writeFileSync(process.env.FIXTURE_STATE_DIR + '/host-flushed.txt', 'flushed'); process.exit(0) })",
    "require('node:http').createServer(() => {}).listen(0, '127.0.0.1', () => fs.writeFileSync(process.env.FIXTURE_STATE_DIR + '/host-ready.txt', '1'))",
  ].join('\n'))
  writeFileSync(join(dir, 'main.cjs'), [
    "process.on('SIGTERM', () => {})",
    "require('node:http').createServer(() => {}).listen(0, '127.0.0.1', () => require('node:fs').writeFileSync(process.env.FIXTURE_STATE_DIR + '/main-ready.txt', '1'))",
  ].join('\n'))
  writeFileSync(join(dir, 'launch.cjs'), "require('node:fs').writeFileSync(process.argv[2], 'relaunched')\n")
  return dir
}

const readLog = (path: string): string => existsSync(path) ? readFileSync(path, 'utf8') : ''

describe('desktop relaunch external helper', () => {
  it('operator relaunching a desktop app: host flushes via SIGTERM first, then stubborn main stops and app relaunches', async () => {
    if (process.platform === 'win32') return
    // Given a graceful host fixture and a main fixture that ignores SIGTERM
    const dir = makeFixtureDir()
    const host = spawnFixture(join(dir, 'host.cjs'), dir)
    const main = spawnFixture(join(dir, 'main.cjs'), dir)
    await vi.waitFor(() => {
      expect(existsSync(join(dir, 'host-ready.txt')) && existsSync(join(dir, 'main-ready.txt'))).toBe(true)
    }, { timeout: 10_000, interval: 50 })
    const logPath = join(dir, 'restart.log')
    const launchMarker = join(dir, 'relaunched.txt')
    const job: DesktopRelaunchJob = {
      mainPid: main.child.pid!,
      hostPid: host.child.pid!,
      launch: { execPath: process.execPath, argv: [join(dir, 'launch.cjs'), launchMarker], cwd: dir, env: { ELECTRON_RUN_AS_NODE: '1' } },
      logPath,
      requestedAt: Date.now(),
    }

    // When the detached desktop relaunch helper is started
    const started = startDesktopRelaunchHelper(job)

    // Then host flushes and exits 0 before main is force-stopped, and the launch command runs
    expect(started).toBe(true)
    await vi.waitFor(() => {
      expect(readLog(logPath)).toContain('desktop relaunch started on attempt 1')
      expect(existsSync(launchMarker)).toBe(true)
    }, { timeout: 25_000, interval: 100 })
    expect(readFileSync(launchMarker, 'utf8')).toBe('relaunched')
    expect(readFileSync(join(dir, 'host-flushed.txt'), 'utf8')).toBe('flushed')
    expect(host.child.exitCode).toBe(0)
    expect(main.child.signalCode).toBe('SIGKILL')
    expect(readLog(logPath)).toContain('host stop finished; stopping desktop main pid')
  })

  it('operator passing unsafe target pids: helper refuses and leaves host and launch target untouched', async () => {
    if (process.platform === 'win32') return
    // Given a live host fixture and a job naming PID 1 as the main process
    const dir = makeFixtureDir()
    const host = spawnFixture(join(dir, 'host.cjs'), dir)
    await vi.waitFor(() => {
      expect(existsSync(join(dir, 'host-ready.txt'))).toBe(true)
    }, { timeout: 10_000, interval: 50 })
    const logPath = join(dir, 'restart-unsafe.log')
    const launchMarker = join(dir, 'should-not-exist.txt')

    // When the helper runs with mainPid 1
    const started = startDesktopRelaunchHelper({
      mainPid: 1,
      hostPid: host.child.pid!,
      launch: { execPath: process.execPath, argv: [join(dir, 'launch.cjs'), launchMarker], cwd: dir, env: {} },
      logPath,
      requestedAt: Date.now(),
    })

    // Then it exits with a refusal log and neither signals host nor launches anything
    expect(started).toBe(true)
    await vi.waitFor(() => {
      expect(readLog(logPath)).toContain('desktop relaunch refused unsafe pids')
    }, { timeout: 10_000, interval: 50 })
    expect(host.child.exitCode).toBeNull()
    expect(existsSync(launchMarker)).toBe(false)
  })

  it('operator POSTing the restart route on desktop: real gateway dispatches one relaunch that stops fixtures and reopens app', async () => {
    if (process.platform === 'win32') return
    // Given a real HTTP restart route backed by real planRestart/performRestart and an executable APPIMAGE stand-in
    const dir = makeFixtureDir()
    const host = spawnFixture(join(dir, 'host.cjs'), dir)
    const main = spawnFixture(join(dir, 'main.cjs'), dir)
    await vi.waitFor(() => {
      expect(existsSync(join(dir, 'host-ready.txt')) && existsSync(join(dir, 'main-ready.txt'))).toBe(true)
    }, { timeout: 10_000, interval: 50 })
    const appImage = join(dir, 'stand-in-app.cjs')
    const launchMarker = join(dir, 'http-relaunch.txt')
    writeFileSync(appImage, [
      '#!/usr/bin/env node',
      "require('node:fs').writeFileSync(" + JSON.stringify(launchMarker) + ", 'relaunched-over-http')",
      ''
    ].join('\n'))
    chmodSync(appImage, 0o755)
    const launchLogPath = join(dir, 'dsh-home', 'logs', 'plugin-manager-restart.log')
    const facts = {
      desktop: true,
      platform: 'linux' as const,
      execPath: process.execPath,
      argv: [process.execPath],
      cwd: dir,
      interactive: false,
      env: { APPIMAGE: appImage, PATH: process.env.PATH ?? '' },
      pid: host.child.pid!,
      ppid: main.child.pid!,
      fileExists: existsSync,
    }
    const prevHome = process.env.DSH_HOME
    process.env.DSH_HOME = join(dir, 'dsh-home')
    const route = makeGatewayRoutes({
      facts: {
        profileName: 'desktop',
        profileDir: dir,
        patchPath: join(dir, 'cordis.patch.yml'),
        packageJsonPath: join(dir, 'package.json'),
      },
      gateway: {} as never,
      cliAvailable: () => true,
      restartFacts: () => facts,
    }).find(item => item.path === '/api/plugin-manager/restart')!.handler
    const server = createServer((req, res) => { void route(req, res) })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
    const base = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`
    try {
      // When GET reads the plan and POST requests the restart
      const planRes = await fetch(`${base}/api/plugin-manager/restart`)
      const planBody = await planRes.json()
      expect(planRes.status).toBe(200)
      expect(planBody).toEqual({ restart: { mode: 'desktop' } })
      expect(host.child.exitCode).toBeNull()
      expect(main.child.exitCode).toBeNull()

      const postRes = await fetch(`${base}/api/plugin-manager/restart`, { method: 'POST' })
      const postBody = await postRes.json()
      // Then the 202 reaches the client before fixtures stop, and one full relaunch sequence completes
      expect(postRes.status).toBe(202)
      expect(postBody).toEqual({ restart: { mode: 'desktop' } })
      expect(existsSync(launchMarker)).toBe(false)

      await vi.waitFor(() => {
        expect(existsSync(launchMarker)).toBe(true)
      }, { timeout: 25_000, interval: 100 })
      expect(readFileSync(launchMarker, 'utf8')).toBe('relaunched-over-http')
      expect(readFileSync(join(dir, 'host-flushed.txt'), 'utf8')).toBe('flushed')
      expect(host.child.exitCode).toBe(0)
      expect(main.child.signalCode).toBe('SIGKILL')
      expect(readFileSync(launchLogPath, 'utf8')).toContain('desktop relaunch started on attempt 1')
    } finally {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()))
      if (prevHome === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = prevHome
    }
  })
})
