import { beforeEach, describe, expect, it } from 'vitest'
import { claimTaskboardApply, releaseTaskboardApply } from '../src/client/apply-guard.ts'

describe('claimTaskboardApply', () => {
  beforeEach(() => {
    globalThis.__dshTaskboardApplied = undefined
  })

  it('grants the first claim', () => {
    expect(claimTaskboardApply()).toBe(true)
  })

  it('rejects later claims in the same page lifetime', () => {
    expect(claimTaskboardApply()).toBe(true)
    expect(claimTaskboardApply()).toBe(false)
    expect(claimTaskboardApply()).toBe(false)
  })

  it('keeps rejecting across independent module instances', () => {
    expect(claimTaskboardApply()).toBe(true)
    expect(claimTaskboardApply()).toBe(false)
    expect(globalThis.__dshTaskboardApplied).toBe(true)
  })

  it('grants again after the claim is released (fiber unload / hot-reload)', () => {
    expect(claimTaskboardApply()).toBe(true)
    releaseTaskboardApply()
    expect(claimTaskboardApply()).toBe(true)
  })

  it('grants again after a full page reload (flag cleared)', () => {
    expect(claimTaskboardApply()).toBe(true)
    globalThis.__dshTaskboardApplied = undefined
    expect(claimTaskboardApply()).toBe(true)
  })
})
