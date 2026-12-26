/**
 * Host-side Unix socket server run inside a DSH host so another device can
 * drive its live sessions through the official SessionController. Turns run in
 * the owning DSH process, keeping its own GUI state in sync and preserving
 * native queue/steer/cancel semantics.
 */

import { chmodSync, mkdirSync, unlinkSync } from 'node:fs'
import { createServer, type Socket } from 'node:net'
import { dirname, join } from 'node:path'
import { dshHome } from '../dsh-home.ts'
import {
  HOST_TURN_SOCKET_NAME,
  type HostTurnPromptRequest,
  type HostTurnRequest,
  type HostTurnResponse,
  type HostTurnSessionActionRequest,
} from './host-turn-protocol.ts'
import type { RemoteAgentPresetOption, RemoteSessionActionKind, RemoteSessionReading, RemoteTurnLiveEvent } from '../protocol.ts'

interface SessionControllerFace {
  create?(request: { sessionId?: string; cwd?: string; workspaceId?: string; agentPreset?: string }): Promise<{ sessionId: string }>
  resolveAgent?(sessionId: string): Promise<{ agent?: { session?: unknown }; error?: unknown }>
  prompt?(request: {
    requestId: string
    sessionId: string
    mode: 'queue' | 'steer'
    content: readonly unknown[]
  }, signal: AbortSignal): Promise<{ accepted: true }>
  selectModel?(request: {
    sessionId: string
    provider: string
    model: string
    reasoningEffort?: string
  }): Promise<unknown>
  cancel?(request: { sessionId: string }): { accepted: true }
  updateQueue?(request: { sessionId: string; itemId: string; action: unknown }): Promise<unknown>
  state?(request: { sessionId: string }, signal: AbortSignal): Promise<{ running?: boolean }>
  fork?(request: { sessionId: string; origin?: 'side'; allowMigration?: boolean }): Promise<{ sessionId: string }>
  forkSession?(sessionId: string, plan: (source: unknown) => SideForkPlan | Promise<SideForkPlan>): Promise<{ sessionId: string }>
  rename?(request: { sessionId: string; title: string }): Promise<{ title: string; seq: number }>
}

interface SideForkEventFace {
  readonly type?: string
  readonly data?: unknown
}

interface SideForkSessionFace {
  readonly inheritedEventCount?: number
  readEvents?(fromSeq?: number, toSeqExclusive?: number): Promise<readonly SideForkEventFace[]>
  append?(type: string, data: unknown): unknown
}

interface SideForkAgentFace {
  inbox?: { clear?(): void }
  session?: SideForkSessionFace
}

interface SideForkPlan {
  readonly cut: { readonly kind: 'latest-started' }
  readonly meta: { readonly origin: 'side'; readonly parentSession: string }
  readonly beforePresetMount: (agentCtx: unknown, agent: SideForkAgentFace) => void
  readonly afterPresetMount: (agentCtx: unknown, agent: SideForkAgentFace) => Promise<void>
}

interface SideProjectionsFace {
  getProjections?(session: unknown, keys: readonly string[]): {
    values?: {
      todos?: readonly unknown[] | null
      plan?: { active?: boolean; pending?: boolean } | null
      goal?: { goal?: { id?: string; revision?: number } | null; updatedAt?: number } | null
    }
  }
}

interface WorkspaceControllerFace {
  pinSession?(request: { sessionId: string }): Promise<unknown>
  unpinSession?(request: { sessionId: string }): Promise<unknown>
  archiveSession?(request: { sessionId: string; stopActivity?: boolean }): Promise<unknown>
  unarchiveSession?(request: { sessionId: string }): Promise<unknown>
}

interface WorkspaceRegistryStateFace {
  pinSession?(sessionId: string): Promise<unknown>
  unpinSession?(sessionId: string): Promise<unknown>
  archiveSession?(sessionId: string, options?: { stopActivity?: boolean }): Promise<unknown>
  unarchiveSession?(sessionId: string): Promise<unknown>
  pinnedSessionIds?: Iterable<string>
  archivedSessionIds?: Iterable<string>
}

interface SessionStatusFace {
  mark?(sessionId: string, action: Record<string, unknown>): Promise<unknown>
  follow?(signal: AbortSignal): AsyncIterable<unknown>
  records?: Map<string, { completedTurn?: unknown; readTurn?: unknown; manualUnread?: unknown; failed?: unknown }>
}

interface PermissionPresetsFace {
  set?(session: unknown, preset: string): void
}

interface AgentPresetsFace {
  remoteExportList?(): Promise<{ presets?: unknown[] }>
  list?(): Promise<unknown[]>
}

interface SessionsFace {
  get?(sessionId: string): unknown
}

interface WorkspaceRegistryFace {
  list?(): ReadonlyArray<{ id?: string; path?: string; defaultEnvironmentId?: string }>
  environments?: { mainDirectory?(id: string): string }
}

