/**
 * Import-free published contract for sibling plugins. Consumers restate this
 * shape and resolve it by service name; terminal (PTY), tunnel, cluster and
 * directory-listing capabilities stay outside the face.
 * @module @linxin666/dsh-ssh/service
 */


export const DSH_SSH_SERVICE = 'dshSsh'

/** Contract version consumers restate when they bind to the service. */
export const DSH_SSH_API_VERSION = 1


export type DshSshAuthKind = 'key' | 'password' | 'agent'

/**
 * Public host fields only. ProxyCommand text, passwords, passphrases, and
 * private-key paths never cross this service boundary.
 */
export interface DshSshHost {

  alias: string

  host: string

  port: number

  user: string

  auth: DshSshAuthKind

  keyReady: boolean

  proxyJump: string[]

  description?: string

  environment?: string

  tags: string[]

  location?: string
  /** Whether sessions forward this machine's ssh-agent. */
  forwardAgent: boolean

  createdAt: number

  updatedAt: number
}


export interface DshSshExecOptions {
  /** Command ceiling; the engine default applies when absent. */
  timeoutMs?: number
  /** Abort closes the remote channel and settles as cancelled. */
  signal?: AbortSignal
}


export interface DshSshExecResult {

  success: boolean
  /** Remote exit code, or null when the channel died without one. */
  exitCode: number | null

  timedOut: boolean
  /** Captured standard output, verbatim. */
  stdout: string
  /** Captured standard error, verbatim. */
  stderr: string

  durationMs: number

  error?: string
}

/**
 * One live remote stdio command on the shared pool. The caller owns its line
 * protocol, timers and process teardown; there is no PTY behind it.
 */
export interface DshSshChannel {
  write(data: string | Buffer): boolean
  end(): void
  close(): void
  readonly closed: boolean
  onData(listener: (chunk: Buffer) => void): void | (() => void)
  onStderr(listener: (chunk: Buffer) => void): void | (() => void)
  onError(listener: (error: Error) => void): void | (() => void)
  onClose(listener: (code: number | null) => void): void | (() => void)
}

export interface DshSshChannelOptions {
  /** Abort closes the remote channel. */
  signal?: AbortSignal
}


export interface DshSshUploadResult {

  bytes: number

  files: number
}


export interface DshSshDownloadResult {

  bytes: number
}

/** Thin forwarding face with no PTY, no gate, and no state beyond the shared engine. */
export interface DshSshService {

  readonly apiVersion: typeof DSH_SSH_API_VERSION

  readonly hosts: {
    /** Every configured host, secret-free, in store order. */
    list(): DshSshHost[]

    find(alias: string): DshSshHost | undefined
  }







  exec(alias: string, command: string, options?: DshSshExecOptions): Promise<DshSshExecResult>
  /**
   * Open one long-lived remote stdio command on the shared pool. The caller owns
   * its line protocol, timeout and process teardown; there is no PTY.
   */
  openChannel(alias: string, command: string, options?: DshSshChannelOptions): Promise<DshSshChannel>
  /** Upload one local file to an absolute remote path; directories are outside this face. */
  upload(alias: string, localPath: string, remotePath: string): Promise<DshSshUploadResult>







  download(alias: string, remotePath: string, localPath: string): Promise<DshSshDownloadResult>
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Published only while the plugin's master switch is on. */
    dshSsh: DshSshService
  }
}
