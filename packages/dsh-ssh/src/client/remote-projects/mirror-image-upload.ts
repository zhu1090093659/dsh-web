import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type { RemotePromptImageMediaType } from '../../protocol.ts'
import type { RemoteProjectsApi } from './controller.ts'
import { installMethodInterceptors } from './method-interceptors.ts'

interface MirrorImageUploadBridge {
  isMirrorSessionId(sessionId: string): boolean
  mirrorParentLocalId?(sessionId: string): string | undefined
}

type UploadProgress = { loaded: number; total: number }

type MirrorImageUploadResult =
  | { ok: true; value: { receiptId: string; image: Record<string, unknown> } }
  | { ok: false; error: { code: string; message: string; details?: { reason: string } } }

function errorMessageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function failure(error: unknown, reason?: string): MirrorImageUploadResult {
  return {
    ok: false,
    error: {
      code: reason === undefined ? 'gateway/bad-request' : 'session/attachment-invalid',
      message: errorMessageOf(error),
      ...(reason === undefined ? {} : { details: { reason } }),
    },
  }
}

function subagentFailure(): MirrorImageUploadResult {
  return {
    ok: false,
    error: {
      code: 'subagent/attachment-invalid',
      message: 'subagent conversations do not accept file uploads',
      details: { reason: 'SUBAGENT_FILE_UNSUPPORTED' },
    },
  }
}

function failureReasonOf(error: unknown): string | undefined {
  const message = errorMessageOf(error).toLowerCase()
  if (/at most .* images/.test(message)) return 'TOO_MANY_IMAGES'
  if (/exceeds .*size|too large/.test(message)) return 'IMAGE_TOO_LARGE'
  if (/do not match|unsupported image media|non-raster/.test(message)) return 'IMAGE_TYPE_MISMATCH'
  if (/empty|invalid image|readable image/.test(message)) return 'INVALID_IMAGE'
  return undefined
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted === true) throw new DOMException('The operation was aborted.', 'AbortError')
}

function base64Of(bytes: Uint8Array): string {
  let binary = ''
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000))
  }
  return btoa(binary)
}

function mediaTypeOf(value: unknown): RemotePromptImageMediaType | undefined {
  return value === 'image/png' || value === 'image/jpeg' || value === 'image/webp' || value === 'image/gif'
    ? value
    : undefined
}

async function dimensionsOf(data: Blob): Promise<{ width: number; height: number }> {
  const bitmap = await createImageBitmap(data)
  try {
    return { width: bitmap.width, height: bitmap.height }
  } finally {
    bitmap.close()
  }
}

async function uploadMirrorImage(api: RemoteProjectsApi, args: unknown[]): Promise<MirrorImageUploadResult> {
  const data = args[1]
  const mediaType = mediaTypeOf(args[2])
  if (!(data instanceof Blob)) return failure(new Error('mirror image upload requires a Blob'), 'INVALID_IMAGE')
  if (mediaType === undefined) return failure(new Error('mirror image upload requires a supported raster media type'), 'UNSUPPORTED_IMAGE_TYPE')
  if (typeof api.uploadRemotePromptImage !== 'function') return failure(new Error('mirror image upload is unavailable'))
  const name = typeof args[3] === 'string' && args[3] !== '' ? args[3] : undefined
  const signal = args[4] instanceof AbortSignal ? args[4] : undefined
  const onProgress = typeof args[5] === 'function' ? args[5] as (progress: UploadProgress) => void : undefined
  try {
    throwIfAborted(signal)
    onProgress?.({ loaded: 0, total: data.size })
    const bytes = new Uint8Array(await data.arrayBuffer())
    const dimensions = await dimensionsOf(data)
    throwIfAborted(signal)
    // Finish the one-shot store so cancellation can discard its exact receipt instead of leaking it.
    const receipt = await api.uploadRemotePromptImage({
      mediaType,
      ...(name !== undefined ? { name } : {}),
      dataBase64: base64Of(bytes),
    })
    if (typeof receipt.id !== 'string' || receipt.id === '') throw new Error('mirror image upload returned an invalid receipt')
    if (signal?.aborted === true) {
      if (typeof api.discardRemotePromptImage === 'function') {
        try { await api.discardRemotePromptImage({ id: receipt.id }) } catch { /* best effort cleanup */ }
      }
      throwIfAborted(signal)
    }
    onProgress?.({ loaded: data.size, total: data.size })
    return {
      ok: true,
      value: {
        receiptId: receipt.id,
        image: {
          // Native drafts consume receiptId; older Hosts may omit this source display ref.
          attachmentId: receipt.attachmentId ?? receipt.id,
          mediaType: receipt.mediaType,
          bytes: receipt.bytes,
          width: dimensions.width,
          height: dimensions.height,
          ...(receipt.name !== undefined ? { name: receipt.name } : {}),
        },
      },
    }
  } catch (error) {
    return failure(error, failureReasonOf(error))
  }
}

export function installMirrorImageUploadInterception(
  ctx: ClientContext,
  bridge: MirrorImageUploadBridge,
  api: RemoteProjectsApi,
): () => void {
  const isSubagent = (sessionId: string): boolean => bridge.mirrorParentLocalId?.(sessionId) !== undefined
  const disposers = [installMethodInterceptors(ctx, 'fileUpload', {
    upload: (args) => {
      const sessionId = args[0]
      if (typeof sessionId !== 'string' || !bridge.isMirrorSessionId(sessionId)) return undefined
      if (isSubagent(sessionId)) return subagentFailure()
      return failure(new Error('remote mirror sessions accept image uploads only'), 'IMAGE_TYPE_MISMATCH')
    },
    uploadImage: (args) => {
      const sessionId = args[0]
      if (typeof sessionId !== 'string' || !bridge.isMirrorSessionId(sessionId)) return undefined
      if (isSubagent(sessionId)) return subagentFailure()
      return uploadMirrorImage(api, args)
    },
  }), installMethodInterceptors(ctx, 'conversation', {
    releaseDraftAttachment: (args) => {
      if (typeof api.discardRemotePromptImage !== 'function' || typeof args[0] !== 'string') return undefined
      const conversation = ctx.get('conversation') as unknown as {
        fileUploads?: { getSnapshot?: () => Record<string, { status?: unknown; receiptId?: unknown }> }
      }
      const upload = conversation.fileUploads?.getSnapshot?.()[args[0]]
      const receiptId = upload?.status === 'ready' && typeof upload.receiptId === 'string' ? upload.receiptId : ''
      if (receiptId.startsWith('pimg-')) void api.discardRemotePromptImage({ id: receiptId }).catch(() => {})
      return undefined
    },
  })]
  return () => {
    for (const dispose of disposers.splice(0)) dispose()
  }
}