function resolveWorkspaceIdByCwd(ctx: unknown, cwd: string): string | undefined {
  try {
    const registry = readService<WorkspaceRegistryFace>(ctx, 'workspaceRegistry')
    const list = registry?.list?.()
    if (!Array.isArray(list)) return undefined
    const environments = registry?.environments
    const mainDirectory = environments?.mainDirectory
    const workspace = list.find(candidate => {
      if (typeof candidate.path === 'string' && candidate.path !== '') return candidate.path === cwd
      const envId = candidate.defaultEnvironmentId
      if (typeof envId !== 'string' || envId === '' || typeof mainDirectory !== 'function') return false
      try {
        return mainDirectory.call(environments, envId) === cwd
      } catch {
        return false
      }
    })
    return typeof workspace?.id === 'string' && workspace.id !== '' ? workspace.id : undefined
  } catch {
    return undefined
  }
}

interface SubagentsFace {
  prompt?(request: {
    requestId: string
    childSessionId: string
    delivery: 'queue' | 'steer'
    content: Array<{ type: 'text'; text: string }>
    clientTimeZone?: string
  }, signal: AbortSignal): Promise<{ messageId?: string }>
  interruptByUser?(childSessionId: string): Promise<{ accepted: true }>
  selectModelByUser?(request: {
    childSessionId: string
    provider: string
    model: string
    reasoningEffort?: string
  }, signal: AbortSignal): Promise<unknown>
}

interface HostContextFace {
  get?(name: string, strict?: boolean): unknown
  on?(event: string, listener: (...args: unknown[]) => void): (() => void) | void
}

export interface HostTurnServerHandle {
  socketPath: string
  ready: Promise<void>
  close: () => void
}

const HOST_TURN_HEARTBEAT_MS = 30_000

function readService<T>(ctx: unknown, name: string): T | undefined {
  if (ctx === null || typeof ctx !== 'object') return undefined
  const face = ctx as HostContextFace
  try {
    if (typeof face.get === 'function') {
      const value = face.get(name)
      if (value !== undefined && value !== null) return value as T
    }
  } catch {
    // Service unavailable in this composition.
  }
  return undefined
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  if (typeof error === 'object' && error !== null && typeof (error as { message?: unknown }).message === 'string') {
    return (error as { message: string }).message
  }
  return String(error)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function writeDispatchError(socket: Socket, error: unknown): void {
  const code = isRecord(error) && typeof error.code === 'string' && error.code !== '' ? error.code : undefined
  const details = isRecord(error) && isRecord(error.details) ? error.details : undefined
  writeLine(socket, {
    type: 'error',
    error: errorMessage(error),
    ...(code !== undefined ? { code } : {}),
    ...(details !== undefined ? { details } : {}),
  })
}

function normalizeReadingRecord(raw: unknown): RemoteSessionReading | undefined {
  if (!isRecord(raw)) return undefined
  const num = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0)
  return {
    completedTurn: num(raw.completedTurn),
    readTurn: num(raw.readTurn),
    manualUnread: raw.manualUnread === true,
    failed: raw.failed === true,
  }
}

function readStringSet(value: unknown): Set<string> | undefined {
  if (Array.isArray(value)) return new Set(value.filter((item): item is string => typeof item === 'string'))
  if (value !== null && typeof value === 'object' && Symbol.iterator in value) {
    try { return new Set([...(value as Iterable<unknown>)].filter((item): item is string => typeof item === 'string')) } catch { return undefined }
  }
  return undefined
}

async function readSessionReadingRecords(ctx: unknown): Promise<Map<string, RemoteSessionReading> | undefined> {
  const service = readService<SessionStatusFace>(ctx, 'sessionStatus')
  if (service === undefined) return undefined
  if (typeof service.follow === 'function') {
    const controller = new AbortController()
    let iterator: AsyncIterator<unknown> | undefined
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const iterable = service.follow(controller.signal)
      iterator = iterable[Symbol.asyncIterator]()
      const first = await Promise.race([
        iterator.next(),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error('reading baseline timed out')), 2_000)
          timer.unref?.()
        }),
      ])
      if (!first.done && isRecord(first.value) && Array.isArray(first.value.items)) {
        const out = new Map<string, RemoteSessionReading>()
        for (const item of first.value.items) {
          if (isRecord(item) && typeof item.sessionId === 'string' && item.sessionId !== '') {
            const rec = normalizeReadingRecord(item)
            if (rec !== undefined) out.set(item.sessionId, rec)
          }
        }
        return out
      }
    } catch {
      // Fall back to the service's resident record map below.
    } finally {
      if (timer !== undefined) clearTimeout(timer)
      controller.abort()
    }
  }
  if (service.records instanceof Map) {
    const out = new Map<string, RemoteSessionReading>()
    for (const [sessionId, record] of service.records.entries()) {
      if (typeof sessionId !== 'string' || sessionId === '') continue
      const rec = normalizeReadingRecord(record)
      if (rec !== undefined) out.set(sessionId, rec)
    }
    return out
  }
  return undefined
}

function extractContent(raw: unknown): { text: string; reasoning: string } {
  if (!Array.isArray(raw)) return { text: '', reasoning: '' }
  let text = ''
  let reasoning = ''
  for (const block of raw) {
    if (typeof block !== 'object' || block === null) continue
    const record = block as { type?: unknown; text?: unknown }
    if (typeof record.text !== 'string') continue
    if (record.type === 'text') text += record.text
    else if (record.type === 'reasoning') reasoning += record.text
  }
  return { text, reasoning }
}

