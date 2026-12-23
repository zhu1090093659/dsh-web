import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import { installMirrorPromptInterception } from '../src/client/remote-projects/mirror-prompt.ts'
import type { RemoteProjectsApi } from '../src/client/remote-projects/controller.ts'

function makeCtx(services: Record<string, unknown>): ClientContext {
  return {
    get: (name: string) => services[name],
    inject: (_deps: readonly string[], callback: (inner: ClientContext) => (() => void) | void) => {
      const cleanup = callback({ get: (name: string) => services[name] } as unknown as ClientContext)
      return { dispose: () => { if (typeof cleanup === 'function') cleanup() } }
    },
  } as unknown as ClientContext
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('native mirror image upload interception', () => {
  it('operator uploading an image stages it through dsh-ssh while local sessions keep the original uploader', async () => {
    // Given a native mirror uploader sharing a service with ordinary local sessions
    const originalUpload = vi.fn(async () => ({ ok: true, value: { receiptId: 'local-receipt' } }))
    const fileUpload = { uploadImage: originalUpload }
    const uploadRemotePromptImage = vi.fn(async () => ({
      id: 'pimg-mirror',
      attachmentId: `sha256:${'ab'.repeat(32)}`,
      mediaType: 'image/png' as const,
      bytes: 4,
      name: 'shot.png',
    }))
    const bitmap = { width: 1754, height: 438, close: vi.fn() }
    vi.stubGlobal('createImageBitmap', vi.fn(async () => bitmap))
    const dispose = installMirrorPromptInterception(
      makeCtx({ fileUpload }),
      { isMirrorSessionId: id => id === 'session-mirror', hasMirrorSessions: () => true },
      { uploadRemotePromptImage } as unknown as RemoteProjectsApi,
    )
    const progress = vi.fn()
    const bytes = new Uint8Array([137, 80, 78, 71])
    const uploadImage = fileUpload.uploadImage as (...args: unknown[]) => Promise<unknown>
    // When the operator uploads a mirror image and then uses the ordinary local path
    const result = await uploadImage(
      'session-mirror', new Blob([bytes], { type: 'image/png' }), 'image/png', 'shot.png', undefined, progress,
    ) as { ok: true; value: { receiptId: string; image: Record<string, unknown> } }

    // Then only the mirror uses dsh-ssh staging with native receipt metadata and progress
    expect(originalUpload).not.toHaveBeenCalled()
    expect(uploadRemotePromptImage).toHaveBeenCalledWith({
      mediaType: 'image/png',
      name: 'shot.png',
      dataBase64: Buffer.from(bytes).toString('base64'),
    })
    expect(result).toEqual({
      ok: true,
      value: {
        receiptId: 'pimg-mirror',
        image: {
          attachmentId: `sha256:${'ab'.repeat(32)}`,
          mediaType: 'image/png',
          bytes: 4,
          width: 1754,
          height: 438,
          name: 'shot.png',
        },
      },
    })
    expect(progress.mock.calls).toEqual([[{ loaded: 0, total: 4 }], [{ loaded: 4, total: 4 }]])
    expect(bitmap.close).toHaveBeenCalledOnce()

    const local = await uploadImage('session-local', new Blob([bytes]), 'image/png') as unknown
    expect(local).toEqual({ ok: true, value: { receiptId: 'local-receipt' } })
    expect(originalUpload).toHaveBeenCalledOnce()
    dispose()
    expect(fileUpload.uploadImage).toBe(originalUpload)
  })

  it('operator sees the remote upload failure as an attachment error', async () => {
    // Given a mirror image store that refuses the upload
    const fileUpload = { uploadImage: vi.fn() }
    vi.stubGlobal('createImageBitmap', vi.fn(async () => ({ width: 1, height: 1, close: vi.fn() })))
    const dispose = installMirrorPromptInterception(
      makeCtx({ fileUpload }),
      { isMirrorSessionId: () => true, hasMirrorSessions: () => true },
      { uploadRemotePromptImage: vi.fn(async () => { throw new Error('prompt image storage is full') }) } as unknown as RemoteProjectsApi,
    )
    const uploadImage = fileUpload.uploadImage as (...args: unknown[]) => Promise<unknown>
    // When the operator selects an image
    const result = await uploadImage('session-mirror', new Blob([new Uint8Array([1])]), 'image/png') as { ok: false; error: Record<string, unknown> }
    // Then the refusal stays visible as an attachment validation error
    expect(result.ok).toBe(false)
    expect(result.error).toMatchObject({
      code: 'gateway/bad-request',
      message: 'prompt image storage is full',
    })
    dispose()
  })

  it('operator using a class-based local uploader reaches the prototype method without recursion', async () => {
    // Given a real class-instance uploader whose method lives on its prototype
    class RuntimeUpload {
      calls = 0
      async uploadImage(..._args: unknown[]): Promise<unknown> {
        this.calls += 1
        return { ok: true, value: { receiptId: 'prototype-receipt' } }
      }
    }
    const runtime = new RuntimeUpload()
    const service = new Proxy(runtime, {
      get: (target, property, receiver) => property === Symbol.for('cordis.original')
        ? target
        : Reflect.get(target, property, receiver),
    })
    const dispose = installMirrorPromptInterception(
      makeCtx({ fileUpload: service }),
      { isMirrorSessionId: () => false, hasMirrorSessions: () => true },
      {} as RemoteProjectsApi,
    )
    // When an ordinary local session uses the intercepted prototype method
    const result = await runtime.uploadImage('session-local', new Blob([]), 'image/png')
    // Then the original method runs once and disposal removes only the own dispatcher
    expect(result).toEqual({ ok: true, value: { receiptId: 'prototype-receipt' } })
    expect(runtime.calls).toBe(1)
    dispose()
    expect(Object.getOwnPropertyDescriptor(runtime, 'uploadImage')).toBeUndefined()
    await runtime.uploadImage('session-local', new Blob([]), 'image/png')
    expect(runtime.calls).toBe(2)
  })

  it('operator adding a non-image or calling a child uploader gets a refusal without local Agent resolution', async () => {
    // Given a mirror uploader with a child mirror mapping
    const originalUpload = vi.fn()
    const originalUploadImage = vi.fn()
    const fileUpload = { upload: originalUpload, uploadImage: originalUploadImage }
    const dispose = installMirrorPromptInterception(
      makeCtx({ fileUpload }),
      {
        isMirrorSessionId: id => id === 'session-parent' || id === 'session-child',
        hasMirrorSessions: () => true,
        mirrorParentLocalId: id => id === 'session-child' ? 'session-parent' : undefined,
      },
      {} as RemoteProjectsApi,
    )
    // When a generic file and a child image upload arrive
    const fileResult = await fileUpload.upload('session-parent', new Blob([new Uint8Array([1])])) as { ok: false; error: Record<string, unknown> }
    const childResult = await fileUpload.uploadImage('session-child', new Blob([new Uint8Array([1])]), 'image/png') as { ok: false; error: Record<string, unknown> }
    // Then neither call reaches the original local uploader and the child gets the official subagent refusal
    expect(fileResult.error).toMatchObject({ code: 'session/attachment-invalid', message: 'remote mirror sessions accept image uploads only', details: { reason: 'IMAGE_TYPE_MISMATCH' } })
    expect(childResult.error).toMatchObject({ code: 'subagent/attachment-invalid', details: { reason: 'SUBAGENT_FILE_UNSUPPORTED' } })
    expect(originalUpload).not.toHaveBeenCalled()
    expect(originalUploadImage).not.toHaveBeenCalled()
    dispose()
  })

  it('operator cancelling at the upload response boundary discards the staged image', async () => {
    // Given a store that completes just as the operator cancels the draft
    const controller = new AbortController()
    const discardRemotePromptImage = vi.fn(async () => {})
    const uploadRemotePromptImage = vi.fn(async () => {
      controller.abort()
      return { id: 'pimg-cancelled', attachmentId: `sha256:${'cd'.repeat(32)}`, mediaType: 'image/png' as const, bytes: 1 }
    })
    const fileUpload = { uploadImage: vi.fn() }
    vi.stubGlobal('createImageBitmap', vi.fn(async () => ({ width: 1, height: 1, close: vi.fn() })))
    const dispose = installMirrorPromptInterception(
      makeCtx({ fileUpload }),
      { isMirrorSessionId: () => true, hasMirrorSessions: () => true },
      { uploadRemotePromptImage, discardRemotePromptImage } as unknown as RemoteProjectsApi,
    )
    const uploadImage = fileUpload.uploadImage as (...args: unknown[]) => Promise<unknown>
    // When the one-shot store returns after cancellation
    const result = await uploadImage('session-mirror', new Blob([new Uint8Array([1])]), 'image/png', undefined, controller.signal) as { ok: false; error: Record<string, unknown> }
    // Then the exact receipt is discarded instead of consuming pending-image quota
    expect(result.ok).toBe(false)
    expect(discardRemotePromptImage).toHaveBeenCalledWith({ id: 'pimg-cancelled' })
    dispose()
  })

  it('operator opening a mirrored image reads its bytes from the owning remote host', async () => {
    // Given the native attachment API and a mirror-to-device mapping
    const originalAttachment = vi.fn(async () => ({ ok: true, value: { local: true } }))
    const remoteSession = { attachment: originalAttachment }
    const readRemoteSessionAttachment = vi.fn(async () => 'aW1hZ2U=')
    const attachment = { attachmentId: 'sha256:abc', mediaType: 'image/png', bytes: 5, width: 1, height: 1 }
    const dispose = installMirrorPromptInterception(
      makeCtx({ 'remote.session': remoteSession }),
      {
        isMirrorSessionId: id => id === 'session-mirror',
        hasMirrorSessions: () => true,
        remoteTargetForLocal: () => ({ alias: 'mac', remoteId: 'remote-1' }),
      },
      { readRemoteSessionAttachment } as unknown as RemoteProjectsApi,
    )
    // When the native image cache resolves a mirrored and a local attachment
    const readAttachment = remoteSession.attachment as (request: unknown) => Promise<unknown>
    const mirrored = await readAttachment({ sessionId: 'session-mirror', attachment }) as { ok: true; value: unknown }
    const local = await readAttachment({ sessionId: 'session-local', attachment }) as unknown
    // Then only the mirrored read uses the owning remote and preserves the supplied normalized reference
    expect(mirrored).toEqual({ ok: true, value: { attachment, data: 'aW1hZ2U=' } })
    expect(readRemoteSessionAttachment).toHaveBeenCalledWith({ alias: 'mac', attachmentId: 'sha256:abc' })
    expect(local).toEqual({ ok: true, value: { local: true } })
    dispose()
  })

  it('operator removing a ready mirror draft discards its staged receipt', async () => {
    // Given a ready native draft whose receipt belongs to the remote image store
    const releaseDraftAttachment = vi.fn()
    const conversation = {
      fileUploads: { getSnapshot: () => ({ 'draft-ready': { status: 'ready', receiptId: 'pimg-ready' } }) },
      releaseDraftAttachment,
    }
    const discardRemotePromptImage = vi.fn(async () => {})
    const dispose = installMirrorPromptInterception(
      makeCtx({ conversation }),
      { isMirrorSessionId: () => true, hasMirrorSessions: () => true },
      { discardRemotePromptImage } as unknown as RemoteProjectsApi,
    )
    // When the operator removes the ready draft
    conversation.releaseDraftAttachment('draft-ready')
    // Then the original release runs and the remote receipt is reclaimed
    expect(releaseDraftAttachment).toHaveBeenCalledWith('draft-ready')
    expect(discardRemotePromptImage).toHaveBeenCalledWith({ id: 'pimg-ready' })
    dispose()
  })
})
