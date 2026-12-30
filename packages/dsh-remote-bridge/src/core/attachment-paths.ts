// Authorize attachment reads only for absolute paths named by the requested session's durable transcript.

import { isAbsolute } from 'node:path'
import { lstat, readFile } from 'node:fs/promises'
import { FRAME_TOO_LARGE, MAX_FRAME_BYTES } from './envelope.ts'
import { CODE_ATTACHMENT_NOT_FOUND, CODE_NOT_AN_IMAGE, CODE_PATH_NOT_IN_SESSION } from './protocol.ts'

export interface SessionImageRef {
  readonly attachmentId: string
  readonly mediaType: string
  readonly bytes: number
  readonly width: number
  readonly height: number
  readonly name?: string
  readonly originalDimensions?: { width: number; height: number }
  readonly coordinateSpace?: { width: number; height: number }
}

function positive(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

function dimensions(value: unknown): { width: number; height: number } | undefined {
  return isRecord(value) && positive(value.width) && positive(value.height)
    ? { width: value.width, height: value.height } : undefined
}

// SessionId scopes the gateway permission, not the stored bytes. Only trust an actual image
// block from this session, never a request-supplied ref, a file attachment or JSON in prose.
export function* sessionImages(records: readonly unknown[]): Iterable<SessionImageRef> {
  for (const record of records) {
    const entry = entryOf(record)
    if (entry === undefined || !isRecord(entry.data)) continue
    const { type, data } = entry
    if (type !== 'user/message' && type !== 'tool/result' && type !== 'tool/ptc-dispatch') continue
    const content = type === 'tool/result' && isRecord(data.message) ? data.message.content : data.content
    if (!Array.isArray(content)) continue
    for (const block of content) {
      if (!isRecord(block) || block.type !== 'image' || !isRecord(block.attachment)) continue
      const ref = block.attachment
      const { attachmentId, mediaType, bytes, name } = ref
      const size = dimensions(ref)
      if (typeof attachmentId !== 'string' || !attachmentId || typeof mediaType !== 'string'
        || !['image/png', 'image/jpeg', 'image/gif', 'image/webp'].includes(mediaType) || !positive(bytes) || size === undefined) continue
      const originalDimensions = dimensions(ref.originalDimensions)
      const coordinateSpace = dimensions(ref.coordinateSpace)
      yield {
        attachmentId, mediaType, bytes, ...size,
        ...(typeof name === 'string' ? { name } : {}),
        ...(originalDimensions ? { originalDimensions } : {}),
        ...(coordinateSpace ? { coordinateSpace } : {}),
      }
    }
  }
}

export interface AttachmentFacts {
  readonly path: string
  readonly mediaType?: string
  readonly bytes?: number
  readonly width?: number
  readonly height?: number
}

const OFFLOAD_PLACEHOLDER = /<path>([^<]*)<\/path>\s*<type>image<\/type>\s*(?:<content>\s*([^<]*?)\s*<\/content>)?/gu

const ENVELOPE_FACTS = /^(\S+)\s+image,\s*(\d+)x(\d+)\s+px,\s*(\d+)\s+bytes/u

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const JPEG_SIGNATURE = Buffer.from([0xff, 0xd8, 0xff])
const GIF_SIGNATURES = [Buffer.from('GIF87a', 'ascii'), Buffer.from('GIF89a', 'ascii')]
const RIFF_SIGNATURE = Buffer.from('RIFF', 'ascii')
const WEBP_SIGNATURE = Buffer.from('WEBP', 'ascii')

export type AttachmentRead =
  | { readonly ok: true; readonly image: AttachmentFacts; readonly data: string }
  | { readonly ok: false; readonly code: string; readonly msg: string }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function entryOf(record: unknown): { readonly type: string; readonly data: unknown } | undefined {
  const event = isRecord(record) ? record.event : undefined
  if (!isRecord(event) || typeof event.type !== 'string') return undefined
  return { type: event.type, data: event.data }
}

export function oldestSeqOf(records: readonly unknown[]): number | undefined {
  let oldest: number | undefined
  for (const record of records) {
    const seq = isRecord(record) && isRecord(record.event) ? record.event.seq : undefined
    if (typeof seq !== 'number' || !Number.isSafeInteger(seq)) continue
    if (oldest === undefined || seq < oldest) oldest = seq
  }
  return oldest
}

export function attachmentPathsOf(records: readonly unknown[]): Map<string, AttachmentFacts> {
  const found = new Map<string, AttachmentFacts>()
  for (const record of records) {
    const entry = entryOf(record)
    if (entry === undefined) continue
    if (entry.type === 'user/message') {
      for (const facts of placeholderFacts(entry.data)) remember(found, facts)
      continue
    }
    if (entry.type !== 'tool/result' && entry.type !== 'tool/ptc-dispatch') continue
    const path = toolResultImagePath(entry.data)
    if (path !== undefined) remember(found, { path })
  }
  return found
}

function placeholderFacts(data: unknown): AttachmentFacts[] {
  if (!isRecord(data) || !Array.isArray(data.content)) return []
  const found: AttachmentFacts[] = []
  for (const block of data.content) {
    if (!isRecord(block) || block.type !== 'text' || typeof block.text !== 'string') continue
    for (const match of block.text.matchAll(OFFLOAD_PLACEHOLDER)) {
      const path = match[1] ?? ''
      if (path === '') continue
      found.push({ path, ...envelopeFacts(match[2]) })
    }
  }
  return found
}

function envelopeFacts(body: string | undefined): Omit<AttachmentFacts, 'path'> {
  const stated = body === undefined ? null : ENVELOPE_FACTS.exec(body.trim())
  if (stated === null) return {}
  return { mediaType: stated[1] ?? '', width: Number(stated[2]), height: Number(stated[3]), bytes: Number(stated[4]) }
}

// Accept tool metadata only when the same result carries an image block; a text read's path is not an attachment.
function toolResultImagePath(data: unknown): string | undefined {
  if (!isRecord(data)) return undefined
  const content = isRecord(data.message) ? data.message.content : data.content
  return publishedImagePath(data.meta, content) ?? jsonImageReference(content)
}

function publishedImagePath(meta: unknown, content: unknown): string | undefined {
  const path = isRecord(meta) ? meta.path : undefined
  if (typeof path !== 'string' || path === '') return undefined
  if (!Array.isArray(content) || !content.some(block => isRecord(block) && block.type === 'image')) return undefined
  return path
}

function jsonImageReference(content: unknown): string | undefined {
  if (!Array.isArray(content)) return undefined
  for (const block of content) {
    if (!isRecord(block) || block.type !== 'text' || typeof block.text !== 'string') continue
    let parsed: unknown
    try {
      parsed = JSON.parse(block.text)
    } catch {
      continue
    }
    if (!isRecord(parsed)) continue
    const path = parsed.path
    const image = parsed.image
    if (typeof path !== 'string' || path === '') continue
    if (!isRecord(image) || typeof image.mediaType !== 'string' || !image.mediaType.startsWith('image/')) continue
    return path
  }
  return undefined
}

// Keep only host absolute paths without traversal segments or control bytes.
function remember(found: Map<string, AttachmentFacts>, facts: AttachmentFacts): void {
  if (!isAbsolute(facts.path)) return
  for (let i = 0; i < facts.path.length; i += 1) {
    if (facts.path.charCodeAt(i) < 0x20) return
  }
  if (facts.path.split(/[\\/]/).includes('..')) return
  const previous = found.get(facts.path)
  if (previous === undefined || (facts.mediaType !== undefined && previous.mediaType === undefined)) {
    found.set(facts.path, facts)
  }
}

export function mediaTypeOfSignature(head: Buffer): string | undefined {
  if (head.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) return 'image/png'
  if (head.subarray(0, JPEG_SIGNATURE.length).equals(JPEG_SIGNATURE)) return 'image/jpeg'
  if (GIF_SIGNATURES.some(signature => head.subarray(0, signature.length).equals(signature))) return 'image/gif'
  if (head.subarray(0, RIFF_SIGNATURE.length).equals(RIFF_SIGNATURE) && head.subarray(8, 12).equals(WEBP_SIGNATURE)) return 'image/webp'
  return undefined
}

// Refuse links with lstat, then require a regular file and an image signature. realpath comparison would reject Windows 8.3 and macOS /var aliases.
export async function readAttachment(facts: AttachmentFacts): Promise<AttachmentRead> {
  const path = facts.path
  let size: number
  try {
    const info = await lstat(path)
    if (info.isSymbolicLink()) {
      return { ok: false, code: CODE_PATH_NOT_IN_SESSION, msg: path + ' is a link, not the file this session named' }
    }
    if (!info.isFile()) return { ok: false, code: CODE_ATTACHMENT_NOT_FOUND, msg: path + ' is not a regular file' }
    size = info.size
  } catch {
    return { ok: false, code: CODE_ATTACHMENT_NOT_FOUND, msg: 'no file at ' + path }
  }
  // Base64 expands every 3 bytes into 4 characters, so reject files whose encoded payload exceeds the frame cap.
  const encodedBytes = Math.ceil(size / 3) * 4
  if (encodedBytes >= MAX_FRAME_BYTES) {
    return { ok: false, code: FRAME_TOO_LARGE, msg: path + ' is ' + String(size) + ' bytes (encodes to ' + String(encodedBytes) + '), past the ' + String(MAX_FRAME_BYTES) + ' byte frame' }
  }
  let bytes: Buffer
  try {
    bytes = await readFile(path)
  } catch {
    return { ok: false, code: CODE_ATTACHMENT_NOT_FOUND, msg: 'no file at ' + path }
  }
  if (mediaTypeOfSignature(bytes) === undefined) {
    return { ok: false, code: CODE_NOT_AN_IMAGE, msg: path + ' is not a PNG, JPEG, WebP or GIF' }
  }
  return { ok: true, image: facts, data: bytes.toString('base64') }
}
