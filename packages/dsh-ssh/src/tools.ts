





import { defineTool } from '@deepseek-ai/dsh-tools'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { SshEngine } from './engine.ts'
import { hasClusterSelector } from './engine/cluster.ts'
import type { ClusterResult, ExecResult, SshAuthKind, SshHostSummary, TunnelInfo } from './protocol.ts'
import { OverflowStore, tailBoundUtf8 } from './engine/overflow-store.ts'


function text(value: string): ContentBlock[] {
  return [{ type: 'text', text: value }]
}

/** Agent host row; ProxyCommand is reduced to a boolean because its text may embed credentials. */
export interface AgentHostRow {
  alias: string
  host: string
  port: number
  user: string
  auth: SshAuthKind
  keyReady: boolean
  proxyJump: string[]
  proxyCommandConfigured: boolean
  forwardAgent: boolean
  description?: string
  environment?: string
  tags: string[]
  location?: string
  createdAt: number
  updatedAt: number
}


export function toAgentHostRow(host: SshHostSummary): AgentHostRow {
  const { proxyCommand, ...rest } = host
  return { ...rest, proxyCommandConfigured: proxyCommand !== undefined }
}


function renderHosts(hosts: AgentHostRow[]): string {
  if (hosts.length === 0) return 'no hosts configured'
  const rows = hosts.map(host => [
    host.alias,
    host.host,
    String(host.port),
    host.user,
    host.auth,
    host.proxyJump.length > 0 ? 'jump:' + host.proxyJump.join(',') : host.proxyCommandConfigured ? 'proxy-command' : '-',
    // Show the security-relevant forwarding opt-in in the model-facing table.
    host.forwardAgent ? 'yes' : '-',
    host.environment ?? '-',
    (host.tags.length > 0 ? host.tags.join(',') : '-'),
    host.description ?? '',
  ].join(' | '))
  return ['alias | host | port | user | auth | proxy | forward | environment | tags | description', '--- | --- | --- | --- | --- | --- | --- | --- | --- | ---', ...rows].join('\n')
}

export const SSH_EXEC_INLINE_MAX_BYTES = 64 * 1024

export interface SshOutputToolOptions {
  readonly maxInlineBytes?: number
  readonly overflowStore?: OverflowStore
}

type ExecToolValue = ExecResult & { overflowPath?: string }
type ClusterToolRow = ClusterResult & { overflowPath?: string; truncated?: boolean }

function inlineBudgetOf(options?: SshOutputToolOptions): number {
  const value = options?.maxInlineBytes ?? SSH_EXEC_INLINE_MAX_BYTES
  return Number.isFinite(value) ? Math.max(64, Math.floor(value)) : SSH_EXEC_INLINE_MAX_BYTES
}

function toolCallIdOf(exec: unknown): string | undefined {
  const id = (exec as { callId?: unknown } | undefined)?.callId
  return typeof id === 'string' && id !== '' ? id : undefined
}

function storeFor(holder: { current?: OverflowStore }, options?: SshOutputToolOptions): OverflowStore {
  if (options?.overflowStore !== undefined) return options.overflowStore
  holder.current ??= new OverflowStore({ labelPrefix: 'dsh-ssh' })
  return holder.current
}

function renderExec(result: ExecResult): string {
  const marker = result.timedOut
    ? '[timed out]'
    : `[exit code: ${result.exitCode ?? 'null'}]`
  const parts = [marker]
  if (result.stdout !== '') parts.push('stdout:\n' + result.stdout)
  if (result.stderr !== '') parts.push('stderr:\n' + result.stderr)
  if (result.truncated === true) {
    parts.push((result as ExecToolValue).overflowPath !== undefined
      ? `[output truncated; full captured output saved on the DSH host: ${(result as ExecToolValue).overflowPath}]`
      : '[output truncated; overflow file unavailable]')
  }
  if (result.error !== undefined) parts.push('error: ' + result.error)
  parts.push(`duration: ${result.durationMs} ms`)
  return parts.join('\n')
}


function renderCluster(results: ClusterResult[]): string {
  if (results.length === 0) return 'no hosts matched'
  return results.map(result => {
    const status = result.ok ? 'ok' : result.timedOut === true ? 'timed out' : 'failed'
    const tail = result.error !== undefined ? ' (' + result.error + ')' : ''
    const pointer = (result as ClusterToolRow).overflowPath !== undefined
      ? ` (full captured output on DSH host: ${(result as ClusterToolRow).overflowPath})`
      : result.truncated === true ? ' (output truncated; overflow file unavailable)' : ''
    return `${result.alias}: ${status} [exit code: ${result.exitCode ?? 'null'}]${tail}${pointer}`
  }).join('\n')
}


