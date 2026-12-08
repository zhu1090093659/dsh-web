/**
 * A Low mandatory label on the cache image makes Windows start a Low-integrity process from a Medium runner, so byte hashes alone cannot authorize execution.
 * Node cannot read SACLs; icacls /save exposes the label as UTF-16LE SDDL.
 */

import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmdirSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

/** Labels below this RID can downgrade a Medium runner's child. */
export const MEDIUM_INTEGRITY_RID = 8192

export const READ_LABEL_TIMEOUT_MS = 5000

export type IntegrityLabel = 'medium-or-higher' | 'low-or-untrusted' | 'unknown'

export type LabelReader = (target: string) => IntegrityLabel

const MANDATORY_LABEL_ACE = /\(ML;[^)]*;([^;)]+)\)/gi

/** A missing SACL is Medium by default; the reader represents an unreadable descriptor as unknown. */
export function parseIntegritySddl(sddl: string): IntegrityLabel {
  // Match only SDDL SACL blocks (S:<flags>(...)) so Windows drive prefixes like S:\dir\bash.exe cannot shadow the SACL line.
  for (const saclMatch of sddl.matchAll(/S:[A-Z]*\([^\r\n]*/g)) {
    for (const match of saclMatch[0].matchAll(MANDATORY_LABEL_ACE)) {
      const sid = (match[1] ?? '').trim().toUpperCase()
      if (sid === 'LW') return 'low-or-untrusted'
      const numeric = /^S-1-16-(\d+)$/.exec(sid)
      if (numeric !== null && Number(numeric[1]) < MEDIUM_INTEGRITY_RID) return 'low-or-untrusted'
    }
  }
  return 'medium-or-higher'
}

/** Resolve icacls by absolute path; PATH must not select the security tool. */
function icaclsPath(env: NodeJS.ProcessEnv): string {
  return join(env.SystemRoot ?? env.windir ?? 'C:\\Windows', 'System32', 'icacls.exe')
}

/** POSIX cannot carry Windows integrity labels; any icacls read failure stays unknown rather than verified. */
export function readMandatoryLabel(target: string, env: NodeJS.ProcessEnv = process.env): IntegrityLabel {
  if (process.platform !== 'win32') return 'medium-or-higher'
  const exe = icaclsPath(env)
  if (!existsSync(exe)) return 'unknown'
  let scratch: string | undefined
  let aclFile: string | undefined
  try {
    scratch = mkdtempSync(join(tmpdir(), 'dsh-win-bash-acl-'))
    aclFile = join(scratch, 'acl-' + randomUUID().slice(0, 8) + '.txt')
    const run = spawnSync(exe, [target, '/save', aclFile], {
      windowsHide: true,
      timeout: READ_LABEL_TIMEOUT_MS,
      stdio: 'ignore',
    })
    if (run.error !== undefined || run.status !== 0 || !existsSync(aclFile)) return 'unknown'
    return parseIntegritySddl(readFileSync(aclFile).toString('utf16le'))
  } catch {
    return 'unknown'
  } finally {
    // Remove only the two paths created here; never recurse.
    if (aclFile !== undefined) {
      try { unlinkSync(aclFile) } catch {  }
    }
    if (scratch !== undefined) {
      try { rmdirSync(scratch) } catch {  }
    }
  }
}

/** A new path inherits the label of its nearest existing ancestor. */
export function nearestExistingAncestor(path: string): string {
  let current = resolve(path)
  for (;;) {
    if (existsSync(current)) return current
    const parent = dirname(current)
    if (parent === current) return current
    current = parent
  }
}

export const MAX_ANCESTOR_DEPTH = 32

/** Inspect the full chain because an inheritable Low ACE on any ancestor can reach existing children later. */
export function existingAncestors(path: string): string[] {
  const found: string[] = []
  let current = resolve(path)
  for (let depth = 0; depth < MAX_ANCESTOR_DEPTH; depth += 1) {
    if (existsSync(current)) found.push(current)
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }
  return found
}
