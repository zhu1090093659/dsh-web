// Forward only the exact WebSocket path from a loopback listener; refuse every other request before any upstream dial.

import http from 'node:http'
import { connect } from 'node:net'
import type { AddressInfo, Socket } from 'node:net'
import { WS_PATH } from '../core/protocol.ts'
import { EDGE_REWRITTEN_HEADERS, edgeMarkerHeaders, edgeOriginOfHeaders, isStandaloneEdgeHeaders } from './edge-origin.ts'

export const INGRESS_NOT_FOUND_BODY = '{"error":"not-found"}'

export const INGRESS_BIND_HOST = '127.0.0.1'

// Compare only the path because the pairing ticket travels in the query string.
export function isIngressPath(url: string): boolean {
  const query = url.indexOf('?')
  return (query === -1 ? url : url.slice(0, query)) === WS_PATH
}

export interface IngressGateOptions {
  upstreamHost: string
  upstreamPort: number
}

export interface IngressGateStarted {
  port: number
}

export interface IngressGate {
  start(): Promise<IngressGateStarted>
  stop(): void
}

function notFoundHead(length: number): string {
  return 'HTTP/1.1 404 Not Found\r\n'
    + 'content-type: application/json\r\n'
    + 'content-length: ' + String(length) + '\r\n'
    + 'connection: close\r\n'
    + '\r\n'
}

// Replace Host with the loopback authority while preserving every other upgrade header.
function upstreamHead(request: http.IncomingMessage, authority: string): string {
  const lines = ['GET ' + (request.url ?? '/') + ' HTTP/1.1']
  const raw = request.rawHeaders
  for (let index = 0; index + 1 < raw.length; index += 2) {
    const name = (raw[index] ?? '').toLowerCase()
    if (name === 'host' || EDGE_REWRITTEN_HEADERS.has(name)) continue
    lines.push(raw[index] + ': ' + raw[index + 1])
  }
  lines.push('Host: ' + authority)
  const incoming = edgeOriginOfHeaders(request.headers)
  const origin = incoming === 'lan' || incoming === 'relay-bridge' ? incoming : 'tunnel'
  for (const [name, value] of Object.entries(edgeMarkerHeaders(origin, isStandaloneEdgeHeaders(request.headers)))) lines.push(name + ': ' + value)
  return lines.join('\r\n') + '\r\n\r\n'
}

export function createIngressGate(options: IngressGateOptions): IngressGate {
  const authority = options.upstreamHost + ':' + String(options.upstreamPort)
  const sockets = new Set<Socket>()

  const track = (socket: Socket): void => {
    sockets.add(socket)
    socket.once('close', () => { sockets.delete(socket) })
  }

  const refuse = (response: http.ServerResponse): void => {
    const body = Buffer.from(INGRESS_NOT_FOUND_BODY)
    response.writeHead(404, {
      'content-type': 'application/json',
      'content-length': String(body.byteLength),
      connection: 'close',
    })
    response.end(body)
  }

  const refuseUpgrade = (socket: Socket): void => {
    const body = Buffer.from(INGRESS_NOT_FOUND_BODY)
    socket.end(notFoundHead(body.byteLength) + INGRESS_NOT_FOUND_BODY)
  }

  // Blind piping is safe only while upstream is this process's Node HTTP server; a future proxy must validate 101 first.
  const forward = (request: http.IncomingMessage, socket: Socket, head: Buffer): void => {
    const upstream = connect({ host: options.upstreamHost, port: options.upstreamPort })
    track(upstream)
    upstream.on('error', () => { socket.destroy() })
    socket.on('error', () => { upstream.destroy() })
    // Destroy both sockets together because a destroyed socket does not emit an end event through the pipe.
    upstream.on('close', () => { socket.destroy() })
    socket.on('close', () => { upstream.destroy() })
    upstream.on('connect', () => {
      upstream.write(upstreamHead(request, authority))
      if (head.byteLength > 0) upstream.write(head)
      upstream.pipe(socket)
      socket.pipe(upstream)
    })
  }

  const server = http.createServer((_request, response) => {
    // Never proxy plain requests; this gate serves one upgrade path only.
    refuse(response)
  })
  server.on('connection', track)
  server.on('upgrade', (request, socket: Socket, head: Buffer) => {
    track(socket)
    if (!isIngressPath(request.url ?? '')) {
      refuseUpgrade(socket)
      return
    }
    forward(request, socket, head)
  })

  return {
    start(): Promise<IngressGateStarted> {
      if (server.listening) {
        return Promise.resolve({ port: (server.address() as AddressInfo).port })
      }
      return new Promise<IngressGateStarted>((resolve, reject) => {
        const onError = (error: Error): void => { reject(error) }
        server.once('error', onError)
        server.listen(0, INGRESS_BIND_HOST, () => {
          server.off('error', onError)
          resolve({ port: (server.address() as AddressInfo).port })
        })
      })
    },
    stop(): void {
      if (!server.listening) {
        for (const socket of sockets) socket.destroy()
        sockets.clear()
        return
      }
      server.close()
      for (const socket of sockets) socket.destroy()
      sockets.clear()
    },
  }
}