function extractResultText(raw: unknown): string {
  if (!Array.isArray(raw)) return ''
  const parts: string[] = []
  for (const block of raw) {
    if (typeof block !== 'object' || block === null) continue
    const record = block as { type?: unknown; text?: unknown }
    if (record.type === 'text' && typeof record.text === 'string') parts.push(record.text)
  }
  return parts.join('\n')
}

function subscribeSessionEvents(
  ctx: unknown,
  sessionId: string,
  onEvent: (event: Record<string, unknown>) => void,
): () => void {
  const face = ctx as HostContextFace
  if (typeof face.on !== 'function') return () => {}
  let unsubscribe: (() => void) | void
  try {
    unsubscribe = face.on('session/event', (subject, event) => {
      const id = typeof subject === 'object' && subject !== null
        ? (subject as { id?: unknown }).id
        : undefined
      if (id !== sessionId) return
      if (typeof event !== 'object' || event === null) return
      onEvent(event as Record<string, unknown>)
    })
  } catch {
    return () => {}
  }
  return () => {
    try { if (typeof unsubscribe === 'function') unsubscribe() } catch { /* listener already released */ }
  }
}

function mapSessionEvent(event: Record<string, unknown>): { live?: RemoteTurnLiveEvent; done?: HostTurnResponse } {
  const type = typeof event.type === 'string' ? event.type : ''
  const data = (typeof event.data === 'object' && event.data !== null
    ? event.data
    : {}) as Record<string, unknown>
  if (type === 'assistant/message') {
    const message = (typeof data.message === 'object' && data.message !== null
      ? data.message
      : data) as { content?: unknown }
    const extracted = extractContent(message.content)
    if (extracted.text === '' && extracted.reasoning === '') return {}
    return {
      live: {
        kind: 'delta',
        text: extracted.text,
        ...(extracted.reasoning !== '' ? { reasoning: extracted.reasoning } : {}),
      },
    }
  }
  if (type === 'tool/call') {
    const callId = typeof data.callId === 'string' ? data.callId : undefined
    const name = typeof data.name === 'string' && data.name !== '' ? data.name : 'tool'
    const rawArguments = data.arguments
    const args = typeof rawArguments === 'string'
      ? rawArguments
      : rawArguments === undefined ? undefined : JSON.stringify(rawArguments)
    return {
      live: {
        kind: 'tool_start',
        ...(callId !== undefined ? { callId } : {}),
        name,
        ...(args !== undefined ? { arguments: args } : {}),
      },
    }
  }
  if (type === 'tool/result') {
    const message = (typeof data.message === 'object' && data.message !== null
      ? data.message
      : {}) as { toolCallId?: unknown; content?: unknown; isError?: unknown }
    const callId = typeof message.toolCallId === 'string' ? message.toolCallId : undefined
    return {
      live: {
        kind: 'tool_end',
        ...(callId !== undefined ? { callId } : {}),
        name: '',
        output: extractResultText(message.content),
        isError: message.isError === true,
      },
    }
  }
  if (type === 'turn/end') {
    const reason = (typeof data.reason === 'object' && data.reason !== null
      ? data.reason
      : {}) as { kind?: unknown; error?: { message?: unknown } }
    const kind = typeof reason.kind === 'string' ? reason.kind : ''
    const ok = kind === 'completed'
    const cancelled = kind === 'aborted'
    const error = kind === 'error'
      ? (typeof reason.error?.message === 'string' && reason.error.message !== ''
          ? reason.error.message
          : 'remote turn failed')
      : undefined
    return {
      done: {
        type: 'done',
        ok,
        ...(cancelled ? { cancelled: true } : {}),
        ...(error !== undefined ? { error } : {}),
      },
    }
  }
  return {}
}

function writeLine(socket: Socket, response: HostTurnResponse): void {
  if (socket.destroyed || !socket.writable) return
  try { socket.write(`${JSON.stringify(response)}\n`) } catch { /* socket closed mid-write */ }
}

function buildPromptContent(request: HostTurnPromptRequest): unknown[] {
  const content: unknown[] = []
  if (request.prompt.trim() !== '') content.push({ type: 'text', text: request.prompt })
  for (const image of request.images ?? []) {
    if (typeof image?.mediaType !== 'string' || typeof image.data !== 'string' || image.data === '') continue
    content.push({
      type: 'image',
      mediaType: image.mediaType,
      data: image.data,
      ...(typeof image.name === 'string' && image.name !== '' ? { name: image.name } : {}),
    })
  }
  return content
}

