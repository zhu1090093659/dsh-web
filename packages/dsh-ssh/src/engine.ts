







import type { ClusterResult, ExecResult, SshHostSummary, TestResult, TransferProgress, TunnelInfo } from './protocol.ts'
import type { HostStore } from './store.ts'
import {
  DEFAULTS,
  execCommand,
  disposeRecord,
  invalidateAlias,
  markPoolDisposed,
  sweepPool,
  type EngineOptions,
  type KeyboardInteractiveHandler,
  type PoolRecord,
} from './engine/connection-pool.ts'
import { openShell, type ShellSession } from './engine/pty.ts'
import { download, ls, upload } from './engine/sftp.ts'
import { listTunnels, startTunnel, stopAllTunnels, stopTunnel, type TunnelRecord } from './engine/tunnel.ts'
import { cluster } from './engine/cluster.ts'
import { execStreamCommand, openExecChannelCommand, type ExecChannel, type OpenExecChannelOptions, type StreamExecOptions, type StreamExecResult } from './engine/stream-exec.ts'

export type { EngineOptions, KeyboardInteractiveHandler } from './engine/connection-pool.ts'
export type { ShellSession } from './engine/pty.ts'
export type { PoolRecord } from './engine/connection-pool.ts'
export type { TunnelRecord } from './engine/tunnel.ts'
export type { StreamExecOptions, StreamExecResult } from './engine/stream-exec.ts'
export type { ExecChannel, OpenExecChannelOptions } from './engine/stream-exec.ts'





export class SshEngine {
  readonly store: HostStore
  readonly opts: Required<EngineOptions>
  readonly pool = new Map<string, PoolRecord>()
  readonly acquireQueue = new Map<string, Promise<PoolRecord>>()
  readonly tunnels = new Map<string, TunnelRecord>()
  nextTunnelId = 1
  private sweepTimer: NodeJS.Timeout | undefined





  constructor(store: HostStore, options?: EngineOptions) {
    this.store = store
    this.opts = { ...DEFAULTS, ...options }
    this.sweepTimer = setInterval(() => sweepPool(this), Math.max(10_000, this.opts.idleTimeoutMs / 4))
    this.sweepTimer.unref?.()
  }

  /** Apply the pre-ready ceiling to future connects; pooled connections keep serving until they reconnect. */
  setConnectTimeout(timeoutMs: number): void {
    this.opts.connectTimeoutMs = timeoutMs
  }



  /** Secret-free host list, optionally filtered by query. */
  list(query?: string): SshHostSummary[] {
    return this.store.listSummaries(query)
  }


  find(alias: string): SshHostSummary | undefined {
    return this.store.findSummary(alias)
  }




  async exec(alias: string, command: string, timeoutMs?: number, signal?: AbortSignal): Promise<ExecResult> {
    return execCommand(this, alias, command, timeoutMs, signal)
  }

  async execStream(alias: string, command: string, options?: StreamExecOptions): Promise<StreamExecResult> {
    return execStreamCommand(this, alias, command, options)
  }

  async openExecChannel(alias: string, command: string, options?: OpenExecChannelOptions): Promise<ExecChannel> {
    return openExecChannelCommand(this, alias, command, options)
  }


  async cluster(options: {
    command: string
    aliases?: string[]
    environment?: string
    tags?: string[]
    timeoutMs?: number
    maxWorkers?: number
    signal?: AbortSignal
  }): Promise<ClusterResult[]> {
    return cluster(this, options)
  }



  /** Open a PTY shell on a standalone connection outside the pool. */
  async openShell(
    alias: string,
    size: { cols: number; rows: number },
    onKeyboardInteractive?: KeyboardInteractiveHandler,
  ): Promise<ShellSession> {
    return openShell(this, alias, size, onKeyboardInteractive)
  }




  async upload(alias: string, localPath: string, remotePath: string, recursive: boolean, onProgress?: (progress: TransferProgress) => void): Promise<{ bytes: number; files: number }> {
    return upload(this, alias, localPath, remotePath, recursive, onProgress)
  }


  async download(alias: string, remotePath: string, localPath: string, onProgress?: (progress: TransferProgress) => void, maxBytes?: number): Promise<{ bytes: number }> {
    return download(this, alias, remotePath, localPath, onProgress, maxBytes)
  }


  async ls(alias: string, path: string): Promise<import('./protocol.ts').RemoteDirEntry[]> {
    return ls(this, alias, path)
  }



  /** Start a local port-forward tunnel bound to 127.0.0.1. */
  async startTunnel(alias: string, options: { remotePort: number; remoteHost?: string; localPort?: number }): Promise<TunnelInfo> {
    return startTunnel(this, alias, options)
  }


  listTunnels(): TunnelInfo[] {
    return listTunnels(this)
  }


  stopTunnel(id: string): boolean {
    return stopTunnel(this, id)
  }


  stopAllTunnels(alias?: string): number {
    return stopAllTunnels(this, alias)
  }

  /** Stop tunnels and close the pooled connection so deleted or changed hosts cannot keep stale authentication. */
  dropAlias(alias: string): void {
    invalidateAlias(this, alias)
    stopAllTunnels(this, alias)
    disposeRecord(this, alias)
  }




  async test(alias: string): Promise<TestResult> {
    const started = Date.now()
    try {
      const result = await this.exec(alias, 'echo ok', 10_000)
      return result.success
        ? { ok: true, latencyMs: result.durationMs }
        : { ok: false, latencyMs: result.durationMs, error: 'remote exit code ' + result.exitCode }
    } catch (error) {
      return { ok: false, latencyMs: Date.now() - started, error: error instanceof Error ? error.message : String(error) }
    }
  }


  dispose(): void {
    markPoolDisposed(this)
    if (this.sweepTimer !== undefined) clearInterval(this.sweepTimer)
    for (const id of [...this.tunnels.keys()]) stopTunnel(this, id)
    for (const alias of [...this.pool.keys()]) disposeRecord(this, alias)
  }
}
