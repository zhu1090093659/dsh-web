import { createSocket } from 'node:dgram'
import { isIPv4 } from 'node:net'

const multicast = '224.0.0.251'
const port = 5353
const service = '_whale-remote._tcp.local'

export interface DiscoveryEndpoint {
  readonly address: string
  readonly port: number
  readonly identity: string
}

function label(value: string): Buffer {
  const payload = Buffer.from(value, 'ascii')
  return Buffer.concat([Buffer.from([payload.length]), payload])
}

function name(value: string): Buffer {
  return Buffer.concat([...value.split('.').map(label), Buffer.alloc(1)])
}

function record(owner: string, type: number, ttl: number, data: Buffer): Buffer {
  const header = Buffer.alloc(10)
  header.writeUInt16BE(type, 0)
  header.writeUInt16BE(type === 12 ? 1 : 0x8001, 2)
  header.writeUInt32BE(ttl, 4)
  header.writeUInt16BE(data.length, 8)
  return Buffer.concat([name(owner), header, data])
}

export function discoveryPacket(endpoint: DiscoveryEndpoint, ttl = 60): Buffer {
  if (!isIPv4(endpoint.address) || !/^[A-Za-z0-9_-]{43}$/.test(endpoint.identity) ||
    !Number.isInteger(endpoint.port) || endpoint.port < 1 || endpoint.port > 65535) throw new Error('invalid discovery endpoint')
  const suffix = Buffer.from(endpoint.identity, 'base64url').subarray(0, 8).toString('hex')
  const instance = 'Whale-' + suffix + '.' + service
  const hostname = 'whale-' + suffix + '.local'
  const srv = Buffer.alloc(6)
  srv.writeUInt16BE(endpoint.port, 4)
  return Buffer.concat([
    Buffer.from([0, 0, 0x84, 0, 0, 0, 0, 4, 0, 0, 0, 0]),
    record(service, 12, ttl, name(instance)),
    record(instance, 33, ttl, Buffer.concat([srv, name(hostname)])),
    record(instance, 16, ttl, Buffer.concat([label('v=1'), label('hostIdentity=' + endpoint.identity)])),
    record(hostname, 1, ttl, Buffer.from(endpoint.address.split('.').map(Number))),
  ])
}

export function advertiseRoute(endpoint: DiscoveryEndpoint, log: (message: string) => void): () => void {
  const socket = createSocket({ type: 'udp4', reuseAddr: true })
  const packet = discoveryPacket(endpoint)
  const query = name(service)
  let closed = false
  let ready = false
  let timer: NodeJS.Timeout | undefined
  let last = 0
  const broadcast = (): void => {
    if (!ready || closed || Date.now() - last < 1000) return
    last = Date.now()
    socket.send(packet, port, multicast)
  }
  const stop = (): void => {
    if (closed) return
    closed = true
    clearInterval(timer)
    if (ready) socket.send(discoveryPacket(endpoint, 0), port, multicast)
    socket.close()
  }
  const failed = (): void => {
    if (closed) return
    log('LAN discovery unavailable; encrypted route lookup remains available')
    stop()
  }
  socket.on('error', failed)
  socket.on('message', data => {
    if (data.length >= 12 && data.length <= 4096 && (data.readUInt16BE(2) & 0xf800) === 0 &&
      data.readUInt16BE(4) > 0 && data.includes(query, 12)) broadcast()
  })
  socket.bind(port, () => {
    if (closed) return
    try {
      socket.setMulticastInterface(endpoint.address)
      socket.addMembership(multicast, endpoint.address)
      socket.setMulticastTTL(255)
      ready = true
      broadcast()
      timer = setInterval(broadcast, 30_000)
      timer.unref()
    } catch { failed() }
  })
  socket.unref()
  return stop
}
