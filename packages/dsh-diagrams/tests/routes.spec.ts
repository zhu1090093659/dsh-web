import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { makeRoutes } from '../src/routes.ts'
import { RUNTIME_ROUTE } from '../src/core/contract.ts'

function fakeCtx(): Context {
  return { get: () => undefined, logger: { warn: vi.fn() } } as unknown as Context
}

function fakeRes() {
  const headers: Record<string, string> = {}
  const res = {
    statusCode: 200,
    body: undefined as unknown,
    setHeader(name: string, value: string) { headers[name] = value },
    end(body?: unknown) { res.body = body },
    headers,
  }
  return res
}

function request(method: string, remoteAddress = '127.0.0.1'): IncomingMessage {
  return {
    method,
    url: RUNTIME_ROUTE,
    socket: { remoteAddress },
    headers: { host: '127.0.0.1:3080' },
  } as unknown as IncomingMessage
}

describe('mermaid vendor route', () => {
  const dirs: string[] = []
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  function stagedAsset(): string {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-diagrams-'))
    dirs.push(dir)
    const file = join(dir, 'mermaid.min.js')
    writeFileSync(file, 'window.mermaid={initialize(){},render(){}}')
    return file
  }

  it('user page loads the runtime from the host with an immutable cache header', () => {
    // Given a staged runtime bundle and a loopback request
    const assetPath = stagedAsset()
    const route = makeRoutes(fakeCtx(), { assetPath })[0]!
    const res = fakeRes()
    // When the browser half asks for it
    route.handler(request('GET'), res as unknown as ServerResponse)
    // Then the bundle is served as a script that may be cached forever
    expect(res.statusCode).toBe(200)
    expect(res.headers['Content-Type']).toBe('text/javascript; charset=utf-8')
    expect(res.headers['Cache-Control']).toBe('public, max-age=31536000, immutable')
    expect(res.headers['X-Content-Type-Options']).toBe('nosniff')
    expect(String(res.body)).toContain('window.mermaid')
  })

  it('operator head probe gets the headers without a body', () => {
    // Given the same route
    const route = makeRoutes(fakeCtx(), { assetPath: stagedAsset() })[0]!
    const res = fakeRes()
    // When a HEAD probe arrives
    route.handler(request('HEAD'), res as unknown as ServerResponse)
    // Then the metadata is there and no payload is sent
    expect(res.statusCode).toBe(200)
    expect(res.headers['Content-Length']).toBe(String(Buffer.byteLength('window.mermaid={initialize(){},render(){}}')))
    expect(res.body).toBeUndefined()
  })

  it('guest on the LAN is refused before the asset is read', () => {
    // Given the route and a request from the LAN
    const clickCtx = fakeCtx()
    const route = makeRoutes(clickCtx, { assetPath: stagedAsset() })[0]!
    const res = fakeRes()
    // When that request asks for the bundle
    route.handler(request('GET', '192.168.1.50'), res as unknown as ServerResponse)
    // Then it is refused
    expect(res.statusCode).toBe(403)
    expect(String(res.body)).toContain('forbidden')
  })

  it('user page falls back to code blocks when the bundle is missing, with one warning', () => {
    // Given a route whose asset was never copied by the build
    const ctx = fakeCtx()
    const route = makeRoutes(ctx, { assetPath: join(tmpdir(), 'dsh-diagrams-absent', 'mermaid.min.js') })[0]!
    const res = fakeRes()
    // When two requests arrive
    route.handler(request('GET'), res as unknown as ServerResponse)
    route.handler(request('GET'), fakeRes() as unknown as ServerResponse)
    // Then both answer 404 and the absence is reported once, not per request
    expect(res.statusCode).toBe(404)
    expect(ctx.logger.warn).toHaveBeenCalledTimes(1)
  })

  it('user on official Remote loads the runtime when connection admission accepts the request', () => {
    // Given a non-loopback request and the captured official Host connection reader
    const admit = vi.fn(() => ({ peer: { id: 'remote-peer' } }))
    const route = makeRoutes(fakeCtx(), { assetPath: stagedAsset(), connection: () => ({ admit }) })[0]!
    const req = request('GET', '192.168.1.50')
    const res = fakeRes()
    // When that request asks for the runtime
    route.handler(req, res as unknown as ServerResponse)
    // Then the official admission serves the asset and sees the original request
    expect(res.statusCode).toBe(200)
    expect(admit).toHaveBeenCalledWith(req)
  })

  it('operator refuses a remote request when official admission is absent, rejects, or throws', () => {
    // Given readers that cannot establish an official connection
    const readers = [undefined, () => ({ admit: () => ({ rejection: 401 }) }), () => ({ admit: () => { throw new Error('missing inject') } })]
    for (const connection of readers) {
      // When a remote request asks for the runtime
      const route = makeRoutes(fakeCtx(), { assetPath: stagedAsset(), connection })[0]!
      const res = fakeRes()
      route.handler(request('GET', '192.168.1.50'), res as unknown as ServerResponse)
      // Then it stays fenced
      expect(res.statusCode).toBe(403)
    }
  })

  it('operator using only a paired-device-shaped service is refused', () => {
    // Given a context that exposes no official connection admission
    const legacyCtx = { get: () => ({ isPairedDevice: () => true }), logger: { warn: vi.fn() } } as unknown as Context
    const route = makeRoutes(legacyCtx, { assetPath: stagedAsset() })[0]!
    const res = fakeRes()
    // When a remote request asks for the runtime
    route.handler(request('GET', '192.168.1.50'), res as unknown as ServerResponse)
    // Then the obsolete pairing shape grants nothing
    expect(res.statusCode).toBe(403)
  })

  it('operator finds the bundle read-only: other methods answer 405', () => {
    // Given the route
    const route = makeRoutes(fakeCtx(), { assetPath: stagedAsset() })[0]!
    const res = fakeRes()
    // When a POST arrives
    route.handler(request('POST'), res as unknown as ServerResponse)
    // Then the method is refused
    expect(res.statusCode).toBe(405)
  })
})
