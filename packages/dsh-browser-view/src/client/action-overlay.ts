/**
 * Project host viewport geometry into normalized frame coordinates so the
 * overlay follows the rendered image at any panel width. Browser feedback is
 * best-effort presentation: geometry outside the frame is clipped, never drawn
 * over the surrounding chrome.
 */

import type { BrowserActionFeedback } from '../core/protocol.ts'

/** Keep in step with the CSS entrance and fade durations. */
export const ACTION_FEEDBACK_TTL_MS = 2_200

export interface NormalizedPoint {
  x: number
  y: number
}

export interface NormalizedBox extends NormalizedPoint {
  width: number
  height: number
}

export interface ActionOverlayProjection {
  pointer?: NormalizedPoint
  target?: NormalizedBox
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

export function projectActionFeedback(
  feedback: BrowserActionFeedback,
  frameWidth: number,
  frameHeight: number,
): ActionOverlayProjection | null {
  if (!Number.isFinite(frameWidth) || !Number.isFinite(frameHeight) || frameWidth <= 0 || frameHeight <= 0) return null
  const projection: ActionOverlayProjection = {}
  if (feedback.pointer !== undefined && Number.isFinite(feedback.pointer.x) && Number.isFinite(feedback.pointer.y)) {
    projection.pointer = {
      x: clamp(feedback.pointer.x / frameWidth, 0, 1),
      y: clamp(feedback.pointer.y / frameHeight, 0, 1),
    }
  }
  const box = feedback.target
  if (box !== undefined && [box.x, box.y, box.width, box.height].every(Number.isFinite)) {
    const left = clamp(box.x, 0, frameWidth)
    const top = clamp(box.y, 0, frameHeight)
    const right = clamp(box.x + box.width, 0, frameWidth)
    const bottom = clamp(box.y + box.height, 0, frameHeight)
    if (right > left && bottom > top) {
      projection.target = {
        x: left / frameWidth,
        y: top / frameHeight,
        width: (right - left) / frameWidth,
        height: (bottom - top) / frameHeight,
      }
    }
  }
  return projection
}

function normalized(value: number): number {
  return Math.round(clamp(value, 0, 1) * 1_000_000) / 1_000_000
}

/** Continue from the previous pointer, or enter from a nearby offset on the first action. */
export function pointerTravelStart(previous: NormalizedPoint | undefined, target: NormalizedPoint): NormalizedPoint {
  if (previous !== undefined && Number.isFinite(previous.x) && Number.isFinite(previous.y)) {
    return { x: normalized(previous.x), y: normalized(previous.y) }
  }
  const offsetX = target.x + 0.055 <= 1 ? 0.055 : -0.055
  const offsetY = target.y + 0.075 <= 1 ? 0.075 : -0.075
  return { x: normalized(target.x + offsetX), y: normalized(target.y + offsetY) }
}