const TUNNEL_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    id: { type: 'string', required: true },
    alias: { type: 'string', required: true },
    localPort: { type: 'integer', required: true },
    remoteHost: { type: 'string', required: true },
    remotePort: { type: 'integer', required: true },
    state: { type: 'string', enum: ['forwarding', 'connecting', 'failed'], required: true },
    error: { type: 'string' },
    startedAt: { type: 'integer', required: true },
  },
} as const

function renderTunnel(tunnel: TunnelInfo): string {
  return `${tunnel.id} ${tunnel.alias} 127.0.0.1:${tunnel.localPort} -> ${tunnel.remoteHost}:${tunnel.remotePort} [${tunnel.state}]`
}


export function sshListTool(engine: SshEngine) {
  return defineTool({
    name: 'ssh_list',
    host: 'independent',
    description: 'List configured SSH hosts (alias, host, user, auth, agent forwarding, environment, tags, description). Use ssh_exec etc. with the alias.',
    parameters: {
      query: { type: 'string', description: 'Optional fuzzy match against alias, description, host, and tags.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          hosts: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                alias: { type: 'string', required: true },
                host: { type: 'string', required: true },
                port: { type: 'integer', required: true },
                user: { type: 'string', required: true },
                auth: { type: 'string', enum: ['key', 'password', 'agent'], required: true },
                keyReady: { type: 'boolean', required: true },
                proxyJump: { type: 'array', items: { type: 'string' }, required: true },
                proxyCommandConfigured: { type: 'boolean', required: true },
                forwardAgent: { type: 'boolean', required: true },
                description: { type: 'string' },
                environment: { type: 'string' },
                tags: { type: 'array', items: { type: 'string' }, required: true },
                location: { type: 'string' },
                createdAt: { type: 'integer', required: true },
                updatedAt: { type: 'integer', required: true },
              },
            },
          },
        },
      },
      render: (_args, value: { hosts?: AgentHostRow[] }) => text(renderHosts(value.hosts ?? [])),
    },
    // Host-registry reads are local and safe to overlap with sibling calls.
    isConcurrencySafe: () => true,
    async execute(args) {
      return { hosts: engine.list(args.query).map(toAgentHostRow) }
    },
  })
}


export function sshExecTool(engine: SshEngine, options?: SshOutputToolOptions) {
  const holder: { current?: OverflowStore } = {}
  const maxInlineBytes = inlineBudgetOf(options)
  return defineTool({
    name: 'ssh_exec',
    host: 'explicit',
    description: 'Execute a shell command on a REMOTE SSH host by alias; the command runs on the remote host, never on this machine. For commands on this machine, use the local bash tool. Prefer combining independent read-only queries into one command. Long output is tail-truncated for the model with full captured output saved to overflowPath on the DSH host.',
    parameters: {
      alias: { type: 'string', required: true, description: 'Host alias from ssh_list.' },
      command: { type: 'string', required: true, description: 'The shell command to run remotely.' },
      timeoutMs: { type: 'integer', description: 'Remote command execution timeout in milliseconds (default 60000); it starts after the connection is ready. The connection and authentication ceiling is the dsh-ssh connectTimeoutMs setting, not this argument.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          success: { type: 'boolean', required: true },
          exitCode: { oneOf: [{ type: 'integer' }, { type: 'null' }], required: true },
          timedOut: { type: 'boolean', required: true },
          stdout: { type: 'string', required: true },
          stderr: { type: 'string', required: true },
          durationMs: { type: 'integer', required: true },
          truncated: { type: 'boolean' },
          overflowPath: { type: 'string' },
          error: { type: 'string' },
        },
      },
      render: (_args, value: ExecToolValue) => text(renderExec(value)),
    },
    async execute(args, exec) {
      try {
        // Forward cancellation so abort closes the remote channel instead of leaving the command running.
        const result = await engine.exec(args.alias, args.command, args.timeoutMs, exec.signal)
        const stdout = tailBoundUtf8(result.stdout, maxInlineBytes)
        const stderr = tailBoundUtf8(result.stderr, maxInlineBytes)
        if (!stdout.truncated && !stderr.truncated && result.truncated !== true) return result
        const notice = result.truncated === true ? '[engine byte cap also reached; file holds all engine-captured bytes]\n' : ''
        const full = notice + '--- stdout ---\n' + result.stdout + '\n--- stderr ---\n' + result.stderr + '\n'
        const overflowPath = storeFor(holder, options).save(toolCallIdOf(exec), 'ssh-exec-' + args.alias, full)
        return {
          ...result,
          stdout: stdout.text,
          stderr: stderr.text,
          truncated: true,
          ...(overflowPath !== undefined ? { overflowPath } : {}),
        }
      } catch (error) {
        return {
          success: false,
          exitCode: null,
          timedOut: false,
          stdout: '',
          stderr: '',
          durationMs: 0,
          error: error instanceof Error ? error.message : String(error),
        }
      }
    },
  })
}


