/**
 * Plan format, clip, scale, and encoded size together so tool output and
 * attachment metadata cannot diverge.
 */

export type ScreenshotFormat = 'png' | 'jpeg'

export interface ScreenshotClip {
  x: number
  y: number
  width: number
  height: number
}

export interface ScreenshotRequest {
  format?: ScreenshotFormat
  clip?: ScreenshotClip
  scale?: number
}

export interface CdpScreenshotParams {
  format: ScreenshotFormat
  quality?: number
  /** Always false: capture only the pinned viewport. */
  captureBeyondViewport: false
  clip?: { x: number; y: number; width: number; height: number; scale: number }
}

export interface ScreenshotPlan {
  params: CdpScreenshotParams
  mediaType: 'image/png' | 'image/jpeg'
  width: number
  height: number
  scale: number
}

/** Matches the attachment service's normalizedImageMaxPixels budget. */
export const SCREENSHOT_MAX_OUTPUT_PIXELS = 2048 * 2048

export const SCREENSHOT_MAX_SCALE = 3

const SCREENSHOT_MAX_SIDE = 8192

const DEFAULT_CLIP_SCALE = 2

function describeClip(clip: ScreenshotClip): string {
  return `${clip.width}x${clip.height} at (${clip.x}, ${clip.y})`
}

function assertFormat(format: ScreenshotFormat): void {
  if (format !== 'png' && format !== 'jpeg') {
    throw new Error(`screenshot format must be "png" or "jpeg"; received ${String(format)}`)
  }
}

function assertScale(scale: number): void {
  if (!Number.isInteger(scale) || scale < 1 || scale > SCREENSHOT_MAX_SCALE) {
    throw new Error(`screenshot scale must be an integer from 1 to ${SCREENSHOT_MAX_SCALE}; received ${scale}`)
  }
}

/**
 * Fractional edges desynchronize encoded and reported size; non-positive
 * extents and negative origins cannot describe a capture inside the page.
 */
function assertClip(clip: ScreenshotClip): void {
  const edges = [clip.x, clip.y, clip.width, clip.height]
  if (!edges.every(edge => Number.isInteger(edge))) {
    throw new Error(`screenshot clip must use whole pixels; received ${describeClip(clip)}`)
  }
  if (clip.x < 0 || clip.y < 0) {
    throw new Error(`screenshot clip must not start outside the viewport; received ${describeClip(clip)}`)
  }
  if (clip.width < 1 || clip.height < 1) {
    throw new Error(`screenshot clip must be at least 1x1 pixel; received ${describeClip(clip)}`)
  }
}

function assertInside(clip: ScreenshotClip, viewport: { width: number; height: number }): void {
  if (clip.x + clip.width > viewport.width || clip.y + clip.height > viewport.height) {
    throw new Error(
      `screenshot clip must stay inside the ${viewport.width}x${viewport.height} viewport; received ${describeClip(clip)}`,
    )
  }
}

function assertOutputSize(width: number, height: number, scale: number): void {
  const encodedWidth = width * scale
  const encodedHeight = height * scale
  if (encodedWidth > SCREENSHOT_MAX_SIDE || encodedHeight > SCREENSHOT_MAX_SIDE) {
    throw new Error(
      `a ${width}x${height} screenshot at scale ${scale} would be ${encodedWidth}x${encodedHeight} pixels, over the ${SCREENSHOT_MAX_SIDE}-pixel side limit; lower the scale or shrink the clip`,
    )
  }
  const pixels = encodedWidth * encodedHeight
  if (pixels > SCREENSHOT_MAX_OUTPUT_PIXELS) {
    throw new Error(
      `a ${width}x${height} screenshot at scale ${scale} would be ${pixels} pixels, over the ${SCREENSHOT_MAX_OUTPUT_PIXELS}-pixel output limit; lower the scale or shrink the clip`,
    )
  }
}

export function planScreenshot(
  viewport: { width: number; height: number },
  request: ScreenshotRequest,
  jpegQuality: number,
): ScreenshotPlan {
  if (!Number.isFinite(viewport.width) || viewport.width < 1 || !Number.isFinite(viewport.height) || viewport.height < 1) {
    throw new Error(`screenshot viewport must have positive finite dimensions; received ${viewport.width}x${viewport.height}`)
  }
  const format: ScreenshotFormat = request.format ?? 'png'
  assertFormat(format)

  const clip = request.clip
  if (clip !== undefined) assertClip(clip)
  if (request.scale !== undefined) assertScale(request.scale)
  const scale = request.scale ?? (clip === undefined ? 1 : DEFAULT_CLIP_SCALE)

  const width = clip === undefined ? viewport.width : clip.width
  const height = clip === undefined ? viewport.height : clip.height
  if (clip !== undefined) assertInside(clip, viewport)
  assertOutputSize(width, height, scale)

  const params: CdpScreenshotParams = { format, captureBeyondViewport: false }
  if (format === 'jpeg') params.quality = jpegQuality
  if (clip !== undefined) {
    params.clip = { x: clip.x, y: clip.y, width: clip.width, height: clip.height, scale }
  } else if (scale > 1) {
    // CDP accepts scale only with a clip, so a whole-viewport zoom becomes a full-viewport clip.
    params.clip = { x: 0, y: 0, width: viewport.width, height: viewport.height, scale }
  }

  return {
    params,
    mediaType: format === 'jpeg' ? 'image/jpeg' : 'image/png',
    width: width * scale,
    height: height * scale,
    scale,
  }
}
