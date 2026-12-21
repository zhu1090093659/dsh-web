/**
 * Route native composer prompts, cancels, model selections, and subagent prompts
 * for mirrored remote sessions to the dsh-ssh Host mirror while leaving other
 * sessions untouched.
 */

import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type { RemoteProjectsApi } from './controller.ts'

interface MirrorPromptBridge {
  isMirrorSessionId(sessionId: string): boolean
  hasMirrorSessions(): boolean
}

type RemoteResultLike = { ok: true; value: unknown } | { ok: false; error: { code: string; message: string } }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function errorMessageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function failureResult(error: unknown): RemoteResultLike {
  const code = error !== null && typeof error === 'object' && typeof (error as { code?: unknown }).code === 'string' && (error as { code: string }).code !== ''
    ? (error as { code: string }).code
    : 'gateway/bad-request'
  return { ok: false, error: { code, message: errorMessageOf(error) } }
}

function isNotMirrorError(error: unknown): boolean {
  return /mirror session is not open|mirror session is not/i.test(errorMessageOf(error))
}

async function forwardPrompt(
  api: RemoteProjectsApi,
  localSessionId: string,
  request: Record<string, unknown>,
  modeOverride?: 'queue' | 'steer',
): Promise<RemoteResultLike> {
  if (typeof api.promptMirrorSession !== 'function') return failureResult(new Error('mirror prompt is unavailable'))
  const requestId = typeof request.requestId === 'string' ? request.requestId : ''
  const mode = modeOverride ?? (request.mode === 'steer' ? 'steer' : 'queue')
  try {
    await api.promptMirrorSession({
      localSessionId,
      requestId,
      mode,
      ...(request.content !== undefined ? { content: request.content } : {}),
    })
    return { ok: true, value: { accepted: true } }
  } catch (error) {
    return failureResult(error)
  }
}

async function forwardCancel(api: RemoteProjectsApi, localSessionId: string): Promise<RemoteResultLike> {
  if (typeof api.cancelMirrorSession !== 'function') return failureResult(new Error('mirror cancel is unavailable'))
  try {
    await api.cancelMirrorSession({ localSessionId })
    return { ok: true, value: { accepted: true } }
  } catch (error) {
    return failureResult(error)
  }
}

async function forwardSelectModel(
  api: RemoteProjectsApi,
  localSessionId: string,
  request: Record<string, unknown>,
): Promise<RemoteResultLike> {
  if (typeof api.selectMirrorModel !== 'function') return failureResult(new Error('mirror model selection is unavailable'))
  const provider = typeof request.provider === 'string' ? request.provider.trim() : ''
  const model = typeof request.model === 'string' ? request.model.trim() : ''
  if (provider === '' || model === '') return failureResult(new Error('provider and model are required'))
  const reasoningEffort = typeof request.reasoningEffort === 'string' && request.reasoningEffort !== ''
    ? request.reasoningEffort
    : undefined
  try {
    const result = await api.selectMirrorModel({
      localSessionId,
      provider,
      model,
      ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
    })
    return { ok: true, value: result }
  } catch (error) {
    return failureResult(error)
  }
}

type MethodHandler = (original: (...args: unknown[]) => unknown, args: unknown[]) => unknown

function patchNamespace(inner: ClientContext, serviceName: string, patches: Record<string, MethodHandler>): () => void {
  const service = (inner as unknown as { get?(name: string): unknown }).get?.(serviceName)
  if (service === undefined || typeof service !== 'object') return () => {}
  const target = service as Record<string, unknown>
  const restores: Array<() => void> = []
  for (const [method, handler] of Object.entries(patches)) {
    const descriptor = Object.getOwnPropertyDescriptor(target, method)
    const original = target[method]
    if (typeof original !== 'function') continue
    const wrapped = function (this: unknown, ...args: unknown[]): unknown {
      const overridden = handler(original as (...a: unknown[]) => unknown, args)
      if (overridden !== undefined && typeof (overridden as { then?: unknown }).then === 'function') {
        return (overridden as Promise<unknown>).then(value => (
          value === undefined ? (original as (...a: unknown[]) => unknown).apply(this, args) : value
        ))
      }
      if (overridden !== undefined) return overridden
      return (original as (...a: unknown[]) => unknown).apply(this, args)
    }
    try {
      Object.defineProperty(target, method, { configurable: true, enumerable: true, writable: true, value: wrapped })
    } catch {
      continue
    }
    restores.push(() => {
      try {
        if (descriptor !== undefined) Object.defineProperty(target, method, descriptor)
        else delete target[method]
      } catch { /* namespace service already disposed */ }
    })
  }
  return () => { for (const restore of restores.splice(0)) restore() }
}