async function handlePrompt(
  ctx: unknown,
  socket: Socket,
  request: HostTurnPromptRequest,
  heartbeatMs: number,
): Promise<void> {
  const controller = readService<SessionControllerFace>(ctx, 'sessionController')
  if (controller === undefined || typeof controller.prompt !== 'function') {
    writeLine(socket, { type: 'error', error: 'remote host session controller unavailable' })
    return
  }
  if (typeof request.cwd !== 'string' || request.cwd.trim() === '') {
    writeLine(socket, { type: 'error', error: 'cwd is required' })
    return
  }
  const mode: 'queue' | 'steer' = request.mode === 'steer' ? 'steer' : 'queue'
  const content = buildPromptContent(request)
  if (content.length === 0) {
    writeLine(socket, { type: 'error', error: 'prompt cannot be empty' })
    return
  }

  const signal = new AbortController().signal
  let unsubscribe: () => void = () => {}
  let unsubscribed = false
  const releaseEvents = (): void => {
    if (unsubscribed) return
    unsubscribed = true
    unsubscribe()
  }
  let accepted = false
  let finished = false
  let heartbeat: ReturnType<typeof setInterval> | undefined
  const pendingLines: string[] = []
  const write = (response: HostTurnResponse): void => {
    if (accepted) writeLine(socket, response)
    else pendingLines.push(`${JSON.stringify(response)}\n`)
  }
  socket.once('close', releaseEvents)
  socket.once('close', () => {
    if (heartbeat !== undefined) clearInterval(heartbeat)
  })

  try {
    let sessionId = typeof request.sessionId === 'string' && request.sessionId !== ''
      ? request.sessionId
      : undefined
    if (sessionId !== undefined && request.fresh === true) {
      if (typeof controller.create !== 'function') {
        writeLine(socket, { type: 'error', error: 'remote host cannot create sessions' })
        return
      }
      const workspaceId = resolveWorkspaceIdByCwd(ctx, request.cwd)
      const agentPreset = typeof request.agentPreset === 'string' && request.agentPreset.trim() !== ''
        ? request.agentPreset.trim()
        : undefined
      const created = await controller.create({
        sessionId,
        ...(workspaceId !== undefined ? { workspaceId } : { cwd: request.cwd }),
        ...(agentPreset !== undefined ? { agentPreset } : {}),
      })
      if (created.sessionId !== sessionId) {
        writeLine(socket, { type: 'error', error: 'remote host created a different session id' })
        return
      }
    }
    if (sessionId === undefined) {
      if (typeof controller.create !== 'function') {
        writeLine(socket, { type: 'error', error: 'remote host cannot create sessions' })
        return
      }
      const workspaceId = resolveWorkspaceIdByCwd(ctx, request.cwd)
      const agentPreset = typeof request.agentPreset === 'string' && request.agentPreset.trim() !== ''
        ? request.agentPreset.trim()
        : undefined
      const created = await controller.create({
        ...(workspaceId !== undefined ? { workspaceId } : { cwd: request.cwd }),
        ...(agentPreset !== undefined ? { agentPreset } : {}),
      })
      sessionId = created.sessionId
    }

    let session: unknown
    if (typeof controller.resolveAgent === 'function') {
      const resolved = await controller.resolveAgent(sessionId)
      if (resolved !== undefined && typeof resolved === 'object' && 'error' in resolved && resolved.error !== undefined) {
        throw resolved.error
      }
      session = resolved?.agent?.session
    }
    if (
      request.provider !== undefined && request.model !== undefined
      && typeof controller.selectModel === 'function'
    ) {
      await controller.selectModel({
        sessionId,
        provider: request.provider,
        model: request.model,
        ...(request.reasoningEffort !== undefined ? { reasoningEffort: request.reasoningEffort } : {}),
      })
    }
    if (request.permissionMode !== undefined) {
      const presets = readService<PermissionPresetsFace>(ctx, 'permissionPresets')
      const target = session ?? readService<SessionsFace>(ctx, 'sessions')?.get?.(sessionId)
      if (presets?.set !== undefined && target !== undefined) {
        try { presets.set(target, request.permissionMode) } catch { /* keep session's current preset */ }
      }
    }

    let wasRunning = false
    if (typeof controller.state === 'function') {
      const state = await controller.state({ sessionId }, signal)
      wasRunning = state?.running === true
    }
    const streamTurn = request.stream === true && !wasRunning
    const promptMode: 'queue' | 'steer' = mode === 'steer' && !wasRunning ? 'queue' : mode

    if (streamTurn) {
      unsubscribe = subscribeSessionEvents(ctx, sessionId, (event) => {
        if (finished) return
        const mapped = mapSessionEvent(event)
        if (mapped.live !== undefined) write({ type: 'event', event: mapped.live })
        if (mapped.done !== undefined) {
          finished = true
          if (heartbeat !== undefined) clearInterval(heartbeat)
          write(mapped.done)
          if (accepted) {
            releaseEvents()
            socket.end()
          }
        }
      })
    }

    await controller.prompt({
      requestId: request.requestId,
      sessionId,
      mode: promptMode,
      content,
    }, signal)

    accepted = true
    writeLine(socket, { type: 'accepted', sessionId, started: streamTurn })
    for (const line of pendingLines.splice(0)) {
      if (!socket.destroyed && socket.writable) {
        try { socket.write(line) } catch { /* socket closed mid-write */ }
      }
    }
    if (!streamTurn) {
      writeLine(socket, { type: 'done', ok: true })
      socket.end()
      return
    }
    heartbeat = setInterval(() => {
      if (!finished) writeLine(socket, { type: 'heartbeat' })
    }, heartbeatMs)
    if (finished) {
      clearInterval(heartbeat)
      releaseEvents()
      socket.end()
    }
  } catch (error) {
    if (heartbeat !== undefined) clearInterval(heartbeat)
    releaseEvents()
    writeLine(socket, { type: 'error', error: errorMessage(error) })
    socket.end()
  }
}

