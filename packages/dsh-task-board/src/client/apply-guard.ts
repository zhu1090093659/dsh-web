/** Prevents duplicate client mounts across module instances; the first fiber owns the apply slot until it unloads. */

declare global {
  // eslint-disable-next-line no-var
  var __dshTaskboardApplied: boolean | undefined
}

export function claimTaskboardApply(): boolean {
  if (globalThis.__dshTaskboardApplied === true) return false
  globalThis.__dshTaskboardApplied = true
  return true
}

export function releaseTaskboardApply(): void {
  globalThis.__dshTaskboardApplied = undefined
}
