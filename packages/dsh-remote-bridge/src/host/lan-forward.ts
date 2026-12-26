// Keep the host on loopback and expose LAN through a forwarder that strips hop-by-hop and client-forged forwarding headers.

import { createServer, request as httpRequest, type ClientRequest, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { connect } from 'node:net'
import type { Duplex } from 'node:stream'
import { EDGE_ORIGIN_HEADER, EDGE_TOKEN_HEADER, edgeMarkerHeaders } from './edge-origin.ts'

export const FORWARD_UPSTREAM_HOST = '127.0.0.1'

const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
])

// Discard client-supplied forwarding headers so a LAN client cannot claim to be the desktop.
const REWRITTEN = new Set([
  'host',
  'x-forwarded-for',
  'x-forwarded-proto',
  'x-forwarded-host',
  'cf-connecting-ip',
  EDGE_TOKEN_HEADER,
  EDGE_ORIGIN_HEADER,
])

export interface LanForwardState {
  listening: boolean
  address: string | undefined
  port: number | undefined
  upstreamPort: number | undefined
  error: string | undefined
}

export const IDLE_FORWARD_STATE: LanForwardState = {
  listening: false,
  address: undefined,
  port: undefined,
  upstreamPort: undefined,
  error: undefined,
}

export function authorityOf(address: string, port: number): string {
  const host = address.includes(':') ? `[${address}]` : address
  return `${host}:${String(port)}`
}










export function forwardedHeaders(
  request: IncomingMessage,
  authority: string,
  clientAddress: string | undefined,
): Record<string, string> {
  const headers: Record<string, string> = {}
  for (const [name, value] of Object.entries(request.headers)) {
    if (value === undefined) continue
    const lower = name.toLowerCase()
    if (HOP_BY_HOP.has(lower) || REWRITTEN.has(lower)) continue
    headers[lower] = Array.isArray(value) ? value.join(', ') : value
  }
  headers.host = authority
  if (clientAddress !== undefined && clientAddress !== '') headers['x-forwarded-for'] = clientAddress
  headers['x-forwarded-proto'] = 'http'
  Object.assign(headers, edgeMarkerHeaders('lan'))
  return headers
}










export function forwardedHandshake(
  request: IncomingMessage,
  authority: string,
  clientAddress: string | undefined,
): string {
  const lines = [`${request.method ?? 'GET'} ${request.url ?? '/'} HTTP/1.1`]
  const raw = request.rawHeaders
  for (let index = 0; index + 1 < raw.length; index += 2) {
    const name = raw[index] ?? ''
    const lower = name.toLowerCase()
    if (REWRITTEN.has(lower)) continue
    lines.push(`${name}: ${raw[index + 1] ?? ''}`)
  }
  lines.push(`Host: ${authority}`)
  if (clientAddress !== undefined && clientAddress !== '') lines.push(`X-Forwarded-For: ${clientAddress}`)
  lines.push('X-Forwarded-Proto: http')
  for (const [name, value] of Object.entries(edgeMarkerHeaders('lan'))) lines.push(`${name}: ${value}`)
  return `${lines.join('\r\n')}\r\n\r\n`
}


export class LanForwarder {
  private server: Server | undefined
  private config: { address: string; port: number; upstreamPort: number } | undefined
  private state: LanForwardState = IDLE_FORWARD_STATE

  private readonly sockets = new Set<Duplex>()

  private readonly upstreams = new Set<ClientRequest>()


  snapshot(): LanForwardState {
    return this.state
  }












  start(address: string, port: number, upstreamPort: number = port): Promise<LanForwardState> {
    if (this.config !== undefined && this.state.listening
      && this.config.address === address && this.config.port === port && this.config.upstreamPort === upstreamPort) {
      return Promise.resolve(this.state)
    }
    return this.stop().then(() => this.bind(address, port, upstreamPort))
  }

