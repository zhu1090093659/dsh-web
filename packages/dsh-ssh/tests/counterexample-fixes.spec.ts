/**
 * Regression tests for counterexamples found while proving the SSH invariants.
 */
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { RemoteProjectsStreamConnection } from '../src/client/api.ts'
import { RemoteProjectsController, type RemoteProjectsApi } from '../src/client/remote-projects/controller.ts'
import { parseJumpSpec } from '../src/engine/connection-pool.ts'
import type {
  RemoteDeviceSnapshot,
  RemoteProjectSummary,
  RemoteProjectsClientFrame,
  RemoteProjectsServerFrame,
  RemoteSessionSummary,
} from '../src/protocol.ts'
import { satisfiesDshVersionRange } from '../src/remote-projects/remote-scripts.ts'
import { HostStore } from '../src/store.ts'
import { createTestSecretVault } from './helpers/secret-vault.ts'

const disposers: Array<() => void> = []
const tempDirs: string[] = []

afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose()
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

class FakeStream implements RemoteProjectsStreamConnection {
  onOpen: (() => void) | undefined
  onFrame: ((frame: RemoteProjectsServerFrame) => void) | undefined
  onClose: ((reason?: string) => void) | undefined
  sent: RemoteProjectsClientFrame[] = []
  open = true
  closed = false

  emitOpen(): void { this.open = true; this.onOpen?.() }
  emitFrame(frame: RemoteProjectsServerFrame): void { this.onFrame?.(frame) }
  send(frame: RemoteProjectsClientFrame): boolean {
    if (!this.open || this.closed) return false
    this.sent.push(frame)
    return true
  }
  isOpen(): boolean { return this.open && !this.closed }
  close(): void { this.closed = true; this.open = false }
}

function sessionSummary(id: string, running: boolean): RemoteSessionSummary {
  return {
    id,
    workspaceId: 'ws-1',
    cwd: '/srv/demo-app',
    title: 'Session ' + id,
    createdAt: 1797000000000,
    updatedAt: 1797100000000,
    pinned: false,
    archived: false,
    blank: false,
    running,
    turns: 1,
    steps: 1,
  }
}

function makeDeviceSnapshot(alias: string, sessions: RemoteSessionSummary[]): RemoteDeviceSnapshot {
  const project: RemoteProjectSummary = {
    id: 'ws-1',
    alias,
    path: '/srv/demo-app',
    title: 'demo-app',
    manual: false,
    sessions,
  }
  return {
    alias,
    host: alias + '.lan',
    user: 'zcl',
    port: 22,
    enabled: true,
    status: 'online',
    dshAvailable: true,
    stale: false,
    projects: [project],
    ungroupedSessions: [],
  }
}

function makeControllerApi(devices: RemoteDeviceSnapshot[]): RemoteProjectsApi & { stream: FakeStream } {
  const stream = new FakeStream()
  return {
    stream,
    async listRemoteProjects() {
      return { devices, config: { version: 1, devices: devices.map(d => ({ alias: d.alias, enabled: true, pinnedProjects: [] })) } }
    },
    async syncRemoteProjects() { return { devices } },
    async patchRemoteDeviceConfig(patch) {
      const device = { alias: patch.alias, enabled: patch.enabled ?? true, pinnedProjects: [] }
      return { device, devices, config: { version: 1, devices: [device] } }
    },
    async addRemotePinnedProject(alias) {
      const device = { alias, enabled: true, pinnedProjects: [] }
      return { device, devices, config: { version: 1, devices: [device] } }
    },
    async removeRemotePinnedProject(alias) {
      const device = { alias, enabled: true, pinnedProjects: [] }
      return { device, devices, config: { version: 1, devices: [device] } }
    },
    async readRemoteSession(params) {
      return {
        alias: params.alias,
        sessionId: params.sessionId,
        cwd: '/srv/demo-app',
        title: 'Session',
        fileVersion: '100:200',
        unchanged: false,
        items: [],
        earliestSeq: null,
        latestSeq: null,
        hasMoreBefore: false,
        totalItems: 0,
        running: false,
        transport: { mode: 'remote-projected', compressed: false, wireBytes: 1, durationMs: 1 },
      }
    },
    openRemoteProjectsStream() { return stream },
  }
}

