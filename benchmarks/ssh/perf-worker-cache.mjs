// Cold-start content-hash worker script cache benchmark. Usage: node benchmarks/ssh/perf-worker-cache.mjs
// Compares legacy 3-step spawn (mktemp RTT + upload RTT+bytes + open channel RTT) with cached 1-step open.

import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { registerHooks, stripTypeScriptTypes } from 'node:module'

function lowerParameterProperties(source) {
  return source.replace(/constructor\(([^)]*)\)\s*\{([^}]*)\}/g, (all, raw, body) => {
    const assigns = []
    const params = raw.split(',').map(s => s.trim()).filter(Boolean).map((part) => {
      const match = part.match(/^(?:private|public|protected)\s+(?:readonly\s+)?(\w+)(.*)$/)
      if (match === null) return part
      assigns.push('this.' + match[1] + ' = ' + match[1] + ';')
      return match[1] + match[2]
    })
    return assigns.length === 0 ? all : 'constructor(' + params.join(', ') + ') { ' + assigns.join(' ') + ' ' + body + ' }'
  })
}

registerHooks({
  load(url, context, nextLoad) {
    if (url.startsWith('file:') && url.endsWith('.ts')) {
      const code = lowerParameterProperties(readFileSync(new URL(url), 'utf8'))
      return { format: 'module', source: stripTypeScriptTypes(code, { mode: 'strip' }), shortCircuit: true }
    }
    return nextLoad(url, context)
  },
})

const { RemoteProbeWorker } = await import('../../packages/dsh-ssh/src/remote-projects/worker.ts')
const { buildRemoteWorkerScript, decodeWorkerEnvelope, ENVELOPE_PREFIX, REMOTE_PATH_SETUP, shellQuote } = await import('../../packages/dsh-ssh/src/remote-projects/remote-scripts.ts')

const CYCLES = 12
const NODE_BOOT_MS = 30
const BANDWIDTH_BYTES_PER_MS = 1.5 * 1024 * 1024 / 1000
const READY_LINE = ENVELOPE_PREFIX + 'ready:raw:{"ready":true,"version":1}\n'

const sleepMs = ms => (ms <= 0 ? Promise.resolve() : new Promise(resolve => setTimeout(resolve, ms)))

function unquoteShell(raw) {
  const value = raw.trim()
  if (value.startsWith("'") && value.endsWith("'")) return value.slice(1, -1).split("'\\''").join("'")
  return value
}

class SimRemoteTransport {
  constructor(rttMs) {
    this.rttMs = rttMs
    this.dshHome = '/remote/.dsh'
    this.files = new Map()
    this.channels = []
    this.rttCount = 0
    this.uploadBytes = 0
    this.mktempCalls = 0
    this.uploadCalls = 0
    this.openCalls = 0
    this.tempSeq = 0
    this.lastUploadedScript = ''
  }

  resetCounters() {
    this.rttCount = 0
    this.uploadBytes = 0
    this.mktempCalls = 0
    this.uploadCalls = 0
    this.openCalls = 0
  }

