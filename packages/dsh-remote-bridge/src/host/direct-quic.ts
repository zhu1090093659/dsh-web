import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { isAbsolute } from 'node:path'
import { isIP } from 'node:net'
import type { Hooks, Lane } from './bond-paths.ts'

interface Peer { hooks: Hooks; lane?: Lane }
export interface DesktopQUIC {
  readonly started: Promise<boolean>
  ready(): boolean
  register(hooks: Hooks): { offer: { origin: string; slot: string }; stop(): void } | undefined
  stop(): void
}

// The TLS endpoint is a local child, not an intermediary. Its pipes carry only random slots and sealed packets.
export function startDirectQUIC(env: NodeJS.ProcessEnv, log: (message: string) => void): DesktopQUIC | undefined {
  const bin = env.DSH_REMOTE_QUIC_BIN, cert = env.DSH_REMOTE_QUIC_CERT, key = env.DSH_REMOTE_QUIC_KEY
  const addr = env.DSH_REMOTE_QUIC_ADDR, origin = env.DSH_REMOTE_QUIC_ORIGIN
  if (!bin && !origin && !addr && !cert && !key) return undefined
  const invalid = (): undefined => { log('direct QUIC disabled: check executable, address, HTTPS origin and certificate'); return undefined }
  if (!bin || !cert || !key || !addr || !origin || ![bin, cert, key].every(isAbsolute)) return invalid()
  let url: URL
  try { url = new URL(origin) } catch { return invalid() }
  const host = url.hostname.replace(/^\[|\]$/g, '')
  const port = Number(addr.slice(addr.lastIndexOf(':') + 1))
  if (url.origin !== origin || url.protocol !== 'https:' || url.port === '0' || !host ||
      (!host.includes('.') && !isIP(host)) || !addr.includes(':') || !Number.isInteger(port) || port < 1 || port > 65535) return invalid()
  const peers = new Map<string, Peer>()
  let ready = false, stopped = false, pending = ''
  let child
  try {
    child = spawn(bin, ['direct'], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
      env: { SystemRoot: process.env.SystemRoot, DSH_REMOTE_QUIC_ADDR: addr, DSH_REMOTE_QUIC_HOST: host,
        DSH_REMOTE_QUIC_CERT: cert, DSH_REMOTE_QUIC_KEY: key },
    })
  } catch { return invalid() }
  const io = child
  let settle: (ok: boolean) => void = () => {}
  const started = new Promise<boolean>(resolve => { settle = resolve })
  const timeout = setTimeout(() => stop(true), 8000)
  timeout.unref()
  function stop(failed: boolean): void {
    if (stopped) return
    stopped = true; ready = false; clearTimeout(timeout)
    settle(false)
    if (failed) log('direct QUIC listener unavailable; other routes remain enabled')
    for (const p of peers.values()) if (p.lane) p.hooks.down(p.lane)
    peers.clear(); io.stdin.end()
    if (io.exitCode === null && !io.killed) io.kill()
  }
  const write = (line: string): boolean => {
    if (!ready || !io.stdin.writable || io.stdin.writableLength + line.length > 16 * 1024 * 1024) return false
    io.stdin.write(line + '\n'); return true
  }
  function receive(line: string): void {
    if (!ready && line === 'READY') { ready = true; clearTimeout(timeout); settle(true); return }
    const slot = line.slice(1, 44)
    const peer = peers.get(slot)
    if (!peer) return
    if (line[0] === '+' && !peer.lane) {
      const lane: Lane = { kind: 'quic', send: packet => peer.lane === lane && write('=' + slot + packet),
        stop: () => { peers.delete(slot); if (!write('-' + slot)) stop(true) } }
      peer.lane = lane; peer.hooks.up(lane)
    } else if (line[0] === '-' && peer.lane) {
      peer.hooks.down(peer.lane); delete peer.lane
    } else if (line[0] === '=' && peer.lane) { peer.hooks.receive(peer.lane, line.slice(44)) }
  }
  io.on('error', () => stop(true)); io.on('exit', () => stop(true))
  io.stdin.on('error', () => stop(true)); io.stdout.on('error', () => stop(true))
  io.stdout.setEncoding('utf8')
  io.stdout.on('data', (chunk: string) => {
    if (stopped) return
    pending += chunk
    for (let end = pending.indexOf('\n'); end >= 0; end = pending.indexOf('\n')) {
      receive(pending.slice(0, end)); pending = pending.slice(end + 1)
    }
    if (pending.length > 10 * 1024 * 1024 + 128) stop(true)
  })
  return {
    started,
    ready: () => ready && peers.size < 128,
    register(hooks) {
      const slot = randomBytes(32).toString('base64url')
      if (peers.size >= 128 || !write('+' + slot)) return undefined
      peers.set(slot, { hooks })
      return { offer: { origin, slot }, stop() { if (peers.delete(slot) && !write('-' + slot)) stop(true) } }
    },
    stop: () => stop(false),
  }
}
