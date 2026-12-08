// Host-only: evaluate the full semver range as the boot gate does, keeping semver out of the browser.

import semver from 'semver'

// Only host-too-low was compared; unverifiable must not be described as an outdated host.
export type DshCompatibility =
  | { verdict: 'satisfied' }
  | { verdict: 'host-too-low' }
  | { verdict: 'unverifiable' }

export function evaluateDshCompatibility(host: string, range: string): DshCompatibility {
  // semver treats an empty range as '*', but an absent declaration is unverifiable.
  if (range.trim() === '') return { verdict: 'unverifiable' }
  if (semver.validRange(range) === null) return { verdict: 'unverifiable' }
  // semver.satisfies returns false for an invalid host, so reject it before comparing.
  if (semver.valid(host) === null) return { verdict: 'unverifiable' }
  return semver.satisfies(host, range, { includePrerelease: true })
    ? { verdict: 'satisfied' }
    : { verdict: 'host-too-low' }
}
