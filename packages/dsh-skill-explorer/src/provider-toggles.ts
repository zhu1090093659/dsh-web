/**
 * The panel's own "switched off" set for plugin-provided skills.
 *
 * A skill whose instruction file comes from a plugin provider — the registry
 * reports `SkillSummary.path`, but the file sits outside every skill root this
 * panel scans — has no writable path, so the SKILL.md frontmatter switch the
 * other rows use cannot address it (and offering that switch would only produce
 * a 404). This store is the plugin's own answer: one small JSON document under
 * `$DSH_HOME/dsh-skill-explorer/` listing the provider-backed skills the user
 * switched off in the panel, keyed by the stable pair (provider, skill name).
 *
 * It marks the skill off for model invocation without rewriting the provider's
 * files: applyProviderToggles in collect.ts reflects it in this panel's
 * invocable view, and the host skill gate (skill-gate.ts) enforces it on model
 * loads and turn catalogs. Manual user invocations (userInvocable) stay governed
 * by the official skill provider.
 *
 * Writes are atomic (unique temp file, fsync, rename), so an interrupted write
 * can never leave a half-written document behind.
 */

import { statSync, readFileSync } from 'node:fs'
import { mkdir, open, readFile, rename, unlink } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { isSkillName } from './collect.ts'

export interface ProviderSkillIdentity {
  name: string
  provider: string
}

export interface ProviderToggleDocument {
  version: 1
  disabled: ProviderSkillIdentity[]
}

const MAX_DISABLED = 512

const MAX_PROVIDER_LENGTH = 200

interface ProviderToggleCacheEntry {
  stamp: string
  doc: ProviderToggleDocument
}

const toggleCache = new Map<string, ProviderToggleCacheEntry>()

function fileStamp(file: string): string | undefined {
  try {
    const stat = statSync(file)
    return `${stat.mtimeMs}:${stat.size}:${stat.ino}`
  } catch {
    return undefined
  }
}

/** Per-process counter so two concurrent writes never share a temp file name. */
let tempSeq = 0

export function providerToggleFile(dshHome: string): string {
  return join(dshHome, 'dsh-skill-explorer', 'provider-toggles.json')
}

export function emptyProviderToggles(): ProviderToggleDocument {
  return { version: 1, disabled: [] }
}

/**
 * Synchronous read with stat-based caching for the tool guard, which runs on
 * the synchronous tool pipeline and cannot await readFile. Same-process writes
 * through setProviderSkillEnabled seed the cache directly so the next guard
 * evaluation never sees pre-write state even within one filesystem mtime tick.
 */
export function readProviderTogglesSync(dshHome: string): ProviderToggleDocument {
  const file = providerToggleFile(dshHome)
  const stamp = fileStamp(file) ?? 'missing'
  const cached = toggleCache.get(dshHome)
  if (cached !== undefined && cached.stamp === stamp) return cached.doc
  if (stamp === 'missing') {
    const doc = emptyProviderToggles()
    toggleCache.set(dshHome, { stamp, doc })
    return doc
  }
  try {
    const doc = deserializeProviderToggles(readFileSync(file, 'utf8'))
    toggleCache.set(dshHome, { stamp, doc })
    return doc
  } catch {
    return cached?.doc ?? emptyProviderToggles()
  }
}

/**
 * Normalize a submitted identity, or reject it.
 *
 * The name must satisfy the official skill grammar (the same one the scan and
 * the file write routes apply), and the provider must be a short id: both are
 * written into the store verbatim, so an unbounded or ungrammatical value would
 * be a record no row could ever match.
 * @param name - candidate skill name from the panel.
 * @param provider - candidate provider id (optional).
 * @returns the normalized identity, or undefined when it is not storable.
 */
export function providerSkillIdentity(name: string, provider?: string): ProviderSkillIdentity | undefined {
  if (!isSkillName(name)) return undefined
  const id = typeof provider === 'string' ? provider.trim() : ''
  if (id.length > MAX_PROVIDER_LENGTH) return undefined
  return { name, provider: id }
}

function keyOf(identity: ProviderSkillIdentity): string {
  return JSON.stringify([identity.provider, identity.name])
}

