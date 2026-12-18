import { spawn } from 'node:child_process'
import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { hostname as osHostname, tmpdir } from 'node:os'
import { join, relative as relativePath } from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { SshEngine, StreamExecOptions, StreamExecResult } from '../src/engine.ts'
import { SSH_API, type RemoteSessionMeta, type SshHostSummary } from '../src/protocol.ts'
import { SshApi } from '../src/client/api.ts'
import { RemoteProjectsConfigStore } from '../src/remote-projects/config-store.ts'
import { RemoteProjectsManager } from '../src/remote-projects/manager.ts'
import {
  buildSessionMetaStdin,
  decodeFramedEnvelope,
  REMOTE_NODE_COMMAND,
  type RemoteSessionMetaOutput,
} from '../src/remote-projects/remote-scripts.ts'
import { makeRemoteProjectsRoutes } from '../src/remote-projects/routes.ts'
import {
  normalizeSessionMetaPaths,
  parseGitHead,
  readLocalDeviceIdentity,
  resolveLocalBranches,
  resolveLocalDeviceLabel,
} from '../src/remote-projects/session-meta.ts'

function hostSummary(alias: string, host: string): SshHostSummary {
  return {
    alias,
    host,
    port: 22,
    user: 'zcl',
    auth: 'key',
    keyReady: true,
    proxyJump: [],
    forwardAgent: false,
    tags: [],
    createdAt: 1700000000000,
    updatedAt: 1700000000000,
  }
}

function runNodeScript(stdin: string): Promise<{ stdout: Buffer; stderr: string; exitCode: number | null }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['-'], { stdio: ['pipe', 'pipe', 'pipe'] })
    const out: Buffer[] = []
    const err: Buffer[] = []
    child.stdout.on('data', (chunk: Buffer) => out.push(chunk))
    child.stderr.on('data', (chunk: Buffer) => err.push(chunk))
    child.on('error', reject)
    child.on('close', (code) => {
      resolve({ stdout: Buffer.concat(out), stderr: Buffer.concat(err).toString('utf8'), exitCode: code })
    })
    child.stdin.end(stdin)
  })
}

class FakeSshEngine {
  readonly hosts: SshHostSummary[]
  readonly execCalls: Array<{ alias: string; command: string; options?: StreamExecOptions }> = []

  constructor(hosts: SshHostSummary[]) {
    this.hosts = hosts
  }

  list(): SshHostSummary[] {
    return this.hosts
  }

  find(alias: string): SshHostSummary | undefined {
    return this.hosts.find(h => h.alias === alias)
  }

  async execStream(alias: string, command: string, options?: StreamExecOptions): Promise<StreamExecResult> {
    this.execCalls.push({ alias, command, options })
    const { stdout, stderr, exitCode } = await runNodeScript(String(options?.stdin ?? ''))
    return {
      success: exitCode === 0,
      exitCode,
      timedOut: false,
      cancelled: false,
      stdout,
      stderr,
      durationMs: 1,
      truncated: false,
    }
  }
}

function httpJson(
  port: number,
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
  rawBody?: string,
): Promise<{ status: number; body: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const payload = rawBody !== undefined ? rawBody : body !== undefined ? JSON.stringify(body) : undefined
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port,
        method,
        path,
        headers: {
          ...(payload !== undefined ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {}),
          ...headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (chunk: Buffer) => chunks.push(chunk))
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8')
          resolve({ status: res.statusCode ?? 0, body: text ? JSON.parse(text) as Record<string, unknown> : {} })
        })
      },
    )
    req.on('error', reject)
    if (payload !== undefined) req.write(payload)
    req.end()
  })
}

