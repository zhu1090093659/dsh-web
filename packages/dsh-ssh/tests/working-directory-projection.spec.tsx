// @vitest-environment jsdom
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createElement, act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it } from 'vitest'
import type { SshApi } from '../src/client/api.ts'
import { RemoteProjectsController } from '../src/client/remote-projects/controller.ts'
import { SessionPanel } from '../src/client/remote-projects/RemoteSessionView.tsx'
import { buildSessionReadStdin, decodeFramedEnvelope, type RemoteSessionReadOutput } from '../src/remote-projects/remote-scripts.ts'
import { createSessionJsonlProjector, parseSessionJsonl, sliceSessionPage } from '../src/remote-projects/session-parser.ts'
import {
  localSessionWorkingDirectory,
  localWorkingDirectoryOf,
  resolveSessionWorkingPaths,
  resolveWorkingDirectory,
} from '../src/remote-projects/working-directory.ts'
import type { RemoteSessionPage } from '../src/protocol.ts'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const temps: string[] = []
const cleanups: Array<() => void> = []

afterEach(() => {
  for (const fn of cleanups.splice(0).reverse()) {
    try { fn() } catch { /* cleanup after already-disposed React roots */ }
  }
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true })
  document.body.replaceChildren()
})

function logLines(events: readonly Record<string, unknown>[]): string {
  return events.map(line => JSON.stringify(line)).join('\n') + '\n'
}

const transport = { mode: 'remote-projected' as const, compressed: false, wireBytes: 32, durationMs: 1 }