export function sshUploadTool(engine: SshEngine) {
  return defineTool({
    name: 'ssh_upload',
    description: 'Transfer a file FROM this machine (the dsh host) TO a remote SSH host. Use this only when the file must be copied to the remote host. Files that stay on this machine are handled with the local file tools (read / write / edit), not ssh_upload.',
    parameters: {
      alias: { type: 'string', required: true, description: 'Host alias from ssh_list.' },
      localPath: { type: 'string', required: true, description: 'Absolute path of the source file on THIS machine (the dsh host) — not a path on the remote host.' },
      remotePath: { type: 'string', required: true, description: 'Absolute destination path on the remote SSH host (parent dirs are created).' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          transferredBytes: { type: 'integer' },
          files: { type: 'integer' },
          error: { type: 'string' },
        },
      },
      render: (_args, value: { ok: boolean; transferredBytes?: number; files?: number; error?: string }) => text(value.ok
        ? `uploaded ${value.files ?? 1} file(s), ${value.transferredBytes ?? 0} bytes`
        : `upload failed: ${value.error ?? 'unknown error'}`),
    },
    async execute(args) {
      try {
        const outcome = await engine.upload(args.alias, args.localPath, args.remotePath, false)
        return { ok: true, transferredBytes: outcome.bytes, files: outcome.files }
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) }
      }
    },
  })
}


export function sshDownloadTool(engine: SshEngine) {
  return defineTool({
    name: 'ssh_download',
    description: 'Copy a remote FILE from a configured SSH host to this machine (the dsh host). Use this only when the source is on the remote host; files already on this machine are read with the local file tools (read / write / edit), not ssh_download. Directory download is not supported — download files individually.',
    parameters: {
      alias: { type: 'string', required: true, description: 'Host alias from ssh_list.' },
      remotePath: { type: 'string', required: true, description: 'Absolute path of the source file on the remote SSH host.' },
      localPath: { type: 'string', required: true, description: 'Absolute destination path on THIS machine (the dsh host).' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          bytes: { type: 'integer' },
          error: { type: 'string' },
        },
      },
      render: (_args, value: { ok: boolean; bytes?: number; error?: string }) => text(value.ok
        ? `downloaded ${value.bytes ?? 0} bytes`
        : `download failed: ${value.error ?? 'unknown error'}`),
    },
    async execute(args) {
      try {
        const outcome = await engine.download(args.alias, args.remotePath, args.localPath)
        return { ok: true, bytes: outcome.bytes }
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) }
      }
    },
  })
}


export function sshTunnelTool(engine: SshEngine) {
  return defineTool({
    name: 'ssh_tunnel',
    description: 'Manage local port-forward tunnels to a configured SSH host. Start a tunnel to reach a remote internal service (database, web UI, API) through 127.0.0.1 on this machine.',
    parameters: {
      action: { type: 'string', required: true, enum: ['start', 'list', 'stop', 'stop-all'], description: 'start / list / stop / stop-all.' },
      alias: { type: 'string', description: 'Host alias (required for start, optional for stop-all).' },
      remotePort: { type: 'integer', description: 'Port on the remote side (required for start).' },
      remoteHost: { type: 'string', description: 'Remote host to forward to (default 127.0.0.1 — the server itself).' },
      localPort: { type: 'integer', description: 'Local listening port (default: auto-assigned).' },
      tunnelId: { type: 'string', description: 'Tunnel id (required for stop).' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          tunnel: TUNNEL_OUTPUT_SCHEMA,
          tunnels: { type: 'array', items: TUNNEL_OUTPUT_SCHEMA },
          stopped: { type: 'integer' },
          error: { type: 'string' },
        },
      },
      render: (_args, value: { ok: boolean; tunnel?: TunnelInfo; tunnels?: TunnelInfo[]; stopped?: number; error?: string }) => {
        if (value.error !== undefined) return text(`tunnel error: ${value.error}`)
        if (value.tunnel !== undefined) {
          if (value.tunnel.state === 'failed') return text(`tunnel failed: ${value.tunnel.error ?? 'unknown error'}`)
          return text(`tunnel started: ${renderTunnel(value.tunnel)}`)
        }
        if (value.tunnels !== undefined) return text(value.tunnels.length === 0 ? 'no active tunnels' : value.tunnels.map(renderTunnel).join('\n'))
        return text(`stopped ${value.stopped ?? 0} tunnel(s)`)
      },
    },
    async execute(args) {
      if (args.action === 'list') {
        return { ok: true, tunnels: engine.listTunnels() }
      }
      if (args.action === 'start') {
        if (args.alias === undefined || args.remotePort === undefined) {
          throw new Error('alias and remotePort are required for start')
        }
        try {
          const tunnel = await engine.startTunnel(args.alias, {
            remotePort: args.remotePort,
            remoteHost: args.remoteHost,
            localPort: args.localPort,
          })
          return { ok: tunnel.state !== 'failed', tunnel }
        } catch (error) {
          return { ok: false, tunnel: { id: '', alias: args.alias, localPort: 0, remoteHost: args.remoteHost ?? '127.0.0.1', remotePort: args.remotePort, state: 'failed' as const, error: error instanceof Error ? error.message : String(error), startedAt: Date.now() } }
        }
      }
      if (args.action === 'stop') {
        if (args.tunnelId === undefined) throw new Error('tunnelId is required for stop')
        const stopped = engine.stopTunnel(args.tunnelId)
        return stopped
          ? { ok: true, stopped: 1 }
          : { ok: false, stopped: 0, error: `tunnel '${args.tunnelId}' not found` }
      }
      if (args.action === 'stop-all') {
        const stopped = engine.stopAllTunnels(args.alias)
        return { ok: true, stopped }
      }
      throw new Error(`unknown action '${String(args.action)}'`)
    },
  })
}