async function handleConnection(ctx: unknown, socket: Socket, heartbeatMs: number): Promise<void> {
  socket.setEncoding('utf8')
  let buffer = ''
  let handled = false
  socket.on('error', () => { /* connection closed by client */ })
  socket.on('close', () => { /* prompt streaming keeps remote turn alive */ })
  socket.on('data', (chunk: string) => {
    if (handled) return
    buffer += chunk
    const newline = buffer.indexOf('\n')
    if (newline < 0) return
    handled = true
    const line = buffer.slice(0, newline).trim()
    if (line === '') {
      socket.end()
      return
    }
    let request: HostTurnRequest
    try {
      request = JSON.parse(line) as HostTurnRequest
    } catch {
      writeLine(socket, { type: 'error', error: 'invalid JSON request' })
      socket.end()
      return
    }
    void dispatch(ctx, socket, request, heartbeatMs)
  })
}

function sideProjectionsOf(agentCtx: unknown, ctx: unknown): SideProjectionsFace | undefined {
  for (const candidate of [agentCtx, ctx]) {
    if (candidate === null || candidate === undefined || typeof candidate !== 'object') continue
    const service = readService<SideProjectionsFace>(candidate, 'sessionProjections')
      ?? (candidate as { sessionProjections?: SideProjectionsFace }).sessionProjections
    if (service !== undefined && service !== null) return service
  }
  return undefined
}

async function dropInheritedSideState(ctx: unknown, agentCtx: unknown, agent: SideForkAgentFace): Promise<void> {
  const session = agent.session
  if (session === undefined) return
  let hasUnfinishedTodo = false
  if (typeof session.readEvents === 'function' && typeof session.inheritedEventCount === 'number') {
    const inherited = await session.readEvents(0, session.inheritedEventCount)
    let lastTodoWrite: unknown
    for (let index = inherited.length - 1; index >= 0; index -= 1) {
      const event = inherited[index]
      if (event !== undefined && event.type === 'todo/write') {
        lastTodoWrite = event.data
        break
      }
    }
    const todos = isRecord(lastTodoWrite) && Array.isArray(lastTodoWrite.todos) ? lastTodoWrite.todos : undefined
    // todos resets on turn/start while todoReminder still folds raw todo/write events.
    hasUnfinishedTodo = todos !== undefined && todos.some(todo => !isRecord(todo) || todo.status !== 'completed')
  }
  const values = sideProjectionsOf(agentCtx, ctx)?.getProjections?.(session, ['todos', 'plan', 'goal'])?.values
  if (typeof session.append !== 'function') return
  if ((values?.todos?.length ?? 0) > 0 || hasUnfinishedTodo) {
    session.append('todo/write', { todos: [] })
  }
  if (values?.plan?.active === true || values?.plan?.pending === true) {
    session.append('plan/mode', { active: false })
  }
  const goal = values?.goal
  if (goal !== undefined && goal !== null && isRecord(goal.goal)
    && typeof goal.goal.id === 'string' && typeof goal.goal.revision === 'number') {
    session.append('goal/change', {
      kind: 'goal/change',
      version: 1,
      operation: 'clear',
      cleared: { id: goal.goal.id, revision: goal.goal.revision + 1 },
      clearedAt: Math.max(Date.now(), typeof goal.updatedAt === 'number' ? goal.updatedAt : 0),
    })
  }
}

function sideForkPlanner(ctx: unknown, sessionId: string): (source: unknown) => SideForkPlan {
  return (source) => {
    const origin = isRecord(source) && isRecord(source.header) && typeof source.header.origin === 'string'
      ? source.header.origin
      : undefined
    if (origin === 'subagent' || origin === 'side') {
      throw Object.assign(
        new Error(origin === 'subagent'
          ? 'a subagent Session cannot be the source of a side conversation'
          : 'a side conversation cannot be the source of another side conversation'),
        { code: 'gateway/bad-request' },
      )
    }
    return {
      cut: { kind: 'latest-started' },
      meta: { origin: 'side', parentSession: sessionId },
      beforePresetMount: (_agentCtx, agent) => { agent.inbox?.clear?.() },
      afterPresetMount: (agentCtx, agent) => dropInheritedSideState(ctx, agentCtx, agent),
    }
  }
}

export async function handleForkSide(ctx: unknown, socket: Socket, sessionId: string): Promise<void> {
  try {
    const controller = readService<SessionControllerFace>(ctx, 'sessionController')
    if (controller === undefined || (typeof controller.forkSession !== 'function' && typeof controller.fork !== 'function')) {
      throw new Error('remote host session controller unavailable')
    }
    if (typeof sessionId !== 'string' || sessionId === '') {
      throw new Error('sessionId is required')
    }
    const forked = typeof controller.forkSession === 'function'
      ? await controller.forkSession(sessionId, sideForkPlanner(ctx, sessionId))
      : await controller.fork?.({ sessionId, origin: 'side' })
    if (typeof forked?.sessionId !== 'string' || forked.sessionId === '') {
      throw new Error('remote host did not return a side session id')
    }
    writeLine(socket, { type: 'forked', sessionId: forked.sessionId })
  } catch (error) {
    writeDispatchError(socket, error)
  }
  socket.end()
}

