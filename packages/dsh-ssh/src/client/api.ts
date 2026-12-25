




import {
  SSH_API,
  type ClusterResult,
  type ExecResult,
  type HostPayload,
  type ImportResult,
  type RemoteDirEntry,
  type SshKeyPayload,
  type SshKeySummary,
  type SshPanelHostSummary,
  type TerminalClientFrame,
  type TerminalServerFrame,
  type TestResult,
  type TransferProgress,
  type RemoteDeviceConfig,
  type RemoteDeviceConfigPatch,
  type RemoteDeviceSnapshot,
  type RemoteProjectFileMatch,
  type RemoteProjectFileContent,
  type RemoteProjectFileWriteResult,
  type RemoteProjectGitState,
  type RemoteProjectSkill,
  type RemotePromptImageMediaType,
  type RemotePromptImageUploadReceipt,
  type RemoteProjectsClientFrame,
  type RemoteProjectsConfig,
  type RemoteProjectsServerFrame,
  type MirrorTargetSummary,
  type RemoteHarnessCatalog,
  type RemoteHarnessOptionSet,
  type RemoteHarnessOptionsParams,
  type RemoteHarnessLaunchParams,
  type RemoteSessionActionRequest,
  type RemoteSessionActionResponse,
  type RemoteSessionImage,
  type RemoteSessionMeta,
  type RemoteSessionPage,
  type TransferStreamLine,
  type TunnelInfo,
} from '../protocol.ts'
import { tt } from './panel/helpers.ts'

/** File System Access API surface absent from some lib.dom versions. */
interface WindowWithFileSystemAccess {
  showSaveFilePicker?: (options: { suggestedName?: string }) => Promise<{
    createWritable: () => Promise<{
      write: (data: Uint8Array) => Promise<void>
      close: () => Promise<void>
      abort?: () => Promise<void>
    }>
  }>
}


export class SshApiError extends Error {
  readonly code?: string
  readonly details?: unknown
  constructor(message: string, code?: string, details?: unknown) {
    super(message)
    this.name = 'SshApiError'
    if (code !== undefined) this.code = code
    if (details !== undefined) this.details = details
  }
}


function extractError(text: string): string | undefined {
  if (text === '') return undefined
  try {
    const parsed = JSON.parse(text) as { error?: unknown } | null
    return typeof parsed?.error === 'string' ? parsed.error : undefined
  } catch {
    return undefined
  }
}


async function readJson<T>(response: Response): Promise<T> {
  let body: unknown
  try {
    body = await response.json()
  } catch {
    if (response.status === 404) {
      throw new SshApiError(tt('error.disabled'))
    }
    throw new SshApiError(`HTTP ${response.status}: invalid JSON response`)
  }
  if (!response.ok) {
    const record = typeof body === 'object' && body !== null ? body as Record<string, unknown> : undefined
    const message = typeof record?.error === 'string'
      ? record.error
      : (response.status === 404 ? tt('error.disabled') : `HTTP ${response.status}`)
    throw new SshApiError(message, typeof record?.code === 'string' ? record.code : undefined, record?.details)
  }
  return body as T
}


function query(params: Record<string, string | number | undefined>): string {
  const search = new URLSearchParams()
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== '') search.set(key, String(value))
  }
  const text = search.toString()
  return text === '' ? '' : '?' + text
}

function encodeBase64Bytes(data: Uint8Array): string {
  let binary = ''
  for (let offset = 0; offset < data.length; offset += 0x8000) {
    binary += String.fromCharCode(...data.subarray(offset, offset + 0x8000))
  }
  return btoa(binary)
}

function decodeBase64Bytes(data: string): Uint8Array {
  const clean = data.replace(/\s+/g, '')
  const binary = atob(clean)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i)
  return bytes
}


interface PageLocation {

  protocol: string

  host: string
}

/**
 * Resolve the socket against the page origin, except on an application-delivered
 * page where only the shell-owned Host can carry the WebSocket upgrade. A
 * network page never uses a published base, so paired remote traffic stays on
 * its gated origin.
 */
function buildSocketUrl(
  path: string,
  location: PageLocation,
  search: string,
  streamBaseUrl?: string | undefined,
): string | undefined {
  if (WEB_PAGE_PROTOCOLS.has(location.protocol)) {
    const scheme = location.protocol === 'https:' ? 'wss' : 'ws'
    return scheme + '://' + location.host + path + search
  }
  const base = hostAuthorityOf(streamBaseUrl)
  if (base === undefined) return undefined
  const scheme = base.protocol === 'https:' ? 'wss' : 'ws'
  return scheme + '://' + base.authority + path + search
}