export function sshClusterTool(engine: SshEngine, options?: SshOutputToolOptions) {
  const holder: { current?: OverflowStore } = {}
  const maxInlineBytes = inlineBudgetOf(options)
  return defineTool({
    name: 'ssh_cluster',
    host: 'explicit',
    description: 'Run one command concurrently across selected SSH hosts; at least one aliases, environment, or tags filter is required.',
    parameters: {
      command: { type: 'string', required: true, description: 'The shell command to run on every matched host.' },
      aliases: { type: 'array', items: { type: 'string' }, description: 'Optional alias filter; at least one of aliases, environment, or tags is required.' },
      environment: { type: 'string', description: 'Optional environment filter; at least one selector is required.' },
      tags: { type: 'array', items: { type: 'string' }, description: 'Optional ALL-tags filter; at least one selector is required.' },
      timeoutMs: { type: 'integer', description: 'Per-host command execution timeout in milliseconds (default 60000); it does not extend the connection and authentication ceiling (the dsh-ssh connectTimeoutMs setting).' },
      maxWorkers: { type: 'integer', description: 'Concurrency cap (default 8).' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          results: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                alias: { type: 'string', required: true },
                ok: { type: 'boolean', required: true },
                exitCode: { oneOf: [{ type: 'integer' }, { type: 'null' }] },
                timedOut: { type: 'boolean' },
                stdout: { type: 'string' },
                stderr: { type: 'string' },
                durationMs: { type: 'integer' },
                error: { type: 'string' },
                truncated: { type: 'boolean' },
                overflowPath: { type: 'string' },
              },
            },
          },
        },
      },
      render: (_args, value: { results?: ClusterToolRow[] }) => text(renderCluster(value.results ?? [])),
    },
    async execute(args, exec) {
      if (!hasClusterSelector(args)) throw new Error('ssh_cluster requires aliases, environment, or tags to limit the target set')
      // Forward cancellation to every host's in-flight command.
      const raw = await engine.cluster({ ...args, signal: exec.signal })
      const toolCallId = toolCallIdOf(exec)
      const storeHolder = holder
      const results: ClusterToolRow[] = raw.map(entry => {
        const stdout = entry.stdout !== undefined ? tailBoundUtf8(entry.stdout, maxInlineBytes) : undefined
        const stderr = entry.stderr !== undefined ? tailBoundUtf8(entry.stderr, maxInlineBytes) : undefined
        const needsSpill = stdout?.truncated === true || stderr?.truncated === true || entry.truncated === true
        if (!needsSpill) return entry
        const full = 'alias: ' + entry.alias + '\n--- stdout ---\n' + (entry.stdout ?? '') + '\n--- stderr ---\n' + (entry.stderr ?? '') + '\n'
        const overflowPath = storeFor(storeHolder, options).save(toolCallId, 'ssh-cluster-' + entry.alias, full)
        return {
          ...entry,
          ...(stdout !== undefined ? { stdout: stdout.text } : {}),
          ...(stderr !== undefined ? { stderr: stderr.text } : {}),
          truncated: true,
          ...(overflowPath !== undefined ? { overflowPath } : {}),
        }
      })
      return { results }
    },
  })
}
