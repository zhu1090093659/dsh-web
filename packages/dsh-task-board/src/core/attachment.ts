
export type TaskAttachmentKind = 'image' | 'file'

export interface TaskAttachment {
  kind: TaskAttachmentKind
  /** Opaque storage identifier of the stored object; never a path or a URL. */
  attachmentId: string
  /** Canonical display name; never a local path, never multi-line. */
  name: string
  bytes: number
  mediaType: string
  sha256: string
  width?: number
  height?: number
}

export const TASK_ATTACHMENT_LIMIT = 8
export const TASK_ATTACHMENT_MAX_BYTES = 10 * 1024 * 1024
export const TASK_ATTACHMENT_TOTAL_MAX_BYTES = 32 * 1024 * 1024
export const TASK_ATTACHMENT_IMAGE_MEDIA_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'] as const

const ATTACHMENT_NAME_MAX_LENGTH = 255
const ATTACHMENT_MEDIA_TYPE_MAX_LENGTH = 255
const ATTACHMENT_ID_MAX_LENGTH = 512

const SHA256_PATTERN = /^[0-9a-f]{64}$/
const MEDIA_TYPE_PATTERN = /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/

const ATTACHMENT_KEYS = ['kind', 'attachmentId', 'name', 'bytes', 'mediaType', 'sha256', 'width', 'height'] as const

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isPixelCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0
}

export function canonicalAttachmentName(value: unknown): string {
  const raw = typeof value === 'string' ? value : ''
  const leaf = raw.split(/[\\/]/).pop() ?? ''
  const cleaned = leaf
    // oxlint-disable-next-line no-control-regex -- folding control characters into spaces IS the normalization.
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (cleaned === '') return 'attachment'
  return cleaned.slice(0, ATTACHMENT_NAME_MAX_LENGTH)
}

export function isTaskAttachment(value: unknown): value is TaskAttachment {
  if (!isPlainObject(value)) return false
  if (Object.keys(value).some(key => !(ATTACHMENT_KEYS as readonly string[]).includes(key))) return false
  if (value.kind !== 'image' && value.kind !== 'file') return false
  if (typeof value.attachmentId !== 'string') return false
  const id = value.attachmentId
  if (id === '' || id.length > ATTACHMENT_ID_MAX_LENGTH) return false
  // A storage identifier is opaque: a value that looks like a path or a URL is
  // refused rather than stored, so no consumer can mistake it for one.
  if (id.includes('/') || id.includes('\\') || id.includes('..')) return false
  if (typeof value.name !== 'string') return false
  // The name must ALREADY be canonical: a payload that carries a path, a
  // newline or a control character is refused rather than repaired, because
  // the client and the Host must agree on one name.
  if (value.name !== canonicalAttachmentName(value.name)) return false
  if (typeof value.bytes !== 'number' || !Number.isInteger(value.bytes) || value.bytes < 0) return false
  if (typeof value.mediaType !== 'string' || value.mediaType.length > ATTACHMENT_MEDIA_TYPE_MAX_LENGTH) return false
  if (!MEDIA_TYPE_PATTERN.test(value.mediaType)) return false
  if (value.mediaType !== value.mediaType.toLowerCase()) return false
  if (typeof value.sha256 !== 'string' || !SHA256_PATTERN.test(value.sha256)) return false
  if (value.kind === 'image') {
    if (!TASK_ATTACHMENT_IMAGE_MEDIA_TYPES.includes(value.mediaType.toLowerCase() as typeof TASK_ATTACHMENT_IMAGE_MEDIA_TYPES[number])) return false
    if (!isPixelCount(value.width) || !isPixelCount(value.height)) return false
  } else {
    if (value.width !== undefined || value.height !== undefined) return false
  }
  return true
}