async function dispatch(ctx: unknown, socket: Socket, request: HostTurnRequest, heartbeatMs: number): Promise<void> {
  if (request.op === 'hello') {
    writeLine(socket, { type: 'ready', pid: process.pid })
    socket.end()
    return
  }
  if (request.op === 'prompt') {
    await handlePrompt(ctx, socket, request, heartbeatMs)
    return
  }
  if (request.op === 'list-presets') {
    await handleListPresets(ctx, socket)
    return
  }
  if (request.op === 'list-reading') {
    await handleListReading(ctx, socket)
    return
  }
  if (request.op === 'session-action') {
    await handleSessionAction(ctx, socket, request)
    return
  }
  if (request.op === 'subagent-prompt') {
    const subagents = readService<SubagentsFace>(ctx, 'subagents')
    try {
      if (subagents === undefined || typeof subagents.prompt !== 'function') {
        throw new Error('remote host subagent service unavailable')
      }
      const receipt = await subagents.prompt({
        requestId: request.requestId,
        childSessionId: request.childSessionId,
        delivery: request.delivery === 'steer' ? 'steer' : 'queue',
        content: request.content.map(part => ({ type: 'text' as const, text: part.text })),
        ...(request.clientTimeZone !== undefined ? { clientTimeZone: request.clientTimeZone } : {}),
      }, new AbortController().signal)
      writeLine(socket, {
        type: 'accepted-subagent',
        ...(typeof receipt?.messageId === 'string' ? { messageId: receipt.messageId } : {}),
      })
      socket.end()
    } catch (error) {
      writeLine(socket, { type: 'error', error: errorMessage(error) })
      socket.end()
    }
    return
  }
  if (request.op === 'subagent-interrupt') {
    const subagents = readService<SubagentsFace>(ctx, 'subagents')
    try {
      if (subagents === undefined || typeof subagents.interruptByUser !== 'function') {
        throw new Error('remote host subagent service unavailable')
      }
      await subagents.interruptByUser(request.childSessionId)
      writeLine(socket, { type: 'accepted-interrupt' })
      socket.end()
    } catch (error) {
      writeLine(socket, { type: 'error', error: errorMessage(error) })
      socket.end()
    }
    return
  }
  const controller = readService<SessionControllerFace>(ctx, 'sessionController')
  try {
    if (request.op === 'cancel') {
      if (controller === undefined || typeof controller.cancel !== 'function') {
        throw new Error('remote host session controller unavailable')
      }
      if (typeof request.sessionId !== 'string' || request.sessionId === '') {
        throw new Error('sessionId is required')
      }
      controller.cancel({ sessionId: request.sessionId })
      writeLine(socket, { type: 'accepted-cancel' })
      socket.end()
      return
    }
    if (request.op === 'update-queue') {
      if (controller === undefined || typeof controller.updateQueue !== 'function') {
        throw new Error('remote host session controller unavailable')
      }
      await controller.updateQueue({
        sessionId: request.sessionId,
        itemId: request.itemId,
        action: request.action,
      })
      writeLine(socket, { type: 'accepted-queue' })
      socket.end()
      return
    }
    if (request.op === 'session-states') {
      if (controller === undefined || typeof controller.state !== 'function') {
        throw new Error('remote host session controller state is unavailable')
      }
      const sessionIds = Array.isArray(request.sessionIds) ? request.sessionIds.slice(0, 200) : []
      if (sessionIds.some(id => typeof id !== 'string' || id === '')) throw new Error('session-states requires valid sessionIds')
      const states: Array<{ sessionId: string; running: boolean }> = []
      for (const sessionId of new Set(sessionIds)) {
        const state = await controller.state({ sessionId }, AbortSignal.timeout(5_000))
        states.push({ sessionId, running: state?.running === true })
      }
      writeLine(socket, { type: 'session-states', states })
      socket.end()
      return
    }
    if (request.op === 'fork-side') {
      await handleForkSide(ctx, socket, request.sessionId)
      return
    }
    if (request.op === 'select-model') {
      if (
        typeof request.sessionId !== 'string' || request.sessionId === ''
        || typeof request.provider !== 'string' || request.provider === ''
        || typeof request.model !== 'string' || request.model === ''
      ) {
        throw new Error('select-model requires sessionId, provider and model')
      }
      const effort = typeof request.reasoningEffort === 'string' && request.reasoningEffort !== ''
        ? { reasoningEffort: request.reasoningEffort }
        : {}
      if (request.subagent === true) {
        const subagents = readService<SubagentsFace>(ctx, 'subagents')
        if (subagents === undefined || typeof subagents.selectModelByUser !== 'function') {
          throw new Error('remote host subagent model selection is unavailable')
        }
        await subagents.selectModelByUser({
          childSessionId: request.sessionId,
          provider: request.provider,
          model: request.model,
          ...effort,
        }, new AbortController().signal)
      } else {
        if (controller === undefined || typeof controller.selectModel !== 'function') {
          throw new Error('remote host session controller model selection is unavailable')
        }
        await controller.selectModel({
          sessionId: request.sessionId,
          provider: request.provider,
          model: request.model,
          ...effort,
        })
      }
      writeLine(socket, { type: 'selected-model' })
      socket.end()
      return
    }
    writeLine(socket, { type: 'error', error: 'unknown operation' })
    socket.end()
  } catch (error) {
    writeDispatchError(socket, error)
    socket.end()
  }
}