export function installMirrorPromptInterception(
  ctx: ClientContext,
  bridge: MirrorPromptBridge,
  api: RemoteProjectsApi,
): () => void {
  const inject = (ctx as unknown as {
    inject?: (deps: readonly string[], callback: (inner: ClientContext) => (() => void) | void) => { dispose?: () => unknown }
  }).inject
  if (typeof inject !== 'function') return () => {}
  const feeds: Array<{ dispose?: () => unknown }> = []
  try {
    feeds.push(inject.call(ctx, ['remote.session'], (inner) => patchNamespace(inner, 'remote.session', {
      prompt: (original, args) => {
        const request = args[0]
        if (!isRecord(request)) return undefined
        const sessionId = typeof request.sessionId === 'string' ? request.sessionId : ''
        if (!bridge.isMirrorSessionId(sessionId)) return undefined
        return forwardPrompt(api, sessionId, request)
      },
      cancel: (original, args) => {
        const request = args[0]
        if (!isRecord(request)) return undefined
        const sessionId = typeof request.sessionId === 'string' ? request.sessionId : ''
        if (!bridge.isMirrorSessionId(sessionId)) return undefined
        return forwardCancel(api, sessionId)
      },
      selectModel: (original, args) => {
        const request = args[0]
        if (!isRecord(request)) return undefined
        const sessionId = typeof request.sessionId === 'string' ? request.sessionId : ''
        if (!bridge.isMirrorSessionId(sessionId)) return undefined
        return forwardSelectModel(api, sessionId, request)
      },
    })))
    feeds.push(inject.call(ctx, ['remote.subagents'], (inner) => patchNamespace(inner, 'remote.subagents', {
      prompt: async (original, args) => {
        const request = args[0]
        if (!isRecord(request)) return undefined
        const childSessionId = typeof request.childSessionId === 'string' ? request.childSessionId : ''
        if (childSessionId === '') return undefined
        const knownMirror = bridge.isMirrorSessionId(childSessionId)
        if (!knownMirror && !bridge.hasMirrorSessions()) return undefined
        const result = await forwardPrompt(api, childSessionId, { ...request, requestId: request.requestId }, request.delivery === 'steer' ? 'steer' : 'queue')
        if (!knownMirror && !result.ok && isNotMirrorError(new Error(result.error.message))) return undefined
        return result
      },
      interruptByUser: async (original, args) => {
        const childSessionId = typeof args[0] === 'string' ? args[0] : ''
        if (childSessionId === '') return undefined
        const knownMirror = bridge.isMirrorSessionId(childSessionId)
        if (!knownMirror && !bridge.hasMirrorSessions()) return undefined
        const result = await forwardCancel(api, childSessionId)
        if (!knownMirror && !result.ok && isNotMirrorError(new Error(result.error.message))) return undefined
        return result
      },
      selectModelByUser: async (original, args) => {
        const request = args[0]
        if (!isRecord(request)) return undefined
        const childSessionId = typeof request.childSessionId === 'string' ? request.childSessionId : ''
        if (childSessionId === '') return undefined
        const knownMirror = bridge.isMirrorSessionId(childSessionId)
        if (!knownMirror && !bridge.hasMirrorSessions()) return undefined
        const result = await forwardSelectModel(api, childSessionId, request)
        if (!knownMirror && !result.ok && isNotMirrorError(new Error(result.error.message))) return undefined
        return result
      },
    })))
  } catch {
    // Service injection may be unavailable in minimal client harnesses.
  }
  return () => {
    for (const feed of feeds.splice(0)) {
      try { void feed.dispose?.() } catch { /* feed already disposed */ }
    }
  }
}
