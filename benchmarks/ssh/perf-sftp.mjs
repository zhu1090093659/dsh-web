// SFTP throughput and parallel directory upload benchmark.
// Usage: node benchmarks/ssh/perf-sftp.mjs [--json]
// RTT model: discrete-event virtual clock over a real Promise/pool state machine (no physical sleeps).

import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { registerHooks, stripTypeScriptTypes } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, posix, resolve as resolvePath } from 'node:path'
import { performance } from 'node:perf_hooks'

process.removeAllListeners('warning')

// Stub store.ts so strip-only TS loading skips secret-vault parameter properties; pre-seeded pool never calls it.
const storeStubUrl = 'data:text/javascript,' + encodeURIComponent([
  'export class HostStore {}',
  'export const expandHome = (value) => value',
  'export const normalizeAgentPath = (value) => value',
].join('\n'))

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '../store.ts' && context.parentURL?.endsWith('/src/engine/connection-pool.ts')) {
      return { url: storeStubUrl, shortCircuit: true }
    }
    return nextResolve(specifier, context)
  },
  load(url, context, nextLoad) {
    if (url.startsWith('file:') && url.endsWith('.ts')) {
      const source = stripTypeScriptTypes(readFileSync(new URL(url), 'utf8'), { mode: 'strip' })
      return { format: 'module', source, shortCircuit: true }
    }
    return nextLoad(url, context)
  },
})

const sftpUrl = new URL('../../packages/dsh-ssh/src/engine/sftp.ts', import.meta.url).href
const poolUrl = new URL('../../packages/dsh-ssh/src/engine/connection-pool.ts', import.meta.url).href
const { download, fastTransfer, upload, walkLocalDir } = await import(sftpUrl)
const { DEFAULTS } = await import(poolUrl)

const CHUNK_SIZE = 32 * 1024
const MIB = 1024 * 1024
const PUT16_REMOTE = '/remote/put16/out.bin'
const GET16_REMOTE = '/remote/blob16.bin'
const SMALL_REMOTE = '/remote/small/out'

class VirtualClock {
  constructor() {
    this.now = 0
    this.seq = 0
    this.heap = []
  }