const SESSION_ACTION_KINDS = new Set<RemoteSessionActionKind>([
  'pin',
  'unpin',
  'rename',
  'archive',
  'unarchive',
  'mark-read',
  'mark-unread',
  'mark-acknowledge',
  'fork',
])

async function handleListReading(ctx: unknown, socket: Socket): Promise<void> {
  try {
    const records = await readSessionReadingRecords(ctx)
    if (records === undefined) {
      throw new Error('remote host session status service is unavailable')
    }
    const items = [...records.entries()].map(([sessionId, rec]) => ({ sessionId, ...rec }))
    writeLine(socket, { type: 'reading-list', items })
  } catch (error) {
    writeDispatchError(socket, error)
  }
  socket.end()
}

async function handleSessionAction(
  ctx: unknown,
  socket: Socket,
  request: HostTurnSessionActionRequest,
): Promise<void> {
  try {
    const sessionId = typeof request.sessionId === 'string' ? request.sessionId.trim() : ''
    if (sessionId === '' || !SESSION_ACTION_KINDS.has(request.action)) {
      throw new Error('session-action requires a valid sessionId and action')
    }
    if (request.action === 'rename') {
      const controller = readService<SessionControllerFace>(ctx, 'sessionController')
      if (controller === undefined || typeof controller.rename !== 'function') {
        throw new Error('remote host session rename is unavailable')
      }
      const title = typeof request.title === 'string' ? request.title : ''
      if (title.trim() === '') throw new Error('session title must not be empty')
      const renamed = await controller.rename({ sessionId, title })
      writeLine(socket, {
        type: 'session-action-ok',
        action: 'rename',
        sessionId,
        title: renamed.title,
        ...(typeof renamed.seq === 'number' ? { seq: renamed.seq } : {}),
      })
      socket.end()
      return
    }
    if (request.action === 'fork') {
      const controller = readService<SessionControllerFace>(ctx, 'sessionController')
      if (controller === undefined || typeof controller.fork !== 'function') {
        throw new Error('remote host session fork is unavailable')
      }
      const forked = await controller.fork({
        sessionId,
        ...(request.allowMigration !== undefined ? { allowMigration: request.allowMigration } : {}),
      })
      if (!isRecord(forked) || typeof forked.sessionId !== 'string' || forked.sessionId === '') {
        throw new Error('remote host did not return a fork session id')
      }
      writeLine(socket, {
        type: 'session-action-ok',
        action: 'fork',
        sessionId: forked.sessionId,
      })
      socket.end()
      return
    }
    if (request.action === 'pin' || request.action === 'unpin' || request.action === 'archive' || request.action === 'unarchive') {
      const wsController = readService<WorkspaceControllerFace>(ctx, 'workspaceController')
      const registry = readService<WorkspaceRegistryStateFace>(ctx, 'workspaceRegistry')
      let result: unknown
      if (request.action === 'pin') {
        if (typeof wsController?.pinSession === 'function') result = await wsController.pinSession({ sessionId })
        else if (typeof registry?.pinSession === 'function') result = await registry.pinSession(sessionId)
        else throw new Error('remote host workspace pin is unavailable')
      } else if (request.action === 'unpin') {
        if (typeof wsController?.unpinSession === 'function') result = await wsController.unpinSession({ sessionId })
        else if (typeof registry?.unpinSession === 'function') result = await registry.unpinSession(sessionId)
        else throw new Error('remote host workspace unpin is unavailable')
      } else if (request.action === 'archive') {
        if (typeof wsController?.archiveSession === 'function') {
          result = await wsController.archiveSession({
            sessionId,
            ...(request.stopActivity === true ? { stopActivity: true } : {}),
          })
        } else if (typeof registry?.archiveSession === 'function') {
          result = await registry.archiveSession(sessionId, request.stopActivity === true ? { stopActivity: true } : {})
        } else throw new Error('remote host workspace archive is unavailable')
      } else {
        if (typeof wsController?.unarchiveSession === 'function') result = await wsController.unarchiveSession({ sessionId })
        else if (typeof registry?.unarchiveSession === 'function') result = await registry.unarchiveSession(sessionId)
        else throw new Error('remote host workspace unarchive is unavailable')
      }
      const value = isRecord(result) ? result : undefined
      const pinnedSet = readStringSet(value?.pinnedSessionIds) ?? readStringSet(registry?.pinnedSessionIds)
      const archivedSet = readStringSet(value?.archivedSessionIds) ?? readStringSet(registry?.archivedSessionIds)
      const pinned = pinnedSet !== undefined ? pinnedSet.has(sessionId) : request.action === 'pin'
      const archived = archivedSet !== undefined
        ? archivedSet.has(sessionId)
        : (request.action === 'archive' ? true : request.action === 'unarchive' ? false : undefined)
      writeLine(socket, {
        type: 'session-action-ok',
        action: request.action,
        sessionId,
        pinned,
        ...(archived !== undefined ? { archived } : {}),
      })
      socket.end()
      return
    }

    const status = readService<SessionStatusFace>(ctx, 'sessionStatus')
    if (status === undefined || typeof status.mark !== 'function') {
      throw new Error('remote host session status service is unavailable')
    }
    const before = (await readSessionReadingRecords(ctx))?.get(sessionId)
    const throughTurn = typeof request.throughTurn === 'number' && Number.isFinite(request.throughTurn) && request.throughTurn >= 0
      ? Math.trunc(request.throughTurn)
      : (before?.completedTurn ?? 0)
    const markAction = request.action === 'mark-unread'
      ? { type: 'unread' }
      : request.action === 'mark-acknowledge'
        ? { type: 'acknowledge', throughTurn }
        : { type: 'read', throughTurn }
    await status.mark(sessionId, markAction)
    const after = (await readSessionReadingRecords(ctx))?.get(sessionId)
    const completedTurn = before?.completedTurn ?? throughTurn
    const fallbackReading: RemoteSessionReading = {
      completedTurn,
      readTurn: request.action === 'mark-unread' ? (before?.readTurn ?? 0) : Math.max(before?.readTurn ?? 0, Math.min(throughTurn, completedTurn)),
      manualUnread: request.action === 'mark-unread' ? true : request.action === 'mark-acknowledge' ? (before?.manualUnread ?? false) : false,
      failed: before?.failed ?? false,
    }
    writeLine(socket, {
      type: 'session-action-ok',
      action: request.action,
      sessionId,
      reading: after ?? fallbackReading,
    })
    socket.end()
  } catch (error) {
    writeDispatchError(socket, error)
    socket.end()
  }
}

