import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type { AgentsTransport } from './host-api.ts'
import { t } from './locales.ts'

export interface MirrorBridge {
  isMirrorSessionId(sessionId: string): boolean
  hasMirrorSessions(): boolean
  add(sessionId: string): void
  set(sessionIds: readonly string[]): void
  subscribe(listener: () => void): () => void
}

export function createMirrorBridge(initial: readonly string[] = []): MirrorBridge {
  let ids = new Set(initial)
  const listeners = new Set<() => void>()
  const notify = (): void => {
    for (const listener of [...listeners]) listener()
  }
  return {
    isMirrorSessionId: sessionId => ids.has(sessionId),
    hasMirrorSessions: () => ids.size > 0,
    add(sessionId) {
      if (ids.has(sessionId)) return
      ids = new Set(ids)
      ids.add(sessionId)
      notify()
    },
    set(sessionIds) {
      const next = new Set(sessionIds)
      if (next.size === ids.size && [...next].every(id => ids.has(id))) return
      ids = next
      notify()
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
}

type RemoteResultLike = { ok: true; value: unknown } | { ok: false; error: { code: string; message: string } }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function failureResult(error: unknown): RemoteResultLike {
  const message = error instanceof Error && error.message !== '' ? error.message : t('error.unknown')
  return { ok: false, error: { code: 'gateway/bad-request', message } }
}

function textFromContent(content: unknown): string | undefined {
  if (typeof content === 'string') return content.trim() === '' ? undefined : content
  if (!Array.isArray(content)) return undefined
  const parts: string[] = []
  for (const part of content) {
    if (!isRecord(part) || part.type !== 'text' || typeof part.text !== 'string') return undefined
    parts.push(part.text)
  }
  const text = parts.join('\n')
  return text.trim() === '' ? undefined : text
}

type MethodHandler = (args: unknown[]) => unknown

function patchNamespace(inner: ClientContext, serviceName: string, patches: Record<string, MethodHandler>): () => void {
  const get = (inner as unknown as { get?: (name: string) => unknown }).get
  const service = typeof get === 'function' ? get.call(inner, serviceName) : undefined
  if (service === undefined || typeof service !== 'object') return () => {}
  const target = service as Record<string, unknown>
  const restores: Array<() => void> = []
  for (const [method, handler] of Object.entries(patches)) {
    const descriptor = Object.getOwnPropertyDescriptor(target, method)
    const original = target[method]
    if (typeof original !== 'function') continue
    const wrapped = function (this: unknown, ...args: unknown[]): unknown {
      const overridden = handler(args)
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
      } catch { /* namespace already disposed */ }
    })
  }
  return () => { for (const restore of restores.splice(0)) restore() }
}

export function installNativeMirrorPromptBridge(ctx: ClientContext, bridge: MirrorBridge, transport: AgentsTransport): () => void {
  const inject = (ctx as unknown as {
    inject?: (deps: readonly string[], callback: (inner: ClientContext) => (() => void) | void) => { dispose?: () => unknown }
  }).inject
  if (typeof inject !== 'function') return () => {}
  const feeds: Array<{ dispose?: () => unknown }> = []
  try {
    feeds.push(inject.call(ctx, ['remote.session'], (inner) => patchNamespace(inner, 'remote.session', {
      prompt: (args) => {
        const request = args[0]
        if (!isRecord(request)) return undefined
        const sessionId = typeof request.sessionId === 'string' ? request.sessionId : ''
        if (!bridge.isMirrorSessionId(sessionId)) return undefined
        const text = textFromContent(request.content)
        if (text === undefined) {
          return Promise.resolve(failureResult(new Error(t('mirror.textOnly'))))
        }
        const requestId = typeof request.requestId === 'string' && request.requestId !== '' ? request.requestId : undefined
        const mode = request.mode === 'steer' ? 'steer' : request.mode === 'queue' ? 'queue' : undefined
        return transport.nativeMirrorPrompt({
          localSessionId: sessionId,
          text,
          ...(requestId === undefined ? {} : { requestId }),
          ...(mode === undefined ? {} : { mode }),
        }).then(
          () => ({ ok: true as const, value: { accepted: true } }),
          (error: unknown) => failureResult(error),
        )
      },
      cancel: (args) => {
        const request = args[0]
        if (!isRecord(request)) return undefined
        const sessionId = typeof request.sessionId === 'string' ? request.sessionId : ''
        if (!bridge.isMirrorSessionId(sessionId)) return undefined
        return transport.nativeMirrorCancel({ localSessionId: sessionId }).then(
          () => ({ ok: true as const, value: { accepted: true } }),
          (error: unknown) => failureResult(error),
        )
      },
    })))
  } catch {
    for (const feed of feeds.splice(0)) {
      try { void feed.dispose?.() } catch { /* already disposed */ }
    }
    return () => {}
  }
  return () => {
    for (const feed of feeds.splice(0)) {
      try { void feed.dispose?.() } catch { /* already disposed */ }
    }
  }
}
