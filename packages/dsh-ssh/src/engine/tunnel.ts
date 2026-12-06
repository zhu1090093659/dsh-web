





import { createServer, type Server as NetServer, type Socket } from 'node:net'
import type { TunnelInfo } from '../protocol.ts'
import { acquire, disposeRecord, endRecordChain, type PoolEngine, type PoolRecord } from './connection-pool.ts'


export interface TunnelRecord {
  info: TunnelInfo
  server: NetServer
  alias: string
  /** Pinned pooled connection; sibling tunnels on one alias may share it. */
  record: PoolRecord
  sockets: Set<Socket>

  detachLink?: () => void
}


export interface TunnelEngine extends PoolEngine {
  readonly tunnels: Map<string, TunnelRecord>
  nextTunnelId: number
}


function destroyQuietly(target: { destroy(): void }): void {
  try { target.destroy() } catch { /* already closed */ }
}

/**
 * Idempotently retire a tunnel after its SSH link dies. Registry membership
 * guards late callbacks, and no teardown error may escape a net connection
 * handler because that would terminate the Host process.
 */
function abortTunnel(engine: TunnelEngine, id: string): void {
  try { stopTunnel(engine, id) } catch { /* teardown already in progress */ }
}

/** Start a local port-forward tunnel bound to 127.0.0.1. */
export async function startTunnel(
  engine: TunnelEngine,
  alias: string,
  options: { remotePort: number; remoteHost?: string; localPort?: number },
): Promise<TunnelInfo> {
  if (!Number.isInteger(options.remotePort) || options.remotePort < 1 || options.remotePort > 65535) {
    throw new Error('remotePort must be an integer in 1..65535')
  }
  if (options.localPort !== undefined && (!Number.isInteger(options.localPort) || options.localPort < 1 || options.localPort > 65535)) {
    throw new Error('localPort must be an integer in 1..65535')
  }
  const entry = engine.store.find(alias)
  if (entry === undefined) throw new Error('alias \'' + alias + '\' not found — add it first')
  const remoteHost = options.remoteHost ?? '127.0.0.1'
  const id = 'tun-' + engine.nextTunnelId
  engine.nextTunnelId += 1
  const info: TunnelInfo = {
    id,
    alias,
    localPort: 0,
    remoteHost,
    remotePort: options.remotePort,
    state: 'connecting',
    startedAt: Date.now(),
  }
  // Reuse or recycle the pooled connection so sibling tunnels multiplex without leaking an orphan.
  const existing = engine.pool.get(alias)
  if (existing !== undefined && existing.broken) disposeRecord(engine, alias, existing)
  const record = engine.pool.get(alias) ?? (await acquire(engine, alias))
  const client = record.client
  const sockets = new Set<Socket>()
  // Every path that learns the link died must retire the listener instead of accepting connections it cannot forward.
  const onLinkClosed = (): void => { abortTunnel(engine, id) }
  const detachLink = (): void => { client.off('close', onLinkClosed) }
  const server = createServer((socket) => {
    // Install the socket error handler before opening the channel so early failures stay local.
    socket.on('error', () => { destroyQuietly(socket) })
    sockets.add(socket)
    socket.on('close', () => { sockets.delete(socket) })
    // The link may die after the pool record is read but before this connection.
    if (record.broken) {
      destroyQuietly(socket)
      abortTunnel(engine, id)
      return
    }
    try {
      client.forwardOut('127.0.0.1', 0, remoteHost, options.remotePort, (error, stream) => {
        if (error !== undefined) {
          // A remote channel refusal is the service's answer; keep the tunnel for the next attempt.
          destroyQuietly(socket)
          return
        }
        if (socket.destroyed) {
          try { stream.close() } catch { /* gone */ }
          destroyQuietly(stream)
          return
        }
        // Close or channel error tears down the pair; a socket error reaches the same cleanup through close.
        const destroy = (): void => {
          destroyQuietly(socket)
          try { stream.close() } catch { /* gone */ }
        }
        stream.on('error', destroy)
        stream.on('close', destroy)
        socket.on('close', destroy)
        stream.pipe(socket).pipe(stream)
      })
    } catch {
      // ssh2 throws `Not connected` from forwardOut; an escaping exception would terminate the Host process.
      destroyQuietly(socket)
      abortTunnel(engine, id)
    }
  })
  // Guard the pooled record from sweeping and sibling teardown while the listener binds.
  record.inFlight += 1
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(options.localPort ?? 0, '127.0.0.1', () => {
        server.removeListener('error', reject)
        resolve()
      })
    })
  } catch (error) {
    record.inFlight -= 1
    // Roll back an unused connection instead of leaving an unpinned orphan.
    if (!record.pinned && record.inFlight === 0) disposeRecord(engine, alias, record)
    throw error
  }
  record.pinned = true
  record.inFlight -= 1
  server.on('error', () => { abortTunnel(engine, id) })
  const address = server.address()
  info.localPort = typeof address === 'object' && address !== null ? address.port : 0
  info.state = 'forwarding'
  engine.tunnels.set(id, { info, server, alias, record, sockets, detachLink })
  // Retire the listener on link death so it cannot outlive the connection it forwards through.
  client.once('close', onLinkClosed)
  if (record.broken) {
    // A close emitted during binding is already gone, so the broken flag is the only remaining signal.
    info.state = 'failed'
    info.error = 'ssh link closed while the tunnel was starting'
    abortTunnel(engine, id)
  }
  return info
}


export function listTunnels(engine: TunnelEngine): TunnelInfo[] {
  return [...engine.tunnels.values()].map(tunnel => ({ ...tunnel.info }))
}


export function stopTunnel(engine: TunnelEngine, id: string): boolean {
  const tunnel = engine.tunnels.get(id)
  if (tunnel === undefined) return false
  engine.tunnels.delete(id)
  // Detach the link hook first because one pooled client outlives many tunnels.
  try { tunnel.detachLink?.() } catch { /* already detached */ }
  try { tunnel.server.close() } catch { /* already closed */ }
  for (const socket of tunnel.sockets) {
    destroyQuietly(socket)
  }
  tunnel.sockets.clear()
  // Release a shared pinned record only after its last tunnel; end a record the pool already replaced directly.
  const shared = [...engine.tunnels.values()].some(candidate => candidate.record === tunnel.record)
  if (!shared) {
    if (engine.pool.get(tunnel.alias) === tunnel.record) {
      if (!tunnel.record.broken && tunnel.record.inFlight > 0) {
        tunnel.record.pinned = false
        tunnel.record.idleAt = Date.now()
      } else {
        disposeRecord(engine, tunnel.alias, tunnel.record)
      }
    } else {
      endRecordChain(tunnel.record)
    }
  }
  return true
}


export function stopAllTunnels(engine: TunnelEngine, alias?: string): number {
  let count = 0
  for (const [id, tunnel] of [...engine.tunnels]) {
    if (alias === undefined || tunnel.alias === alias) {
      stopTunnel(engine, id)
      count += 1
    }
  }
  return count
}