  private bind(address: string, port: number, upstreamPort: number): Promise<LanForwardState> {


    let authority = authorityOf(address, port)
    const server = createServer((request, response) => { this.forwardHttp(request, response, upstreamPort, authority) })
    server.on('upgrade', (request, socket, head) => { this.forwardUpgrade(request, socket, head, upstreamPort, authority) })
    server.on('connection', (socket) => {
      this.sockets.add(socket)
      socket.on('close', () => { this.sockets.delete(socket) })
    })
    this.server = server
    this.config = { address, port, upstreamPort }
    return new Promise<LanForwardState>((resolve) => {
      let settled = false
      const settle = (next: LanForwardState): void => {
        if (settled) return
        settled = true
        this.state = next
        resolve(next)
      }
      // Report listener errors instead of rethrowing; an unhandled server error would stop the host.


      server.on('error', (error: NodeJS.ErrnoException) => {
        const reason = error.code === undefined ? error.message : `${error.code}: ${error.message}`
        if (this.server === server) {
          this.server = undefined
          this.config = undefined
        }
        this.releaseSockets()
        settle({ listening: false, address, port, upstreamPort, error: reason })
        if (!server.listening) return
        server.close(() => undefined)
      })
      server.listen(port, address, () => {



        const bound = server.address()
        const boundPort = typeof bound === 'object' && bound !== null ? bound.port : port
        const boundAddress = typeof bound === 'object' && bound !== null ? bound.address : address
        authority = authorityOf(boundAddress, boundPort)
        this.config = { address: boundAddress, port: boundPort, upstreamPort }
        settle({ listening: true, address: boundAddress, port: boundPort, upstreamPort, error: undefined })
      })
    })
  }





  stop(): Promise<void> {
    const server = this.server
    this.server = undefined
    this.config = undefined
    this.releaseSockets()
    this.state = IDLE_FORWARD_STATE
    if (server === undefined) return Promise.resolve()
    return new Promise<void>((resolve) => {
      server.close(() => { resolve() })


      server.closeAllConnections?.()
    })
  }

  private releaseSockets(): void {
    for (const upstream of this.upstreams) upstream.destroy()
    this.upstreams.clear()
    for (const socket of this.sockets) socket.destroy()
    this.sockets.clear()
  }

  private trackUpstream(upstream: ClientRequest): void {
    this.upstreams.add(upstream)
    upstream.on('close', () => { this.upstreams.delete(upstream) })
  }

  private forwardHttp(request: IncomingMessage, response: ServerResponse, upstreamPort: number, authority: string): void {
    const upstream = httpRequest({
      host: FORWARD_UPSTREAM_HOST,
      port: upstreamPort,
      method: request.method,
      path: request.url,
      headers: forwardedHeaders(request, authority, request.socket.remoteAddress),
    }, (upstreamResponse) => {
      const headers: Record<string, string | string[]> = {}
      for (const [name, value] of Object.entries(upstreamResponse.headers)) {
        if (value === undefined || HOP_BY_HOP.has(name.toLowerCase())) continue
        headers[name] = value
      }
      response.writeHead(upstreamResponse.statusCode ?? 502, headers)
      upstreamResponse.pipe(response)
      upstreamResponse.on('error', () => { response.destroy() })


      response.on('close', () => {
        if (!upstreamResponse.readableEnded) upstream.destroy()
      })
    })
    this.trackUpstream(upstream)
    upstream.on('error', () => {
      if (response.headersSent) {
        response.destroy()
        return
      }
      response.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' })
      response.end('remote-bridge: the LAN forwarder could not reach the loopback listener\n')
    })
    request.on('error', () => { upstream.destroy() })
    request.pipe(upstream)
  }

  private forwardUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer, upstreamPort: number, authority: string): void {
    const upstream = connect(upstreamPort, FORWARD_UPSTREAM_HOST)
    this.sockets.add(upstream)
    const tearDown = (): void => {
      this.sockets.delete(upstream)
      upstream.destroy()
      socket.destroy()
    }
    upstream.on('error', tearDown)
    socket.on('error', tearDown)
    upstream.on('close', () => { socket.destroy() })
    socket.on('close', () => { upstream.destroy() })
    upstream.on('connect', () => {
      upstream.write(forwardedHandshake(request, authority, request.socket.remoteAddress))
      if (head.length > 0) upstream.write(head)
      socket.pipe(upstream)
      upstream.pipe(socket)
    })
  }
}
