import { generateKeyPairSync } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { arb, createPrng, forAll } from '../../../shared/testing/pbt.ts'
import { attachmentPathsOf } from '../src/core/attachment-paths.ts'
import { DeviceRoster } from '../src/core/devices.ts'
import { WIRE_TABLE, wireRowFor } from '../src/core/wire.ts'

function p256SpkiBase64Url(): string {
  const { publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  return (publicKey.export({ format: 'der', type: 'spki' }) as Buffer).toString('base64url')
}

describe('DeviceRoster revocation, wire index and attachment path properties', () => {
  it('operator revoking a device or deleting it from disk ensures touch and push never resurrect it', async () => {
    // Given a persistent DeviceRoster and pre-generated P-256 device keys
    const root = await mkdtemp(join(tmpdir(), 'dsh-roster-pbt-'))
    try {
      const keys = Array.from({ length: 6 }, () => p256SpkiBase64Url())
      const rng = createPrng(0x7057e4)
      let clock = 1_000
      const file = join(root, 'devices.json')
      const roster = new DeviceRoster({ file, now: () => (clock += 10) })
      await roster.load()

      const live = new Map<string, { deviceId: string; token: string }>()
      const revoked = new Map<string, string>()

      // When applying 60 randomized enroll, revoke, external-file-delete, touch and push operations
      for (let step = 0; step < 60; step += 1) {
        const op = rng.int(0, 5)
        if (op === 0 || live.size === 0) {
          const pub = rng.pick(keys)
          const res = await roster.enroll(pub)
          expect(res?.deviceId).toMatch(/^dev_/)
          if (res !== undefined) {
            live.set(res.deviceId, { deviceId: res.deviceId, token: res.deviceToken })
            revoked.delete(res.deviceId)
          }
        } else if (op === 1) {
          const ids = [...live.keys()]
          const id = rng.pick(ids)
          const entry = live.get(id)!
          const removed = await roster.revoke(id)
          expect(removed).toBe(true)
          live.delete(id)
          revoked.set(id, entry.token)
        } else if (op === 2) {
          // Simulate out-of-band operator file edit removing one device row
          const ids = [...live.keys()]
          const id = rng.pick(ids)
          const entry = live.get(id)!
          const parsed = JSON.parse(await readFile(file, 'utf8')) as { version: number; devices: Array<{ deviceId: string }> }
          parsed.devices = parsed.devices.filter(row => row.deviceId !== id)
          await writeFile(file, JSON.stringify(parsed, null, 2), 'utf8')
          live.delete(id)
          revoked.set(id, entry.token)
          await roster.touch(id)
        } else if (op === 3 && revoked.size > 0) {
          const id = rng.pick([...revoked.keys()])
          await roster.touch(id)
          const pushed = await roster.registerPush(id, {
            deviceToken: `tok-${step}`,
            environment: 'production',
            bundle: 'com.example.app',
            registeredAt: clock,
          })
          expect(pushed).toBe(false)
          const granted = await roster.setRelayGrant(id, `grant-${step}`)
          expect(granted).toBe(false)
        } else if (op === 4) {
          const id = rng.pick([...live.keys()])
          await roster.touch(id)
        } else {
          await roster.reload()
        }

        // Then every revoked device remains absent from memory, disk and authentication
        const disk = JSON.parse(await readFile(file, 'utf8')) as { devices: Array<{ deviceId: string }> }
        const diskIds = new Set(disk.devices.map(row => row.deviceId))
        for (const [id, token] of revoked) {
          expect(diskIds.has(id)).toBe(false)
          expect(roster.authenticate(token)).toBeUndefined()
        }
        for (const [id, entry] of live) {
          expect(diskIds.has(id)).toBe(true)
          expect(roster.authenticate(entry.token)?.deviceId).toBe(id)
        }
      }
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('operator resolving wire rows via the Map index gets identical results to linear WIRE_TABLE lookup', () => {
    // Given every declared wire entry and random namespace/method pairs
    const wordArb = arb.string('abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ', 0, 14)
    const pairArb = {
      generate(rng: Parameters<typeof wordArb.generate>[0], size: number) {
        if (rng.bool(0.5)) {
          const row = rng.pick(WIRE_TABLE)
          return { namespace: row.namespace, method: row.method }
        }
        return { namespace: wordArb.generate(rng, size), method: wordArb.generate(rng, size) }
      },
    }
    // When looking up via wireRowFor
    const report = forAll(pairArb, ({ namespace, method }) => {
      const expected = WIRE_TABLE.find(row => row.namespace === namespace && row.method === method)
      // Then wireRowFor matches linear scan strictly
      expect(wireRowFor(namespace, method)).toBe(expected)
    }, { seed: 0x7057e5, runs: 300 })
    expect(report.passed).toBe(300)
  })

  it('user messages carrying traversal segments or control characters in path tags are ignored', () => {
    // Given arbitrary absolute paths poisoned with ".." or control bytes (< 0x20)
    const segArb = arb.string('abcdefghijklmnopqrstuvwxyz0123456789._-', 1, 10)
    const badPathArb = {
      generate(rng: Parameters<typeof segArb.generate>[0], size: number) {
        const a = segArb.generate(rng, size)
        const b = segArb.generate(rng, size)
        if (rng.bool(0.5)) return `/${a}/../${b}.png`
        const ctrl = String.fromCharCode(rng.int(0, 0x1f))
        return `/${a}${ctrl}${b}.png`
      },
    }
    // When attachmentPathsOf parses the user/message record
    const report = forAll(badPathArb, (badPath) => {
      const records = [{
        type: 'event',
        event: {
          type: 'user/message',
          seq: 1,
          data: { content: [{ type: 'text', text: `<path>${badPath}</path>\n<type>image</type>` }] },
        },
      }]
      // Then no unsafe path enters the authorized map
      expect(attachmentPathsOf(records).size).toBe(0)
    }, { seed: 0x7057e6, runs: 250 })
    expect(report.passed).toBe(250)
  })
})