function compareIdentities(left: ProviderSkillIdentity, right: ProviderSkillIdentity): number {
  if (left.name !== right.name) return left.name < right.name ? -1 : 1
  if (left.provider !== right.provider) return left.provider < right.provider ? -1 : 1
  return 0
}

export function deserializeProviderToggles(raw: string): ProviderToggleDocument {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return emptyProviderToggles()
  }
  if (typeof parsed !== 'object' || parsed === null) return emptyProviderToggles()
  const doc = parsed as { version?: unknown; disabled?: unknown }
  if (doc.version !== 1 || !Array.isArray(doc.disabled)) return emptyProviderToggles()
  const seen = new Set<string>()
  const disabled: ProviderSkillIdentity[] = []
  for (const value of doc.disabled) {
    if (typeof value !== 'object' || value === null) continue
    const entry = value as { name?: unknown; provider?: unknown }
    if (typeof entry.name !== 'string' || typeof entry.provider !== 'string') continue
    const identity = providerSkillIdentity(entry.name, entry.provider)
    if (identity === undefined) continue
    const key = keyOf(identity)
    if (seen.has(key)) continue
    seen.add(key)
    disabled.push(identity)
    if (disabled.length >= MAX_DISABLED) break
  }
  return { version: 1, disabled: disabled.sort(compareIdentities) }
}

export function serializeProviderToggles(doc: ProviderToggleDocument): string {
  return JSON.stringify({ version: 1, disabled: doc.disabled }, null, 1)
}

/**
 * Read the store for a panel request.
 *
 * An unreadable file degrades to the empty document on purpose: the panel then
 * shows every provider skill as enabled, which is the state before the user
 * ever used the switch, instead of failing the whole list route.
 * @param dshHome - the DSH home root.
 * @returns the records the panel currently honors.
 */
export async function readProviderToggles(dshHome: string): Promise<ProviderToggleDocument> {
  try {
    const doc = deserializeProviderToggles(await readFile(providerToggleFile(dshHome), 'utf8'))
    const file = providerToggleFile(dshHome)
    toggleCache.set(dshHome, { stamp: fileStamp(file) ?? 'missing', doc })
    return doc
  } catch {
    const doc = emptyProviderToggles()
    toggleCache.set(dshHome, { stamp: fileStamp(providerToggleFile(dshHome)) ?? 'missing', doc })
    return doc
  }
}

/** Atomic JSON write: unique temp file, fsync, rename. */
async function writeJsonAtomic(path: string, value: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  tempSeq += 1
  const temp = `${path}.${process.pid}.${tempSeq}.tmp`
  try {
    const handle = await open(temp, 'w')
    try {
      await handle.writeFile(value, 'utf8')
      await handle.sync()
    } finally {
      await handle.close()
    }
    await rename(temp, path)
  } catch (error) {
    await unlink(temp).catch(() => {})
    throw error
  }
}

/**
 * Record (or clear) the model-invocation switch for one provider-backed skill.
 *
 * Both directions are idempotent: switching the same skill off twice keeps one
 * record instead of stacking duplicates, and switching on a skill that is not
 * stored leaves the file untouched. A no-op write is skipped so an unchanged
 * panel never rewrites the document.
 * @param dshHome - the DSH home root.
 * @param identity - the normalized provider-backed skill identity.
 * @param enabled - true to enable (drop the record), false to disable.
 * @returns the document as it stands after the call.
 */
export async function setProviderSkillEnabled(
  dshHome: string,
  identity: ProviderSkillIdentity,
  enabled: boolean,
): Promise<ProviderToggleDocument> {
  const doc = await readProviderToggles(dshHome)
  const stored = doc.disabled.some((entry) => keyOf(entry) === keyOf(identity))
  if (stored === !enabled) return doc
  const disabled = (enabled
    ? doc.disabled.filter((entry) => keyOf(entry) !== keyOf(identity))
    : [...doc.disabled, identity]
  ).sort(compareIdentities)
  const next: ProviderToggleDocument = { version: 1, disabled }
  await writeJsonAtomic(providerToggleFile(dshHome), serializeProviderToggles(next))
  toggleCache.set(dshHome, { stamp: fileStamp(providerToggleFile(dshHome)) ?? 'missing', doc: next })
  return next
}
