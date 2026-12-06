/**
 * The fake client reproduces ssh2 on a dead link: forwardOut throws
 * `Not connected` synchronously, and transport close emits `close`.
 */

import { connect, Socket } from 'node:net'
import { Duplex } from 'node:stream'
import { EventEmitter } from 'node:events'
import { describe, expect, it } from 'vitest'
import type { Client } from 'ssh2'
import { DEFAULTS, type PoolRecord } from '../src/engine/connection-pool.ts'
import { listTunnels, startTunnel, stopTunnel, type TunnelEngine, type TunnelRecord } from '../src/engine/tunnel.ts'
import type { HostStore } from '../src/store.ts'

const ALIAS = 'db-host'


type LinkMode =

  | 'healthy'
  /** ssh2 1.17 behaviour on a dead link: forwardOut throws synchronously. */
  | 'throw'
  /** The remote service refuses the channel: the callback reports an error. */
  | 'refused'

/** EventEmitter client that records forwarded bytes and observes link close without a server. */
class FakeClient extends EventEmitter {

  readonly channelRequests: Array<{ remoteHost: string; remotePort: number }> = []

  readonly forwarded: string[] = []

  ended = 0

  closedChannels = 0

  mode: LinkMode
  /** Defer forwardOut callbacks to simulate a socket closing before channel open. */
  deferChannelCallback = false
  pendingChannelCallbacks: Array<() => void> = []
  private readonly waiting: Array<(payload: string) => void> = []

  constructor(mode: LinkMode) {
    super()
    this.mode = mode
  }

  forwardOut(
    _srcIP: string,
    _srcPort: number,
    remoteHost: string,
    remotePort: number,
    cb: (error: Error | undefined, stream?: Duplex) => void,
  ): void {
    this.channelRequests.push({ remoteHost, remotePort })
    if (this.mode === 'throw') throw new Error('Not connected')
    if (this.mode === 'refused') {
      cb(new Error('connect failed: Connection refused'))
      return
    }
    const deliver = (): void => { cb(undefined, this.remoteChannel()) }
    if (this.deferChannelCallback) this.pendingChannelCallbacks.push(deliver)
    else deliver()
  }

  end(): void {
    this.ended += 1
  }


  private remoteChannel(): Duplex {
    const channel = new Duplex({
      read() { /* the remote side never speaks in this fixture */ },
      write: (chunk: Buffer, _encoding, done) => {
        const payload = chunk.toString('utf8')
        this.forwarded.push(payload)
        for (const resolve of this.waiting.splice(0)) resolve(payload)
        done()
      },
    }) as Duplex & { close: () => void }
    let closed = false
    const markClosed = (): void => {
      if (closed) return
      closed = true
      this.closedChannels += 1
    }
    channel.close = () => {
      markClosed()
      channel.destroy()
    }
    channel.on('close', markClosed)
    return channel
  }


  nextForwarded(): Promise<string> {
    const pending = this.forwarded.shift()
    if (pending !== undefined) return Promise.resolve(pending)
    return new Promise<string>((resolve) => { this.waiting.push(resolve) })
  }
}

/** Registration hook reaches the only deterministic window between listener bind and registry write. */
class HookedTunnels extends Map<string, TunnelRecord> {
  constructor(private readonly onRegister: () => void) {
    super()
  }

  override set(key: string, value: TunnelRecord): this {
    this.onRegister()
    return super.set(key, value)
  }
}


function tunnelEngine(client: FakeClient, onRegister?: () => void): { engine: TunnelEngine; record: PoolRecord } {
  const record: PoolRecord = { client: client as unknown as Client, hops: [], idleAt: 0, pinned: false, broken: false, inFlight: 0 }
  const engine: TunnelEngine = {
    store: { find: () => ({ alias: ALIAS }) } as unknown as HostStore,
    opts: { ...DEFAULTS },
    pool: new Map([[ALIAS, record]]),
    acquireQueue: new Map(),
    tunnels: new HookedTunnels(onRegister ?? (() => { /* no hook */ })),
    nextTunnelId: 1,
  }
  return { engine, record }
}


function probeLocalPort(port: number, payload?: string): Promise<{ received: string; settled: 'closed' | 'refused' }> {
  return new Promise((resolve) => {
    const socket = connect(port, '127.0.0.1')
    let received = ''
    let settled = false
    const finish = (outcome: 'closed' | 'refused'): void => {
      if (settled) return
      settled = true
      socket.destroy()
      resolve({ received, settled: outcome })
    }
    socket.on('connect', () => {
      // A removed listener refuses the next probe with ECONNREFUSED.
      if (payload !== undefined) socket.write(payload)
    })
    socket.on('data', (chunk: Buffer) => { received += chunk.toString('utf8') })
    socket.on('error', (error: NodeJS.ErrnoException) => {
      finish(error.code === 'ECONNREFUSED' ? 'refused' : 'closed')
    })
    socket.on('close', () => { finish('closed') })
  })
}

