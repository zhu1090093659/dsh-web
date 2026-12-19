import type { IncomingMessage } from 'node:http'
import { describe, expect, it, vi } from 'vitest'
import { isConnectionOrLoopbackAllowed } from '../host/pair-access.ts'

function request(options: { remoteAddress?: string; host?: string; cookie?: string } = {}): IncomingMessage {
  return {
    headers: {
      host: options.host ?? '127.0.0.1:3000',
      ...(options.cookie === undefined ? {} : { cookie: options.cookie }),
    },
    socket: { remoteAddress: options.remoteAddress ?? '127.0.0.1' },
  } as IncomingMessage
}

const remoteRequest = () => request({ remoteAddress: '192.168.1.20', host: 'dsh.example:443', cookie: 'dsh_pair=dev-1' })

describe('isConnectionOrLoopbackAllowed', () => {
  it('allows loopback without a connection service', () => {
    expect(isConnectionOrLoopbackAllowed({} as never, request())).toBe(true)
  })

  it('refuses a LAN client when no official connection service is present', () => {
    const ctx = { get: () => undefined }
    expect(isConnectionOrLoopbackAllowed(ctx as never, remoteRequest())).toBe(false)
  })

  it('admits a remote client through the official connection service', () => {
    const admit = vi.fn(() => ({ peer: { id: 'remote-peer' } }))
    const get = vi.fn((name: string) => name === 'connection' ? { admit } : undefined)
    const req = remoteRequest()
    expect(isConnectionOrLoopbackAllowed({ get } as never, req)).toBe(true)
    expect(admit).toHaveBeenCalledWith(req)
    expect(get).toHaveBeenCalledWith('connection', false)
  })

  it('admits through a direct connection property for structural callers', () => {
    const ctx = { connection: { admit: () => ({ peer: {} }) } }
    expect(isConnectionOrLoopbackAllowed(ctx as never, remoteRequest())).toBe(true)
  })

  it('refuses a rejected or incomplete connection admission', () => {
    for (const admission of [{ rejection: 401 }, { peer: undefined }, undefined, null]) {
      const ctx = { connection: { admit: () => admission } }
      expect(isConnectionOrLoopbackAllowed(ctx as never, remoteRequest())).toBe(false)
    }
  })

  it('never treats a paired-device-shaped service as connection admission', () => {
    const ctx = { get: () => ({ isPairedDevice: () => true }) }
    expect(isConnectionOrLoopbackAllowed(ctx as never, remoteRequest())).toBe(false)
  })

  it('fails closed when connection lookup or admission throws', () => {
    const throwingGet = { get: () => { throw new Error('service unavailable') } }
    const throwingAdmit = { connection: { admit: () => { throw new Error('missing inject') } } }
    expect(isConnectionOrLoopbackAllowed(throwingGet as never, remoteRequest())).toBe(false)
    expect(isConnectionOrLoopbackAllowed(throwingAdmit as never, remoteRequest())).toBe(false)
  })
})
