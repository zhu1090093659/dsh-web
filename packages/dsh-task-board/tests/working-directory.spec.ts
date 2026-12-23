import { describe, expect, it } from 'vitest'
import {
  parseWorkingDirectoryHost,
  resolveExecutionWorkingDirectory,
  resolveLocalWorkingDirectory,
  sessionDirectoryFactsFromList,
} from '../src/core/working-directory.ts'

describe('task-board working directory projections', () => {
  it('user sees workingDirectory preferred over header cwd for local workspace matching and path display', () => {
    // Given a session row whose header cwd differs from its current workingDirectory projection
    const snapshot = {
      byId: {
        's-1': { cwd: '/repo/original', projectionValues: { workingDirectory: '/repo/summary' } },
      },
      projectionsBySession: {
        's-1': { values: { workingDirectory: '/repo/moved', workingDirectoryHost: null } },
      },
    }

    // When session directory facts are resolved for the session
    const facts = sessionDirectoryFactsFromList(snapshot, 's-1')

    // Then full projection values win over summary hints and header cwd
    expect(facts).toEqual({
      localDirectory: '/repo/moved',
      executionDirectory: '/repo/moved',
      host: null,
    })
    expect(resolveLocalWorkingDirectory(undefined, '/repo/original')).toBe('/repo/original')
    expect(resolveLocalWorkingDirectory('', '/repo/original')).toBe('/repo/original')
  })

  it('user on an old host without projections falls back to header cwd', () => {
    // Given a list snapshot with only header cwd and no projection values
    const snapshot = { byId: { 's-old': { cwd: '/legacy/cwd' } } }

    // When directory facts are read
    const facts = sessionDirectoryFactsFromList(snapshot, 's-old')

    // Then both local and execution directories equal the header cwd and host is local (null)
    expect(facts).toEqual({ localDirectory: '/legacy/cwd', executionDirectory: '/legacy/cwd', host: null })
  })

  it('user with a selected execution host gets host.cwd as execution directory while localDirectory stays local', () => {
    // Given an open session with workingDirectory '/work/local' and workingDirectoryHost { id: 'exec-dev', cwd: '/srv/app' }
    const snapshot = {
      byId: { 's-remote': { cwd: '/work/original', projectionValues: { workingDirectory: '/work/local' } } },
      projectionsBySession: {
        's-remote': {
          values: {
            workingDirectory: '/work/local',
            workingDirectoryHost: { id: 'exec-dev', cwd: '/srv/app' },
          },
        },
      },
    }

    // When directory facts and workspace candidate paths are evaluated
    const facts = sessionDirectoryFactsFromList(snapshot, 's-remote')
    const localWorkspaces = [{ path: '/work/local', workspaceId: 'ws-local' }, { path: '/srv/app', workspaceId: 'ws-coincidence' }]

    // Then local workspace matching uses localDirectory and executionDirectory points at the remote host cwd
    const matchedByLocal = localWorkspaces.find(item => item.path === facts.localDirectory)?.workspaceId
    const matchedByExecution = localWorkspaces.find(item => item.path === facts.executionDirectory)?.workspaceId
    expect(facts.host).toEqual({ id: 'exec-dev', cwd: '/srv/app' })
    expect(facts.localDirectory).toBe('/work/local')
    expect(facts.executionDirectory).toBe('/srv/app')
    expect(matchedByLocal).toBe('ws-local')
    expect(matchedByExecution).toBe('ws-coincidence')
    expect(resolveExecutionWorkingDirectory('/work/local', null, '/work/original')).toBe('/work/local')
  })

  it('operator ignores malformed host projections and inherited property names in snapshots', () => {
    // Given malformed host shapes and a session id colliding with Object.prototype.toString
    const malformed = [
      { id: '', cwd: '/x' },
      { id: 'h', cwd: '' },
      { id: 'h' },
      'exec-dev',
      42,
      null,
    ]

    // When parsed and read from a snapshot lacking own row for toString
    const parsed = malformed.map(parseWorkingDirectoryHost)
    const facts = sessionDirectoryFactsFromList({}, 'toString')

    // Then malformed hosts normalize to null and prototype keys do not leak fake rows
    expect(parsed).toEqual([null, null, null, null, null, null])
    expect(facts).toEqual({ localDirectory: undefined, executionDirectory: undefined, host: null })
  })
})
