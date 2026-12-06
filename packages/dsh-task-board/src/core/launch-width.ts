
export const DEFAULT_RUN_LAUNCH_WIDTH = 3

export const RUN_LAUNCH_WIDTH_MIN = 1

export const RUN_LAUNCH_WIDTH_MAX = 16

export function normalizeRunLaunchWidth(width: number | undefined): number {
  if (width === undefined || !Number.isFinite(width)) return DEFAULT_RUN_LAUNCH_WIDTH
  return Math.min(Math.max(Math.trunc(width), RUN_LAUNCH_WIDTH_MIN), RUN_LAUNCH_WIDTH_MAX)
}