describe('sidebar session metadata plumbing', () => {
  const rootDir = mkdtempSync(join(tmpdir(), 'dsh-session-meta-'))
  const repoMain = join(rootDir, 'repo-main')
  const nestedDir = join(repoMain, 'packages', 'nested')
  const worktreeDir = join(rootDir, 'worktree')
  const detachedDir = join(rootDir, 'detached')
  const detached64Dir = join(rootDir, 'detached-64')
  const nonGitDir = join(rootDir, 'plain')
  const engine = new FakeSshEngine([hostSummary('devbox', '192.0.2.7')])
  const manager = new RemoteProjectsManager(engine as unknown as SshEngine, {
    store: new RemoteProjectsConfigStore(join(rootDir, 'projects.json'), join(rootDir, 'cache.json')),
  })
  let allowRequests = true
  let server: Server
  let port = 0

  beforeAll(async () => {
    mkdirSync(nestedDir, { recursive: true })
    mkdirSync(join(repoMain, 'src'), { recursive: true })
    mkdirSync(join(repoMain, '.git'), { recursive: true })
    writeFileSync(join(repoMain, '.git', 'HEAD'), 'ref: refs/heads/main\n', 'utf8')

    mkdirSync(join(repoMain, '.git', 'worktrees', 'wt01'), { recursive: true })
    writeFileSync(join(repoMain, '.git', 'worktrees', 'wt01', 'HEAD'), 'ref: refs/heads/feature/wt\n', 'utf8')
    mkdirSync(worktreeDir, { recursive: true })
    const wtGitDir = join(repoMain, '.git', 'worktrees', 'wt01')
    writeFileSync(join(worktreeDir, '.git'), `gitdir: ${relativePath(worktreeDir, wtGitDir)}\n`, 'utf8')

    mkdirSync(join(detachedDir, '.git'), { recursive: true })
    writeFileSync(join(detachedDir, '.git', 'HEAD'), `${'1234567'}${'0'.repeat(33)}\n`, 'utf8')
    mkdirSync(join(detached64Dir, '.git'), { recursive: true })
    writeFileSync(join(detached64Dir, '.git', 'HEAD'), `${'abcdef1'}${'0'.repeat(57)}\n`, 'utf8')
    mkdirSync(nonGitDir, { recursive: true })

    const built = makeRemoteProjectsRoutes({
      manager,
      allowed: (req: IncomingMessage) => allowRequests && req.headers.origin !== 'https://evil.example',
    })
    const byPath = new Map(built.routes.map(r => [r.path, r.handler]))
    server = createServer((req: IncomingMessage, res: ServerResponse) => {
      const path = new URL(req.url ?? '/', 'http://localhost').pathname
      const handler = byPath.get(path)
      if (handler === undefined) {
        res.writeHead(404)
        res.end()
        return
      }
      void Promise.resolve(handler(req, res))
    })
    await new Promise<void>(resolve => {
      server.listen(0, '127.0.0.1', () => {
        port = (server.address() as AddressInfo).port
        resolve()
      })
    })
  })

  beforeEach(() => {
    allowRequests = true
  })

  afterAll(async () => {
    manager.dispose()
    await new Promise<void>(resolve => server.close(() => resolve()))
    rmSync(rootDir, { recursive: true, force: true })
  })

  it('operator resolving local git branches reads refs, nested subdirs, worktree gitdirs, and detached commits', async () => {
    // Given repositories with ref HEAD, nested subdirs, a .git file worktree pointer, and detached commits
    // When resolving every requested path through the filesystem-only local resolver
    const branches = await resolveLocalBranches([
      repoMain,
      nestedDir,
      worktreeDir,
      join(worktreeDir, 'src'),
      detachedDir,
      detached64Dir,
      nonGitDir,
      'relative/project',
    ])

    // Then each path maps to its branch, short commit hash, or null
    expect(branches).toEqual({
      [repoMain]: 'main',
      [nestedDir]: 'main',
      [worktreeDir]: 'feature/wt',
      [join(worktreeDir, 'src')]: 'feature/wt',
      [detachedDir]: '1234567',
      [detached64Dir]: 'abcdef1',
      [nonGitDir]: null,
      'relative/project': null,
    })
    expect(parseGitHead('ref: refs/heads/feature/x\n')).toBe('feature/x')
    expect(parseGitHead('ref: refs/remotes/origin/main')).toBe('main')
    expect(parseGitHead('ref: refs/tags/v1.2.3')).toBe('v1.2.3')
    expect(parseGitHead('not a git head')).toBeNull()
  })

  it('operator resolving local device label matches a configured alias by address, hostname, or loopback', () => {
    // Given injected host identities and configured SSH hosts
    const hosts = [
      hostSummary('other', '10.0.0.9'),
      hostSummary('local1', '192.168.31.50'),
      hostSummary('zcl-box', 'ZCL.'),
      hostSummary('loopback', '[::1]'),
    ]
    const identity = { hostname: 'zcl', addresses: ['192.168.31.50'] }

    // When matching the device label from injected identifiers
    const fromAddress = resolveLocalDeviceLabel(hosts, identity)
    const fromLoopback = resolveLocalDeviceLabel([hostSummary('loopback', '[::1]')], { hostname: 'zcl', addresses: [] })
    const fromHostname = resolveLocalDeviceLabel([hostSummary('zcl-box', 'ZCL.')], { hostname: 'zcl', addresses: [] })
    const fallback = resolveLocalDeviceLabel([hostSummary('other', '10.0.0.9')], identity)

    // Then the first matching alias wins and an unmatched host falls back to the hostname
    expect(fromAddress).toBe('local1')
    expect(fromLoopback).toBe('loopback')
    expect(fromHostname).toBe('zcl-box')
    expect(fallback).toBe('zcl')

    const interfaces = {
      lo: [{ address: '127.0.0.1', netmask: '255.0.0.0', family: 'IPv4', mac: '00:00:00:00:00:00', internal: true, cidr: '127.0.0.1/8' }],
      lan: [{ address: '192.168.31.50', netmask: '255.255.255.0', family: 'IPv4', mac: 'aa:bb:cc:dd:ee:ff', internal: false, cidr: '192.168.31.50/24' }],
    } as unknown as Parameters<typeof readLocalDeviceIdentity>[1]
    const scanned = readLocalDeviceIdentity('ZCL.local', interfaces)
    expect(scanned).toEqual({ hostname: 'ZCL.local', addresses: ['192.168.31.50'] })
    expect(resolveLocalDeviceLabel(hosts, scanned)).toBe('local1')
    expect(resolveLocalDeviceLabel([hostSummary('local1', '192.168.31.50')], scanned)).toBe('local1')
  })

  it('operator requesting local session metadata dedupes paths and rejects more than 100 unique paths', async () => {
    // Given a manager with no local-match hosts and a path list larger than the cap
    const localEngine = new FakeSshEngine([])
    const localManager = new RemoteProjectsManager(localEngine as unknown as SshEngine, {
      store: new RemoteProjectsConfigStore(join(rootDir, 'local-projects.json'), join(rootDir, 'local-cache.json')),
    })
    try {
      // When resolving a deduplicated list with non-string entries and an over-cap list
      const meta = await localManager.sessionMeta({ paths: [repoMain, repoMain, 42, 'relative/project'] })
      const tooMany = Array.from({ length: 101 }, (_, i) => `/p/${i}`)

      // Then unique string keys resolve locally without running any engine command
      expect(meta).toEqual({
        device: osHostname(),
        branches: { [repoMain]: 'main', 'relative/project': null },
      })
      expect(localEngine.execCalls).toHaveLength(0)
      expect(normalizeSessionMetaPaths([repoMain, repoMain, 42, null, 'relative/project'])).toEqual([repoMain, 'relative/project'])
      expect(() => normalizeSessionMetaPaths(tooMany)).toThrow(/too many paths/)
      await expect(localManager.sessionMeta({ paths: tooMany })).rejects.toThrow(/too many paths/)
      await expect(localManager.sessionMeta({ alias: 'missing', paths: [] })).rejects.toThrow("unknown ssh host 'missing'")
    } finally {
      localManager.dispose()
    }
  })

  it('operator requesting remote session metadata runs the node script over stdin and maps branches', async () => {
    // Given a direct node execution of the session-meta script and a fake engine running the same script
    const direct = await runNodeScript(buildSessionMetaStdin({
      alias: 'devbox',
      paths: [repoMain, worktreeDir, nonGitDir, 'relative/path'],
    }))
    const decoded = decodeFramedEnvelope<RemoteSessionMetaOutput>(direct.stdout)

    // When the manager resolves remote metadata for the devbox alias
    engine.execCalls.length = 0
    const meta = await manager.sessionMeta({
      alias: 'devbox',
      paths: [repoMain, repoMain, 42, join(repoMain, 'src'), worktreeDir, nonGitDir, 'relative/path'],
    })

    // Then the script emits the framed branches map and the manager returns one key per unique requested path
    expect(direct.exitCode).toBe(0)
    expect(decoded.payload).toEqual({
      ok: true,
      device: 'devbox',
      branches: {
        [repoMain]: 'main',
        [worktreeDir]: 'feature/wt',
        [nonGitDir]: null,
        'relative/path': null,
      },
    })
    expect(engine.execCalls).toHaveLength(1)
    expect(engine.execCalls[0]?.alias).toBe('devbox')
    expect(engine.execCalls[0]?.command).toBe(REMOTE_NODE_COMMAND)
    expect(engine.execCalls[0]?.options?.maxStdoutBytes).toBe(1024 * 1024)
    expect(String(engine.execCalls[0]?.options?.stdin)).toContain('"alias":"devbox"')
    expect(meta).toEqual({
      device: 'devbox',
      branches: {
        [repoMain]: 'main',
        [join(repoMain, 'src')]: 'main',
        [worktreeDir]: 'feature/wt',
        [nonGitDir]: null,
        'relative/path': null,
      },
    })
  })

  it('operator calling POST projects/session-meta observes 403, 405, 400, and 200 responses', async () => {
    // Given the loopback route server and a mix of authorized and malformed requests
    allowRequests = false
    const forbidden = await httpJson(port, 'POST', SSH_API.projectsSessionMeta, { paths: [] })
    allowRequests = true
    const evilOrigin = await httpJson(port, 'POST', SSH_API.projectsSessionMeta, { paths: [] }, { origin: 'https://evil.example' })
    const wrongMethod = await httpJson(port, 'GET', SSH_API.projectsSessionMeta)
    const invalidJson = await httpJson(port, 'POST', SSH_API.projectsSessionMeta, undefined, {}, '{not json')
    const badPaths = await httpJson(port, 'POST', SSH_API.projectsSessionMeta, { paths: 'nope' })
    const tooMany = await httpJson(port, 'POST', SSH_API.projectsSessionMeta, {
      paths: Array.from({ length: 101 }, (_, i) => `/p/${i}`),
    })
    const unknownAlias = await httpJson(port, 'POST', SSH_API.projectsSessionMeta, { alias: 'missing', paths: [] })

    // When requesting local and remote metadata over the route
    const local = await httpJson(port, 'POST', SSH_API.projectsSessionMeta, { paths: [repoMain, 'relative/project', 9] })
    const remote = await httpJson(port, 'POST', SSH_API.projectsSessionMeta, {
      alias: 'devbox',
      paths: [repoMain, worktreeDir, nonGitDir],
    })

    // Then access and validation failures map to 403/405/400 while valid requests return 200 metadata
    expect(forbidden.status).toBe(403)
    expect(evilOrigin.status).toBe(403)
    expect(wrongMethod.status).toBe(405)
    expect(invalidJson.status).toBe(400)
    expect(badPaths.status).toBe(400)
    expect(tooMany.status).toBe(400)
    expect(unknownAlias.status).toBe(400)
    expect(local.status).toBe(200)
    expect(local.body).toEqual({
      device: osHostname(),
      branches: { [repoMain]: 'main', 'relative/project': null },
    })
    expect(remote.status).toBe(200)
    expect(remote.body).toEqual({
      device: 'devbox',
      branches: { [repoMain]: 'main', [worktreeDir]: 'feature/wt', [nonGitDir]: null },
    })
  })

  it('operator sessionMeta client posts the alias and paths as JSON to the session-meta route', async () => {
    // Given a fetch stub capturing request URL, init, and returning metadata
    const originalFetch = globalThis.fetch
    const calls: Array<{ url: string; init?: RequestInit }> = []
    const payload: RemoteSessionMeta = { device: 'devbox', branches: { '/srv/app': 'main', '/tmp/x': null } }
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init })
      return { ok: true, status: 200, json: async () => payload }
    }) as unknown as typeof fetch
    try {
      const api = new SshApi()

      // When calling sessionMeta with and without a remote alias
      const withAlias = await api.sessionMeta(['/srv/app', '/tmp/x'], 'devbox')
      const withoutAlias = await api.sessionMeta(['/srv/app'])

      // Then the client posts JSON to the session-meta route and returns the parsed body
      expect(withAlias).toEqual(payload)
      expect(withoutAlias).toEqual(payload)
      expect(calls[0]?.url).toBe(SSH_API.projectsSessionMeta)
      expect(calls[0]?.init?.method).toBe('POST')
      expect(calls[0]?.init?.headers).toEqual({ 'content-type': 'application/json' })
      expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({ alias: 'devbox', paths: ['/srv/app', '/tmp/x'] })
      expect(JSON.parse(String(calls[1]?.init?.body))).toEqual({ paths: ['/srv/app'] })
    } finally {
      globalThis.fetch = originalFetch
    }
  })
})
