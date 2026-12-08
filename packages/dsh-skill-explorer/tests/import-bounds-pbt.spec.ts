import { deflateRawSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import { IMPORT_LIMITS, ImportRequestError, readZipEntries } from '../src/import.ts'
import { arb, forAll } from '../../../shared/testing/pbt.ts'

function buildSingleEntryZip(name: string, raw: Buffer, declaredUncompressedSize = raw.length): Buffer {
  const nameBuf = Buffer.from(name, 'utf8')
  const compressed = deflateRawSync(raw)
  const local = Buffer.alloc(30 + nameBuf.length)
  local.writeUInt32LE(0x04034b50, 0)
  local.writeUInt16LE(20, 4)
  local.writeUInt16LE(0, 6)
  local.writeUInt16LE(8, 8)
  local.writeUInt32LE(0, 14)
  local.writeUInt32LE(compressed.length, 18)
  local.writeUInt32LE(declaredUncompressedSize, 22)
  local.writeUInt16LE(nameBuf.length, 26)
  local.writeUInt16LE(0, 28)
  nameBuf.copy(local, 30)

  const cdOffset = local.length + compressed.length
  const cd = Buffer.alloc(46 + nameBuf.length)
  cd.writeUInt32LE(0x02014b50, 0)
  cd.writeUInt16LE(20, 4)
  cd.writeUInt16LE(20, 6)
  cd.writeUInt16LE(0, 8)
  cd.writeUInt16LE(8, 10)
  cd.writeUInt32LE(0, 16)
  cd.writeUInt32LE(compressed.length, 20)
  cd.writeUInt32LE(declaredUncompressedSize, 24)
  cd.writeUInt16LE(nameBuf.length, 28)
  cd.writeUInt16LE(0, 30)
  cd.writeUInt16LE(0, 32)
  cd.writeUInt32LE(0, 42)
  nameBuf.copy(cd, 46)

  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(1, 8)
  eocd.writeUInt16LE(1, 10)
  eocd.writeUInt32LE(cd.length, 12)
  eocd.writeUInt32LE(cdOffset, 16)
  return Buffer.concat([local, compressed, cd, eocd])
}

describe('skill-explorer zip import bounds properties (P0 zip-bomb guard)', () => {
  it('operator sees deflate zip bombs rejected even when header lies about uncompressed size', () => {
    // Given an oversized zero-filled payload compressed to a few kilobytes with spoofed small headers
    const huge = Buffer.alloc(IMPORT_LIMITS.totalBytes + 64 * 1024, 0)
    const gen = arb.record({
      spoofSize: arb.oneOf(
        arb.integer(1, 1024),
        arb.constantFrom(IMPORT_LIMITS.totalBytes, huge.length),
      ),
      idx: arb.integer(0, 99),
    })

    // When calling readZipEntries on each crafted zip
    const report = forAll(gen, ({ spoofSize, idx }) => {
      const zip = buildSingleEntryZip(`skill-${idx}/SKILL.md`, huge, spoofSize)
      let threw = false
      try {
        readZipEntries(zip)
      } catch (err) {
        threw = err instanceof ImportRequestError
      }
      expect(threw).toBe(true)
    }, { seed: 7001, runs: 20 })

    // Then bounded inflate refuses every bomb without expanding unchecked into RAM
    expect(report.passed).toBe(20)
  })

  it('operator importing a zip containing a 0-byte deflated file succeeds while rejecting a spoofed 0-byte header with non-empty data', () => {
    // Given a legitimate empty deflated entry and a malicious non-empty entry declaring uncompressedSize 0
    const emptyZip = buildSingleEntryZip('demo-skill/.gitkeep', Buffer.alloc(0), 0)
    const spoofedZip = buildSingleEntryZip('demo-skill/evil.txt', Buffer.from('x', 'utf8'), 0)

    // When calling readZipEntries on both archives
    const entries = readZipEntries(emptyZip)
    let spoofThrew = false
    try {
      readZipEntries(spoofedZip)
    } catch (err) {
      spoofThrew = err instanceof ImportRequestError
    }

    // Then the empty deflated entry unpacks cleanly and the spoofed 0-byte entry is rejected
    expect(entries).toEqual([{ path: 'demo-skill/.gitkeep', data: Buffer.alloc(0) }])
    expect(spoofThrew).toBe(true)
  })
})
