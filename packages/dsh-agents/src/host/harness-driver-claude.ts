import type {
  HarnessOptionItem,
  HarnessPermissionOption,
  HarnessPermissionView,
  HarnessProtocolKind,
  HarnessRuntimePatch,
  HarnessToolView,
} from '../protocol.ts'
import {
  NdjsonLineReader,
  errorMessage,
  isRecord,
  type HarnessDriver,
  type HarnessDriverContext,
  type HarnessRuntimeSnapshot,
  type HarnessStdioExit,
  type HarnessTurnOutcome,
} from './harness-driver.ts'

const INIT_REQUEST_ID = 'dsh-agents-init'
const INIT_TIMEOUT_MS = 20_000
const MODEL_SWITCH_TIMEOUT_MS = 35_000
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

function toolResultText(content: unknown): string | undefined {
  if (typeof content === 'string') return content === '' ? undefined : clip(content)
  if (!Array.isArray(content)) return stringifyClipped(content)
  const parts: string[] = []
  for (const entry of content) {
    if (typeof entry === 'string') {
      if (entry !== '') parts.push(entry)
      continue
    }
    if (!isRecord(entry)) continue
    if (entry.type === 'text' && typeof entry.text === 'string') {
      if (entry.text !== '') parts.push(entry.text)
      continue
    }
    const text = stringifyClipped(entry)
    if (text !== undefined) parts.push(text)
  }
  const joined = parts.join('\n')
  return joined === '' ? undefined : clip(joined)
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

interface InternalControlRequest {
  settle(error: Error | undefined, value?: Record<string, unknown>): void
  timer?: NodeJS.Timeout
}

interface PendingPermission {
  rawRequestId: string | number
  input: Record<string, unknown>
}

interface ClaudeTurn {
  text: string
  aborted: boolean
  sawAssistantText: boolean
  settled: boolean
  cleanup?: () => void
  resolve(outcome: HarnessTurnOutcome): void
}

/** Persistent Claude Code `stream-json` protocol driver. */
export class ClaudeStreamJsonHarnessDriver implements HarnessDriver {
  readonly kind: HarnessProtocolKind = 'claude-stream-json'
  private readonly ctx: HarnessDriverContext
  private readonly reader: NdjsonLineReader
  private readonly offData: () => void
  private readonly offStderr: () => void
  private readonly offExit: () => void
  private readonly internalPending = new Map<string, InternalControlRequest>()
  private readonly pendingPermissions = new Map<string, PendingPermission>()
  private readonly tools = new Map<string, HarnessToolView>()
  private readonly streamBlocks = new Map<number, { toolId?: string; args: string }>()
  private sessionIdValue: string | undefined
  private activeTurn: ClaudeTurn | undefined
  private exitInfo: HarnessStdioExit | undefined
  private stderr = ''
  private controlSeq = 0
  private toolSeq = 0
  private modelsRaw: unknown
  private agentsRaw: unknown
  private currentModel: string | undefined
  private currentEffort: string | undefined
  private closing: Promise<void> | undefined
  private closed = false

  constructor(ctx: HarnessDriverContext) {
    this.ctx = ctx
    this.currentModel = nonEmptyString(ctx.profile.model)
    this.currentEffort = nonEmptyString(ctx.profile.reasoningEffort)
    this.offStderr = ctx.stdio.onStderr((chunk) => { this.appendStderr(chunk) })
    this.offExit = ctx.stdio.onExit((info) => { this.handleExit(info) })
    this.reader = new NdjsonLineReader(
      (line) => { this.handleLine(line) },
      (bytes) => { this.reportStatus('an oversized protocol line (' + String(bytes) + ' bytes) was dropped') },
    )
    this.offData = ctx.stdio.onData((chunk) => { this.reader.push(chunk) })
  }

  get sessionId(): string | undefined { return this.sessionIdValue }

  async start(): Promise<void> {
    const exit = this.currentExitInfo()
    if (exit !== undefined) throw new Error(this.exitError(exit))
    const initResponse = await this.sendControlRequest(INIT_REQUEST_ID, { subtype: 'initialize' }, INIT_TIMEOUT_MS)
    const payload = isRecord(initResponse.response) ? initResponse.response : initResponse
    this.modelsRaw = payload.models
    this.agentsRaw = payload.agents
  }

  async configure(patch: HarnessRuntimePatch): Promise<HarnessRuntimeSnapshot> {
    if (this.closed) throw new Error('the protocol connection was closed')
    if (this.activeTurn !== undefined) throw new Error('a turn is already running')
    if (patch.sessionMode?.trim()) throw new Error('the Claude stream-json session applies model and effort and does not use sessionMode')
    const model = patch.model?.trim()
    if (model !== undefined && model !== '') {
      const response = await this.sendControlRequest('dsh-agents-model-' + String(++this.controlSeq), { subtype: 'set_model', model }, MODEL_SWITCH_TIMEOUT_MS)
      const inner = isRecord(response.response) ? response.response : response
      this.currentModel = nonEmptyString(inner.model) ?? model
    }
    const effort = patch.reasoningEffort?.trim()
    if (effort !== undefined && effort !== '') {
      await this.sendControlRequest('dsh-agents-effort-' + String(++this.controlSeq), { subtype: 'apply_flag_settings', settings: { effortLevel: effort } }, INIT_TIMEOUT_MS)
      this.currentEffort = effort
    }
    return this.runtimeState()
  }

  runtimeState(): HarnessRuntimeSnapshot {
    const models: HarnessOptionItem[] = []
    const efforts: string[] = []
    for (const entry of Array.isArray(this.modelsRaw) ? this.modelsRaw : []) {
      if (!isRecord(entry) || typeof entry.value !== 'string' || entry.value === '' || models.length >= 200) continue
      const entryEfforts = Array.isArray(entry.supportedEffortLevels)
        ? entry.supportedEffortLevels.filter((level): level is string => typeof level === 'string' && level !== '') : undefined
      models.push({
        value: entry.value,
        label: nonEmptyString(entry.displayName) ?? entry.value,
        ...(nonEmptyString(entry.description) === undefined ? {} : { description: nonEmptyString(entry.description) }),
        ...(entryEfforts === undefined ? {} : { efforts: entryEfforts }),
      })
      for (const level of entryEfforts ?? []) if (!efforts.includes(level) && efforts.length < 200) efforts.push(level)
    }
    const agents: HarnessOptionItem[] = []
    for (const entry of Array.isArray(this.agentsRaw) ? this.agentsRaw : []) {
      if (!isRecord(entry) || typeof entry.name !== 'string' || entry.name === '' || agents.length >= 200) continue
      agents.push({ value: entry.name, label: entry.name, ...(nonEmptyString(entry.description) === undefined ? {} : { description: nonEmptyString(entry.description) }) })
    }
    return {
      ...(this.currentModel === undefined ? {} : { model: this.currentModel }),
      ...(this.currentEffort === undefined ? {} : { reasoningEffort: this.currentEffort }),
      options: {
        models,
        efforts: efforts.length === 0 ? ['low', 'medium', 'high', 'xhigh', 'max'] : efforts,
        modes: [],
        agents,
        authMethods: [],
        cliProfiles: [],
        ...(this.currentModel === undefined ? {} : { currentModel: this.currentModel }),
        ...(this.currentEffort === undefined ? {} : { currentEffort: this.currentEffort }),
      },
    }
  }

  async prompt(text: string, signal?: AbortSignal): Promise<HarnessTurnOutcome> {
    if (this.activeTurn !== undefined) throw new Error('a turn is already running')
    if (signal?.aborted === true) return this.abortedOutcome('')
    const exit = this.currentExitInfo()
    if (exit !== undefined) return { ok: false, text: '', error: this.exitError(exit), ...this.sessionIdField() }
    return await new Promise<HarnessTurnOutcome>((resolve) => {
      const turn: ClaudeTurn = {
        text: '',
        aborted: false,
        sawAssistantText: false,
        settled: false,
        resolve: (outcome) => { resolve(outcome) },
      }
      this.activeTurn = turn
      const onAbort = (): void => { void this.cancel() }
      if (signal !== undefined) {
        signal.addEventListener('abort', onAbort, { once: true })
        turn.cleanup = () => { signal.removeEventListener('abort', onAbort) }
      }
      try {
        this.writeFrame({
          type: 'user',
          session_id: '',
          message: { role: 'user', content: [{ type: 'text', text }] },
          parent_tool_use_id: null,
        })
      } catch (error) {
        const exitInfo = this.currentExitInfo()
        this.settleTurn(turn, {
          ok: false,
          text: '',
          error: exitInfo === undefined ? errorMessage(error) : this.exitError(exitInfo),
          ...this.sessionIdField(),
        })
      }
    })
  }

  async cancel(): Promise<void> {
    const turn = this.activeTurn
    if (turn === undefined || turn.aborted) return
    turn.aborted = true
    for (const [requestId, pending] of [...this.pendingPermissions]) {
      this.pendingPermissions.delete(requestId)
      this.ctx.events.onPermissionCancelled?.(requestId)
      this.safeWrite({
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: pending.rawRequestId,
          response: { behavior: 'deny', message: 'The turn was cancelled.', interrupt: true },
        },
      })
    }
    const requestId = 'dsh-agents-interrupt-' + String(++this.controlSeq)
    void this.sendControlRequest(requestId, { subtype: 'interrupt' }).catch(() => undefined)
  }

  respondPermission(requestId: string, decision: { optionId: string }): void {
    const pending = this.pendingPermissions.get(requestId)
    if (pending === undefined) return
    if (decision.optionId !== 'allow' && decision.optionId !== 'deny') return
    this.pendingPermissions.delete(requestId)
    const response = decision.optionId === 'allow'
      ? { behavior: 'allow', updatedInput: pending.input }
      : { behavior: 'deny', message: 'The user rejected this tool call.' }
    this.safeWrite({
      type: 'control_response',
      response: { subtype: 'success', request_id: pending.rawRequestId, response },
    })
  }

  close(): Promise<void> {
    this.closing ??= this.closeOnce()
    return this.closing
  }

  private async closeOnce(): Promise<void> {
    if (this.closed) return
    this.closed = true
    this.offData()
    this.offStderr()
    this.offExit()
    const exit = this.currentExitInfo()
    const closedMessage = exit === undefined ? 'the Claude harness driver was closed before the turn completed' : this.exitError(exit)
    const internalError = new Error(exit === undefined ? 'the protocol connection was closed' : this.exitError(exit))
    for (const [requestId, entry] of [...this.internalPending]) {
      this.internalPending.delete(requestId)
      entry.settle(internalError)
    }
    this.pendingPermissions.clear()
    const turn = this.activeTurn
    if (turn !== undefined) this.settleTurn(turn, { ok: false, text: turn.text, error: closedMessage, ...this.sessionIdField() })
    await this.ctx.stdio.close()
  }

  private sendControlRequest(requestId: string, request: Record<string, unknown>, timeoutMs?: number): Promise<Record<string, unknown>> {
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      if (this.closed) {
        reject(new Error('the protocol connection was closed'))
        return
      }
      const entry: InternalControlRequest = {
        settle: (error, value) => {
          if (this.internalPending.get(requestId) === entry) this.internalPending.delete(requestId)
          if (entry.timer !== undefined) {
            clearTimeout(entry.timer)
            entry.timer = undefined
          }
          if (error !== undefined) reject(error)
          else resolve(value ?? {})
        },
      }
      this.internalPending.set(requestId, entry)
      if (timeoutMs !== undefined) {
        entry.timer = setTimeout(() => {
          entry.settle(new Error('the Claude CLI did not answer the "' + requestId + '" control request within ' + String(timeoutMs) + ' ms'))
        }, timeoutMs)
        entry.timer.unref?.()
      }
      try {
        this.writeFrame({ type: 'control_request', request_id: requestId, request })
      } catch (error) {
        entry.settle(error instanceof Error ? error : new Error(String(error)))
      }
    })
  }

  private handleLine(line: string): void {
    if (this.closed) return
    let frame: unknown
    try { frame = JSON.parse(line) } catch {
      this.reportStatus('a non-JSON protocol line was ignored')
      return
    }
    if (!isRecord(frame)) {
      this.reportStatus('a protocol line was not a JSON object')
      return
    }
    const captured = nonEmptyString(frame.session_id)
    if (captured !== undefined && this.sessionIdValue === undefined) {
      this.sessionIdValue = captured
      this.ctx.events.onSessionId(captured)
    }
    const sidechain = frame.parent_tool_use_id !== undefined && frame.parent_tool_use_id !== null
    if (sidechain && (frame.type === 'assistant' || frame.type === 'stream_event' || frame.type === 'user')) return
    try {
      switch (frame.type) {
        case 'assistant': this.handleAssistant(frame); break
        case 'stream_event': this.handleStreamEvent(frame); break
        case 'user': this.handleUser(frame); break
        case 'result': this.handleResult(frame); break
        case 'control_request': this.handleControlRequest(frame); break
        case 'control_response': this.handleControlResponse(frame); break
        case 'control_cancel_request': this.handleControlCancelRequest(frame); break
        default: break
      }
    } catch (error) {
      this.reportStatus('a Claude protocol frame could not be handled: ' + errorMessage(error))
    }
  }

  private handleAssistant(frame: Record<string, unknown>): void {
    const message = frame.message
    if (!isRecord(message)) return
    const content = message.content
    if (typeof content === 'string') {
      if (content !== '') this.emitAssistantMessage(content)
      return
    }
    if (!Array.isArray(content)) return
    for (const block of content) {
      if (!isRecord(block)) continue
      if (block.type === 'text') {
        const text = typeof block.text === 'string' ? block.text : undefined
        if (text !== undefined && text !== '') this.emitAssistantMessage(text)
        continue
      }
      if (block.type === 'thinking') {
        const thinking = typeof block.thinking === 'string' ? block.thinking : (typeof block.text === 'string' ? block.text : undefined)
        if (thinking !== undefined && thinking !== '') this.ctx.events.onThoughtMessage(thinking)
        continue
      }
      if (block.type === 'tool_use') {
        const id = this.toolId(block.id)
        const name = nonEmptyString(block.name) ?? 'Tool call'
        const summary = stringifyClipped(block.input)
        const view: HarnessToolView = {
          id,
          title: name,
          status: 'in_progress',
          ...(summary === undefined ? {} : { summary }),
        }
        this.tools.set(id, view)
        this.ctx.events.onToolUpdate(view)
      }
    }
  }

  private emitAssistantMessage(text: string): void {
    if (this.activeTurn !== undefined) {
      this.activeTurn.text += text
      this.activeTurn.sawAssistantText = true
    }
    this.ctx.events.onAssistantMessage(text)
  }

  private handleStreamEvent(frame: Record<string, unknown>): void {
    const event = frame.event
    if (!isRecord(event)) return
    if (event.type === 'content_block_start') {
      const block = isRecord(event.content_block) ? event.content_block : undefined
      if (block === undefined || block.type !== 'tool_use') return
      const id = this.toolId(block.id)
      const name = nonEmptyString(block.name) ?? 'Tool call'
      const index = typeof event.index === 'number' ? event.index : undefined
      if (index !== undefined) this.streamBlocks.set(index, { toolId: id, args: '' })
      const view: HarnessToolView = { id, title: name, status: 'in_progress', summary: name }
      this.tools.set(id, view)
      this.ctx.events.onToolUpdate(view)
      return
    }
    if (event.type === 'content_block_delta') {
      const delta = isRecord(event.delta) ? event.delta : undefined
      if (delta === undefined) return
      if (delta.type === 'text_delta' && typeof delta.text === 'string') {
        if (this.activeTurn !== undefined) this.activeTurn.sawAssistantText = true
        this.ctx.events.onDelta('assistant', delta.text)
        return
      }
      if (delta.type === 'thinking_delta' && typeof delta.thinking === 'string') {
        this.ctx.events.onDelta('thought', delta.thinking)
        return
      }
      if (delta.type === 'input_json_delta' && typeof delta.partial_json === 'string') {
        const index = typeof event.index === 'number' ? event.index : undefined
        if (index === undefined) return
        const existing = this.streamBlocks.get(index) ?? { args: '' }
        existing.args += delta.partial_json
        this.streamBlocks.set(index, existing)
      }
      return
    }
    if (event.type === 'content_block_stop') {
      const index = typeof event.index === 'number' ? event.index : undefined
      if (index !== undefined) this.streamBlocks.delete(index)
      return
    }
    if (event.type === 'message_stop') this.streamBlocks.clear()
  }

  private handleUser(frame: Record<string, unknown>): void {
    const message = frame.message
    if (!isRecord(message)) return
    const content = message.content
    if (!Array.isArray(content)) return
    for (const block of content) {
      if (!isRecord(block) || block.type !== 'tool_result') continue
      const toolUseId = nonEmptyString(block.tool_use_id)
      if (toolUseId === undefined) continue
      const status = block.is_error === true ? 'failed' : 'completed'
      const text = toolResultText(block.content)
      const base = this.tools.get(toolUseId)
      const contentValue = text ?? base?.content
      const view: HarnessToolView = {
        id: toolUseId,
        title: base?.title ?? toolUseId,
        ...(base?.kind === undefined ? {} : { kind: base.kind }),
        status,
        ...(base?.summary === undefined ? {} : { summary: base.summary }),
        ...(contentValue === undefined || contentValue === '' ? {} : { content: contentValue }),
      }
      this.tools.set(toolUseId, view)
      this.ctx.events.onToolUpdate(view)
    }
  }

  private handleResult(frame: Record<string, unknown>): void {
    const turn = this.activeTurn
    if (turn === undefined) return
    const subtype = typeof frame.subtype === 'string' ? frame.subtype : undefined
    const isError = frame.is_error === true
    const resultText = typeof frame.result === 'string' ? frame.result : ''
    const ok = subtype === 'success' && !isError
    const text = ok ? (resultText !== '' ? resultText : turn.text) : (turn.text !== '' ? turn.text : resultText)
    const session = this.sessionIdField()
    if (turn.aborted) {
      this.settleTurn(turn, { ok: false, aborted: true, text, error: 'the harness turn was cancelled', ...session })
      return
    }
    if (!turn.sawAssistantText && text !== '') this.ctx.events.onAssistantMessage(text)
    if (ok) {
      this.settleTurn(turn, { ok: true, text, ...session })
      return
    }
    this.settleTurn(turn, { ok: false, text, error: this.resultError(frame, subtype, isError, resultText), ...session })
  }

  private resultError(frame: Record<string, unknown>, subtype: string | undefined, isError: boolean, resultText: string): string {
    const errors = Array.isArray(frame.errors) ? frame.errors : []
    const parts: string[] = []
    for (const entry of errors) {
      if (typeof entry === 'string' && entry !== '') parts.push(entry)
      else if (isRecord(entry) && typeof entry.message === 'string' && entry.message !== '') parts.push(entry.message)
      else {
        const text = stringifyClipped(entry)
        if (text !== undefined) parts.push(text)
      }
    }
    if (parts.length > 0) return parts.join('; ')
    if (isError && resultText !== '') return resultText
    if (subtype !== undefined && subtype !== 'success') return subtype
    return 'the Claude turn failed'
  }

  private handleControlRequest(frame: Record<string, unknown>): void {
    const rawId = frame.request_id
    if (typeof rawId !== 'string' && typeof rawId !== 'number') return
    const requestId = String(rawId)
    const request = isRecord(frame.request) ? frame.request : undefined
    const subtype = request !== undefined ? nonEmptyString(request.subtype) : undefined
    if (subtype === 'can_use_tool' && request !== undefined) {
      this.handlePermissionRequest(requestId, rawId, request)
      return
    }
    this.safeWrite({
      type: 'control_response',
      response: { subtype: 'error', request_id: rawId, error: 'dsh-agents does not support this control request' },
    })
  }

  private handlePermissionRequest(requestId: string, rawRequestId: string | number, request: Record<string, unknown>): void {
    const toolName = nonEmptyString(request.tool_name) ?? 'Permission required'
    const blockedPath = nonEmptyString(request.blocked_path)
    const title = blockedPath === undefined ? toolName : toolName + ' — ' + blockedPath
    const input = isRecord(request.input) ? request.input : {}
    const inputSummary = request.input === undefined ? undefined : stringifyClipped(request.input)
    const reason = nonEmptyString(request.decision_reason)
    const summary = inputSummary ?? (reason === undefined ? undefined : clip(reason))
    const options: HarnessPermissionOption[] = [
      { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
      { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
    ]
    const view: HarnessPermissionView = {
      requestId,
      title,
      ...(summary === undefined || summary === '' ? {} : { summary }),
      options,
    }
    this.pendingPermissions.set(requestId, { rawRequestId, input })
    this.ctx.events.onPermission(view)
  }

  private handleControlResponse(frame: Record<string, unknown>): void {
    const response = frame.response
    if (!isRecord(response)) return
    const rawId = response.request_id ?? frame.request_id
    if (typeof rawId !== 'string' && typeof rawId !== 'number') return
    const entry = this.internalPending.get(String(rawId))
    if (entry === undefined) return
    if (response.subtype === 'error') {
      const message = nonEmptyString(response.error) ?? 'the Claude CLI refused the control request'
      entry.settle(new Error(message))
      return
    }
    entry.settle(undefined, response)
  }

  private handleControlCancelRequest(frame: Record<string, unknown>): void {
    const rawId = frame.request_id
    if (typeof rawId !== 'string' && typeof rawId !== 'number') return
    const requestId = String(rawId)
    const internal = this.internalPending.get(requestId)
    if (internal !== undefined) {
      internal.settle(new Error('the control request was cancelled by the Claude CLI'))
      return
    }
    if (this.pendingPermissions.delete(requestId)) this.ctx.events.onPermissionCancelled?.(requestId)
  }

  private settleTurn(turn: ClaudeTurn, outcome: HarnessTurnOutcome): void {
    if (turn.settled) return
    turn.settled = true
    turn.cleanup?.()
    if (this.activeTurn === turn) this.activeTurn = undefined
    this.pendingPermissions.clear()
    turn.resolve(outcome)
  }

  private handleExit(info: HarnessStdioExit): void {
    this.exitInfo = info
    const error = new Error(this.exitError(info))
    for (const [requestId, entry] of [...this.internalPending]) {
      this.internalPending.delete(requestId)
      entry.settle(error)
    }
    this.pendingPermissions.clear()
    const turn = this.activeTurn
    if (turn !== undefined) {
      this.settleTurn(turn, { ok: false, text: turn.text, error: error.message, ...this.sessionIdField() })
    }
  }

  private abortedOutcome(text: string): HarnessTurnOutcome {
    return { ok: false, aborted: true, text, error: 'the harness turn was cancelled', ...this.sessionIdField() }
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

  private toolId(value: unknown): string {
    const id = nonEmptyString(value)
    if (id !== undefined) return id
    this.toolSeq += 1
    return 'claude-tool-' + String(this.toolSeq)
  }

  private writeFrame(frame: Record<string, unknown>): void {
    this.ctx.stdio.write(JSON.stringify(frame) + '\n')
  }

  private safeWrite(frame: Record<string, unknown>): void {
    try { this.writeFrame(frame) } catch { /* The exit handler reports the process loss. */ }
  }

  private reportStatus(text: string): void {
    try { this.ctx.events.onStatus(text) } catch { /* A listener failure must not break the protocol loop. */ }
  }
}