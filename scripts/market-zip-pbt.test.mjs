import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createRequire } from 'node:module'
import { crc32 } from 'node:zlib'

const require = createRequire(import.meta.url)
const { zipStore, zipStoreSize, zipSkinArchive } = require('./lib/market-zip.cjs')

function mulberry32(seed) {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let z = state
    z = Math.imul(z ^ (z >>> 15), z | 1)
    z ^= z + Math.imul(z ^ (z >>> 7), z | 61)
    return ((z ^ (z >>> 14)) >>> 0) / 0x100000000
  }
}

function parseZipStore(buf) {
  assert.ok(buf.length >= 22, 'zip too small for EOCD')
  const eocdOff = buf.length - 22
  assert.equal(buf.readUInt32LE(eocdOff), 0x06054b50, 'bad EOCD signature')
  const count = buf.readUInt16LE(eocdOff + 10)
  const cdOffset = buf.readUInt32LE(eocdOff + 16)
  const out = []
  let pos = cdOffset
  for (let i = 0; i < count; i += 1) {
    assert.equal(buf.readUInt32LE(pos), 0x02014b50, 'bad CD signature')
    const crc = buf.readUInt32LE(pos + 16)
    const size = buf.readUInt32LE(pos + 24)
    const nameLen = buf.readUInt16LE(pos + 28)
    const localOff = buf.readUInt32LE(pos + 42)
    const name = buf.toString('utf8', pos + 46, pos + 46 + nameLen)
    pos += 46 + nameLen

    assert.equal(buf.readUInt32LE(localOff), 0x04034b50, 'bad LFH signature')
    assert.equal(buf.readUInt32LE(localOff + 14), crc, 'LFH/CD crc mismatch')
    assert.equal(buf.readUInt32LE(localOff + 22), size, 'LFH/CD size mismatch')
    const lfhNameLen = buf.readUInt16LE(localOff + 26)
    const dataStart = localOff + 30 + lfhNameLen
    const data = buf.subarray(dataStart, dataStart + size)
    assert.equal(crc32(data) >>> 0, crc, 'payload crc32 mismatch')
    out.push({ name, data })
  }
  return out
}

test('zipStore roundtrip, determinism, exact zipStoreSize, and cap bound (fix 8844adf58)', () => {
  const rand = mulberry32(9501)
  const alphabet = 'abc012/_-.中文é'
  for (let run = 0; run < 150; run += 1) {
    const fileCount = Math.floor(rand() * 8)
    const entries = []
    for (let i = 0; i < fileCount; i += 1) {
      const nLen = 1 + Math.floor(rand() * 14)
      let name = `f${i}_`
      for (let k = 0; k < nLen; k += 1) name += alphabet[Math.floor(rand() * alphabet.length)]
      const dLen = Math.floor(rand() * 128)
      const data = Buffer.allocUnsafe(dLen)
      for (let k = 0; k < dLen; k += 1) data[k] = Math.floor(rand() * 256)
      entries.push({ name, data })
    }
    const zipA = zipStore(entries)
    const zipB = zipStore(entries)
    assert.equal(zipA.equals(zipB), true, 'zipStore must be byte-deterministic')
    assert.equal(zipA.length, zipStoreSize(entries), 'zipStoreSize must match exact emitted byte count')
    const decoded = parseZipStore(zipA)
    assert.equal(decoded.length, entries.length)
    for (let i = 0; i < entries.length; i += 1) {
      assert.equal(decoded[i].name, entries[i].name)
      assert.equal(decoded[i].data.equals(entries[i].data), true)
    }
    assert.equal(zipSkinArchive(entries, zipA.length - 1), null)
    assert.equal(zipSkinArchive(entries, zipA.length)?.length, zipA.length)
  }
})
