import { X509Certificate } from 'node:crypto'
import { createSocket } from 'node:dgram'
import { resolve4 } from 'node:dns/promises'
import { readFileSync, statSync } from 'node:fs'
import type { IncomingMessage } from 'node:http'
import { createServer } from 'node:https'
import { isIPv4 } from 'node:net'
import { isAbsolute } from 'node:path'
import type { Duplex } from 'node:stream'
import { WS_PATH } from '../core/protocol.ts'
import { privateIPv4 } from './lan.ts'
import { directCandidates } from './route-catalog.ts'

const lifetime = 120
const gatewayPort = 5351
type Exchange = (request: Buffer) => Promise<Buffer>

function exchangeAt(local: string, gateway: string): Exchange {
  return request => new Promise((resolve, reject) => {
    const socket = createSocket('udp4')
    let closed = false
    const timer = setTimeout(() => finish(), 2000)
    function finish(reply?: Buffer): void {
      if (closed) return
      closed = true
      clearTimeout(timer)
      socket.close()
      if (reply === undefined) reject(new Error('NAT-PMP gateway unavailable'))
      else resolve(reply)
    }
    socket.on('error', () => finish())
    socket.once('message', reply => finish(reply))
    socket.bind(0, local, () => {
      if (!closed) socket.connect(gatewayPort, gateway, () => { if (!closed) socket.send(request) })
    })
    socket.unref()
  })
}

function checkReply(reply: Buffer, opcode: number, size: number): void {
  if (reply.length !== size || reply[0] !== 0 || reply[1] !== (128 | opcode) || reply.readUInt16BE(2) !== 0) {
    throw new Error('NAT-PMP response rejected')
  }
}

function tcpMapping(localPort: number, publicPort: number, seconds: number): Buffer {
  if (!Number.isInteger(localPort) || localPort <= 0 || localPort > 65535) throw new Error('invalid mapping target')
  const packet = Buffer.alloc(12)
  packet[1] = 2
  packet.writeUInt16BE(localPort, 4)
  packet.writeUInt16BE(publicPort, 6)
  packet.writeUInt32BE(seconds, 8)
  return packet
}

export async function leaseTcpRoute(options: {
  exchange: Exchange
  localPort: number
  preferredPort: number
  hostname: string
  lookup: (hostname: string) => Promise<string[]>
}) {
  const publicReply = await options.exchange(Buffer.from([0, 0]))
  checkReply(publicReply, 0, 12)
  const external = [...publicReply.subarray(8)].join('.')
  if (privateIPv4(external) || /^(?:0|127|169\.254|100\.(?:6[4-9]|[789]\d|1[01]\d|12[0-7])|22[4-9]|2[3-5]\d)\./.test(external)) {
    throw new Error('NAT-PMP returned a non-public address')
  }
  const records = await options.lookup(options.hostname)
  if (records.length !== 1 || records[0] !== external) throw new Error('gateway address does not match DNS')
  const reply = await options.exchange(tcpMapping(options.localPort, options.preferredPort, lifetime))
  checkReply(reply, 2, 16)
  const assigned = reply.readUInt16BE(10)
  const seconds = Math.min(reply.readUInt32BE(12), lifetime)
  if (reply.readUInt16BE(8) !== options.localPort || assigned === 0 || seconds < 30) {
    throw new Error('NAT-PMP TCP lease rejected')
  }
  return { port: assigned, seconds, origin: `wss://${options.hostname}:${assigned}` }
}

interface NatOptions {
  address: string
  env: NodeJS.ProcessEnv
  upgrade: (request: IncomingMessage, socket: Duplex, head: Buffer) => Promise<void>
  log: (message: string) => void
}

export interface MappedRoute {
  origin(): string | undefined
  stop(): void
}

function pem(file: string | undefined): Buffer {
  if (!file || !isAbsolute(file)) throw new Error('expected absolute TLS path')
  const stats = statSync(file)
  if (!stats.isFile() || stats.size > 262144) throw new Error('invalid TLS file')
  return readFileSync(file)
}