  #less(a, b) {
    return a.at !== b.at ? a.at < b.at : a.seq < b.seq
  }

  schedule(delayMs, fn) {
    const item = { at: this.now + Math.max(0, delayMs), seq: this.seq, fn }
    this.seq += 1
    this.heap.push(item)
    let index = this.heap.length - 1
    while (index > 0) {
      const parent = (index - 1) >> 1
      if (!this.#less(item, this.heap[parent])) break
      this.heap[index] = this.heap[parent]
      index = parent
    }
    this.heap[index] = item
  }

  #pop() {
    const heap = this.heap
    const top = heap[0]
    const last = heap.pop()
    if (heap.length > 0) {
      let index = 0
      const size = heap.length
      while (true) {
        let child = 2 * index + 1
        if (child >= size) break
        if (child + 1 < size && this.#less(heap[child + 1], heap[child])) child += 1
        if (!this.#less(heap[child], last)) break
        heap[index] = heap[child]
        index = child
      }
      heap[index] = last
    }
    return top
  }

  async run(task) {
    let outcome
    let settled = false
    const done = Promise.resolve().then(task).then(
      value => { outcome = { ok: true, value }; settled = true },
      error => { outcome = { ok: false, error }; settled = true },
    )
    for (;;) {
      await new Promise(resolve => setImmediate(resolve))
      if (settled) break
      if (this.heap.length === 0) {
        await done
        break
      }
      const nextAt = this.heap[0].at
      this.now = nextAt
      while (this.heap.length > 0 && this.heap[0].at === nextAt) {
        this.#pop().fn()
      }
    }
    await done
    if (!outcome.ok) throw outcome.error
    return { value: outcome.value, elapsedMs: this.now }
  }
}

function errnoError(code, path) {
  const error = new Error(code + ': ' + path)
  error.code = code
  return error
}

function statsOf(size, isDir) {
  return { size, isDirectory: () => isDir, isFile: () => !isDir }
}

function createBenchSftp(clock, rttMs, initialFiles = {}, initialDirs = []) {
  const files = new Map(Object.entries(initialFiles).map(([key, value]) => [key, Buffer.from(value)]))
  const dirs = new Set(['/', ...initialDirs])
  const state = {
    files,
    dirs,
    statCalls: 0,
    mkdirCalls: 0,
    fstatRtts: 0,
    activeFiles: 0,
    maxActiveFiles: 0,
    maxChunkWindow: 0,
  }

  const transferWindow = (totalBytes, concurrency, chunkSize, onDone) => {
    if (totalBytes <= 0) {
      onDone()
      return
    }
    let window = Math.max(1, Math.floor(concurrency))
    while (chunkSize * window > totalBytes && window > 1) window -= 1
    state.maxChunkWindow = Math.max(state.maxChunkWindow, window)
    const totalChunks = Math.ceil(totalBytes / chunkSize)
    let issued = 0
    let completed = 0
    const pump = () => {
      while (issued < totalChunks && issued - completed < window) {
        issued += 1
        clock.schedule(rttMs, () => {
          completed += 1
          if (completed === totalChunks) onDone()
          else pump()
        })
      }
    }
    pump()
  }

  const fake = {
    once() { return fake },
    end() {},
    stat(path, cb) {
      state.statCalls += 1
      clock.schedule(rttMs, () => {
        const data = files.get(path)
        if (data !== undefined) cb(undefined, statsOf(data.length, false))
        else if (dirs.has(path)) cb(undefined, statsOf(0, true))
        else cb(errnoError('ENOENT', path))
      })
    },
    mkdir(path, cb) {
      state.mkdirCalls += 1
      clock.schedule(rttMs, () => {
        const parent = posix.dirname(path)
        if (!dirs.has(parent)) cb(errnoError('ENOENT', parent))
        else if (dirs.has(path)) cb(errnoError('EEXIST', path))
        else {
          dirs.add(path)
          cb()
        }
      })
    },
    fastPut(src, dst, opts, cb) {
      const concurrency = typeof opts?.concurrency === 'number' && opts.concurrency > 0 ? opts.concurrency : 64
      const chunkSize = typeof opts?.chunkSize === 'number' && opts.chunkSize > 0 ? opts.chunkSize : CHUNK_SIZE
      state.activeFiles += 1
      state.maxActiveFiles = Math.max(state.maxActiveFiles, state.activeFiles)
      // ssh2 fastXfer put: dst.open is one remote RTT; src.open/fstat are local fs.
      clock.schedule(rttMs, () => {
        const data = readFileSync(src)
        transferWindow(data.length, concurrency, chunkSize, () => {
          clock.schedule(rttMs, () => {
            files.set(dst, data)
            state.activeFiles -= 1
            opts?.step?.(data.length, data.length, data.length)
            cb()
          })
        })
      })
    },
    fastGet(src, dst, opts, cb) {
      const concurrency = typeof opts?.concurrency === 'number' && opts.concurrency > 0 ? opts.concurrency : 64
      const chunkSize = typeof opts?.chunkSize === 'number' && opts.chunkSize > 0 ? opts.chunkSize : CHUNK_SIZE
      const remoteData = files.get(src)
      // ssh2 fastXfer get: src.open (1 RTT) -> fstat (1 RTT unless fileSize > 0) -> reads -> src.close (1 RTT).
      clock.schedule(rttMs, () => {
        if (remoteData === undefined) {
          cb(errnoError('ENOENT', src))
          return
        }
        const afterSize = (size) => {
          transferWindow(size, concurrency, chunkSize, () => {
            clock.schedule(rttMs, () => {
              writeFileSync(dst, remoteData)
              opts?.step?.(size, size, size)
              cb()
            })
          })
        }
        if (typeof opts?.fileSize === 'number' && opts.fileSize > 0) {
          assert.equal(opts.fileSize, remoteData.length)
          afterSize(opts.fileSize)
        } else {
          state.fstatRtts += 1
          clock.schedule(rttMs, () => afterSize(remoteData.length))
        }
      })
    },
  }
  return { sftp: fake, state }
}

function makeEngine(sftp, sftpConcurrency) {
  const client = { sftp: (cb) => cb(undefined, sftp) }
  const record = { client, hops: [], idleAt: 0, pinned: false, broken: false, inFlight: 0 }
  return {
    store: {},
    opts: { ...DEFAULTS, sftpConcurrency },
    pool: new Map([['bench', record]]),
    acquireQueue: new Map(),
  }
}

// Legacy baseline: previous Set-cached, serial upload and fstat-backed fastGet algorithm.
function legacyStatRemote(sftp, path) {
  return new Promise(resolve => { sftp.stat(path, error => resolve(error === undefined)) })
}

function legacyMkdirRemote(sftp, path) {
  return new Promise((resolve, reject) => {
    sftp.mkdir(path, error => error !== undefined ? reject(error) : resolve())
  })
}

function legacyRecordPrefixes(segments, upToIndex, ensured) {
  if (ensured === undefined) return
  for (let index = 0; index <= upToIndex; index += 1) ensured.add('/' + segments.slice(0, index + 1).join('/'))
}

async function legacyEnsureRemoteDir(sftp, remote, ensured) {
  const cleaned = remote.replace(/\/+$/, '')
  const normalized = cleaned === '' ? '/' : cleaned
  if (normalized === '/' || ensured?.has(normalized) === true) return
  const segments = normalized.slice(1).split('/').filter(segment => segment !== '')
  if (segments.length === 0) return
  if (segments.length > 1 && await legacyStatRemote(sftp, normalized)) {
    legacyRecordPrefixes(segments, segments.length - 1, ensured)
    return
  }
  for (let index = 0; index < segments.length; index += 1) {
    const current = '/' + segments.slice(0, index + 1).join('/')
    if (ensured?.has(current) === true) continue
    const isLastAfterMissedFastPath = segments.length > 1 && index === segments.length - 1
    if (!isLastAfterMissedFastPath && await legacyStatRemote(sftp, current)) {
      ensured?.add(current)
      continue
    }
    try {
      await legacyMkdirRemote(sftp, current)
    } catch (error) {
      if (!(await legacyStatRemote(sftp, current))) throw error
    }
    ensured?.add(current)
  }
}

async function legacyUploadSerial(sftp, localPath, remotePath, concurrency) {
  const local = resolvePath(localPath)
  const ensured = new Set()
  const isDir = statSync(local).isDirectory()
  const files = isDir ? walkLocalDir(local) : ['']
  await legacyEnsureRemoteDir(sftp, isDir ? remotePath : posix.dirname(remotePath), ensured)
  let bytes = 0
  const baseRemote = remotePath.replace(/\/$/, '')
  for (const rel of files) {
    const src = rel === '' ? local : join(local, rel)
    const dst = rel === '' ? remotePath : baseRemote + '/' + rel.split(/[\\/]/).join('/')
    if (rel !== '') await legacyEnsureRemoteDir(sftp, posix.dirname(dst), ensured)
    await fastTransfer(sftp, 'put', src, dst, concurrency)
    bytes += statSync(src).size
  }
  return { bytes, files: files.length }
}

async function legacyDownloadSingle(sftp, remotePath, localPath, concurrency) {
  const stats = await new Promise((resolve, reject) => {
    sftp.stat(remotePath, (error, value) => error !== undefined ? reject(error) : resolve(value))
  })
  if (stats.isDirectory()) throw new Error('directory download is not supported')
  const local = resolvePath(localPath)
  if (!existsSync(dirname(local))) mkdirSync(dirname(local), { recursive: true })
  await fastTransfer(sftp, 'get', remotePath, local, concurrency)
  return { bytes: statSync(local).size }
}

async function runSide(isLegacy, kind, rttMs, fixture, tag) {
  const clock = new VirtualClock()
  const initialFiles = kind === 'get16' ? { [GET16_REMOTE]: fixture.big16 } : {}
  const fake = createBenchSftp(clock, rttMs, initialFiles, fixture.initialDirs)
  const { value, elapsedMs } = await clock.run(async () => {
    if (isLegacy) {
      if (kind === 'put16') return legacyUploadSerial(fake.sftp, fixture.putSrc, PUT16_REMOTE, 8)
      if (kind === 'get16') return legacyDownloadSingle(fake.sftp, GET16_REMOTE, join(fixture.root, tag + '-legacy-get.bin'), 8)
      return legacyUploadSerial(fake.sftp, fixture.smallTree, SMALL_REMOTE, 8)
    }
    const engine = makeEngine(fake.sftp, DEFAULTS.sftpConcurrency)
    if (kind === 'put16') return upload(engine, 'bench', fixture.putSrc, PUT16_REMOTE, false)
    if (kind === 'get16') return download(engine, 'bench', GET16_REMOTE, join(fixture.root, tag + '-new-get.bin'))
    return upload(engine, 'bench', fixture.smallTree, SMALL_REMOTE, true)
  })
  return { result: value, elapsedMs, state: fake.state, tag }
}

function createFixture(root) {
  const big16 = Buffer.allocUnsafe(16 * MIB)
  for (let offset = 0; offset < big16.length; offset += 4096) {
    big16.fill((offset >> 12) & 0xff, offset, Math.min(big16.length, offset + 4096))
  }
  const putSrc = join(root, 'put16-src.bin')
  writeFileSync(putSrc, big16)
  const smallTree = join(root, 'small-tree')
  const layout = ['', 'docs', 'docs/sub', 'src', 'src/lib', 'assets']
  for (let index = 0; index < 32; index += 1) {
    const dir = layout[index % layout.length]
    const name = 'file-' + String(index).padStart(2, '0') + '.dat'
    const full = join(smallTree, dir === '' ? name : dir + '/' + name)
    mkdirSync(dirname(full), { recursive: true })
    writeFileSync(full, Buffer.alloc(1024 + (index % 5) * 256, index + 1))
  }
  const smallExpectedFiles = new Map(walkLocalDir(smallTree).map(rel => [SMALL_REMOTE + '/' + rel, readFileSync(join(smallTree, rel))]))
  return { root, big16, putSrc, smallTree, smallExpectedFiles, initialDirs: ['/'] }
}

function sortedEntries(map) {
  return [...map.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
}

function expectedDirsForDirs(extraDirs) {
  const dirs = new Set(['/'])
  for (const start of extraDirs) {
    let current = start
    while (!dirs.has(current)) {
      dirs.add(current)
      current = posix.dirname(current)
    }
  }
  return [...dirs].sort()
}

async function verifyEquivalence(kind, rttMs, fixture) {
  const legacy = await runSide(true, kind, rttMs, fixture, 'eq-l-' + kind + '-' + rttMs)
  const current = await runSide(false, kind, rttMs, fixture, 'eq-n-' + kind + '-' + rttMs)
  assert.deepStrictEqual(current.result, legacy.result)
  if (kind === 'get16') {
    const legacyBytes = readFileSync(join(fixture.root, legacy.tag + '-legacy-get.bin'))
    const currentBytes = readFileSync(join(fixture.root, current.tag + '-new-get.bin'))
    assert(legacyBytes.equals(fixture.big16) && currentBytes.equals(fixture.big16))
    assert.equal(legacy.state.fstatRtts, 1)
    assert.equal(current.state.fstatRtts, 0)
    return
  }
  const expectedFiles = kind === 'put16' ? new Map([[PUT16_REMOTE, fixture.big16]]) : fixture.smallExpectedFiles
  assert.deepStrictEqual(sortedEntries(legacy.state.files), sortedEntries(expectedFiles))
  assert.deepStrictEqual(sortedEntries(current.state.files), sortedEntries(expectedFiles))
  const expectedDirs = expectedDirsForDirs([...expectedFiles.keys()].map(path => posix.dirname(path)))
  assert.deepStrictEqual([...legacy.state.dirs].sort(), expectedDirs)
  assert.deepStrictEqual([...current.state.dirs].sort(), expectedDirs)
  if (kind === 'small32') {
    assert.equal(legacy.state.maxActiveFiles, 1)
    assert(current.state.maxActiveFiles > 1 && current.state.maxActiveFiles <= 4)
  }
}

async function measureSide(isLegacy, kind, rttMs, fixture, iterations = 5) {
  await runSide(isLegacy, kind, rttMs, fixture, 'warm-' + kind + '-' + (isLegacy ? 'l' : 'n'))
  const times = []
  let lastState
  for (let index = 0; index < iterations; index += 1) {
    const tag = 'timed-' + kind + '-' + index + '-' + (isLegacy ? 'l' : 'n')
    const run = await runSide(isLegacy, kind, rttMs, fixture, tag)
    times.push(run.elapsedMs)
    lastState = run.state
  }
  times.sort((a, b) => a - b)
  return { ms: times[Math.floor(times.length / 2)], state: lastState }
}

const LABELS = {
  put16: '16 MiB put (c=8 -> c=64)',
  get16: '16 MiB get (c=8 -> c=64 + fileSize)',
  small32: '32 small files dir upload (serial -> 4-way)',
}

async function main() {
  assert.equal(DEFAULTS.sftpConcurrency, 64)
  const root = mkdtempSync(join(tmpdir(), 'dsh-perf-sftp-'))
  const wallStart = performance.now()
  try {
    const fixture = createFixture(root)
    const rows = []
    let equivalenceWallMs = 0
    for (const rttMs of [5, 20]) {
      for (const kind of ['put16', 'get16', 'small32']) {
        const eqStart = performance.now()
        await verifyEquivalence(kind, rttMs, fixture)
        equivalenceWallMs += performance.now() - eqStart
        const before = await measureSide(true, kind, rttMs, fixture)
        const after = await measureSide(false, kind, rttMs, fixture)
        rows.push({
          scenario: LABELS[kind],
          kind,
          rttMs,
          beforeMs: before.ms,
          afterMs: after.ms,
          speedup: Number((before.ms / after.ms).toFixed(2)),
          fstatRttsBefore: before.state.fstatRtts,
          fstatRttsAfter: after.state.fstatRtts,
          maxActiveFilesBefore: before.state.maxActiveFiles,
          maxActiveFilesAfter: after.state.maxActiveFiles,
        })
      }
    }
    const wallMs = performance.now() - wallStart
    const summary = {
      model: 'discrete-event virtual RTT; real sftp.ts upload/download and pool; chunkSize=32768',
      chunkSize: CHUNK_SIZE,
      defaultSftpConcurrency: DEFAULTS.sftpConcurrency,
      concurrencyBefore: 8,
      concurrencyAfter: DEFAULTS.sftpConcurrency,
      directoryFileParallelism: 4,
      equivalenceVerified: true,
      equivalenceWallMs: Number(equivalenceWallMs.toFixed(2)),
      wallMs: Number(wallMs.toFixed(2)),
      results: rows,
    }
    if (process.argv.includes('--json')) {
      console.log(JSON.stringify(summary, null, 2))
    } else {
      console.log('SFTP benchmark (' + summary.model + ')')
      console.log('Equivalence pre-check passed (results, dirs and bytes identical); wall=' + summary.equivalenceWallMs + ' ms')
      const colWidth = Math.max(40, ...rows.map(row => row.scenario.length))
      const header = ['Scenario'.padEnd(colWidth), 'RTT ms'.padStart(7), 'Before ms'.padStart(10), 'After ms'.padStart(10), 'Speedup'.padStart(8)]
      console.log(header.join(' | '))
      console.log(header.map(col => '-'.repeat(col.length)).join('-+-'))
      for (const row of rows) {
        console.log([
          row.scenario.padEnd(colWidth),
          String(row.rttMs).padStart(7),
          row.beforeMs.toFixed(2).padStart(10),
          row.afterMs.toFixed(2).padStart(10),
          (row.speedup + 'x').padStart(8),
        ].join(' | '))
      }
      const getRow = rows.find(row => row.kind === 'get16')
      const smallRow = rows.find(row => row.kind === 'small32')
      console.log('16 MiB get simulated fstat RTTs: before=' + getRow.fstatRttsBefore + ', after=' + getRow.fstatRttsAfter)
      console.log('32-file max concurrent fastPut: before=' + smallRow.maxActiveFilesBefore + ', after=' + smallRow.maxActiveFilesAfter + ' (cap 4)')
      console.log('Total wall time: ' + summary.wallMs + ' ms')
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
