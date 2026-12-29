import { Readable } from 'node:stream'
import { describe, expect, it } from 'vitest'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { makeGatewayRoutes } from '../src/host/routes.ts'
import type { CliGateway } from '../src/host/gateway.ts'
import type { ProfileFacts } from '../src/host/profile.ts'

function loopbackGet(): IncomingMessage {
  const stream = Readable.from([]) as unknown as IncomingMessage
  stream.socket = { remoteAddress: '127.0.0.1' } as IncomingMessage['socket']
  stream.headers = { host: '127.0.0.1:3082' }
  stream.method = 'GET'
  return stream
}

function captureResponse(): { res: ServerResponse; body: () => string; status: () => number } {
  let status = 200
  let text = ''
  const res = {
    writeHead(code: number) { status = code },
    end(chunk: string) { text = chunk },
  } as unknown as ServerResponse
  return { res, body: () => text, status: () => status }
}

function modeHandler(desktop = false) {
  const facts = { profileName: 'web', profileDir: '', patchPath: '', packageJsonPath: '', desktop } as ProfileFacts
  const gateway = {} as CliGateway
  const routes = makeGatewayRoutes({ facts, gateway, cliAvailable: () => true })
  return routes.find(route => route.path === '/api/plugin-manager/mode')!.handler
}

describe('/mode route', () => {
  it('operator receives the gateway verdict without probing retired RPC channels', async () => {
    // Given a web or desktop runtime after retiring legacy /plugin-installer detection
    const web = captureResponse()
    const desktop = captureResponse()

    // When /mode is queried
    await modeHandler(false)(loopbackGet(), web.res)
    await modeHandler(true)(loopbackGet(), desktop.res)

    // Then both answer 200 with { official: false }
    expect(web.status()).toBe(200)
    expect(JSON.parse(web.body())).toEqual({ official: false })
    expect(desktop.status()).toBe(200)
    expect(JSON.parse(desktop.body())).toEqual({ official: false })
  })
})
