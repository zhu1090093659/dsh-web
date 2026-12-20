import type {
  HarnessPermissionKind,
  HarnessOptionItem,
  HarnessPermissionOption,
  HarnessPermissionView,
  HarnessProtocolKind,
  HarnessRuntimePatch,
  HarnessToolView,
} from '../protocol.ts'
import {
  JsonRpcPeer,
  errorMessage,
  harnessToolStatus,
  isRecord,
  type HarnessDriver,
  type HarnessDriverContext,
  type HarnessRuntimeSnapshot,
  type HarnessStdioExit,
  type HarnessTurnOutcome,
} from './harness-driver.ts'
import { applyAcpConfigPatch, buildAcpOptionSet, openAcpSession, readCurrentAcpValues } from './harness-acp-config.ts'

const START_TIMEOUT_MS = 30_000
const TEXT_MAX = 2_000
const STDERR_BUFFER_MAX = 8_192
const STDERR_TAIL_MAX = 1_024

function clip(text: string, max = TEXT_MAX): string {
  return text.length <= max ? text : text.slice(0, max) + '…'
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined
}

function stringifyClipped(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value === 'string') return value === '' ? undefined : clip(value)
  try {
    const text = JSON.stringify(value)
    return text === undefined ? undefined : clip(text)
  } catch {
    return clip(String(value))
  }
}

function summarizeContent(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value === 'string') return value === '' ? undefined : clip(value)
  if (!Array.isArray(value)) return stringifyClipped(value)
  const parts: string[] = []
  for (const entry of value) {
    if (typeof entry === 'string') {
      if (entry !== '') parts.push(entry)
      continue
    }
    if (!isRecord(entry)) continue
    if (entry.type === 'content' && isRecord(entry.content)) {
      const inner = entry.content
      if (inner.type === 'text' && typeof inner.text === 'string') {
        if (inner.text !== '') parts.push(inner.text)
        continue
      }
      const text = stringifyClipped(inner)
      if (text !== undefined) parts.push(text)
      continue
    }
    if (entry.type === 'diff' && typeof entry.path === 'string' && entry.path !== '') {
      parts.push('diff ' + entry.path)
      continue
    }
    if (entry.type === 'terminal' && typeof entry.terminalId === 'string' && entry.terminalId !== '') {
      parts.push('terminal ' + entry.terminalId)
      continue
    }
    const text = stringifyClipped(entry)
    if (text !== undefined) parts.push(text)
  }
  const joined = parts.join('\n')
  return joined === '' ? undefined : clip(joined)
}

function permissionOptionKind(value: unknown): HarnessPermissionKind {
  if (value === 'allow_once' || value === 'allow_always' || value === 'reject_once' || value === 'reject_always') return value
  return 'reject_once'
}

function describeExit(info: HarnessStdioExit, stderr: string): string {
  const detail = info.error !== undefined && info.error !== ''
    ? info.error
    : info.signal !== undefined && info.signal !== null
      ? 'signal ' + info.signal
      : 'exit code ' + String(info.code)
  const tail = stderr.trim()
  const clipped = tail.length > STDERR_TAIL_MAX ? tail.slice(-STDERR_TAIL_MAX) : tail
  return 'the harness process exited: ' + detail + (clipped === '' ? '' : '; stderr: ' + clipped)
}

function unsupportedRequestError(): Error {
  const error = new Error('dsh-agents does not support this server request') as Error & { code?: number }
  error.code = -32601
  return error
}

interface AcpTurn {
  text: string
  aborted: boolean
}

interface PendingPermission {
  settle(optionId: string | undefined): void
}


function buildToolView(toolCallId: string, update: Record<string, unknown>, base: HarnessToolView | undefined): HarnessToolView {
  const title = nonEmptyString(update.title) ?? base?.title ?? toolCallId
  const kind = nonEmptyString(update.kind) ?? base?.kind
  const status = update.status !== undefined && update.status !== null ? harnessToolStatus(update.status) : (base?.status ?? 'unknown')
  let summary = base?.summary
  let content = base?.content
  if (update.rawInput !== undefined && update.rawInput !== null) summary = stringifyClipped(update.rawInput) ?? summary
  if (update.content !== undefined && update.content !== null) content = summarizeContent(update.content)
  if (update.rawOutput !== undefined && update.rawOutput !== null) content = stringifyClipped(update.rawOutput) ?? content
  if (summary === undefined && content !== undefined) summary = content
  return {
    id: toolCallId,
    title,
    ...(kind === undefined ? {} : { kind }),
    status,
    ...(summary === undefined || summary === '' ? {} : { summary }),
    ...(content === undefined || content === '' ? {} : { content }),
  }
}