  async exec(_alias, command) {
    if (command.startsWith('mktemp ')) {
      this.mktempCalls += 1
      this.rttCount += 1
      await sleepMs(this.rttMs + 1)
      const path = '/tmp/dsh-ssh-worker.p' + String(++this.tempSeq)
      this.files.set(path, { content: '', mode: 0o600 })
      return { success: true, exitCode: 0, stdout: path + '\n', stderr: '' }
    }
    this.rttCount += 1
    await sleepMs(this.rttMs + 1)
    const inner = command.startsWith('sh -c ') ? unquoteShell(command.slice('sh -c '.length)) : command
    const srcMatch = inner.match(/cat '([^']*)' > /)
    const nameMatch = inner.match(/f="\$d\/([^"]+)"/)
    const src = srcMatch ? this.files.get(unquoteShell(srcMatch[1])) : undefined
    if (src === undefined || nameMatch === null) return { success: false, exitCode: 1, stdout: '', stderr: 'install failed' }
    this.files.set(this.dshHome + '/' + nameMatch[1], { content: src.content, mode: 0o600 })
    return { success: true, exitCode: 0, stdout: '', stderr: '' }
  }

  async execStream(_alias, command, options = {}) {
    this.uploadCalls += 1
    this.rttCount += 1
    const content = String(options.stdin ?? '')
    const bytes = Buffer.byteLength(content, 'utf8')
    await sleepMs(this.rttMs + bytes / BANDWIDTH_BYTES_PER_MS)
    const path = unquoteShell(command.slice('cat > '.length))
    this.files.set(path, { content, mode: 0o600 })
    this.uploadBytes += bytes
    this.lastUploadedScript = content
    return { success: true, exitCode: 0, stdout: Buffer.alloc(0), stderr: '' }
  }

  async openExecChannel(_alias, command) {
    this.openCalls += 1
    this.rttCount += 1
    await sleepMs(this.rttMs)
    const inner = command.startsWith('sh -c ') ? unquoteShell(command.slice('sh -c '.length)) : command
    const isCache = inner.includes('DSH_SSH_WORKER_CACHE=1')
    let scriptPath = ''
    if (isCache) {
      const m = inner.match(/p="([^"]+)"/)
      scriptPath = m ? m[1].split('${DSH_HOME:-$HOME/.dsh}').join(this.dshHome) : ''
    } else {
      const m = inner.match(/exec node ('[^']*')/)
      scriptPath = m ? unquoteShell(m[1]) : ''
    }
    const kind = isCache ? 'cache' : 'temp'
    const dataCbs = new Set()
    const closeCbs = new Set()
    let closed = false
    const rec = { kind, scriptPath, channel: null, remoteExit: null }
    const pushData = (buf) => { if (!closed) for (const cb of [...dataCbs]) cb(buf) }
    const remoteExit = (code) => {
      if (closed) return
      closed = true
      if (kind === 'temp') this.files.delete(scriptPath)
      for (const cb of [...closeCbs]) cb(code)
    }
    rec.remoteExit = remoteExit
    rec.channel = {
      write: (data) => {
        if (closed) return false
        for (const line of data.toString().split('\n')) {
          if (!line.trim()) continue
          const req = JSON.parse(line)
          void sleepMs(2).then(() => pushData(Buffer.from(
            ENVELOPE_PREFIX + String(req.id) + ':raw:' + JSON.stringify({ op: req.op, input: req.input, ok: true }) + '\n',
          'utf8')))
        }
        return true
      },
      end: () => remoteExit(0),
      close: () => remoteExit(0),
      get closed() { return closed },
      onData: cb => { dataCbs.add(cb) },
      onStderr: () => undefined,
      onError: () => undefined,
      onClose: cb => { closeCbs.add(cb) },
    }
    this.channels.push(rec)
    void (async () => {
      if (isCache) {
        await sleepMs(0.5)
        const sm = inner.match(/= "(\d+)" \] \|\| exit 86/)
        const want = sm ? Number(sm[1]) : -1
        const entry = this.files.get(scriptPath)
        if (entry === undefined || Buffer.byteLength(entry.content, 'utf8') !== want) {
          remoteExit(86)
          return
        }
      }
      await sleepMs(NODE_BOOT_MS)
      if (!closed) pushData(Buffer.from(READY_LINE, 'utf8'))
    })()
    return rec.channel
  }
}

// Legacy pre-P4.2 spawn reference: mktemp exec + execStream upload + openExecChannel on temp file.
class LegacyRemoteProbeWorker {
  constructor(engine, alias) {
    this.engine = engine
    this.alias = alias
    this.channel = undefined
    this.nextId = 1
    this.pending = new Map()
  }

  async request(op, input, timeoutMs) {
    if (this.channel === undefined || this.channel.closed) await this.spawn()
    const ch = this.channel
    const id = this.nextId++
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error('legacy timeout')) }, timeoutMs)
      this.pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v) },
        reject: (e) => { clearTimeout(timer); reject(e) },
      })
      ch.write(JSON.stringify({ id, op, input }) + '\n')
    })
  }

  dispose() {
    const ch = this.channel
    this.channel = undefined
    for (const p of this.pending.values()) p.reject(new Error('closed'))
    this.pending.clear()
    if (ch !== undefined) ch.close()
  }

  async spawn() {
    const script = buildRemoteWorkerScript()
    const created = await this.engine.exec(this.alias, 'mktemp "${TMPDIR:-/tmp}/dsh-ssh-worker.XXXXXX"', 10_000)
    const path = created.success ? created.stdout.trim().split('\n').pop().trim() : ''
    if (!created.success || !path.startsWith('/')) throw new Error('legacy mktemp failed')
    const upload = await this.engine.execStream(this.alias, 'cat > ' + shellQuote(path), { stdin: script, timeoutMs: 10_000 })
    if (!upload.success) throw new Error('legacy upload failed')
    const command = 'sh -c ' + shellQuote(REMOTE_PATH_SETUP + '\nexec node ' + shellQuote(path))
    const channel = await this.engine.openExecChannel(this.alias, command)
    this.channel = channel
    let readyResolve
    let readyReject
    const ready = new Promise((res, rej) => { readyResolve = res; readyReject = rej })
    let buf = ''
    channel.onData((chunk) => {
      buf += chunk.toString('utf8')
      let idx
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).trim()
        buf = buf.slice(idx + 1)
        if (!line.startsWith(ENVELOPE_PREFIX)) continue
        const env = decodeWorkerEnvelope(line)
        if (env === undefined) continue
        if (env.id === 'ready') readyResolve()
        else {
          const p = this.pending.get(Number(env.id))
          if (p) { this.pending.delete(Number(env.id)); p.resolve(env.payload) }
        }
      }
    })
    channel.onClose(() => { readyReject(new Error('legacy closed before ready')) })
    channel.onError(e => readyReject(e))
    await ready
  }
}