describe('tunnel dead link', () => {
  it('operator: a connection to a tunnel whose link throws Not connected is dropped and the tunnel retires', async () => {




    // Given a tunnel whose pooled link reports the dead connection by throwing
    // out of forwardOut, When the operator connects to the local port, Then the
    // out of forwardOut, When the operator connects to the local port, Then the
    const client = new FakeClient('throw')
    const { engine } = tunnelEngine(client)
    const tunnel = await startTunnel(engine, ALIAS, { remotePort: 5432 })

    expect(await probeLocalPort(tunnel.localPort, 'select 1')).toEqual({ received: '', settled: 'closed' })
    expect(listTunnels(engine)).toHaveLength(0)

    expect(await probeLocalPort(tunnel.localPort)).toEqual({ received: '', settled: 'refused' })
  })

  it('operator: a link already marked broken at connect time never opens a channel', async () => {



    // Given a tunnel whose link died between the record lookup and the local
    // connection, When the operator connects, Then the tunnel is refused and
    // connection, When the operator connects, Then the tunnel is refused and
    const client = new FakeClient('healthy')
    const { engine, record } = tunnelEngine(client)
    const tunnel = await startTunnel(engine, ALIAS, { remotePort: 5432 })
    record.broken = true

    expect(await probeLocalPort(tunnel.localPort, 'select 1')).toEqual({ received: '', settled: 'closed' })
    expect(client.channelRequests).toEqual([])
    expect(listTunnels(engine)).toHaveLength(0)
  })

  it('operator: a tunnel retires by itself when its SSH link closes', async () => {



    // Given a forwarding tunnel, When the SSH transport closes, Then the
    // Given a forwarding tunnel, When the SSH transport closes, Then the
    // Given a forwarding tunnel, When the SSH transport closes, Then the
    const client = new FakeClient('healthy')
    const { engine } = tunnelEngine(client)
    const tunnel = await startTunnel(engine, ALIAS, { remotePort: 5432 })
    expect(listTunnels(engine)).toHaveLength(1)

    client.emit('close')

    expect(listTunnels(engine)).toHaveLength(0)
    expect(engine.pool.has(ALIAS)).toBe(false)
    expect(await probeLocalPort(tunnel.localPort)).toEqual({ received: '', settled: 'refused' })
  })

  it('operator: sibling tunnels sharing one connection all retire when that link closes', async () => {



    // Given two tunnels multiplexing over one pooled connection, When the
    // Given two tunnels multiplexing over one pooled connection, When the
    // link closes, Then both tunnels retire and the connection is released
    const client = new FakeClient('healthy')
    const { engine } = tunnelEngine(client)
    await startTunnel(engine, ALIAS, { remotePort: 5432 })
    await startTunnel(engine, ALIAS, { remotePort: 3306 })
    expect(listTunnels(engine)).toHaveLength(2)

    client.emit('close')

    expect(listTunnels(engine)).toHaveLength(0)
    expect(client.ended).toBe(1)
  })

  it('operator: a refused remote channel drops one connection and leaves the tunnel forwarding', async () => {



    // Given a live link whose remote service refuses the channel, When the
    // Given a live link whose remote service refuses the channel, When the
    // operator connects, Then that one connection is dropped, the tunnel stays
    const client = new FakeClient('refused')
    const { engine } = tunnelEngine(client)
    const tunnel = await startTunnel(engine, ALIAS, { remotePort: 5432 })

    expect(await probeLocalPort(tunnel.localPort, 'select 1')).toEqual({ received: '', settled: 'closed' })
    expect(listTunnels(engine)).toEqual([expect.objectContaining({ id: tunnel.id, state: 'forwarding' })])

    client.mode = 'healthy'
    const socket = connect(tunnel.localPort, '127.0.0.1')
    socket.on('error', () => { /* the channel sink never fails */ })
    socket.on('connect', () => { socket.write('select 2') })
    expect(await client.nextForwarded()).toBe('select 2')
    socket.destroy()
    expect(listTunnels(engine)).toHaveLength(1)
  })

  it('operator: a link that dies while the listener binds reports a failed start', async () => {



    // Given a link that dies in the window between binding the local listener
    // and registering the tunnel, When the operator starts the tunnel, Then the
    // and registering the tunnel, When the operator starts the tunnel, Then the
    const client = new FakeClient('healthy')
    const { engine, record } = tunnelEngine(client, () => { record.broken = true })

    const tunnel = await startTunnel(engine, ALIAS, { remotePort: 5432 })

    expect(tunnel.state).toBe('failed')
    expect(tunnel.error).toContain('ssh link closed')
    expect(listTunnels(engine)).toHaveLength(0)
    expect(engine.pool.has(ALIAS)).toBe(false)
  })

  it('operator: a healthy tunnel keeps forwarding and a manual stop leaves no link hook behind', async () => {



    // Given a live link, When the operator forwards through the tunnel and then
    // Given a live link, When the operator forwards through the tunnel and then
    // Given a live link, When the operator forwards through the tunnel and then
    const client = new FakeClient('healthy')
    const { engine } = tunnelEngine(client)
    const tunnel = await startTunnel(engine, ALIAS, { remotePort: 5432 })

    const socket = connect(tunnel.localPort, '127.0.0.1')
    socket.on('error', () => { /* the channel sink never fails */ })
    socket.on('connect', () => { socket.write('select 1') })
    expect(await client.nextForwarded()).toBe('select 1')
    socket.destroy()

    expect(stopTunnel(engine, tunnel.id)).toBe(true)
    expect(listTunnels(engine)).toHaveLength(0)
    expect(engine.pool.has(ALIAS)).toBe(false)


    expect(client.listenerCount('close')).toBe(0)
  })

  it('operator: closes remote forwardOut channel if the local socket destroyed before callback arrived', async () => {

    // Given a healthy tunnel whose forwardOut callback resolves after the local socket disconnects
    const client = new FakeClient('healthy')
    client.deferChannelCallback = true
    const { engine } = tunnelEngine(client)
    const tunnel = await startTunnel(engine, ALIAS, { remotePort: 5432 })


    // When a local client connects, triggers forwardOut, and the server socket finishes closing before deliver
    const socket = connect(tunnel.localPort, '127.0.0.1')
    socket.on('error', () => { /* expected close */ })
    await new Promise<void>((resolve) => { socket.once('connect', resolve) })
    await new Promise<void>((resolve) => {
      const check = () => {
        if (client.pendingChannelCallbacks.length > 0) resolve()
        else setImmediate(check)
      }
      setImmediate(check)
    })
    const serverSocket = [...engine.tunnels.get(tunnel.id)!.sockets][0]!
    const serverSocketClosed = new Promise<void>((resolve) => {
      if (serverSocket.destroyed) resolve()
      else serverSocket.once('close', () => { resolve() })
    })
    socket.destroy()
    await serverSocketClosed
    for (const deliver of client.pendingChannelCallbacks.splice(0)) deliver()


    // Then the delivered remote channel is closed immediately instead of leaking
    expect(client.closedChannels).toBe(1)
    expect(stopTunnel(engine, tunnel.id)).toBe(true)
  })

  it('operator: a local socket error before the channel opens only closes that connection', async () => {

    // Given a local connection with a pending SSH channel request
    const client = new FakeClient('healthy')
    client.deferChannelCallback = true
    const { engine } = tunnelEngine(client)
    const tunnel = await startTunnel(engine, ALIAS, { remotePort: 5432 })
    const listener = engine.tunnels.get(tunnel.id)!.server
    const socket = new Socket()
    try {
      listener.emit('connection', socket)
      expect(client.pendingChannelCallbacks).toHaveLength(1)


      // When the accepted socket errors before the channel is delivered
      const error = Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' })
      expect(() => { socket.emit('error', error) }).not.toThrow()
      expect(socket.destroyed).toBe(true)
      for (const deliver of client.pendingChannelCallbacks.splice(0)) deliver()


      // Then the late channel is closed and the tunnel remains available
      expect(client.closedChannels).toBe(1)
      expect(listener.listening).toBe(true)
      expect(listTunnels(engine)).toEqual([expect.objectContaining({ id: tunnel.id, state: 'forwarding' })])
    } finally {
      stopTunnel(engine, tunnel.id)
    }
  })

  it('operator: stopping a tunnel while in-flight work shares the pooled link unpins without ending it', async () => {

    // Given a healthy tunnel whose pooled record currently serves in-flight exec/SFTP work
    const client = new FakeClient('healthy')
    const { engine, record } = tunnelEngine(client)
    const tunnel = await startTunnel(engine, ALIAS, { remotePort: 5432 })
    expect(record.pinned).toBe(true)
    record.inFlight = 1


    // When the operator stops the tunnel
    expect(stopTunnel(engine, tunnel.id)).toBe(true)


    // Then the tunnel leaves the registry and unpins the connection without killing active work
    expect(listTunnels(engine)).toHaveLength(0)
    expect(record.pinned).toBe(false)
    expect(client.ended).toBe(0)
    expect(engine.pool.get(ALIAS)).toBe(record)
  })
})