/** Persistent ACP session driver for `kimi acp` and `agy acp`. */
export class AcpHarnessDriver implements HarnessDriver {
  readonly kind: HarnessProtocolKind = 'acp'
  private readonly ctx: HarnessDriverContext
  private readonly peer: JsonRpcPeer
  private readonly tools = new Map<string, HarnessToolView>()
  private readonly pendingPermissions = new Map<string, PendingPermission>()
  private sessionIdValue: string | undefined
  private sessionCloseSupported = false
  private configOptions: unknown[] = []
  private sessionResult: Record<string, unknown> | undefined
  private authMethods: HarnessOptionItem[] = []
  private currentModel: string | undefined
  private currentEffort: string | undefined
  private currentMode: string | undefined
  private activeTurn: AcpTurn | undefined
  private exitInfo: HarnessStdioExit | undefined
  private stderr = ''
  private closing: Promise<void> | undefined
  private closed = false

  constructor(ctx: HarnessDriverContext) {
    this.ctx = ctx
    this.currentModel = nonEmptyString(ctx.profile.model)
    this.currentEffort = nonEmptyString(ctx.profile.reasoningEffort)
    this.currentMode = nonEmptyString(ctx.profile.sessionMode)
    ctx.stdio.onStderr((chunk) => { this.appendStderr(chunk) })
    this.peer = new JsonRpcPeer(ctx.stdio, {
      onNotification: (method, params) => { this.handleNotification(method, params) },
      onRequest: (method, params, id) => this.handleRequest(method, params, id),
      onProtocolError: (message) => { this.reportStatus(message) },
    })
    ctx.stdio.onExit((info) => { this.handleExit(info) })
  }

  get sessionId(): string | undefined { return this.sessionIdValue }