function runRealWorker(scriptPath, extraEnv, requests) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [scriptPath], { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, ...extraEnv } })
    child.stdin.on('error', () => undefined)
    let buf = ''
    let readyPayload
    const payloads = new Map()
    const expected = new Set(requests.map(r => r.id))
    const timer = setTimeout(() => { try { child.kill('SIGKILL') } catch {} ; reject(new Error('real worker equivalence timeout')) }, 6000)
    const finish = (code) => {
      clearTimeout(timer)
      resolve({ readyPayload, payloads: [...payloads.entries()].sort((a, b) => a[0] - b[0]), exitCode: code, selfRemoved: !existsSync(scriptPath) })
    }
    child.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf8')
      let idx
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).trim()
        buf = buf.slice(idx + 1)
        if (!line.startsWith(ENVELOPE_PREFIX)) continue
        const env = decodeWorkerEnvelope(line)
        if (env === undefined) continue
        if (env.id === 'ready') {
          readyPayload = env.payload
          for (const req of requests) child.stdin.write(JSON.stringify(req) + '\n')
        } else {
          payloads.set(Number(env.id), env.payload)
          expected.delete(Number(env.id))
          if (expected.size === 0 && readyPayload !== undefined) child.stdin.end()
        }
      }
    })
    child.on('error', (err) => { clearTimeout(timer); reject(err) })
    child.on('close', finish)
  })
}

