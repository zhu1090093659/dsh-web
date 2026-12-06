/**
 * Real sockets pin the public boundary: only /ios/v1 upgrades cross the gate,
 * and the gate rewrites Host to its loopback authority.
 */
import { createServer, type IncomingMessage } from 'node:http'
import { connect, type AddressInfo } from 'node:net'
import type { Duplex } from 'node:stream'
import { afterEach, describe, expect, it } from 'vitest'
import { INGRESS_NOT_FOUND_BODY, createIngressGate } from '../src/host/ingress-gate.ts'
import { LanForwarder } from '../src/host/lan-forward.ts'

const cleanups: (() => Promise<void> | void)[] = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

interface FakeWebServer {
  port: number
  connections: () => number
  upgrades: IncomingMessage[]
}

async function fakeWebServer(): Promise<FakeWebServer> {
  let connections = 0
  const upgrades: IncomingMessage[] = []
  const held = new Set<Duplex>()
  const server = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/plain' })
    response.end('web-server')
  })
  server.on('connection', () => { connections += 1 })
  server.on('upgrade', (request, socket) => {
    upgrades.push(request)
    held.add(socket)
    socket.on('close', () => { held.delete(socket) })
    socket.end('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n')
  })
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
  cleanups.push(() => new Promise<void>((resolve) => {
    for (const socket of held) socket.destroy()
    held.clear()
    server.closeAllConnections?.()
    server.close(() => { resolve() })
  }))
  return { port: (server.address() as AddressInfo).port, connections: () => connections, upgrades }
}

async function gateBehindForwarder(): Promise<{ upstream: FakeWebServer; forwardPort: number }> {
  const upstream = await fakeWebServer()
  const gate = createIngressGate({ upstreamHost: '127.0.0.1', upstreamPort: upstream.port })
  const started = await gate.start()
  cleanups.push(() => { gate.stop() })
  const forwarder = new LanForwarder()
  cleanups.push(() => forwarder.stop())
  const state = await forwarder.start('127.0.0.1', 0, started.port)
  expect(state.listening).toBe(true)
  return { upstream, forwardPort: state.port as number }
}

function plainRequest(port: number, path: string): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const socket = connect({ host: '127.0.0.1', port }, () => {
      socket.write('GET ' + path + ' HTTP/1.1\r\nHost: 192.168.1.5:' + String(port) + '\r\nConnection: close\r\n\r\n')
    })
    let text = ''
    socket.on('data', (chunk) => { text += chunk.toString('latin1') })
    socket.on('error', reject)
    socket.on('close', () => { resolve(text) })
  })
}

function upgradeRequest(port: number, path: string): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const socket = connect({ host: '127.0.0.1', port }, () => {
      socket.write('GET ' + path + ' HTTP/1.1\r\nHost: 192.168.1.5:' + String(port)
        + '\r\nUpgrade: websocket\r\nConnection: Upgrade'
        + '\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ=='
        + '\r\nSec-WebSocket-Version: 13\r\n\r\n')
    })
    let text = ''
    socket.on('data', (chunk) => {
      text += chunk.toString('latin1')
      if (text.includes('\r\n')) {
        socket.destroy()
        resolve(text.slice(0, text.indexOf('\r\n')))
      }
    })
    socket.on('error', reject)
  })
}

describe('转发器把公网面钉在闸门上', () => {
  it('operator: 非 /ios/v1 的请求在闸门被 404，webServer 一个连接都没有', async () => {
    // Given a forwarder whose upstream is the gate
    const { upstream, forwardPort } = await gateBehindForwarder()
    // When a LAN client asks for a path the bridge does not serve
    const answer = await plainRequest(forwardPort, '/api/pair/status?x=1')
    // Then the gate refused it itself
    expect(answer.startsWith('HTTP/1.1 404')).toBe(true)
    expect(answer).toContain(INGRESS_NOT_FOUND_BODY)
    expect(upstream.connections()).toBe(0)
  })

  it('operator: /ios/v1 的升级穿过去，Host 被改写成闸门拨的回环权威', async () => {
    // Given the same chain
    const { upstream, forwardPort } = await gateBehindForwarder()
    // When the phone's upgrade arrives at the forwarder
    const status = await upgradeRequest(forwardPort, '/ios/v1')
    // Then the host's upgrade surface answered it
    expect(status).toBe('HTTP/1.1 101 Switching Protocols')
    expect(upstream.connections()).toBe(1)
    expect(upstream.upgrades).toHaveLength(1)
    expect(upstream.upgrades[0]?.url).toBe('/ios/v1')
    expect(upstream.upgrades[0]?.headers.host).toBe('127.0.0.1:' + String(upstream.port))
  })
})