  async start(): Promise<void> {
    const exit = this.currentExitInfo()
    if (exit !== undefined) throw new Error(this.exitError(exit))
    const init = await this.peer.request('initialize', {
      protocolVersion: 1,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
        auth: { terminal: false },
      },
      clientInfo: { name: 'dsh-agents', version: '1.0.0' },
    }, { timeoutMs: START_TIMEOUT_MS })
    if (!isRecord(init) || typeof init.protocolVersion !== 'number') {
      throw new Error('the ACP agent did not return a numeric protocolVersion')
    }
    const capabilities = isRecord(init.agentCapabilities) ? init.agentCapabilities : undefined
    const sessionCapabilities = capabilities !== undefined && isRecord(capabilities.sessionCapabilities) ? capabilities.sessionCapabilities : undefined
    this.sessionCloseSupported = isRecord(sessionCapabilities?.close)
    const opened = await openAcpSession(this.peer, this.ctx.cwd, this.ctx.profile, init)
    const sessionId = opened.sessionId
    this.sessionIdValue = sessionId
    this.ctx.events.onSessionId(sessionId)
    this.sessionResult = opened.result
    this.configOptions = opened.configOptions
    this.authMethods = opened.authMethods
    const advertised = readCurrentAcpValues(this.configOptions, this.sessionResult)
    this.currentModel = this.ctx.profile.model?.trim() || advertised.model
    this.currentEffort = this.ctx.profile.reasoningEffort?.trim() || advertised.reasoningEffort
    this.currentMode = this.ctx.profile.sessionMode?.trim() || advertised.sessionMode
    const initial: HarnessRuntimePatch = {
      ...(this.ctx.profile.model?.trim() ? { model: this.ctx.profile.model.trim() } : {}),
      ...(this.ctx.profile.reasoningEffort?.trim() ? { reasoningEffort: this.ctx.profile.reasoningEffort.trim() } : {}),
      ...(this.ctx.profile.sessionMode?.trim() ? { sessionMode: this.ctx.profile.sessionMode.trim() } : {}),
    }
    if (initial.model !== undefined || initial.reasoningEffort !== undefined || initial.sessionMode !== undefined) {
      const patched = await applyAcpConfigPatch(this.peer, sessionId, this.configOptions, initial, { result: this.sessionResult })
      this.configOptions = patched.configOptions
      this.currentModel = patched.applied.model ?? this.currentModel
      this.currentEffort = patched.applied.reasoningEffort ?? this.currentEffort
      this.currentMode = patched.applied.sessionMode ?? this.currentMode
    }
  }

  async configure(patch: HarnessRuntimePatch): Promise<HarnessRuntimeSnapshot> {
    if (this.closed) throw new Error('the protocol connection was closed')
    if (this.activeTurn !== undefined) throw new Error('a turn is already running')
    if (this.sessionIdValue === undefined) throw new Error('the ACP session has not been started')
    const patched = await applyAcpConfigPatch(this.peer, this.sessionIdValue, this.configOptions, patch, { result: this.sessionResult })
    this.configOptions = patched.configOptions
    this.currentModel = patched.applied.model ?? this.currentModel
    this.currentEffort = patched.applied.reasoningEffort ?? this.currentEffort
    this.currentMode = patched.applied.sessionMode ?? this.currentMode
    return this.runtimeState()
  }

  runtimeState(): HarnessRuntimeSnapshot {
    const options = buildAcpOptionSet(this.configOptions, { result: this.sessionResult, authMethods: this.authMethods })
    return {
      ...(this.currentModel === undefined ? {} : { model: this.currentModel }),
      ...(this.currentEffort === undefined ? {} : { reasoningEffort: this.currentEffort }),
      ...(this.currentMode === undefined ? {} : { sessionMode: this.currentMode }),
      options: {
        ...options,
        ...(this.currentModel === undefined ? {} : { currentModel: this.currentModel }),
        ...(this.currentEffort === undefined ? {} : { currentEffort: this.currentEffort }),
        ...(this.currentMode === undefined ? {} : { currentMode: this.currentMode }),
      },
    }
  }

  async prompt(text: string, signal?: AbortSignal): Promise<HarnessTurnOutcome> {
    if (this.activeTurn !== undefined) throw new Error('a turn is already running')
    if (this.sessionIdValue === undefined) throw new Error('the ACP session has not been started')
    const sessionId = this.sessionIdValue
    if (signal?.aborted === true) return this.abortedOutcome('', sessionId)
    const exit = this.currentExitInfo()
    if (exit !== undefined) return { ok: false, text: '', error: this.exitError(exit), sessionId }
    const turn: AcpTurn = { text: '', aborted: false }
    this.activeTurn = turn
    const onAbort = (): void => { void this.cancel() }
    signal?.addEventListener('abort', onAbort, { once: true })
    try {
      const result = await this.peer.request('session/prompt', { sessionId, prompt: [{ type: 'text', text }] })
      const stopReason = isRecord(result) && typeof result.stopReason === 'string' ? result.stopReason : undefined
      if (turn.aborted || stopReason === 'cancelled') return this.abortedOutcome(turn.text, sessionId)
      if (stopReason === 'end_turn') return { ok: true, text: turn.text, sessionId }
      const reason = stopReason === undefined ? 'the ACP agent returned no stop reason' : 'the harness turn ended with reason "' + stopReason + '"'
      return { ok: false, text: turn.text, error: reason, sessionId }
    } catch (error) {
      const exitInfo = this.currentExitInfo()
      if (exitInfo !== undefined) return { ok: false, text: turn.text, error: this.exitError(exitInfo), sessionId }
      if (turn.aborted) return this.abortedOutcome(turn.text, sessionId)
      return { ok: false, text: turn.text, error: errorMessage(error), sessionId }
    } finally {
      signal?.removeEventListener('abort', onAbort)
      if (this.activeTurn === turn) this.activeTurn = undefined
      this.cancelPendingPermissions()
    }
  }

  private abortedOutcome(text: string, sessionId: string): HarnessTurnOutcome {
    return { ok: false, aborted: true, text, error: 'the harness turn was cancelled', sessionId }
  }

  async cancel(): Promise<void> {
    const turn = this.activeTurn
    if (turn === undefined || turn.aborted) return
    turn.aborted = true
    this.cancelPendingPermissions()
    if (this.sessionIdValue !== undefined) this.peer.notify('session/cancel', { sessionId: this.sessionIdValue })
  }

  respondPermission(requestId: string, decision: { optionId: string }): void {
    const pending = this.pendingPermissions.get(requestId)
    if (pending === undefined) return
    this.pendingPermissions.delete(requestId)
    pending.settle(decision.optionId)
  }

  close(): Promise<void> {
    this.closing ??= this.closeOnce()
    return this.closing
  }

  private async closeOnce(): Promise<void> {
    if (this.closed) return
    this.closed = true
    this.cancelPendingPermissions()
    if (this.sessionCloseSupported && this.sessionIdValue !== undefined && !this.ctx.stdio.exited) {
      try {
        await this.peer.request('session/close', { sessionId: this.sessionIdValue }, { timeoutMs: 2_000 })
      } catch { /* Closing is best effort. */ }
    }
    this.peer.close()
    await this.ctx.stdio.close()
  }

  private handleNotification(method: string, params: unknown): void {
    if (method !== 'session/update' || !isRecord(params)) return
    if (this.sessionIdValue === undefined || params.sessionId !== this.sessionIdValue) return
    const update = params.update
    if (!isRecord(update)) return
    const kind = update.sessionUpdate
    if (kind === 'agent_message_chunk' || kind === 'agent_thought_chunk') {
      const content = update.content
      if (!isRecord(content) || content.type !== 'text' || typeof content.text !== 'string') return
      if (kind === 'agent_message_chunk') {
        if (this.activeTurn !== undefined) this.activeTurn.text += content.text
        this.ctx.events.onDelta('assistant', content.text)
      } else {
        this.ctx.events.onDelta('thought', content.text)
      }
      return
    }
    if (kind === 'tool_call' || kind === 'tool_call_update') {
      const toolCallId = nonEmptyString(update.toolCallId)
      if (toolCallId === undefined) return
      const base = kind === 'tool_call' ? undefined : this.tools.get(toolCallId)
      const view = buildToolView(toolCallId, update, base)
      this.tools.set(toolCallId, view)
      this.ctx.events.onToolUpdate(view)
    }
  }

  private handleRequest(method: string, params: unknown, id: string | number): unknown | Promise<unknown> {
    if (method !== 'session/request_permission') throw unsupportedRequestError()
    if (!isRecord(params)) throw new Error('the ACP permission request is malformed')
    const requestId = String(id)
    const toolCall = isRecord(params.toolCall) ? params.toolCall : undefined
    const title = toolCall !== undefined ? (nonEmptyString(toolCall.title) ?? 'Permission required') : 'Permission required'
    const kind = toolCall === undefined ? undefined : nonEmptyString(toolCall.kind)
    const rawInputSummary = toolCall === undefined ? undefined : stringifyClipped(toolCall.rawInput)
    const summary = kind ?? rawInputSummary
    const rawOptions = Array.isArray(params.options) ? params.options : []
    const options: HarnessPermissionOption[] = []
    for (const entry of rawOptions) {
      if (!isRecord(entry)) continue
      const optionId = nonEmptyString(entry.optionId)
      if (optionId === undefined) continue
      options.push({
        optionId,
        name: nonEmptyString(entry.name) ?? optionId,
        kind: permissionOptionKind(entry.kind),
      })
    }
    const view: HarnessPermissionView = {
      requestId,
      title,
      ...(summary === undefined || summary === '' ? {} : { summary }),
      options,
    }
    return new Promise<unknown>((resolve) => {
      const pending: PendingPermission = {
        settle: (optionId) => {
          if (this.pendingPermissions.get(requestId) === pending) this.pendingPermissions.delete(requestId)
          resolve(optionId === undefined
            ? { outcome: { outcome: 'cancelled' } }
            : { outcome: { outcome: 'selected', optionId } })
        },
      }
      this.pendingPermissions.set(requestId, pending)
      this.ctx.events.onPermission(view)
    })
  }

  private cancelPendingPermissions(): void {
    for (const [requestId, pending] of [...this.pendingPermissions]) {
      this.pendingPermissions.delete(requestId)
      pending.settle(undefined)
    }
  }

  private handleExit(info: HarnessStdioExit): void {
    this.exitInfo = info
    this.cancelPendingPermissions()
  }

  private currentExitInfo(): HarnessStdioExit | undefined {
    if (this.exitInfo !== undefined) return this.exitInfo
    if (!this.ctx.stdio.exited) return undefined
    return { code: this.ctx.stdio.exitCode, signal: this.ctx.stdio.exitSignal ?? null }
  }

  private exitError(info: HarnessStdioExit): string {
    return describeExit(info, this.stderr)
  }

  private appendStderr(chunk: Buffer): void {
    this.stderr += chunk.toString('utf8')
    if (this.stderr.length > STDERR_BUFFER_MAX) this.stderr = this.stderr.slice(-STDERR_BUFFER_MAX)
  }

  private reportStatus(text: string): void {
    try { this.ctx.events.onStatus(text) } catch { /* A listener failure must not break the protocol loop. */ }
  }
}