export function terminalSocketUrl(
  location: PageLocation,
  search: string,
  streamBaseUrl?: string | undefined,
): string | undefined {
  return buildSocketUrl(SSH_API.terminal, location, search, streamBaseUrl)
}

function parseTerminalFrame(data: string): TerminalServerFrame | undefined {
  try {
    return JSON.parse(data) as TerminalServerFrame
  } catch {
    return undefined
  }
}

export function projectsStreamSocketUrl(
  location: PageLocation,
  streamBaseUrl?: string | undefined,
): string | undefined {
  return buildSocketUrl(SSH_API.projectsStream, location, '', streamBaseUrl)
}

/** Resolve an absolute same-origin or transport-base URL for lazily loading a remote session image. */
export function buildRemoteImageUrl(params: {
  alias: string
  image: RemoteSessionImage
  sessionId?: string | null
  cwd?: string
}): string | undefined {
  const { alias, image, sessionId, cwd } = params
  if (image.source === 'url') {
    return image.url
  }
  const searchParams: Record<string, string | number | undefined> = {
    alias,
    source: image.source,
  }
  if (image.source === 'attachment') {
    if (!image.attachmentId) return undefined
    searchParams.attachmentId = image.attachmentId
  } else if (image.source === 'inline') {
    if (!sessionId || image.seq === undefined || image.partIndex === undefined) return undefined
    searchParams.sessionId = sessionId
    searchParams.seq = image.seq
    searchParams.partIndex = image.partIndex
  } else if (image.source === 'path') {
    if (!image.path) return undefined
    searchParams.path = image.path
    if (cwd) searchParams.cwd = cwd
  }
  const relative = SSH_API.projectsImage + query(searchParams)
  const loc = typeof window !== 'undefined' ? window.location : undefined
  if (loc !== undefined && WEB_PAGE_PROTOCOLS.has(loc.protocol) && loc.host !== '') {
    return `${loc.protocol}//${loc.host}${relative}`
  }
  const base = hostAuthorityOf(transportStreamBaseUrl())
  if (base !== undefined) {
    return `${base.protocol}//${base.authority}${relative}`
  }
  return relative
}