export function repairAttachment(value: unknown): TaskAttachment | undefined {
  if (!isPlainObject(value)) return undefined
  if (value.kind !== 'image' && value.kind !== 'file') return undefined
  if (typeof value.attachmentId !== 'string') return undefined
  const id = value.attachmentId
  if (id === '' || id.length > ATTACHMENT_ID_MAX_LENGTH) return undefined
  if (id.includes('/') || id.includes('\\') || id.includes('..')) return undefined
  if (typeof value.bytes !== 'number' || !Number.isInteger(value.bytes) || value.bytes < 0) return undefined
  if (typeof value.mediaType !== 'string' || !MEDIA_TYPE_PATTERN.test(value.mediaType)) return undefined
  if (typeof value.sha256 !== 'string' || !SHA256_PATTERN.test(value.sha256)) return undefined
  const name = canonicalAttachmentName(value.name)
  if (value.kind === 'image') {
    if (!TASK_ATTACHMENT_IMAGE_MEDIA_TYPES.includes(value.mediaType.toLowerCase() as typeof TASK_ATTACHMENT_IMAGE_MEDIA_TYPES[number])) return undefined
    if (!isPixelCount(value.width) || !isPixelCount(value.height)) return undefined
    return {
      kind: 'image',
      attachmentId: id,
      name,
      bytes: value.bytes,
      mediaType: value.mediaType.toLowerCase(),
      sha256: value.sha256,
      width: value.width,
      height: value.height,
    }
  }
  if (value.width !== undefined || value.height !== undefined) return undefined
  return {
    kind: 'file',
    attachmentId: id,
    name,
    bytes: value.bytes,
    mediaType: value.mediaType.toLowerCase(),
    sha256: value.sha256,
  }
}

export function attachmentsWithinLimits(attachments: readonly TaskAttachment[]): boolean {
  if (attachments.length > TASK_ATTACHMENT_LIMIT) return false
  let total = 0
  for (const attachment of attachments) {
    if (attachment.bytes > TASK_ATTACHMENT_MAX_BYTES) return false
    total += attachment.bytes
  }
  return total <= TASK_ATTACHMENT_TOTAL_MAX_BYTES
}

export function dedupeAttachments(attachments: readonly TaskAttachment[]): TaskAttachment[] {
  const seen = new Set<string>()
  const unique: TaskAttachment[] = []
  for (const attachment of attachments) {
    if (seen.has(attachment.attachmentId)) continue
    seen.add(attachment.attachmentId)
    unique.push(attachment)
  }
  return unique
}

export function isTaskAttachmentList(value: unknown): value is TaskAttachment[] {
  if (!Array.isArray(value)) return false
  if (value.length === 0 || value.length > TASK_ATTACHMENT_LIMIT) return false
  if (!value.every(isTaskAttachment)) return false
  const list = value as TaskAttachment[]
  if (new Set(list.map(attachment => attachment.attachmentId)).size !== list.length) return false
  return attachmentsWithinLimits(list)
}

export function normalizeAttachments(value: unknown): TaskAttachment[] | undefined {
  if (!Array.isArray(value)) return undefined
  const repaired: TaskAttachment[] = []
  const seen = new Set<string>()
  let total = 0
  for (const entry of value) {
    const attachment = repairAttachment(entry)
    if (attachment === undefined) continue
    if (attachment.bytes > TASK_ATTACHMENT_MAX_BYTES) continue
    if (total + attachment.bytes > TASK_ATTACHMENT_TOTAL_MAX_BYTES) continue
    if (seen.has(attachment.attachmentId)) continue
    seen.add(attachment.attachmentId)
    total += attachment.bytes
    repaired.push(attachment)
    if (repaired.length >= TASK_ATTACHMENT_LIMIT) break
  }
  return repaired.length === 0 ? undefined : repaired
}

export function findAttachment(
  attachments: readonly TaskAttachment[] | undefined,
  attachmentId: string,
): TaskAttachment | undefined {
  return attachments?.find(attachment => attachment.attachmentId === attachmentId)
}