export function startMappedRoute(options: NatOptions): MappedRoute | undefined {
  const { address, env, log } = options
  const gateway = env.DSH_REMOTE_NAT_GATEWAY ?? ''
  const hostname = (env.DSH_REMOTE_NAT_HOST ?? '').toLowerCase()
  if (!privateIPv4(address) || !privateIPv4(gateway) || address === gateway ||
      !/^[a-z0-9.-]{1,253}$/.test(hostname) || isIPv4(hostname) ||
      !directCandidates(undefined, 'wss://' + hostname).length) {
    log('automatic TCP mapping requires a private gateway and public DNS host')
    return undefined
  }
  try {
    const cert = pem(env.DSH_REMOTE_NAT_CERT_FILE)
    const leaf = new X509Certificate(cert)
    if (!leaf.checkHost(hostname) || leaf.validFromDate.getTime() > Date.now() || leaf.validToDate.getTime() <= Date.now()) {
      throw new Error('invalid TLS identity')
    }
    const server = createServer({ cert, key: pem(env.DSH_REMOTE_NAT_KEY_FILE), minVersion: 'TLSv1.2',
      handshakeTimeout: 8000, headersTimeout: 8000, requestTimeout: 10_000, maxHeaderSize: 16384,
    }, (_request, response) => { response.writeHead(404, { connection: 'close' }); response.end() })
    const sockets = new Set<Duplex>()
    const exchange = exchangeAt(address, gateway)
    let stopped = false
    let localPort = 0
    let assigned = 0
    let expires = 0
    let timer: NodeJS.Timeout | undefined
    let busy = false
    const release = (): void => {
      if (localPort !== 0) void exchange(tcpMapping(localPort, 0, 0)).catch(() => undefined)
    }
    const stop = (): void => {
      if (stopped) return
      stopped = true
      clearTimeout(timer)
      if (!busy && assigned !== 0) release()
      server.close()
      for (const socket of sockets) socket.destroy()
    }
    const renew = async (): Promise<void> => {
      if (stopped) return
      const start = Date.now()
      let delayMs = 60_000
      busy = true
      try {
        const lease = await leaseTcpRoute({ localPort, preferredPort: assigned, hostname,
          exchange: request => stopped ? Promise.reject(new Error('stopped')) : exchange(request),
          lookup: name => resolve4(name + '.'),
        })
        assigned = lease.port
        expires = Math.min(start + lease.seconds * 1000, leaf.validToDate.getTime())
        delayMs = lease.seconds * 500
      } catch {
        if (expires > 0) log('automatic TCP mapping unavailable; withdrawing direct address')
        expires = 0
      } finally {
        busy = false
        if (stopped) { if (assigned !== 0) release() }
        else {
          timer = setTimeout(() => { void renew() }, delayMs)
          timer.unref()
        }
      }
    }
    server.maxConnections = 64
    server.on('connection', socket => {
      sockets.add(socket)
      socket.once('close', () => { sockets.delete(socket) })
    })
    server.on('upgrade', (request, socket, head) => {
      if (stopped || request.method !== 'GET' || request.url !== WS_PATH || Date.now() >= expires ||
          request.headers.host?.toLowerCase() !== (assigned === 443 ? hostname : `${hostname}:${assigned}`)) {
        socket.destroy()
        return
      }
      void options.upgrade(request, socket, head).catch(() => socket.destroy())
    })
    server.on('error', () => { log('automatic TCP mapping listener unavailable'); stop() })
    server.listen(0, address, () => {
      const bound = server.address()
      if (stopped || !bound || typeof bound === 'string') { stop(); return }
      localPort = bound.port
      void renew()
    })
    server.unref()
    return { origin: () => !stopped && Date.now() < expires ? `wss://${hostname}:${assigned}` : undefined, stop }
  } catch {
    log('automatic TCP mapping disabled; check the TLS identity and private listener configuration')
    return undefined
  }
}