describe('SSH workingDirectory and workingDirectoryHost projection integration', () => {
  it('user directory resolution prefers workingDirectory, falls back to existing cwd, and separates remote host execution path', () => {
    // Given session directory inputs with projection, header cwd, project path, and execution host variants
    const projected = resolveSessionWorkingPaths({ workingDirectory: '/srv/moved', cwd: '/srv/header', projectPath: '/srv/project' })
    const fallback = resolveSessionWorkingPaths({ workingDirectory: null, cwd: '/srv/header', projectPath: '/srv/project' })
    const fallbackProject = resolveSessionWorkingPaths({ workingDirectory: '', cwd: '', projectPath: '/srv/project' })
    const onExecHost = resolveSessionWorkingPaths({
      workingDirectory: '/srv/local',
      workingDirectoryHost: { id: 'exec-9', cwd: '/exec/app' },
      cwd: '/srv/header',
      projectPath: '/srv/project',
    })

    // When the four resolved shapes are compared against the directory rules
    const localPaths = [projected.localDirectory, fallback.localDirectory, fallbackProject.localDirectory]

    // Then localDirectory prefers projection then cwd then projectPath, and host.cwd is only executionDirectory
    expect(localPaths).toEqual(['/srv/moved', '/srv/header', '/srv/project'])
    expect(projected).toEqual({ localDirectory: '/srv/moved', executionDirectory: '/srv/moved', host: null })
    expect(fallback.localDirectory).toBe('/srv/header')
    expect(fallbackProject.localDirectory).toBe('/srv/project')
    expect(onExecHost).toEqual({
      localDirectory: '/srv/local',
      executionDirectory: '/exec/app',
      host: { id: 'exec-9', cwd: '/exec/app' },
    })
    expect(localWorkingDirectoryOf({ workingDirectory: '/srv/local', cwd: '/srv/header', projectPath: '/srv/project' })).toBe('/srv/local')
    expect(resolveWorkingDirectory(undefined, '/srv/header')).toBe('/srv/header')
  })

  it('operator session list summary lookup prefers full and summary workingDirectory projections before row cwd', () => {
    // Given a summary row with header cwd and summary projection, plus a full projection store entry
    const row = { cwd: '/repo/initial', projectionValues: { workingDirectory: '/repo/summary' } }

    // When local session working directory is read for branch lookup
    const fromSummary = localSessionWorkingDirectory(row, undefined)
    const fromFull = localSessionWorkingDirectory(row, { workingDirectory: '/repo/full' })
    const legacy = localSessionWorkingDirectory({ cwd: '/repo/legacy' }, undefined)

    // Then full wins over summary wins over header cwd, and legacy rows fall back cleanly
    expect(fromSummary).toBe('/repo/summary')
    expect(fromFull).toBe('/repo/full')
    expect(legacy).toBe('/repo/legacy')
  })

  it('user session parser and page slicer follow official projection semantics for header, workspace-root changes, and host selection', () => {
    // Given a log with header cwd, deprecated working-directory/change, and two workspace-root/change events (with and without host)
    const text = logLines([
      { type: 'session', version: 4, id: 'sess-wd', createdAt: 1000, cwd: '/srv/orig' },
      { type: 'working-directory/change', seq: 1, time: 1010, data: { cwd: '/srv/deprecated' } },
      { type: 'workspace-root/change', seq: 2, time: 1020, data: { cwd: '/srv/moved', host: { id: 'exec-ssh-1', cwd: '/remote/proj' } } },
    ])
    const initial = parseSessionJsonl(logLines([
      { type: 'session', version: 4, id: 'sess-wd', createdAt: 1000, cwd: '/srv/orig' },
    ]))
    const parsed = parseSessionJsonl(text)
    const page = sliceSessionPage(parsed, { alias: 'dev-a', sessionId: 'sess-wd', transport })

    // Then initial workingDirectory is header cwd, deprecated event does not move it, workspace-root moves it and records host
    expect(initial.workingDirectory).toBe('/srv/orig')
    expect(initial.workingDirectoryHost).toBeNull()
    expect(parsed.workingDirectory).toBe('/srv/moved')
    expect(parsed.workingDirectoryHost).toEqual({ id: 'exec-ssh-1', cwd: '/remote/proj' })
    expect(page.workingDirectory).toBe('/srv/moved')
    expect(page.workingDirectoryHost).toEqual({ id: 'exec-ssh-1', cwd: '/remote/proj' })

    // When a later workspace-root/change omits host (selection returns to local host)
    const backLocal = parseSessionJsonl(text + logLines([
      { type: 'workspace-root/change', seq: 3, time: 1030, data: { cwd: '/srv/moved' } },
    ]))

    // Then workingDirectoryHost clears to null while workingDirectory remains the moved directory
    expect(backLocal.workingDirectory).toBe('/srv/moved')
    expect(backLocal.workingDirectoryHost).toBeNull()
  })

  it('operator incremental projector rolls back speculative workingDirectory and host changes cleanly', () => {
    // Given a complete prefix plus an unterminated trailing workspace-root/change line
    const prefix = logLines([
      { type: 'session', version: 4, id: 'sess-inc', createdAt: 1000, cwd: '/base' },
    ])
    const tail = JSON.stringify({ type: 'workspace-root/change', seq: 1, time: 1010, data: { cwd: '/tail', host: { id: 'h-tail', cwd: '/tail-host' } } })
    const projector = createSessionJsonlProjector({})

    // When parsed with speculative tail and then replaced by a different final log
    const preview = projector.parse(prefix + tail)
    const committed = projector.parse(prefix + logLines([
      { type: 'workspace-root/change', seq: 1, time: 1011, data: { cwd: '/committed' } },
    ]))

    // Then preview saw the tail and final state has no leaked host from the rolled-back tail
    expect(preview.workingDirectory).toBe('/tail')
    expect(preview.workingDirectoryHost).toEqual({ id: 'h-tail', cwd: '/tail-host' })
    expect(committed.workingDirectory).toBe('/committed')
    expect(committed.workingDirectoryHost).toBeNull()
  })

  it('user embedded remote session read script emits workingDirectory and workingDirectoryHost matching local sliceSessionPage', () => {
    // Given a session log file on a temp dshHome containing a host selection event
    const home = mkdtempSync(join(tmpdir(), 'dsh-ssh-wd-script-'))
    temps.push(home)
    const sessionId = 'sess-remote-wd'
    const dir = join(home, 'sessions', 'ws-wd', sessionId)
    mkdirSync(dir, { recursive: true })
    const filePath = join(dir, 'session.v4.jsonl')
    const text = logLines([
      { type: 'session', version: 4, id: sessionId, createdAt: 1700000000000, cwd: '/srv/orig' },
      { type: 'workspace-root/change', seq: 1, time: 1010, data: { cwd: '/srv/work', host: { id: 'exec-host-2', cwd: '/data/work' } } },
    ])
    writeFileSync(filePath, text, 'utf8')
    const stdin = buildSessionReadStdin({
      dshHome: home,
      sessionId,
      filePath,
      limit: 50,
      maxToolChars: 4096,
      maxTextChars: 64000,
      maxRawBytes: 4 * 1024 * 1024,
    })

    // When the embedded remote script runs in a fresh Node process over stdin
    const res = spawnSync(process.execPath, ['-'], {
      windowsHide: true,
      input: stdin,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      timeout: 30_000,
      env: { ...process.env, DSH_HOME: '' },
    })
    const remotePayload = decodeFramedEnvelope<RemoteSessionReadOutput>(Buffer.from(res.stdout, 'utf8')).payload
    const localPage = sliceSessionPage(parseSessionJsonl(text), { alias: 'dev', sessionId, transport })

    // Then remote wire output carries the projection fields identical to local sliceSessionPage
    expect(res.status).toBe(0)
    expect(remotePayload.ok).toBe(true)
    expect(remotePayload.workingDirectory).toBe('/srv/work')
    expect(remotePayload.workingDirectoryHost).toEqual({ id: 'exec-host-2', cwd: '/data/work' })
    expect({ workingDirectory: remotePayload.workingDirectory, workingDirectoryHost: remotePayload.workingDirectoryHost }).toEqual({
      workingDirectory: localPage.workingDirectory,
      workingDirectoryHost: localPage.workingDirectoryHost,
    })
  })

  it('user session panel displays projected local directory and remote execution host row and file reads keep local cwd boundary', async () => {
    // Given an opened remote session whose read page carries workingDirectory and workingDirectoryHost
    const pages: RemoteSessionPage[] = []
    const fileCalls: Array<{ alias: string; cwd: string; path: string }> = []
    const api = {
      openRemoteProjectsStream: () => ({
        onOpen: undefined,
        onFrame: undefined,
        onClose: undefined,
        send: () => true,
        isOpen: () => true,
        close: () => {},
      }),
      readRemoteSession: async () => {
        const next = pages.shift()
        if (next === undefined) throw new Error('no page queued')
        return next
      },
      readRemoteProjectGit: async () => ({ repo: false, files: [] }),
      readRemoteProjectFile: async (params: { alias: string; cwd: string; path: string }) => {
        fileCalls.push(params)
        return { path: params.path, content: 'file-body', size: 9, binary: false, truncated: false }
      },
    } as unknown as SshApi
    const ctrl = new RemoteProjectsController(api, { selectPanel: () => undefined, openSshPanel: () => undefined })
    cleanups.push(() => { ctrl.dispose() })
    const makePage = (overrides: Partial<RemoteSessionPage>): RemoteSessionPage => ({
      alias: 'dev-a',
      sessionId: 's1',
      cwd: '/srv/header',
      unchanged: false,
      items: [],
      earliestSeq: null,
      latestSeq: null,
      hasMoreBefore: false,
      totalItems: 0,
      running: false,
      transport,
      ...overrides,
    })
    ctrl.openRemoteSession({ alias: 'dev-a', projectPath: '/srv/project', projectTitle: 'Proj', sessionId: 's1' })
    pages.push(makePage({ workingDirectory: '/srv/moved', workingDirectoryHost: { id: 'exec-node-3', cwd: '/exec/root' } }))
    await act(async () => { await ctrl.refreshActiveSession() })
    const active = ctrl.getSnapshot().activeSession
    expect(active?.sessionId).toBe('s1')
    if (active === null) throw new Error('active session missing')

    // When the session panel renders and a file read runs
    const hostEl = document.createElement('div')
    document.body.appendChild(hostEl)
    const root: Root = createRoot(hostEl)
    cleanups.push(() => { root.unmount() })
    await act(async () => {
      root.render(createElement(SessionPanel, { controller: ctrl, active, device: { host: 'dev-a.example', hostname: 'box-a' } }))
    })

    // Then panel shows projected local directory and the selected execution host id plus host cwd
    const localEl = hostEl.querySelector('[data-ssh-local-cwd]')
    const execRow = hostEl.querySelector('[data-ssh-exec-host]')
    expect(localEl?.textContent).toBe('/srv/moved')
    expect(execRow?.getAttribute('data-ssh-exec-host-id')).toBe('exec-node-3')
    expect(execRow?.textContent).toContain('exec-node-3')
    expect(execRow?.textContent).toContain('/exec/root')

    // When a file read resolves its base directory
    await act(async () => { await ctrl.openRemoteFile('notes/a.md') })

    // Then file read containment root uses local working directory (never the remote exec host path)
    expect(fileCalls).toEqual([{ alias: 'dev-a', cwd: '/srv/moved', path: 'notes/a.md' }])

    // When a later page moves back to local host selection (host: null) and then an unchanged page arrives
    pages.push(makePage({ cwd: '/srv/header', workingDirectory: '/srv/moved', workingDirectoryHost: null }))
    await act(async () => { await ctrl.refreshActiveSession() })
    const localActive = ctrl.getSnapshot().activeSession
    if (localActive === null) throw new Error('active session missing after host clear')
    await act(async () => {
      root.render(createElement(SessionPanel, { controller: ctrl, active: localActive, device: { host: 'dev-a.example' } }))
    })

    // Then exec host row disappears and local directory stays
    expect(localActive.workingDirectoryHost).toBeNull()
    expect(hostEl.querySelector('[data-ssh-exec-host]')).toBeNull()
    expect(hostEl.querySelector('[data-ssh-local-cwd]')?.textContent).toBe('/srv/moved')

    pages.push({ ...makePage({ unchanged: true, cwd: undefined, workingDirectory: undefined, workingDirectoryHost: undefined }) })
    await act(async () => { await ctrl.refreshActiveSession() })
    expect(ctrl.getSnapshot().activeSession?.workingDirectory).toBe('/srv/moved')
  })

  it('user on an old remote host page without projections falls back to page/header cwd in the session panel', async () => {
    // Given an active session whose page only supplies legacy cwd (no workingDirectory / workingDirectoryHost keys)
    const api = {
      openRemoteProjectsStream: () => ({
        onOpen: undefined,
        onFrame: undefined,
        onClose: undefined,
        send: () => true,
        isOpen: () => true,
        close: () => {},
      }),
      readRemoteSession: async () => ({
        alias: 'dev-old', sessionId: 's-old', cwd: '/legacy/header-cwd', unchanged: false,
        items: [], earliestSeq: null, latestSeq: null, hasMoreBefore: false, totalItems: 0, running: false, transport,
      }),
      readRemoteProjectGit: async () => ({ repo: false, files: [] }),
    } as unknown as SshApi
    const ctrl = new RemoteProjectsController(api, { selectPanel: () => undefined, openSshPanel: () => undefined })
    cleanups.push(() => { ctrl.dispose() })
    ctrl.openRemoteSession({ alias: 'dev-old', projectPath: '/legacy/project', projectTitle: 'Old', sessionId: 's-old' })
    await act(async () => { await ctrl.refreshActiveSession() })
    const active = ctrl.getSnapshot().activeSession
    if (active === null) throw new Error('active session missing')
    const hostEl = document.createElement('div')
    document.body.appendChild(hostEl)
    const root: Root = createRoot(hostEl)
    cleanups.push(() => { root.unmount() })

    // When the session panel renders on legacy data
    await act(async () => {
      root.render(createElement(SessionPanel, { controller: ctrl, active, device: { host: 'dev-old.example' } }))
    })

    // Then local directory equals page cwd and no execution host row appears
    expect(hostEl.querySelector('[data-ssh-local-cwd]')?.textContent).toBe('/legacy/header-cwd')
    expect(hostEl.querySelector('[data-ssh-exec-host]')).toBeNull()
  })
})
