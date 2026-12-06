/** The Host performs one model call and treats the reply as untrusted, falling back to the pasted text. */
import { createUserMessage, type LlmRuntime } from '@deepseek-ai/dsh-llm'
import { openOneShotStream } from './host/llm-dispatch.ts'
import type { TaskBoardParseDraft, TaskBoardParseRequest } from './protocol.ts'

export const TASK_PARSE_TIMEOUT_MS = 45_000
export const TASK_PARSE_MAX_INPUT = 16 * 1024
const TASK_PARSE_TITLE_LIMIT = 120

export type TaskParseFailureCode = 'no-model' | 'model-error' | 'parse-failed' | 'timeout'

export class TaskParseError extends Error {
  constructor(readonly code: TaskParseFailureCode, message: string) {
    super(message)
    this.name = 'TaskParseError'
  }
}

const SYSTEM_PROMPT = [
  'You turn one pasted note into a task for a kanban board.',
  'Reply with a single JSON object and nothing else, with exactly these keys:',
  '{"title": string, "description": string, "prompt": string}',
  '- title: one line, at most 80 characters, in the language of the note.',
  '- description: what the task is and the context the note carries, as plain text.',
  '- prompt: the instruction an agent should execute, keeping every fact that matters.',
].join('\n')

export function splitModelRoute(qualified: string | undefined): { provider: string; model: string } | undefined {
  const raw = qualified?.trim() ?? ''
  if (raw === '') return undefined
  const slash = raw.indexOf('/')
  if (slash <= 0 || slash === raw.length - 1) return undefined
  const provider = raw.slice(0, slash).trim()
  const model = raw.slice(slash + 1).trim()
  if (provider === '' || model === '') return undefined
  return { provider, model }
}

function field(value: unknown, limit?: number): string {
  if (typeof value !== 'string') return ''
  const text = value.trim()
  return limit === undefined || text.length <= limit ? text : text.slice(0, limit).trim()
}

function firstLine(source: string): string {
  const line = source.split(/\r?\n/).map(entry => entry.trim()).find(entry => entry !== '') ?? ''
  return line.length <= TASK_PARSE_TITLE_LIMIT ? line : line.slice(0, TASK_PARSE_TITLE_LIMIT).trim()
}

export function extractTaskParseReply(reply: string): Partial<TaskBoardParseDraft> | undefined {
  const withoutFences = reply.replace(/```[a-zA-Z]*\s*/g, '')
  const start = withoutFences.indexOf('{')
  const end = withoutFences.lastIndexOf('}')
  if (start === -1 || end <= start) return undefined
  let payload: unknown
  try {
    payload = JSON.parse(withoutFences.slice(start, end + 1))
  } catch {
    return undefined
  }
  if (typeof payload !== 'object' || payload === null) return undefined
  const record = payload as { title?: unknown; description?: unknown; prompt?: string }
  const draft: Partial<TaskBoardParseDraft> = {
    title: field(record.title, TASK_PARSE_TITLE_LIMIT),
    description: field(record.description),
    prompt: field(record.prompt),
  }
  return draft.title === '' && draft.description === '' && draft.prompt === '' ? undefined : draft
}

export function draftFromReply(reply: string, source: string): TaskBoardParseDraft {
  const parsed = extractTaskParseReply(reply)
  return {
    title: parsed?.title !== undefined && parsed.title !== '' ? parsed.title : firstLine(source),
    description: parsed?.description ?? '',
    prompt: parsed?.prompt !== undefined && parsed.prompt !== '' ? parsed.prompt : source.trim(),
  }
}

export async function parseTaskDraft(
  llm: LlmRuntime,
  request: TaskBoardParseRequest,
  signal?: AbortSignal,
): Promise<TaskBoardParseDraft> {
  const text = request.text.trim()
  if (text === '') throw new TaskParseError('parse-failed', 'there is nothing to parse')
  const route = splitModelRoute(request.model)
  if (route === undefined) throw new TaskParseError('no-model', 'no model route was selected for parsing')
  const timeout = new AbortController()
  const timer = setTimeout(() => { timeout.abort() }, TASK_PARSE_TIMEOUT_MS)
  const abortFromCaller = (): void => { timeout.abort() }
  signal?.addEventListener('abort', abortFromCaller, { once: true })
  try {
    const stream = await openOneShotStream(
      llm,
      { provider: route.provider, model: route.model },
      {
        system: SYSTEM_PROMPT,
        messages: [createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })],
        signal: timeout.signal,
      },
    )
    let reply = ''
    for await (const chunk of stream) {
      if (chunk.type === 'text-delta') reply += chunk.text
    }
    return draftFromReply(reply, text)
  } catch (error) {
    if (error instanceof TaskParseError) throw error
    if (timeout.signal.aborted) {
      throw new TaskParseError('timeout', `the model did not answer within ${TASK_PARSE_TIMEOUT_MS / 1_000}s`)
    }
    throw new TaskParseError('model-error', error instanceof Error ? error.message : String(error))
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', abortFromCaller)
  }
}