/** Accept only an http(s) origin without userinfo; other schemes cannot carry the socket. */
function hostAuthorityOf(base: string | undefined): { protocol: string; authority: string } | undefined {
  if (base === undefined || base === '') return undefined
  let url: URL
  try {
    url = new URL(base)
  } catch {
    return undefined
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined
  // Reject userinfo so credentials never reach the socket URL.
  if (url.username !== '' || url.password !== '') return undefined
  if (url.host === '') return undefined
  return { protocol: url.protocol, authority: url.host }
}

/** Read the shell-owned Host base published before boot entries run. */
function transportStreamBaseUrl(
  globals: { __DSH_TRANSPORT__?: { streamBaseUrl?: unknown } } = globalThis as never,
): string | undefined {
  const published = (globals as { __DSH_TRANSPORT__?: { streamBaseUrl?: unknown } }).__DSH_TRANSPORT__?.streamBaseUrl
  return typeof published === 'string' ? published : undefined
}

/** Network-page schemes; every other scheme is application-delivered. */
const WEB_PAGE_PROTOCOLS: ReadonlySet<string> = new Set([
  'http:',
  'https:',
  'blob:',
  'data:',
  'about:',
  'filesystem:',
])






function failedTerminal(reason: string): TerminalConnection {
  const connection: TerminalConnection = {
    onReady: undefined,
    onOutput: undefined,
    onExit: undefined,
    onAuthPrompt: undefined,
    send: () => undefined,
    resize: () => undefined,
    sendAuthResponse: () => undefined,
    detach: () => undefined,
    close: () => undefined,
  }
  // Deliver failure on a microtask because the view binds onExit only after open() returns.
  queueMicrotask(() => { connection.onExit?.(null, reason) })
  return connection
}


export interface TerminalConnection {

  onReady: ((sessionId: string, alias: string) => void) | undefined

  onOutput: ((data: string) => void) | undefined

  onExit: ((code: number | null, error?: string) => void) | undefined

  onAuthPrompt: ((name: string, instructions: string, prompts: Array<{ prompt: string; echo: boolean }>) => void) | undefined

  send(data: string): void

  resize(cols: number, rows: number): void

  sendAuthResponse(responses: string[]): void
  /** Detach the socket while the Host keeps the shell alive for a later attach. */
  detach(): void
  /** Close the socket and end the Host session. */
  close(): void
  /** Whether the underlying socket is currently OPEN (absent on custom fakes). */
  isOpen?(): boolean
}



export interface RemoteProjectsStreamConnection {
  onOpen: (() => void) | undefined
  onFrame: ((frame: RemoteProjectsServerFrame) => void) | undefined
  onClose: ((reason?: string) => void) | undefined
  send(frame: RemoteProjectsClientFrame): boolean
  isOpen(): boolean
  close(): void
}

export class SshApi {

  async listHosts(queryText?: string): Promise<SshPanelHostSummary[]> {
    const response = await fetch(SSH_API.hosts + query({ query: queryText }))
    const body = await readJson<{ hosts: SshPanelHostSummary[] }>(response)
    return body.hosts
  }

  async createHost(payload: HostPayload): Promise<SshPanelHostSummary> {
    const response = await fetch(SSH_API.hosts, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    })
    const body = await readJson<{ host: SshPanelHostSummary }>(response)
    return body.host
  }

  async updateHost(alias: string, patch: HostPayload): Promise<SshPanelHostSummary> {
    const response = await fetch(SSH_API.hosts + query({ alias }), {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(patch),
    })
    const body = await readJson<{ host: SshPanelHostSummary }>(response)
    return body.host
  }

  async deleteHost(alias: string): Promise<void> {
    const response = await fetch(SSH_API.hosts + query({ alias }), { method: 'DELETE' })
    await readJson<{ ok: boolean }>(response)
  }


  async listKeys(): Promise<SshKeySummary[]> {
    const response = await fetch(SSH_API.keys)
    const body = await readJson<{ keys: SshKeySummary[] }>(response)
    return body.keys
  }

  async createKey(payload: SshKeyPayload): Promise<SshKeySummary> {
    const response = await fetch(SSH_API.keys, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    })
    const body = await readJson<{ key: SshKeySummary }>(response)
    return body.key
  }

  async updateKey(id: string, patch: SshKeyPayload): Promise<SshKeySummary> {
    const response = await fetch(SSH_API.keys + query({ id }), {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(patch),
    })
    const body = await readJson<{ key: SshKeySummary }>(response)
    return body.key
  }

  async deleteKey(id: string): Promise<void> {
    const response = await fetch(SSH_API.keys + query({ id }), { method: 'DELETE' })
    await readJson<{ ok: boolean }>(response)
  }

  async importSshConfig(): Promise<ImportResult> {
    const response = await fetch(SSH_API.importSshConfig, { method: 'POST' })
    const body = await readJson<{ result: ImportResult }>(response)
    return body.result
  }


  async testHost(alias: string): Promise<TestResult> {
    const response = await fetch(SSH_API.test, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ alias }),
    })
    const body = await readJson<{ result: TestResult }>(response)
    return body.result
  }

  async exec(alias: string, command: string, timeoutMs?: number): Promise<ExecResult> {
    const response = await fetch(SSH_API.exec, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ alias, command, timeoutMs }),
    })
    const body = await readJson<{ result: ExecResult }>(response)
    return body.result
  }

  async cluster(options: {
    command: string
    aliases?: string[]
    environment?: string
    tags?: string[]
    timeoutMs?: number
    maxWorkers?: number
  }): Promise<ClusterResult[]> {
    const response = await fetch(SSH_API.cluster, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(options),
    })
    const body = await readJson<{ results: ClusterResult[] }>(response)
    return body.results
  }


  async ls(alias: string, path: string): Promise<RemoteDirEntry[]> {
    const response = await fetch(SSH_API.ls + query({ alias, path }))
    const body = await readJson<{ entries: RemoteDirEntry[] }>(response)
    return body.entries
  }


  async listTunnels(): Promise<TunnelInfo[]> {
    const response = await fetch(SSH_API.tunnel, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'list' }),
    })
    const body = await readJson<{ tunnels: TunnelInfo[] }>(response)
    return body.tunnels
  }

  async startTunnel(options: { alias: string; remotePort: number; remoteHost?: string; localPort?: number }): Promise<TunnelInfo> {
    const response = await fetch(SSH_API.tunnel, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'start', ...options }),
    })
    const body = await readJson<{ tunnel: TunnelInfo }>(response)
    return body.tunnel
  }

  async stopTunnel(tunnelId: string): Promise<boolean> {
    const response = await fetch(SSH_API.tunnel, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'stop', tunnelId }),
    })
    const body = await readJson<{ ok: boolean }>(response)
    return body.ok
  }

  async stopAllTunnels(alias?: string): Promise<number> {
    const response = await fetch(SSH_API.tunnel, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'stop-all', alias }),
    })
    const body = await readJson<{ stopped: number }>(response)
    return body.stopped
  }


  /** Upload raw bytes; progress arrives as NDJSON and the promise settles on the result frame. */
  async uploadFile(
    file: File,
    alias: string,
    remotePath: string,
    onProgress?: (progress: TransferProgress) => void,
  ): Promise<{ transferredBytes: number }> {
    const response = await fetch(SSH_API.upload + query({ alias, remotePath }), {
      method: 'POST',
      body: file,
    })
    if (!response.ok || response.body === null) {
      const text = await response.text().catch(() => '')
      const error = extractError(text)
      throw new SshApiError(error ?? `upload failed: HTTP ${response.status}`)
    }
    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    let finalError: string | undefined
    let sawResult = false
    let transferredBytes = 0
    let doneReading = false
    const processLine = (line: string): void => {
      if (line.trim() === '') return
      let parsed: TransferStreamLine
      try {
        parsed = JSON.parse(line) as TransferStreamLine
      } catch {
        return
      }
      if (parsed.type === 'progress') {
        onProgress?.(parsed.progress)
      } else if (parsed.type === 'result') {
        sawResult = true
        if (parsed.ok) transferredBytes = parsed.transferredBytes ?? 0
        finalError = parsed.ok ? undefined : parsed.error ?? 'upload failed'
      }
    }
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) {
          doneReading = true
          break
        }
        buffer += decoder.decode(value, { stream: true })
        const lines = buffer.split('\n')
        buffer = lines.pop() ?? ''
        for (const line of lines) processLine(line)
      }
      buffer += decoder.decode()
      if (buffer !== '') {
        for (const line of buffer.split('\n')) processLine(line)
      }
    } finally {
      if (!doneReading) {
        try { await reader.cancel() } catch { /* ignore */ }
      }
      try { reader.releaseLock() } catch { /* ignore */ }
    }
    if (finalError !== undefined) throw new SshApiError(finalError)
    if (!sawResult) throw new SshApiError('upload ended without a result frame — the transfer did not complete')
    return { transferredBytes }
  }

  /** Stream to disk when the File System Access API is available; otherwise return a Blob. */
  async downloadFile(
    alias: string,
    remotePath: string,
    onProgress?: (progress: TransferProgress) => void,
  ): Promise<{ blob?: Blob; filename: string; streamed: boolean; bytes: number }> {
    const response = await fetch(SSH_API.download + query({ alias, remotePath }))
    if (!response.ok || response.body === null) {
      const text = await response.text().catch(() => '')
      const error = extractError(text)
      throw new SshApiError(error ?? `download failed: HTTP ${response.status}`)
    }
    const total = Number(response.headers.get('content-length') ?? '0')
    const disposition = response.headers.get('content-disposition') ?? ''
    const match = /filename="([^"]+)"/.exec(disposition)
    const filename = match?.[1] ?? remotePath.split('/').pop() ?? 'download'
    const reader = response.body.getReader()
    const picker = typeof window !== 'undefined'
      ? (window as WindowWithFileSystemAccess).showSaveFilePicker
      : undefined
    let streamed = false
    let writable: {
      write: (data: Uint8Array) => Promise<void>
      close: () => Promise<void>
      abort?: () => Promise<void>
    } | undefined
    const chunks: Uint8Array<ArrayBuffer>[] = []
    let received = 0
    let lastProgressAt = -Infinity
    const PROGRESS_THROTTLE_MS = 100
    const emitProgress = (force = false): void => {
      if (onProgress === undefined) return
      const now = Date.now()
      if (!force && now - lastProgressAt < PROGRESS_THROTTLE_MS) return
      lastProgressAt = now
      onProgress({
        phase: 'transferring',
        file: remotePath,
        transferred: received,
        total,
        percent: total > 0 ? Math.round((received / total) * 1000) / 10 : 0,
      })
    }
    let doneReading = false
    let completed = false
    try {
      try {
        if (picker !== undefined) {
          const handle = await picker.call(window, { suggestedName: filename })
          writable = await handle.createWritable()
          streamed = true
        }
      } catch {
        // User cancelled the save dialog or the API is unavailable: fall back.
      }
      for (;;) {
        const { done, value } = await reader.read()
        if (done) {
          doneReading = true
          break
        }
        if (writable !== undefined) {
          await writable.write(value as Uint8Array)
        } else {
          chunks.push(value as Uint8Array<ArrayBuffer>)
        }
        received += value.length
        emitProgress(lastProgressAt < 0)
      }
      if (writable !== undefined) await writable.close()
      completed = true
      onProgress?.({ phase: 'done', file: remotePath, transferred: received, total: received > 0 ? received : total, percent: 100 })
      return {
        blob: streamed ? undefined : new Blob(chunks),
        filename,
        streamed,
        bytes: received,
      }
    } finally {
      if (!completed && writable !== undefined) {
        try {
          if (writable.abort !== undefined) await writable.abort()
          else await writable.close()
        } catch { /* ignore */ }
      }
      if (!doneReading) {
        try { await reader.cancel() } catch { /* ignore */ }
      }
      try { reader.releaseLock() } catch { /* ignore */ }
    }
  }










  openTerminal(alias: string, cols: number, rows: number): TerminalConnection {
    return this.terminalSocket(query({ alias, cols, rows }))
  }

  /** Reattach to a surviving Host session; the Host replays scrollback before ready. */
  attachTerminal(sessionId: string, cols: number, rows: number): TerminalConnection {
    return this.terminalSocket(query({ session: sessionId, cols, rows }))
  }

  /**
   * End an unattached Host session through one short-lived attach. Return true only
   * when an open socket carried the close frame or the Host reported the session
   * gone; an error, early close, or timeout leaves delivery unproven and returns
   * false so the caller keeps the tab.
   */
  closeTerminalSession(sessionId: string, timeoutMs = 5000): Promise<boolean> {
    const target = terminalSocketUrl(
      window.location,
      query({ session: sessionId, cols: 2, rows: 1 }),
      transportStreamBaseUrl(),
    )
    if (target === undefined) return Promise.resolve(false)
    let socket: WebSocket
    try {
      socket = new WebSocket(target)
    } catch {
      return Promise.resolve(false)
    }
    return new Promise<boolean>((resolve) => {
      let settled = false
      let timer: ReturnType<typeof setTimeout> | undefined
      const finish = (gone: boolean): void => {
        if (settled) return
        settled = true
        if (timer !== undefined) clearTimeout(timer)
        try { socket.close() } catch { /* already closed */ }
        resolve(gone)
      }
      timer = setTimeout(() => { finish(false) }, timeoutMs)
      socket.onopen = () => {
        const closeFrame: TerminalClientFrame = { type: 'close' }
        try {
          socket.send(JSON.stringify(closeFrame))
          finish(true)
        } catch {
          // The frame never left, which proves nothing either way: wait for the
          // host's own answer (an exit frame for an id that no longer exists),
          // for the socket to fail, or for the bounded wait to expire.
        }
      }
      socket.onmessage = (event: MessageEvent<string>) => {
        const frame = parseTerminalFrame(event.data)
        if (frame?.type === 'exit') finish(true)
      }
      socket.onerror = () => { finish(false) }
      socket.onclose = () => { finish(false) }
    })
  }


  private terminalSocket(search: string): TerminalConnection {
    const target = terminalSocketUrl(window.location, search, transportStreamBaseUrl())
    if (target === undefined) {
      // Report the missing transport instead of opening a socket that can only fail.
      return failedTerminal(tt('terminal.noWebSocket'))
    }
    let socket: WebSocket
    try {
      socket = new WebSocket(target)
    } catch (error) {
      return failedTerminal(error instanceof Error ? error.message : String(error))
    }
    // Deliberate detach and close stay silent; only an unexpected close reports exit.
    let leaving = false
    let exited = false
    const notifyExit = (code: number | null, error?: string): void => {
      if (exited) return
      exited = true
      connection.onExit?.(code, error)
    }
    const sendFrame = (frame: TerminalClientFrame): void => {
      if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(frame))
    }
    const connection: TerminalConnection = {
      onReady: undefined,
      onOutput: undefined,
      onExit: undefined,
      onAuthPrompt: undefined,
      send: (data) => { sendFrame({ type: 'input', data }) },
      resize: (cols, rows) => { sendFrame({ type: 'resize', cols, rows }) },
      sendAuthResponse: (responses) => { sendFrame({ type: 'auth_response', responses }) },
      detach: () => {
        leaving = true
        sendFrame({ type: 'detach' })
        try { socket.close() } catch { /* already closed */ }
      },
      close: () => {
        leaving = true
        sendFrame({ type: 'close' })
        try { socket.close() } catch { /* already closed */ }
      },
      isOpen: () => socket.readyState === WebSocket.OPEN,
    }
    socket.onmessage = (event: MessageEvent<string>) => {
      const frame = parseTerminalFrame(event.data)
      if (frame === undefined) return
      if (frame.type === 'ready') connection.onReady?.(frame.sessionId, frame.alias)
      else if (frame.type === 'output') connection.onOutput?.(frame.data)
      else if (frame.type === 'exit') notifyExit(frame.code, frame.error)
      else if (frame.type === 'auth_prompt') connection.onAuthPrompt?.(frame.name, frame.instructions, frame.prompts)
    }
    socket.onclose = () => { if (!leaving) notifyExit(null, 'connection closed') }
    socket.onerror = () => { if (!leaving) notifyExit(null, 'connection error') }
    return connection
  }

  async listRemoteProjects(): Promise<{ devices: RemoteDeviceSnapshot[]; config: RemoteProjectsConfig; mirrors?: string[]; mirrorTargets?: MirrorTargetSummary[]; mirrorParents?: Record<string, string>; mirrorModes?: Record<string, string> }> {
    const response = await fetch(SSH_API.projects)
    return readJson<{ devices: RemoteDeviceSnapshot[]; config: RemoteProjectsConfig; mirrors?: string[]; mirrorTargets?: MirrorTargetSummary[]; mirrorParents?: Record<string, string>; mirrorModes?: Record<string, string> }>(response)
  }

  async syncRemoteProjects(options: { alias?: string; aliases?: string[]; force?: boolean; signal?: AbortSignal } = {}): Promise<{
    devices: RemoteDeviceSnapshot[]
    device?: RemoteDeviceSnapshot
    mirrors?: string[]
    mirrorTargets?: MirrorTargetSummary[]
    mirrorParents?: Record<string, string>
    mirrorModes?: Record<string, string>
  }> {
    const { signal, ...body } = options
    const response = await fetch(SSH_API.projectsSync, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      ...(signal !== undefined ? { signal } : {}),
    })
    return readJson<{ devices: RemoteDeviceSnapshot[]; device?: RemoteDeviceSnapshot; mirrors?: string[]; mirrorTargets?: MirrorTargetSummary[]; mirrorParents?: Record<string, string>; mirrorModes?: Record<string, string> }>(response)
  }

  async mutateRemoteSession(params: RemoteSessionActionRequest): Promise<RemoteSessionActionResponse> {
    const response = await fetch(SSH_API.projectsSessionAction, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(params),
    })
    return readJson<RemoteSessionActionResponse>(response)
  }

  async patchRemoteDeviceConfig(patch: RemoteDeviceConfigPatch): Promise<{
    device: RemoteDeviceConfig
    devices: RemoteDeviceSnapshot[]
    config: RemoteProjectsConfig
  }> {
    const response = await fetch(SSH_API.projectsConfig, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(patch),
    })
    return readJson<{ device: RemoteDeviceConfig; devices: RemoteDeviceSnapshot[]; config: RemoteProjectsConfig }>(response)
  }

  async addRemotePinnedProject(alias: string, path: string, title?: string): Promise<{
    device: RemoteDeviceConfig
    devices: RemoteDeviceSnapshot[]
    config: RemoteProjectsConfig
  }> {
    const response = await fetch(SSH_API.projectsConfig, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'add-pinned', alias, path, ...(title !== undefined ? { title } : {}) }),
    })
    return readJson<{ device: RemoteDeviceConfig; devices: RemoteDeviceSnapshot[]; config: RemoteProjectsConfig }>(response)
  }

  async removeRemotePinnedProject(alias: string, path: string): Promise<{
    device: RemoteDeviceConfig
    devices: RemoteDeviceSnapshot[]
    config: RemoteProjectsConfig
  }> {
    const response = await fetch(SSH_API.projectsConfig, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'remove-pinned', alias, path }),
    })
    return readJson<{ device: RemoteDeviceConfig; devices: RemoteDeviceSnapshot[]; config: RemoteProjectsConfig }>(response)
  }

  async readRemoteSession(params: {
    alias: string
    sessionId: string
    limit?: number
    beforeSeq?: number
    afterSeq?: number
    fileVersion?: string
  }): Promise<RemoteSessionPage> {
    const response = await fetch(
      SSH_API.projectsSession + query({
        alias: params.alias,
        sessionId: params.sessionId,
        limit: params.limit,
        beforeSeq: params.beforeSeq,
        afterSeq: params.afterSeq,
        fileVersion: params.fileVersion,
      }),
    )
    const body = await readJson<{ page: RemoteSessionPage }>(response)
    return body.page
  }

  async mirrorRemoteSession(params: {
    alias: string
    sessionId: string
  }): Promise<{ sessionId: string; mirrorSessionIds: string[]; title?: string; mirrorTargets?: MirrorTargetSummary[]; mirrorParents?: Record<string, string>; mirrorModes?: Record<string, string> }> {
    const response = await fetch(SSH_API.projectsMirror, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(params),
    })
    return readJson<{ sessionId: string; mirrorSessionIds: string[]; title?: string; mirrorTargets?: MirrorTargetSummary[]; mirrorParents?: Record<string, string>; mirrorModes?: Record<string, string> }>(response)
  }

  async createMirrorSession(params: {
    alias: string
    cwd: string
    agentPreset?: string
    provider?: string
    model?: string
    reasoningEffort?: string
    permissionMode?: string
  }): Promise<{ sessionId: string; mirrorSessionIds: string[] }> {
    const response = await fetch(SSH_API.projectsMirrorNew, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(params),
    })
    return readJson<{ sessionId: string; mirrorSessionIds: string[] }>(response)
  }

  async promptMirrorSession(params: {
    localSessionId: string
    requestId: string
    mode?: 'queue' | 'steer'
    content?: unknown
    prompt?: string
  }): Promise<{ accepted: true }> {
    const response = await fetch(SSH_API.projectsMirrorPrompt, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(params),
    })
    return readJson<{ accepted: true }>(response)
  }

  async cancelMirrorSession(params: { localSessionId: string }): Promise<{ accepted: true }> {
    const response = await fetch(SSH_API.projectsMirrorCancel, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(params),
    })
    return readJson<{ accepted: true }>(response)
  }

  async selectMirrorModel(params: {
    localSessionId: string
    provider: string
    model: string
    reasoningEffort?: string
  }): Promise<{ selected: { provider: string; model: string; reasoningEffort?: string } }> {
    const response = await fetch(SSH_API.projectsMirrorModel, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(params),
    })
    return readJson<{ selected: { provider: string; model: string; reasoningEffort?: string } }>(response)
  }

  async listRemoteHarnessCatalog(): Promise<RemoteHarnessCatalog> {
    const response = await fetch(SSH_API.projectsHarnessCatalog)
    return readJson<RemoteHarnessCatalog>(response)
  }

  async getRemoteHarnessOptions(params: RemoteHarnessOptionsParams): Promise<RemoteHarnessOptionSet> {
    const response = await fetch(SSH_API.projectsHarnessOptions, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(params),
    })
    return readJson<RemoteHarnessOptionSet>(response)
  }

  async launchRemoteHarness(params: RemoteHarnessLaunchParams): Promise<{ sessionId: string }> {
    const response = await fetch(SSH_API.projectsHarnessLaunch, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(params),
    })
    return readJson<{ sessionId: string }>(response)
  }

  async listRemoteProjectFiles(params: {
    alias: string
    cwd: string
    query?: string
    limit?: number
  }): Promise<RemoteProjectFileMatch[]> {
    const response = await fetch(
      SSH_API.projectsFiles + query({
        alias: params.alias,
        cwd: params.cwd,
        q: params.query,
        limit: params.limit,
      }),
    )
    const body = await readJson<{ files: RemoteProjectFileMatch[] }>(response)
    return body.files
  }

  async listRemoteProjectSkills(params: {
    alias: string
    cwd: string
  }): Promise<RemoteProjectSkill[]> {
    const response = await fetch(SSH_API.projectsSkills + query({ alias: params.alias, cwd: params.cwd }))
    const body = await readJson<{ skills: RemoteProjectSkill[] }>(response)
    return Array.isArray(body.skills) ? body.skills : []
  }

  async readRemoteProjectFile(params: {
    alias: string
    cwd: string
    path: string
  }): Promise<RemoteProjectFileContent> {
    const response = await fetch(SSH_API.projectsFileContent + query({
      alias: params.alias,
      cwd: params.cwd,
      path: params.path,
    }))
    const body = await readJson<{ file: RemoteProjectFileContent }>(response)
    return body.file
  }

  async writeRemoteProjectFile(params: {
    alias: string
    cwd: string
    path: string
    content: string
  }): Promise<RemoteProjectFileWriteResult> {
    const response = await fetch(SSH_API.projectsFileContent, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(params),
    })
    const body = await readJson<{ result: RemoteProjectFileWriteResult }>(response)
    return body.result
  }

  async readRemoteProjectGit(params: {
    alias: string
    cwd: string
    path?: string
  }): Promise<RemoteProjectGitState> {
    const response = await fetch(SSH_API.projectsGit + query({
      alias: params.alias,
      cwd: params.cwd,
      path: params.path,
    }))
    const body = await readJson<{ git: RemoteProjectGitState }>(response)
    return body.git
  }

  async forkRemoteSideSession(params: {
    alias: string
    sessionId: string
  }): Promise<string> {
    const response = await fetch(SSH_API.projectsSide, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(params),
    })
    const body = await readJson<{ sessionId: string }>(response)
    return body.sessionId
  }

  async uploadRemotePromptImage(params: {
    mediaType: RemotePromptImageMediaType
    name?: string
    dataBase64: string
  }): Promise<RemotePromptImageUploadReceipt> {
    const headers: Record<string, string> = { 'content-type': params.mediaType }
    if (params.name !== undefined && params.name !== '') {
      headers['x-image-name'] = encodeURIComponent(params.name)
    }
    const bytes = decodeBase64Bytes(params.dataBase64)
    const payload = new ArrayBuffer(bytes.length)
    new Uint8Array(payload).set(bytes)
    const response = await fetch(SSH_API.projectsPromptImage, {
      method: 'POST',
      headers,
      body: payload,
    })
    const body = await readJson<{ image: RemotePromptImageUploadReceipt }>(response)
    return body.image
  }

  async discardRemotePromptImage(params: { id: string }): Promise<void> {
    const response = await fetch(SSH_API.projectsPromptImage + query({ id: params.id }), { method: 'DELETE' })
    await readJson<{ ok: true }>(response)
  }

  async readRemoteSessionAttachment(params: { alias: string; attachmentId: string }): Promise<string> {
    const target = buildRemoteImageUrl({
      alias: params.alias,
      image: { source: 'attachment', attachmentId: params.attachmentId },
    })
    if (target === undefined) throw new SshApiError('remote attachment URL is unavailable')
    const response = await fetch(target)
    if (!response.ok) {
      const text = await response.text()
      throw new SshApiError(extractError(text) ?? `HTTP ${response.status}`)
    }
    return encodeBase64Bytes(new Uint8Array(await response.arrayBuffer()))
  }

  async sessionMeta(paths: string[], alias?: string): Promise<RemoteSessionMeta> {
    const response = await fetch(SSH_API.projectsSessionMeta, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ alias, paths }),
    })
    return readJson<RemoteSessionMeta>(response)
  }

  openRemoteProjectsStream(): RemoteProjectsStreamConnection {
    const target = projectsStreamSocketUrl(window.location, transportStreamBaseUrl())
    if (target === undefined) {
      const dead: RemoteProjectsStreamConnection = {
        onOpen: undefined,
        onFrame: undefined,
        onClose: undefined,
        send: () => false,
        isOpen: () => false,
        close: () => undefined,
      }
      queueMicrotask(() => { dead.onClose?.(tt('terminal.noWebSocket')) })
      return dead
    }
    let socket: WebSocket
    try {
      socket = new WebSocket(target)
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      const dead: RemoteProjectsStreamConnection = {
        onOpen: undefined,
        onFrame: undefined,
        onClose: undefined,
        send: () => false,
        isOpen: () => false,
        close: () => undefined,
      }
      queueMicrotask(() => { dead.onClose?.(msg) })
      return dead
    }
    let closed = false
    const notifyClose = (reason?: string): void => {
      if (closed) return
      closed = true
      conn.onClose?.(reason)
    }
    const conn: RemoteProjectsStreamConnection = {
      onOpen: undefined,
      onFrame: undefined,
      onClose: undefined,
      send: (frame) => {
        if (socket.readyState !== WebSocket.OPEN) return false
        try {
          socket.send(JSON.stringify(frame))
          return true
        } catch {
          return false
        }
      },
      isOpen: () => socket.readyState === WebSocket.OPEN,
      close: () => {
        closed = true
        try { socket.close() } catch { /* already closed */ }
      },
    }
    socket.onopen = () => { if (!closed) conn.onOpen?.() }
    socket.onmessage = (event: MessageEvent<string>) => {
      if (closed) return
      try {
        const frame = JSON.parse(event.data) as RemoteProjectsServerFrame
        conn.onFrame?.(frame)
      } catch {
        // Ignore malformed frame.
      }
    }
    socket.onclose = () => { notifyClose('connection closed') }
    socket.onerror = () => { notifyClose('connection error') }
    return conn
  }
}