function createController(api: RemoteProjectsApi): RemoteProjectsController {
  const ctrl = new RemoteProjectsController(api, { selectPanel: () => undefined, openSshPanel: () => undefined })
  disposers.push(() => ctrl.dispose())
  return ctrl
}

function summaryRunning(ctrl: RemoteProjectsController, alias: string, sessionId: string): boolean | undefined {
  const dev = ctrl.getSnapshot().devices.find(d => d.alias === alias)
  return dev?.projects.flatMap(p => p.sessions).find(s => s.id === sessionId)?.running
}

describe('SSH invariant counterexample regressions', () => {
  it('operator comparing versions against ranges gets node-semver includePrerelease semantics for caret, tilde, wildcard, hyphen and comparator forms', () => {
    // Given versions and ranges that used to diverge from semver
    const cases: Array<[string, string, boolean]> = [
      ['0.4.0-rc.1', '^0.3.0-rc.4', false],
      ['0.3.5', '^0.3.0-rc.4', true],
      ['0.3.0', '^0.3.0-rc.4', true],
      ['0.3.0-rc.3', '^0.3.0-rc.4', false],
      ['0.4.0-rc.1', '^0.4.0-rc.0', true],
      ['0.3.5', '0.3.x', true],
      ['0.4.0', '0.3.x', false],
      ['1.2.3', '1.2.x', true],
      ['1.3.0', '1.2.x', false],
      ['1.0.0-alpha.1', '1.x', true],
      ['2.0.0-rc.1', '1.x', false],
      ['1.0.0-alpha.1', '~1', true],
      ['1.0.0-alpha.1', '^1', true],
      ['1.2.3-alpha.1', '1.2.3 - 2.0.0', true],
      ['2.0.0', '1.2.3 - 2.0.0', true],
      ['2.0.0-rc.1', '1.2.3 - 2.0.0', true],
      ['2.0.1-alpha', '1.2.3 - 2.0.0', false],
      ['1.2.5', '1.2 - 1.3', true],
      ['1.3.9', '1.2 - 1.3', true],
      ['1.4.0', '1.2 - 1.3', false],
      ['1.2.0', '>=1.2', true],
      ['1.1.9', '>=1.2', false],
      ['1.3.0', '>1.2', true],
      ['1.2.9', '>1.2', false],
      ['1.2.9', '<=1.2', true],
      ['1.3.0-rc.1', '<=1.2', false],
      ['1.1.9', '<1.2', true],
      ['1.2.0-rc.1', '<1.2', false],
      ['0.0.1', '*', true],
      ['1.0.0-alpha', '*', true],
      ['1.0.0', '>*', false],
      ['0.3.0', '>=0.3.0-rc.4 <0.4.0', true],
      ['0.4.0-rc.1', '>=0.3.0-rc.4 || ^0.4.0-rc.0', true],
      ['1.2.3', '>=1.2.0 <2.0.0 || >=3.0.0', true],
      ['2.0.0', '<=2.0.0', true],
      ['2.0.1-alpha', '<=2.0.0', false],
      ['0.3.0', '^0.3.0', true],
      ['0.3.0-alpha', '^0.3.0', false],
    ]
    // When each version is evaluated
    for (const [version, range, expected] of cases) {
      // Then the verdict matches semver includePrerelease semantics
      expect(satisfiesDshVersionRange(version, range)).toBe(expected)
    }
  })

  it('operator naming a jump hop with whitespace in its user gets the spec refused', () => {
    // Given jump specs with whitespace inside the user segment
    const specs = ['u @h', 'u\t@h', 'h :22']

    // When each spec is parsed
    const verdicts = specs.map(spec => parseJumpSpec(spec))

    // Then the whitespace-bearing specs are refused while valid specs keep parsing
    expect(verdicts).toEqual([undefined, undefined, undefined])
    expect(parseJumpSpec('u@h:22')).toEqual({ host: 'h', port: 22, user: 'u' })
  })

  it('operator reading a store whose host entry has a mistyped proxyCommand or timestamp gets it quarantined as corrupt', () => {
    // Given stored entries whose optional fields violate the stored host shape
    const badEntries: unknown[] = [
      { alias: 'a', host: 'h', user: 'u', auth: { kind: 'agent' }, proxyCommand: 123 },
      { alias: 'a', host: 'h', user: 'u', auth: { kind: 'agent' }, proxyCommand: { cmd: 'x' } },
      { alias: 'a', host: 'h', user: 'u', auth: { kind: 'agent' }, createdAt: 'bad' },
      { alias: 'a', host: 'h', user: 'u', auth: { kind: 'agent' }, updatedAt: 'bad' },
      { alias: 'a', host: 'h', user: 'u', auth: { kind: 'agent' }, proxyJump: [''] },
      { alias: 'a', host: '', user: 'u', auth: { kind: 'agent' } },
      { alias: 'a', host: 'h', user: '', auth: { kind: 'agent' } },
    ]
    for (const entry of badEntries) {
      const dir = makeTempDir('dsh-ssh-counter-shape-')
      const storeFile = join(dir, 'hosts.json')
      writeFileSync(storeFile, JSON.stringify({ version: 2, hosts: [entry] }))
      const store = new HostStore(storeFile, join(dir, 'missing-config'), createTestSecretVault())
      // When listing hosts and secret-free summaries
      expect(store.list()).toEqual([])
      expect(store.listSummaries()).toEqual([])
      // Then the file is quarantined instead of being handed out
      expect(readdirSync(dir).filter(name => name.startsWith('hosts.json.corrupt-'))).toHaveLength(1)
    }
    // And a well-formed stored host still loads with all optional fields
    const dir = makeTempDir('dsh-ssh-counter-shape-ok-')
    const storeFile = join(dir, 'hosts.json')
    writeFileSync(storeFile, JSON.stringify({
      version: 2,
      hosts: [{
        alias: 'a', host: 'h', user: 'u', auth: { kind: 'agent' },
        proxyCommand: 'ssh -W %h:%p jump', createdAt: 1, updatedAt: 2, proxyJump: [], tags: ['t'],
      }],
    }))
    const okStore = new HostStore(storeFile, join(dir, 'missing-config'), createTestSecretVault())
    expect(okStore.listSummaries()).toHaveLength(1)
  })

  it('operator receiving turn_started with a new session id on a draft mirrors running into the sidebar row immediately', async () => {
    // Given a device whose sidebar already lists the session row that the draft turn will adopt
    const initial = makeDeviceSnapshot('macbook', [sessionSummary('sess-new-1', false)])
    const api = makeControllerApi([initial])
    const ctrl = createController(api)
    await ctrl.loadDevices({ syncStale: false })
    ctrl.startNewRemoteSession({ alias: 'macbook', projectPath: '/srv/demo-app', projectTitle: 'demo-app' })
    api.stream.emitOpen()
    // When the draft sends a prompt and the bridge accepts it with a session id in turn_started
    ctrl.sendPrompt('first prompt')
    const requestId = ctrl.getSnapshot().activeSession?.streamingTurn?.requestId
    expect(requestId).toBe('req-1')
    api.stream.emitFrame({ type: 'turn_started', requestId: requestId!, runId: 'run-1', alias: 'macbook', cwd: '/srv/demo-app', sessionId: 'sess-new-1' })
    // Then the sidebar row mirrors running immediately without waiting for a turn_event or sync
    expect(ctrl.getSnapshot().activeSession?.sessionId).toBe('sess-new-1')
    expect(summaryRunning(ctrl, 'macbook', 'sess-new-1')).toBe(true)
  })
})
