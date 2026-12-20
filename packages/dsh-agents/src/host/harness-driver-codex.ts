import type {
  HarnessOptionItem,
  HarnessPermissionOption,
  HarnessPermissionView,
  HarnessProtocolKind,
  HarnessRuntimePatch,
  HarnessToolStatus,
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
import { loadCodexProfileOverrides } from './codex-profile.ts'

const START_TIMEOUT_MS = 30_000
const TEXT_MAX = 2_000
const STDERR_BUFFER_MAX = 8_192
const STDERR_TAIL_MAX = 1_024
const INTERRUPT_TIMEOUT_MS = 3_000

const APPROVAL_OPTIONS: readonly HarnessPermissionOption[] = [
  { optionId: 'accept', name: 'Accept', kind: 'allow_once' },
  { optionId: 'acceptForSession', name: 'Accept for session', kind: 'allow_always' },
  { optionId: 'decline', name: 'Decline', kind: 'reject_once' },
  { optionId: 'cancel', name: 'Cancel', kind: 'reject_always' },
]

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

function extractThreadId(result: unknown): string | undefined {
  if (!isRecord(result)) return undefined
  if (isRecord(result.thread)) {
    const id = nonEmptyString(result.thread.id)
    if (id !== undefined) return id
  }
  return nonEmptyString(result.threadId)
}

function extractTurnId(result: unknown): string | undefined {
  if (!isRecord(result)) return undefined
  if (isRecord(result.turn)) {
    const id = nonEmptyString(result.turn.id)
    if (id !== undefined) return id
  }
  return nonEmptyString(result.turnId)
}

function summarizeChangePaths(changes: unknown): string | undefined {
  if (!Array.isArray(changes)) return undefined
  const paths: string[] = []
  for (const change of changes) {
    if (!isRecord(change)) continue
    const path = nonEmptyString(change.path)
    if (path !== undefined) paths.push(path)
  }
  return paths.length === 0 ? undefined : clip(paths.join(', '))
}

function completedToolStatus(item: Record<string, unknown>): HarnessToolStatus {
  const mapped = harnessToolStatus(item.status)
  if (mapped === 'completed' || mapped === 'failed') return mapped
  if (typeof item.exitCode === 'number') return item.exitCode === 0 ? 'completed' : 'failed'
  if (item.success === false) return 'failed'
  return 'completed'
}

function toolOutputText(item: Record<string, unknown>): string | undefined {
  const aggregated = nonEmptyString(item.aggregatedOutput)
  if (aggregated !== undefined) return clip(aggregated)
  const output = nonEmptyString(item.output)
  if (output !== undefined) return clip(output)
  if (item.result !== undefined && item.result !== null) return stringifyClipped(item.result)
  if (item.changes !== undefined && item.changes !== null) return stringifyClipped(item.changes)
  if (item.error !== undefined && item.error !== null) return stringifyClipped(item.error)
  const text = nonEmptyString(item.text)
  return text === undefined ? undefined : clip(text)
}

function reasoningText(item: Record<string, unknown>): string {
  const direct = nonEmptyString(item.text)
  if (direct !== undefined) return direct
  const content = Array.isArray(item.content)
    ? item.content.filter((entry): entry is string => typeof entry === 'string').join('')
    : ''
  if (content !== '') return content
  return Array.isArray(item.summary)
    ? item.summary.filter((entry): entry is string => typeof entry === 'string').join('')
    : ''
}

function errorTextOf(value: unknown): string | undefined {
  if (isRecord(value)) return nonEmptyString(value.message)
  return nonEmptyString(value)
}

interface CodexTurn {
  turnId?: string
  aborted: boolean
  interruptSent: boolean
  lastAssistantText?: string
  lastError?: string
  agentDeltas: Map<string, string>
  reasoningDeltaItems: Set<string>
  settled: boolean
  cleanup?: () => void
  resolve(outcome: HarnessTurnOutcome): void
}

interface PendingApproval {
  settle(decision: string): void
}

/** Persistent Codex `app-server` JSON-RPC protocol driver. */
export class CodexAppServerHarnessDriver implements HarnessDriver {
  readonly kind: HarnessProtocolKind = 'codex-app-server'
  private readonly ctx: HarnessDriverContext
  private readonly peer: JsonRpcPeer
  private readonly tools = new Map<string, HarnessToolView>()
  private readonly pendingApprovals = new Map<string, PendingApproval>()
  private sessionIdValue: string | undefined
  private activeTurn: CodexTurn | undefined
  private exitInfo: HarnessStdioExit | undefined
  private stderr = ''
  private lastError: string | undefined
  private itemSeq = 0
  private modelOverride: string | undefined
  private effortOverride: string | undefined
  private modelOptions: HarnessOptionItem[] = []
  private effortOptions: string[] = []
  private closing: Promise<void> | undefined
  private closed = false

  constructor(ctx: HarnessDriverContext) {
    this.ctx = ctx
    this.modelOverride = nonEmptyString(ctx.profile.model)
    this.effortOverride = nonEmptyString(ctx.profile.reasoningEffort)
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
    await this.peer.request('initialize', {
      clientInfo: { name: 'dsh-agents', title: 'DSH Agents', version: '1.0.0' },
      capabilities: { experimentalApi: false },
    }, { timeoutMs: START_TIMEOUT_MS })
    this.peer.notify('initialized')
    const manual = this.ctx.profile.permissions === 'manual'
    const profileConfig = loadCodexProfileOverrides(this.ctx.profile, this.ctx.cwd)
    delete profileConfig.profile
    const modelFromFile = nonEmptyString(profileConfig.model)
    delete profileConfig.model
    const model = nonEmptyString(this.ctx.profile.model?.trim()) ?? modelFromFile
    const effort = nonEmptyString(this.ctx.profile.reasoningEffort?.trim()) ?? nonEmptyString(profileConfig.model_reasoning_effort)
    this.modelOverride = model
    this.effortOverride = effort
    const threadConfig: Record<string, unknown> = { ...profileConfig }
    if (effort !== undefined) threadConfig.model_reasoning_effort = effort
    const result = await this.peer.request('thread/start', {
      cwd: this.ctx.cwd,
      ...(model !== undefined ? { model } : {}),
      ...(Object.keys(threadConfig).length > 0 ? { config: threadConfig } : {}),
      approvalPolicy: manual ? 'on-request' : 'never',
      sandbox: manual ? 'workspace-write' : 'danger-full-access',
    }, { timeoutMs: START_TIMEOUT_MS })
    const threadId = extractThreadId(result)
    if (threadId === undefined) throw new Error('the Codex app-server did not return a thread id')
    this.sessionIdValue = threadId
    this.ctx.events.onSessionId(threadId)
  }

  async prompt(text: string, signal?: AbortSignal): Promise<HarnessTurnOutcome> {
    if (this.activeTurn !== undefined) throw new Error('a turn is already running')
    const threadId = this.sessionIdValue
    if (threadId === undefined) throw new Error('the Codex session has not been started')
    if (signal?.aborted === true) return this.abortedOutcome('', threadId)
    const exit = this.currentExitInfo()
    if (exit !== undefined) return { ok: false, text: '', error: this.exitError(exit), sessionId: threadId }
    return await new Promise<HarnessTurnOutcome>((resolve) => {
      const turn: CodexTurn = {
        aborted: false,
        interruptSent: false,
        agentDeltas: new Map(),
        reasoningDeltaItems: new Set(),
        settled: false,
        resolve: (outcome) => { resolve(outcome) },
      }
      this.activeTurn = turn
      this.lastError = undefined
      const onAbort = (): void => { void this.cancel() }
      if (signal !== undefined) {
        signal.addEventListener('abort', onAbort, { once: true })
        turn.cleanup = () => { signal.removeEventListener('abort', onAbort) }
      }
      const turnParams: Record<string, unknown> = { threadId, input: [{ type: 'text', text }] }
      if (this.modelOverride !== undefined) turnParams.model = this.modelOverride
      if (this.effortOverride !== undefined) turnParams.effort = this.effortOverride
      const request = this.peer.request('turn/start', turnParams)
      request.then((result) => {
        if (turn.settled) return
        const turnId = extractTurnId(result)
        if (turnId !== undefined) this.recordTurnId(turn, turnId)
      }, (error: unknown) => {
        if (turn.settled || this.activeTurn !== turn) return
        this.settleTurn(turn, { ok: false, text: this.turnText(turn), error: errorMessage(error), sessionId: threadId })
      })
    })
  }

  async configure(patch: HarnessRuntimePatch): Promise<HarnessRuntimeSnapshot> {
    if (this.closed) throw new Error('the protocol connection was closed')
    if (this.activeTurn !== undefined) throw new Error('a turn is already running')
    if (patch.sessionMode?.trim()) throw new Error('the Codex app-server session applies model and effort per turn and does not use sessionMode')
    const model = patch.model?.trim()
    const effort = patch.reasoningEffort?.trim()
    if (model) this.modelOverride = model
    if (effort) this.effortOverride = effort
    return await this.loadOptions()
  }

  runtimeState(): HarnessRuntimeSnapshot {
    return {
      ...(this.modelOverride === undefined ? {} : { model: this.modelOverride }),
      ...(this.effortOverride === undefined ? {} : { reasoningEffort: this.effortOverride }),
      options: {
        models: this.modelOptions.map(item => ({ ...item, ...(item.efforts === undefined ? {} : { efforts: [...item.efforts] }) })),
        efforts: [...this.effortOptions],
        modes: [],
        agents: [],
        authMethods: [],
        cliProfiles: [],
        ...(this.modelOverride === undefined ? {} : { currentModel: this.modelOverride }),
        ...(this.effortOverride === undefined ? {} : { currentEffort: this.effortOverride }),
      },
    }
  }

  async loadOptions(): Promise<HarnessRuntimeSnapshot> {
    if (this.closed) return this.runtimeState()
    try {
      const result = await this.peer.request('model/list', { limit: 100, includeHidden: false }, { timeoutMs: START_TIMEOUT_MS })
      if (isRecord(result) && Array.isArray(result.data)) {
        const models: HarnessOptionItem[] = []
        const efforts: string[] = []
        for (const entry of result.data) {
          if (!isRecord(entry) || entry.hidden === true || models.length >= 200) continue
          const value = nonEmptyString(entry.model) ?? nonEmptyString(entry.id)
          if (value === undefined) continue
          const entryEfforts: string[] = []
          for (const level of Array.isArray(entry.supportedReasoningEfforts) ? entry.supportedReasoningEfforts : []) {
            const id = isRecord(level) ? nonEmptyString(level.reasoningEffort) : undefined
            if (id !== undefined && !entryEfforts.includes(id)) entryEfforts.push(id)
            if (id !== undefined && !efforts.includes(id) && efforts.length < 200) efforts.push(id)
          }
          models.push({
            value,
            label: nonEmptyString(entry.displayName) ?? value,
            ...(nonEmptyString(entry.description) === undefined ? {} : { description: nonEmptyString(entry.description) }),
            ...(Array.isArray(entry.supportedReasoningEfforts) ? { efforts: entryEfforts } : {}),
          })
        }
        this.modelOptions = models
        this.effortOptions = efforts
      }
    } catch { /* Older servers without model/list still apply per-turn overrides. */ }
    return this.runtimeState()
  }

  async cancel(): Promise<void> {
    const turn = this.activeTurn
    if (turn === undefined || turn.aborted) return
    turn.aborted = true
    this.cancelPendingApprovals('cancel')
    if (turn.turnId !== undefined) this.sendInterrupt(turn)
  }

  respondPermission(requestId: string, decision: { optionId: string }): void {
    const pending = this.pendingApprovals.get(requestId)
    if (pending === undefined) return
    this.pendingApprovals.delete(requestId)
    pending.settle(decision.optionId)
  }

  close(): Promise<void> {
    this.closing ??= this.closeOnce()
    return this.closing
  }

  private async closeOnce(): Promise<void> {
    if (this.closed) return
    this.closed = true
    this.cancelPendingApprovals('cancel')
    this.peer.close()
    const turn = this.activeTurn
    if (turn !== undefined) {
      const exit = this.currentExitInfo()
      const message = exit === undefined ? 'the Codex harness driver was closed before the turn completed' : this.exitError(exit)
      this.settleTurn(turn, { ok: false, text: this.turnText(turn), error: message, ...this.sessionIdField() })
    }
    await this.ctx.stdio.close()
  }

  private recordTurnId(turn: CodexTurn, turnId: string): void {
    if (turn.turnId === undefined) turn.turnId = turnId
    if (turn.aborted && !turn.interruptSent) this.sendInterrupt(turn)
  }

  private sendInterrupt(turn: CodexTurn): void {
    if (turn.interruptSent) return
    const threadId = this.sessionIdValue
    const turnId = turn.turnId
    if (threadId === undefined || turnId === undefined) return
    turn.interruptSent = true
    void this.peer.request('turn/interrupt', { threadId, turnId }, { timeoutMs: INTERRUPT_TIMEOUT_MS }).then(
      () => undefined,
      (error: unknown) => {
        if (this.activeTurn !== turn) return
        this.settleTurn(turn, {
          ok: false,
          aborted: true,
          text: this.turnText(turn),
          error: errorMessage(error),
          ...this.sessionIdField(),
        })
      },
    )
  }

  private handleNotification(method: string, params: unknown): void {
    if (!isRecord(params)) return
    switch (method) {
      case 'item/agentMessage/delta': this.handleAgentDelta(params); return
      case 'item/reasoning/textDelta':
      case 'item/reasoning/summaryTextDelta': this.handleReasoningDelta(params); return
      case 'item/started': this.handleItemStarted(params); return
      case 'item/completed': this.handleItemCompleted(params); return
      case 'turn/started': this.handleTurnStarted(params); return
      case 'turn/completed': this.handleTurnCompleted(params); return
      case 'error': this.handleErrorNotification(params); return
      default: return
    }
  }

  private matchesThread(params: Record<string, unknown>): boolean {
    const threadId = params.threadId
    if (typeof threadId !== 'string') return true
    return this.sessionIdValue === undefined || threadId === this.sessionIdValue
  }

  private handleAgentDelta(params: Record<string, unknown>): void {
    if (!this.matchesThread(params)) return
    const delta = params.delta
    if (typeof delta !== 'string') return
    const itemId = nonEmptyString(params.itemId)
    if (this.activeTurn !== undefined && itemId !== undefined) {
      this.activeTurn.agentDeltas.set(itemId, (this.activeTurn.agentDeltas.get(itemId) ?? '') + delta)
    }
    this.ctx.events.onDelta('assistant', delta)
  }

  private handleReasoningDelta(params: Record<string, unknown>): void {
    if (!this.matchesThread(params)) return
    const delta = params.delta
    if (typeof delta !== 'string') return
    const itemId = nonEmptyString(params.itemId)
    if (this.activeTurn !== undefined && itemId !== undefined) this.activeTurn.reasoningDeltaItems.add(itemId)
    this.ctx.events.onDelta('thought', delta)
  }

  private handleTurnStarted(params: Record<string, unknown>): void {
    if (!this.matchesThread(params)) return
    const turn = this.activeTurn
    if (turn === undefined) return
    const id = isRecord(params.turn) ? nonEmptyString(params.turn.id) : undefined
    if (id !== undefined) this.recordTurnId(turn, id)
  }

  private handleErrorNotification(params: Record<string, unknown>): void {
    if (!this.matchesThread(params)) return
    if (params.willRetry === true) return
    const message = errorTextOf(params.error) ?? nonEmptyString(params.message)
    if (message === undefined) return
    this.lastError = message
    if (this.activeTurn !== undefined) this.activeTurn.lastError = message
  }

  private handleItemStarted(params: Record<string, unknown>): void {
    if (!this.matchesThread(params)) return
    const item = isRecord(params.item) ? params.item : undefined
    if (item === undefined) return
    const type = nonEmptyString(item.type)
    if (type === 'agentMessage' || type === 'reasoning') return
    const view = this.buildToolView(item, 'in_progress', undefined, false)
    this.tools.set(view.id, view)
    this.ctx.events.onToolUpdate(view)
  }

  private handleItemCompleted(params: Record<string, unknown>): void {
    if (!this.matchesThread(params)) return
    const item = isRecord(params.item) ? params.item : undefined
    if (item === undefined) return
    const type = nonEmptyString(item.type)
    const itemId = nonEmptyString(item.id)
    if (type === 'agentMessage') {
      const deltas = itemId !== undefined && this.activeTurn !== undefined ? this.activeTurn.agentDeltas.get(itemId) : undefined
      const text = typeof item.text === 'string' ? item.text : (deltas ?? '')
      if (itemId !== undefined && this.activeTurn !== undefined) this.activeTurn.agentDeltas.delete(itemId)
      if (this.activeTurn !== undefined) this.activeTurn.lastAssistantText = text
      if (text !== '') this.ctx.events.onAssistantMessage(text)
      return
    }
    if (type === 'reasoning') {
      const hadDeltas = itemId !== undefined && this.activeTurn !== undefined && this.activeTurn.reasoningDeltaItems.has(itemId)
      if (itemId !== undefined && this.activeTurn !== undefined) this.activeTurn.reasoningDeltaItems.delete(itemId)
      const text = reasoningText(item)
      if (text !== '' && !hadDeltas) this.ctx.events.onThoughtMessage(text)
      return
    }
    const base = itemId === undefined ? undefined : this.tools.get(itemId)
    const view = this.buildToolView(item, completedToolStatus(item), base, true)
    this.tools.set(view.id, view)
    this.ctx.events.onToolUpdate(view)
  }

  private buildToolView(item: Record<string, unknown>, status: HarnessToolStatus, base: HarnessToolView | undefined, includeContent: boolean): HarnessToolView {
    const type = nonEmptyString(item.type) ?? base?.kind ?? 'tool'
    const id = nonEmptyString(item.id) ?? base?.id ?? ('codex-item-' + String(++this.itemSeq))
    const command = nonEmptyString(item.command)
    const name = nonEmptyString(item.name)
    const path = nonEmptyString(item.path)
    const query = nonEmptyString(item.query)
    const server = nonEmptyString(item.server)
    const tool = nonEmptyString(item.tool)
    const namespace = nonEmptyString(item.namespace)
    let title: string | undefined
    let summary: string | undefined
    switch (type) {
      case 'commandExecution':
        title = command ?? 'Command execution'
        summary = nonEmptyString(item.cwd) === undefined ? undefined : 'cwd: ' + String(item.cwd)
        break
      case 'fileChange':
        title = 'File change'
        summary = summarizeChangePaths(item.changes) ?? stringifyClipped(item.changes)
        break
      case 'mcpToolCall':
        title = server !== undefined && tool !== undefined ? server + '/' + tool : (tool ?? 'MCP tool call')
        summary = item.arguments === undefined ? undefined : stringifyClipped(item.arguments)
        break
      case 'dynamicToolCall':
        title = namespace !== undefined && tool !== undefined ? namespace + '/' + tool : (tool ?? 'Dynamic tool call')
        summary = item.arguments === undefined ? undefined : stringifyClipped(item.arguments)
        break
      case 'webSearch':
        title = 'Web search'
        summary = query
        break
      case 'plan':
        title = 'Plan'
        summary = typeof item.text === 'string' ? clip(item.text) : undefined
        break
      case 'imageView':
        title = 'Image view'
        summary = path
        break
      default:
        title = name ?? path ?? query ?? type
        summary = command ?? (name !== undefined && name !== title ? name : undefined)
        break
    }
    const finalTitle = nonEmptyString(title) ?? base?.title ?? type
    const finalSummary = summary ?? base?.summary
    const content = includeContent ? toolOutputText(item) : undefined
    const finalContent = content ?? base?.content
    return {
      id,
      title: finalTitle,
      kind: type,
      status,
      ...(finalSummary === undefined || finalSummary === '' ? {} : { summary: finalSummary }),
      ...(finalContent === undefined || finalContent === '' ? {} : { content: finalContent }),
    }
  }

  private handleTurnCompleted(params: Record<string, unknown>): void {
    if (!this.matchesThread(params)) return
    const turn = this.activeTurn
    if (turn === undefined) return
    const completed = isRecord(params.turn) ? params.turn : undefined
    const status = completed !== undefined ? nonEmptyString(completed.status) : undefined
    const text = this.turnText(turn)
    const session = this.sessionIdField()
    if (status === 'completed') {
      this.settleTurn(turn, { ok: true, text, ...session })
      return
    }
    if (status === 'interrupted') {
      this.settleTurn(turn, { ok: false, aborted: true, text, error: 'the harness turn was cancelled', ...session })
      return
    }
    if (status === 'failed') {
      const turnError = completed !== undefined ? errorTextOf(completed.error) : undefined
      this.settleTurn(turn, { ok: false, text, error: turnError ?? turn.lastError ?? this.lastError ?? 'the Codex turn failed', ...session })
      return
    }
    this.settleTurn(turn, { ok: false, text, error: 'the Codex turn ended with an unexpected status "' + String(status ?? 'unknown') + '"', ...session })
  }

  private turnText(turn: CodexTurn): string {
    if (turn.lastAssistantText !== undefined) return turn.lastAssistantText
    let last = ''
    for (const value of turn.agentDeltas.values()) last = value
    return last
  }

  private handleRequest(method: string, params: unknown, id: string | number): unknown | Promise<unknown> {
    if (method === 'item/commandExecution/requestApproval' || method === 'item/fileChange/requestApproval') {
      return this.requestApproval(method, params, id)
    }
    throw unsupportedRequestError()
  }

  private requestApproval(method: string, params: unknown, id: string | number): Promise<unknown> {
    const data = isRecord(params) ? params : {}
    const requestId = String(id)
    const title = method === 'item/commandExecution/requestApproval'
      ? (nonEmptyString(data.command) ?? 'Command execution approval')
      : 'File change approval'
    const parts: string[] = []
    const cwd = nonEmptyString(data.cwd)
    const reason = nonEmptyString(data.reason)
    const itemId = nonEmptyString(data.itemId)
    if (cwd !== undefined) parts.push('cwd: ' + cwd)
    if (reason !== undefined) parts.push(reason)
    if (itemId !== undefined) parts.push('item: ' + itemId)
    const summary = parts.length === 0 ? undefined : clip(parts.join(' · '))
    const view: HarnessPermissionView = {
      requestId,
      title,
      ...(summary === undefined ? {} : { summary }),
      options: APPROVAL_OPTIONS.map(option => ({ ...option })),
    }
    return new Promise<unknown>((resolve) => {
      const pending: PendingApproval = {
        settle: (decision) => {
          if (this.pendingApprovals.get(requestId) === pending) this.pendingApprovals.delete(requestId)
          resolve({ decision })
        },
      }
      this.pendingApprovals.set(requestId, pending)
      this.ctx.events.onPermission(view)
    })
  }

  private cancelPendingApprovals(decision: string): void {
    for (const [requestId, pending] of [...this.pendingApprovals]) {
      this.pendingApprovals.delete(requestId)
      pending.settle(decision)
    }
  }

  private settleTurn(turn: CodexTurn, outcome: HarnessTurnOutcome): void {
    if (turn.settled) return
    turn.settled = true
    turn.cleanup?.()
    if (this.activeTurn === turn) this.activeTurn = undefined
    this.cancelPendingApprovals('cancel')
    turn.resolve(outcome)
  }

  private handleExit(info: HarnessStdioExit): void {
    this.exitInfo = info
    this.cancelPendingApprovals('cancel')
    const turn = this.activeTurn
    if (turn !== undefined) {
      this.settleTurn(turn, { ok: false, text: this.turnText(turn), error: this.exitError(info), ...this.sessionIdField() })
    }
  }

  private abortedOutcome(text: string, sessionId: string): HarnessTurnOutcome {
    return { ok: false, aborted: true, text, error: 'the harness turn was cancelled', sessionId }
  }

  private sessionIdField(): { sessionId?: string } {
    return this.sessionIdValue === undefined ? {} : { sessionId: this.sessionIdValue }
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