function readAgentPresetOptions(raw: unknown): RemoteAgentPresetOption[] {
  if (!Array.isArray(raw)) return []
  const out: RemoteAgentPresetOption[] = []
  for (const item of raw) {
    if (typeof item !== 'object' || item === null) continue
    const record = item as Record<string, unknown>
    if (typeof record.id !== 'string' || record.id.trim() === '') continue
    out.push({
      id: record.id,
      ...(typeof record.name === 'string' && record.name !== '' ? { name: record.name } : {}),
      ...(typeof record.description === 'string' && record.description !== '' ? { description: record.description } : {}),
      ...(typeof record.order === 'number' && Number.isFinite(record.order) ? { order: record.order } : {}),
      ...(record.isDefault === true ? { isDefault: true } : {}),
    })
  }
  return out
}

async function handleListPresets(ctx: unknown, socket: Socket): Promise<void> {
  try {
    const presetsService = readService<AgentPresetsFace>(ctx, 'agentPresets')
    let rows: unknown[] = []
    if (presetsService !== undefined) {
      if (typeof presetsService.remoteExportList === 'function') {
        const roster = await presetsService.remoteExportList()
        rows = Array.isArray(roster?.presets) ? roster.presets : []
      } else if (typeof presetsService.list === 'function') {
        rows = await presetsService.list()
      }
    }
    writeLine(socket, { type: 'presets', presets: readAgentPresetOptions(rows) })
  } catch (error) {
    writeLine(socket, { type: 'error', error: errorMessage(error) })
  }
  socket.end()
}

export function startHostTurnServer(
  ctx: unknown,
  options: { socketPath?: string; heartbeatMs?: number } = {},
): HostTurnServerHandle | undefined {
  if (process.platform === 'win32') return undefined
  if (typeof (ctx as { get?: unknown } | null)?.get !== 'function') return undefined
  const socketPath = options.socketPath ?? join(dshHome(), HOST_TURN_SOCKET_NAME)
  const heartbeatMs = options.heartbeatMs ?? HOST_TURN_HEARTBEAT_MS
  try { mkdirSync(dirname(socketPath), { recursive: true, mode: 0o700 }) } catch { /* host home unavailable */ }
  try { unlinkSync(socketPath) } catch { /* no stale socket */ }
  let closed = false
  const server = createServer((socket) => {
    try { void handleConnection(ctx, socket, heartbeatMs) } catch { /* per-connection failure isolated */ }
  })
  const close = (): void => {
    if (closed) return
    closed = true
    try { server.close() } catch { /* already closed */ }
    try { unlinkSync(socketPath) } catch { /* already removed */ }
  }
  server.on('error', () => { close() })
  const ready = new Promise<void>((resolve) => {
    server.listen(socketPath, () => {
      try { chmodSync(socketPath, 0o600) } catch { /* best-effort permission hardening */ }
      resolve()
    })
  })
  return { socketPath, ready, close }
}