async function verifyScriptEquivalence() {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-ssh-perf-cache-'))
  try {
    const warmTransport = new SimRemoteTransport(0)
    const warmWorker = new RemoteProbeWorker(warmTransport, 'equiv')
    await warmWorker.request('probe', { equivalence: true }, 5000)
    warmWorker.dispose()
    const cachedText = warmTransport.lastUploadedScript
    assert.ok(cachedText.length > 0, 'new worker uploaded script text')
    const legacyPath = join(dir, 'legacy-worker.js')
    const cachedPath = join(dir, 'cached-worker.js')
    writeFileSync(legacyPath, buildRemoteWorkerScript(), { mode: 0o600 })
    writeFileSync(cachedPath, cachedText, { mode: 0o600 })
    const home = join(dir, 'home')
    mkdirSync(home, { recursive: true })
    const requests = [
      { id: 1, op: 'probe', input: { dshHome: home } },
      { id: 2, op: 'session-read', input: { dshHome: home, sessionId: 'nonexistent-session' } },
      { id: 3, op: 'probe', input: { dshHome: home } },
    ]
    const legacy = await runRealWorker(legacyPath, { DSH_HOME: home }, requests)
    const cached = await runRealWorker(cachedPath, { DSH_HOME: home, DSH_SSH_WORKER_CACHE: '1' }, requests)
    assert.deepStrictEqual(cached.readyPayload, legacy.readyPayload)
    assert.deepStrictEqual(cached.payloads, legacy.payloads)
    assert.equal(legacy.exitCode, 0)
    assert.equal(cached.exitCode, 0)
    assert.equal(legacy.selfRemoved, true)
    assert.equal(cached.selfRemoved, false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

function summarize(cycles, beforeList, afterList) {
  const mean = arr => arr.reduce((a, b) => a + b, 0) / arr.length
  const median = (arr) => {
    const s = [...arr].sort((a, b) => a - b)
    return (s[Math.floor((s.length - 1) / 2)] + s[Math.ceil((s.length - 1) / 2)]) / 2
  }
  const beforeMs = mean(beforeList.map(c => c.ms))
  const afterMs = mean(afterList.map(c => c.ms))
  return {
    cycles,
    beforeMs: Number(beforeMs.toFixed(2)),
    afterMs: Number(afterMs.toFixed(2)),
    speedup: Number((beforeMs / afterMs).toFixed(2)),
    beforeMedianMs: Number(median(beforeList.map(c => c.ms)).toFixed(2)),
    afterMedianMs: Number(median(afterList.map(c => c.ms)).toFixed(2)),
    beforeRtt: Number(mean(beforeList.map(c => c.rtt)).toFixed(2)),
    afterRtt: Number(mean(afterList.map(c => c.rtt)).toFixed(2)),
    beforeSteps: Number(mean(beforeList.map(c => c.steps)).toFixed(2)),
    afterSteps: Number(mean(afterList.map(c => c.steps)).toFixed(2)),
    beforeUploadBytes: Math.round(mean(beforeList.map(c => c.bytes))),
    afterUploadBytes: Math.round(mean(afterList.map(c => c.bytes))),
  }
}

async function runRttScenario(rttMs) {
  const transport = new SimRemoteTransport(rttMs)
  const coldWorker = new RemoteProbeWorker(transport, 'bench')
  const tCold = performance.now()
  await coldWorker.request('probe', { cold: true }, 5000)
  const coldInstallMs = Number((performance.now() - tCold).toFixed(2))
  coldWorker.dispose()
  const beforeList = []
  const afterList = []
  const sample = async (fn) => {
    transport.resetCounters()
    const t0 = performance.now()
    const payload = await fn()
    const ms = performance.now() - t0
    return { ms, rtt: transport.rttCount, bytes: transport.uploadBytes, steps: transport.mktempCalls + transport.uploadCalls + transport.openCalls, payload }
  }
  for (let i = 0; i < CYCLES; i += 1) {
    const input = { cycle: i, steady: true }
    const b = await sample(async () => {
      const w = new LegacyRemoteProbeWorker(transport, 'bench')
      try { return await w.request('probe', input, 5000) } finally { w.dispose() }
    })
    const a = await sample(async () => {
      const w = new RemoteProbeWorker(transport, 'bench')
      try { return await w.request('probe', input, 5000) } finally { w.dispose() }
    })
    assert.deepStrictEqual(a.payload, b.payload)
    assert.equal(b.steps, 3)
    assert.equal(b.rtt, 3)
    assert.equal(a.steps, 1)
    assert.equal(a.rtt, 1)
    assert.equal(a.bytes, 0)
    beforeList.push(b)
    afterList.push(a)
  }
  assert.ok(transport.channels.every(c => c.channel.closed), 'no leaked open channels after benchmark')
  return { rttMs, coldInstallMs, ...summarize(CYCLES, beforeList, afterList) }
}

const started = performance.now()
await verifyScriptEquivalence()
console.log('Equivalence precheck: PASS (real child node workers produced deepStrictEqual ready/payloads; legacy temp script self-unlinked, cached script kept)')

const scenarios = []
for (const rttMs of [10, 40]) scenarios.push(await runRttScenario(rttMs))

console.log('\nRTT   side                 steps  RTT/cycle  upload B/cycle   mean ms   median ms   speedup')
for (const s of scenarios) {
  console.log(String(s.rttMs + 'ms').padEnd(6) + 'before (3-step upload)'.padEnd(24) + String(s.beforeSteps).padEnd(7)
    + String(s.beforeRtt).padEnd(11) + String(s.beforeUploadBytes).padEnd(17) + s.beforeMs.toFixed(2).padEnd(10)
    + s.beforeMedianMs.toFixed(2).padEnd(12) + '1.00x')
  console.log(String(s.rttMs + 'ms').padEnd(6) + 'after (cached 1-open)'.padEnd(24) + String(s.afterSteps).padEnd(7)
    + String(s.afterRtt).padEnd(11) + String(s.afterUploadBytes).padEnd(17) + s.afterMs.toFixed(2).padEnd(10)
    + s.afterMedianMs.toFixed(2).padEnd(12) + s.speedup.toFixed(2) + 'x')
}
const totalMs = performance.now() - started
console.log('\nJSON summary:')
console.log(JSON.stringify({
  scriptBytes: Buffer.byteLength(buildRemoteWorkerScript(), 'utf8'),
  nodeBootMsSimulated: NODE_BOOT_MS,
  bandwidthMbpsSimulated: Number((BANDWIDTH_BYTES_PER_MS * 8 * 1000 / 1e6).toFixed(2)),
  totalRuntimeMs: Math.round(totalMs),
  scenarios,
}, null, 2))
