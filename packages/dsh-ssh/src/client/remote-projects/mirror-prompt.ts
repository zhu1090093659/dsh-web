/**
 * Route native composer prompts, cancels, model selections, and subagent prompts
 * for mirrored remote sessions to the dsh-ssh Host mirror while leaving other
 * sessions untouched.
 */

import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type { RemoteProjectsApi } from './controller.ts'
import { installMethodInterceptors } from './method-interceptors.ts'
import { installMirrorImageUploadInterception } from './mirror-image-upload.ts'

interface MirrorPromptBridge {
  isMirrorSessionId(sessionId: string): boolean
  hasMirrorSessions(): boolean
  mirrorParentLocalId?(sessionId: string): string | undefined
  remoteTargetForLocal?(sessionId: string): { alias: string; remoteId: string } | undefined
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

async function forwardAttachment(
  bridge: MirrorPromptBridge,
  api: RemoteProjectsApi,
  localSessionId: string,
  request: Record<string, unknown>,
): Promise<RemoteResultLike> {
  if (typeof api.readRemoteSessionAttachment !== 'function') return failureResult(new Error('mirror attachment read is unavailable'))
  const target = bridge.remoteTargetForLocal?.(localSessionId)
  const attachment = isRecord(request.attachment) ? request.attachment : undefined
  const attachmentId = typeof attachment?.attachmentId === 'string' ? attachment.attachmentId : ''
  if (target === undefined || attachment === undefined || attachmentId === '') {
    return failureResult(new Error('mirror attachment reference is invalid'))
  }
  try {
    const data = await api.readRemoteSessionAttachment({ alias: target.alias, attachmentId })
    return { ok: true, value: { attachment, data } }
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

export function installMirrorPromptInterception(
  ctx: ClientContext,
  bridge: MirrorPromptBridge,
  api: RemoteProjectsApi,
): () => void {
  const disposers = [
    installMirrorImageUploadInterception(ctx, bridge, api),
    installMethodInterceptors(ctx, 'remote.session', {
      prompt: (args) => {
        const request = args[0]
        if (!isRecord(request)) return undefined
        const sessionId = typeof request.sessionId === 'string' ? request.sessionId : ''
        if (!bridge.isMirrorSessionId(sessionId)) return undefined
        return forwardPrompt(api, sessionId, request)
      },
      attachment: (args) => {
        const request = args[0]
        if (!isRecord(request)) return undefined
        const sessionId = typeof request.sessionId === 'string' ? request.sessionId : ''
        if (!bridge.isMirrorSessionId(sessionId)) return undefined
        return forwardAttachment(bridge, api, sessionId, request)
      },
      cancel: (args) => {
        const request = args[0]
        if (!isRecord(request)) return undefined
        const sessionId = typeof request.sessionId === 'string' ? request.sessionId : ''
        if (!bridge.isMirrorSessionId(sessionId)) return undefined
        return forwardCancel(api, sessionId)
      },
      selectModel: (args) => {
        const request = args[0]
        if (!isRecord(request)) return undefined
        const sessionId = typeof request.sessionId === 'string' ? request.sessionId : ''
        if (!bridge.isMirrorSessionId(sessionId)) return undefined
        return forwardSelectModel(api, sessionId, request)
      },
    }),
    installMethodInterceptors(ctx, 'remote.subagents', {
      prompt: async (args) => {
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
      interruptByUser: async (args) => {
        const childSessionId = typeof args[0] === 'string' ? args[0] : ''
        if (childSessionId === '') return undefined
        const knownMirror = bridge.isMirrorSessionId(childSessionId)
        if (!knownMirror && !bridge.hasMirrorSessions()) return undefined
        const result = await forwardCancel(api, childSessionId)
        if (!knownMirror && !result.ok && isNotMirrorError(new Error(result.error.message))) return undefined
        return result
      },
      selectModelByUser: async (args) => {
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
    }),
  ]
  return () => {
    for (const dispose of disposers.splice(0)) dispose()
  }
}
