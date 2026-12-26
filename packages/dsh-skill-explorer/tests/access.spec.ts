import type { IncomingMessage } from 'node:http'
import { describe, expect, it, vi } from 'vitest'
import { isSkillExplorerAllowed } from '../src/access.ts'

function request(options: {
  remoteAddress?: string
  host?: string
  cookie?: string
} = {}): IncomingMessage {
  return {
    headers: {
      host: options.host ?? '127.0.0.1:3000',
      ...(options.cookie === undefined ? {} : { cookie: options.cookie }),
    },
    socket: { remoteAddress: options.remoteAddress ?? '127.0.0.1' },
  } as IncomingMessage
}

describe('isSkillExplorerAllowed', () => {
  it('operator: allows loopback without a pairing service', () => {
    // Given a loopback request and an empty context without a pairing service
    const req = request()
    // When checking skill-explorer route admission
    const allowed = isSkillExplorerAllowed({} as never, req)
    // Then the loopback request is allowed
    expect(allowed).toBe(true)
  })

  it('operator: refuses a LAN client when no pairing service is present', () => {
    // Given a LAN client request and a context without a pairing service
    const ctx = { get: () => undefined }
    const req = request({
      remoteAddress: '192.168.1.20',
      host: 'dsh.example:443',
    })
    // When checking skill-explorer route admission
    const allowed = isSkillExplorerAllowed(ctx as never, req)
    // Then the LAN request is refused
    expect(allowed).toBe(false)
  })

  it('operator: never authorizes a paired-device-shaped service that is not official connection admission', () => {
    // Given a LAN request whose context exposes a non-official pairing-shaped service
    const ctx = { get: () => ({ isPairedDevice: () => true }) }
    const req = request({ remoteAddress: '192.168.1.20', host: 'dsh.example:443', cookie: 'dsh_pair=dev-1' })
    // When checking skill-explorer route admission
    const allowed = isSkillExplorerAllowed(ctx as never, req)
    // Then the request is refused
    expect(allowed).toBe(false)
  })

  it('operator: allows a remote client when the host connection service accepts the request', () => {
    // Given an incoming request through a reverse proxy and an accepting host connection service
    const admit = vi.fn(() => ({ peer: { id: 'browser-1' } }))
    const ctx = { get: (name: string) => name === 'connection' ? { admit } : undefined }
    const req = request({
      remoteAddress: '192.168.15.24',
      host: 'dsh.example.internal',
    })

    // When checking skill-explorer route admission
    const allowed = isSkillExplorerAllowed(ctx as never, req)

    // Then the request is accepted and connection service was queried
    expect(allowed).toBe(true)
    expect(admit).toHaveBeenCalledWith(req)
  })

  it('operator: refuses a remote client when the host connection service rejects the request', () => {
    // Given an incoming request through a reverse proxy and a rejecting host connection service
    const admit = vi.fn(() => ({ rejection: 403 }))
    const ctx = { get: (name: string) => name === 'connection' ? { admit } : undefined }
    const req = request({
      remoteAddress: '192.168.15.24',
      host: 'dsh.example.internal',
    })

    // When checking skill-explorer route admission
    const allowed = isSkillExplorerAllowed(ctx as never, req)

    // Then the request is rejected and connection service was queried
    expect(allowed).toBe(false)
    expect(admit).toHaveBeenCalledWith(req)
  })

  it('operator: falls back to the loopback and pairing fence when connection lookup throws or is incomplete', () => {
    // Given a context whose connection lookup throws for an un-injected service
    const throwingCtx = {
      get: (name: string) => {
        if (name === 'connection') throw new Error('service unavailable')
        return undefined
      },
    }
    const remoteReq = request({
      remoteAddress: '192.168.15.24',
      host: 'dsh.example.internal',
    })

    // When checking admission for a remote request vs a direct loopback request
    const remoteAllowed = isSkillExplorerAllowed(throwingCtx as never, remoteReq)
    const loopbackAllowed = isSkillExplorerAllowed(throwingCtx as never, request())

    // Then the remote request is refused while the direct loopback request stays admitted
    expect(remoteAllowed).toBe(false)
    expect(loopbackAllowed).toBe(true)
  })

  it('operator admits authenticated peer-auth requests via connection.admit(request)', () => {
    // Given a peer-auth host connection exposing admit(request) returning a peer identity
    const ctx = {
      get: (name: string) => (name === 'connection'
        ? { admit: () => ({ peer: { kind: 'browser-session', id: 'sess-1' } }) }
        : undefined),
    }
    const remoteReq = request({
      remoteAddress: '192.168.15.24',
      host: 'dsh.example.internal',
    })

    // When checking admission for a remote request authenticated by the host peer provider
    const allowed = isSkillExplorerAllowed(ctx as never, remoteReq)

    // Then the host peer admission allows the request through
    expect(allowed).toBe(true)
  })

  it('operator keeps the loopback fence when the connection bridge throws', () => {
    // Given a peer-auth host connection whose admit(request) cannot answer from
    const ctx = {
      get: (name: string) => (name === 'connection'
        ? { admit: () => { throw new Error('cannot get property "connection.authentication" without inject') } }
        : undefined),
    }
    const remoteReq = request({
      remoteAddress: '192.168.15.24',
      host: 'dsh.example.internal',
    })

    // When checking admission for a remote request vs a direct loopback request
    const remoteAllowed = isSkillExplorerAllowed(ctx as never, remoteReq)
    const loopbackAllowed = isSkillExplorerAllowed(ctx as never, request())

    // Then the bridge failure is neither an admission nor a handler error: loopback still passes and LAN is refused
    expect(remoteAllowed).toBe(false)
    expect(loopbackAllowed).toBe(true)
  })

  it('operator falls back to loopback or pairing fence when connection.admit rejects', () => {
    // Given a peer-auth host connection whose admit(request) rejects the request
    const ctx = {
      get: (name: string) => (name === 'connection'
        ? { admit: () => ({ rejection: 401 }) }
        : undefined),
    }
    const remoteReq = request({
      remoteAddress: '192.168.15.24',
      host: 'dsh.example.internal',
    })

    // When checking admission for an unauthenticated remote request vs direct loopback
    const remoteAllowed = isSkillExplorerAllowed(ctx as never, remoteReq)
    const loopbackAllowed = isSkillExplorerAllowed(ctx as never, request())

    // Then the remote request is refused while direct loopback remains allowed
    expect(remoteAllowed).toBe(false)
    expect(loopbackAllowed).toBe(true)
  })
})
