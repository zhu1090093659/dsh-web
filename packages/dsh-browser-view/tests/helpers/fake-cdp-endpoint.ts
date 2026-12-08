/**
 * Use a real HTTP/WebSocket endpoint and omit only Chrome, so deadline tests
 * exercise the production transport on machines without a browser.
 */

import { createServer } from 'node:http'
import { createServer as createTcpServer, type Socket } from 'node:net'
import { WebSocketServer, type WebSocket } from 'ws'

export interface EndpointFrame {
  method: string
  params: Record<string, unknown>
  sessionId: string | undefined
}

export interface FakeCdpEndpointOptions {
  /**
   * An unlisted method is never answered, which lets callers observe deadlines.
   */
  answers?: Record<string, unknown>
}

export interface FakeCdpEndpoint {
  httpUrl: string
  wsUrl: string
  received: EndpointFrame[]
  close(): Promise<void>
}

function portOf(server: { address(): { port: number } | string | null }): number {
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('the fake endpoint got no port')
  return address.port
}

export async function startFakeCdpEndpoint(options: FakeCdpEndpointOptions = {}): Promise<FakeCdpEndpoint> {
  const received: EndpointFrame[] = []
  const sockets = new Set<WebSocket>()
  const answers = options.answers ?? {}
  // The caller reads discovery only after learning the origin, so one listener can serve both.
  let wsUrl = ''
  const http = createServer((request, response) => {
    if (request.url !== '/json/version') {
      response.writeHead(404).end()
      return
    }
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ Browser: 'FakeCdp/1.0', webSocketDebuggerUrl: wsUrl }))
  })
  const wss = new WebSocketServer({ server: http })
  wss.on('connection', socket => {
    sockets.add(socket)
    socket.on('close', () => { sockets.delete(socket) })
    socket.on('message', data => {
      const message = JSON.parse(data.toString()) as {
        id?: unknown
        method?: unknown
        params?: unknown
        sessionId?: unknown
      }
      if (typeof message.method !== 'string' || typeof message.id !== 'number') return
      received.push({
        method: message.method,
        params: (message.params ?? {}) as Record<string, unknown>,
        sessionId: typeof message.sessionId === 'string' ? message.sessionId : undefined,
      })
      if (!Object.hasOwn(answers, message.method)) return
      socket.send(JSON.stringify({ id: message.id, result: answers[message.method] ?? {} }))
    })
  })
  await new Promise<void>((resolve, reject) => {
    http.once('error', reject)
    http.listen(0, '127.0.0.1', () => {
      http.off('error', reject)
      resolve()
    })
  })
  const httpUrl = `http://127.0.0.1:${portOf(http)}`
  wsUrl = `ws://127.0.0.1:${portOf(http)}/devtools/browser/fake`
  return {
    httpUrl,
    wsUrl,
    received,
    async close() {
      for (const socket of [...sockets]) socket.terminate()
      await new Promise<void>(resolve => { wss.close(() => { resolve() }) })
      await new Promise<void>(resolve => { http.close(() => { resolve() }) })
    },
  }
}

export interface SilentEndpoint {
  wsUrl: string
  close(): Promise<void>
}

export async function startSilentEndpoint(): Promise<SilentEndpoint> {
  const open = new Set<Socket>()
  const server = createTcpServer(socket => {
    // Stay silent after accept so the test exercises the handshake deadline, not a reset.
    open.add(socket)
    socket.on('close', () => { open.delete(socket) })
    socket.on('error', () => { open.delete(socket) })
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject)
      resolve()
    })
  })
  return {
    wsUrl: `ws://127.0.0.1:${portOf(server)}/devtools/browser/fake`,
    async close() {
      for (const socket of [...open]) socket.destroy()
      await new Promise<void>(resolve => { server.close(() => { resolve() }) })
    },
  }
}
