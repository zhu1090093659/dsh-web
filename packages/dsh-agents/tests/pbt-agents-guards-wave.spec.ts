import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { afterEach, describe, expect, it } from 'vitest'
import { createPrng, forAll, type Arbitrary, type Prng } from '../../../shared/testing/pbt.ts'
import { posixPathForShell, runPosixSh } from '../../../shared/testing/posix-shell.ts'
import { AgentsError, isAgentsError, statusForCode } from '../src/core/errors.ts'
import { parseModelPin } from '../src/core/model-pin.ts'
import { adapterInfo, HarnessAdapterRegistry, type HarnessAdapter } from '../src/host/harness-adapter.ts'
import {
  collectConfigValues,
  isAcpAuthRequired,
  readAcpAuthMethods,
  readCurrentAcpValues,
} from '../src/host/harness-acp-config.ts'
import {
  harnessToolStatus,
  isPermissionChoice,
  NdjsonLineReader,
  pickAutoPermissionOption,
} from '../src/host/harness-driver.ts'
import { describeUserText, extractDescriptionReply } from '../src/host/describe.ts'
import { preferredModelRoute, readModelCatalog } from '../src/host/model-catalog.ts'
import { assertSshLaunchCommand, harnessShellWriteFile } from '../src/host/harness-shell.ts'
import { harnessProviderName } from '../src/host/harness-subagent.ts'
import {
  type DelegateTargetView,
  harnessTargetHandle,
  memberTargetHandle,
  resolveDelegateTarget,
} from '../src/host/team-delegate.ts'
import {
  AGENTS_ERROR_CODES,
  type AgentsErrorCode,
  gateHarnessDraft,
  type HarnessPermissionKind,
  type HarnessPermissionOption,
  type HarnessProfile,
  isValidHarnessSettings,
  type MemberDefinition,
  parseHarnessLiveQuery,
  parseHarnessMessageBody,
  type TeamDefinition,
} from '../src/protocol.ts'
import { Config } from '../src/index.ts'

const NUL = '\u0000'
const SMP = '\u{20000}'
const CJK = '\u4e2d\u6587'
const tempDirs: string[] = []

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function matchesOracle(actual: unknown, expected: unknown): boolean {
  return isDeepStrictEqual(actual, expected)
}

type Outcome =
  | { ok: true; value: unknown }
  | { ok: false; name: string; code: string; message: string }

function outcomeOf(run: () => unknown): Outcome {
  try {
    return { ok: true, value: run() }
  } catch (error) {
    return {
      ok: false,
      name: error instanceof Error ? error.name : typeof error,
      code: error instanceof AgentsError ? error.code : '',
      message: error instanceof Error ? error.message : String(error),
    }
  }
}

function errOutcome(message: string, name = 'Error'): Outcome {
  return { ok: false, name, code: '', message }
}

function shrinkList<T>(value: readonly T[], minLen = 0): T[][] {
  if (value.length <= minLen) return []
  const half = Math.max(minLen, Math.floor(value.length / 2))
  const out: T[][] = []
  if (minLen === 0) out.push([])
  if (half < value.length) {
    out.push(value.slice(0, half))
    out.push(value.slice(value.length - half))
  }
  for (let i = 0; i < value.length && i < 10; i += 1) {
    const next = [...value.slice(0, i), ...value.slice(i + 1)]
    if (next.length >= minLen) out.push(next)
  }
  return out
}

function shrinkCodePoints(value: string): string[] {
  return shrinkList(Array.from(value)).map(parts => parts.join(''))
}

describe('dsh-agents host guards, escaping, protocol and settings PBT wave', () => {

function refQuote(word: string): string {
  const sq = String.fromCharCode(39)
  const bs = String.fromCharCode(92)
  return sq + word.replaceAll(sq, sq + bs + sq + sq) + sq
}

function refWriteCommand(path: string, content: string): string {
  if (content.includes(NUL) || path.includes(NUL)) {
    throw new RangeError('a shell word cannot carry a NUL byte')
  }
  return 'printf \'%s\' ' + refQuote(content) + ' > ' + refQuote(path)
}

interface WriteCase { path: string; content: string }

const SHELL_PIECES = [
  'a', 'Z', '0', '-', '--', String.fromCharCode(39), '"', '$', String.fromCharCode(96), ';', '&&', '|', '>', ' ', '\t', '\n',
  '\\', '%s', '$(id)', '*', '?', '[x]', '=ok', CJK, SMP, '',
]

function genShellText(rng: Prng, maxPieces: number, allowEmpty: boolean): string {
  const len = rng.int(allowEmpty ? 0 : 1, maxPieces)
  let out = ''
  for (let i = 0; i < len; i += 1) out += rng.pick(SHELL_PIECES)
  if (allowEmpty && rng.bool(0.12)) return NUL + out
  return out
}

function shellFileName(text: string): string {
  let name = text.replaceAll('/', '_').replaceAll(NUL, '')
  if (process.platform !== 'win32') return name
  const invalid = '<>:"\\|?*'
  name = Array.from(name, ch => ch.charCodeAt(0) < 32 || invalid.includes(ch) ? '_' : ch).join('').replace(/[. ]+$/g, '_')
  return /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(name) ? 'f-' + name : name
}

const arbWriteCase: Arbitrary<WriteCase> = {
  generate(rng) {
    const rawPath = rng.bool(0.5) ? genShellText(rng, 12, false) : rng.pick(['', '   ', '-', '-n', '-rf', NUL, 'plain.txt', CJK])
    const path = rawPath.length === 0 || rawPath === '.' || rawPath === '..' ? '.p-' + String(rng.int(0, 999)) : rawPath
    const content = rng.bool(0.85) ? genShellText(rng, 24, true) : 'x'.repeat(rng.pick([0, 1, 1000, 4097]))
    return { path, content }
  },
  shrink(value) {
    const out: WriteCase[] = []
    for (const content of shrinkCodePoints(value.content)) out.push({ ...value, content })
    for (const path of shrinkCodePoints(value.path)) {
      if (path !== '' && path !== '.' && path !== '..') out.push({ ...value, path })
    }
    if (value.path !== 'p') out.push({ ...value, path: 'p' })
    return out
  },
}

  it('operator writing files via harnessShellWriteFile keeps exact command oracle and round-trips hostile bytes in /bin/sh batches', () => {
    // Given weighted hostile filenames and contents including NUL, quotes, expansion metacharacters and surrogate pairs
    const witness: WriteCase = {
      path: 'dir/a\'b $HOME',
      content: 'x\'y\n$(id)' + String.fromCharCode(96) + 'echo z' + String.fromCharCode(96) + ' ' + CJK + ' ' + SMP,
    }
    const expWitness = { ok: true, value: refWriteCommand(witness.path, witness.content) }
    const dq = String.fromCharCode(34)
    const sq = String.fromCharCode(39)
    const mutant1 = (c: WriteCase): string => 'printf \'%s\' ' + dq + c.content + dq + ' > ' + dq + c.path + dq
    const mutant2 = (c: WriteCase): string => 'printf \'%s\' ' + sq + c.content + sq + ' > ' + sq + c.path + sq
    // When checking command strings against reference and running batched /bin/sh writes
    const report = forAll(arbWriteCase, (c) => {
      expect(matchesOracle(outcomeOf(() => harnessShellWriteFile(c.path, c.content)), outcomeOf(() => refWriteCommand(c.path, c.content)))).toBe(true)
    }, { seed: 0x51e1001, runs: 200 })
    // Then 200 oracle runs pass and real shell writes preserve exact bytes for 120 randomized cases
    expect(report.passed).toBe(200)
    expect(matchesOracle({ ok: true, value: harnessShellWriteFile(witness.path, witness.content) }, expWitness)).toBe(true)
    expect(matchesOracle(outcomeOf(() => mutant1(witness)), expWitness)).toBe(false)
    expect(matchesOracle(outcomeOf(() => mutant2(witness)), expWitness)).toBe(false)
    const protoNul: WriteCase = { path: 'a', content: 'x' + NUL + 'y' }
    expect(matchesOracle(outcomeOf(() => mutant1(protoNul)), outcomeOf(() => refWriteCommand(protoNul.path, protoNul.content)))).toBe(false)
    expect(outcomeOf(() => harnessShellWriteFile('ok', 'a' + NUL + 'b'))).toEqual({
      ok: false, name: 'RangeError', code: '', message: 'a shell word cannot carry a NUL byte',
    })
    const rng = createPrng(0x51e1002)
    const dir = mkdtempSync(join(tmpdir(), 'pbt-s8-shell-'))
    tempDirs.push(dir)
    let roundTrips = 0
    for (let batch = 0; batch < 5; batch += 1) {
      const used = new Set<string>()
      const cases: WriteCase[] = []
      for (let k = 0; k < 24; k += 1) {
        let name = shellFileName(genShellText(rng, 10, false))
        if (name === '' || name === '.' || name === '..') name = '-dash-' + String(k)
        for (let tries = 0; used.has(name) && tries < 30; tries += 1) name = name + '-' + String(k)
        used.add(name)
        const content = genShellText(rng, 40, true).replaceAll(NUL, '')
        cases.push({ path: batch % 2 === 0 ? name : join(dir, name), content })
      }
      const script = 'set -e\ncd ' + refQuote(posixPathForShell(dir)) + '\n' + cases.map(c => harnessShellWriteFile(posixPathForShell(c.path), c.content)).join('\n')
      const result = runPosixSh(script, { maxBuffer: 8 * 1024 * 1024 })
      expect(result.stderr.toString('utf8')).toBe('')
      expect(result.status).toBe(0)
      expect(result.stdout.toString('utf8')).toBe('')
      for (const c of cases) {
        expect(readFileSync(isAbsolute(c.path) ? c.path : join(dir, c.path), 'utf8')).toBe(c.content)
        roundTrips += 1
      }
    }
    expect(roundTrips).toBe(120)
  })

interface LaunchGateCase { argv: string[]; env: Record<string, string> }

function isEnvName(key: string): boolean {
  if (key.length === 0) return false
  const okStart = (c: number): boolean => (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95
  if (!okStart(key.charCodeAt(0))) return false
  for (let i = 1; i < key.length; i += 1) {
    const c = key.charCodeAt(i)
    if (!okStart(c) && !(c >= 48 && c <= 57)) return false
  }
  return true
}

function oracleLaunchGate(c: LaunchGateCase): Outcome {
  const head = c.argv.length === 0 ? '' : (c.argv[0] ?? '')
  if (c.argv.length === 0 || head.trim() === '') return errOutcome('the harness adapter returned no command')
  if (head.startsWith('-')) return errOutcome('the harness adapter returned an option-like command name')
  for (const key of Object.keys(c.env)) {
    if (!isEnvName(key)) return errOutcome('the env key "' + key + '" is not a variable name')
  }
  return { ok: true, value: undefined }
}

const ARB_LAUNCH_GATE: Arbitrary<LaunchGateCase> = {
  generate(rng) {
    const heads = ['', ' ', '   ', '\t\n\r', '\u000b\u000c', '\u3000', '\u2028', '-', '--help', '-x', '  -evil', '\t-foo', 'echo', '/bin/sh', CJK, SMP, 'a'.repeat(600)]
    const argv = rng.bool(0.12) ? [] : [rng.pick(heads), 'arg']
    const pool = ['PATH', '_OK', '__proto__', 'A1_b', '', '1A', 'A B', 'A-B', 'FOO=bar', 'A' + String.fromCharCode(10) + 'B', '0', 'A' + String.fromCharCode(9) + 'B']
    const pairs: Array<[string, string]> = []
    const count = rng.int(0, 6)
    for (let i = 0; i < count; i += 1) pairs.push([rng.pick(pool), 'v' + String(i)])
    return { argv, env: Object.fromEntries(pairs) }
  },
  shrink(value) {
    const out: LaunchGateCase[] = []
    for (const argv of shrinkList(value.argv)) out.push({ argv, env: value.env })
    for (const keep of shrinkList(Object.keys(value.env))) {
      out.push({ argv: value.argv, env: Object.fromEntries(keep.map(k => [k, value.env[k] ?? ''])) })
    }
    return out
  },
}

  it('operator gating launch commands resolves combined whitespace argv and hostile env faults by exact precedence and text', () => {
    // Given combinations of blank/option-like argv[0] and multiple invalid env keys
    const wBlank: LaunchGateCase = { argv: [' ' + String.fromCharCode(9) + String.fromCharCode(10)], env: Object.fromEntries([['BAD KEY', '1'], ['1A', '2']]) }
    const wTabDash: LaunchGateCase = { argv: ['\t-foo'], env: {} }
    const mutant1 = (c: LaunchGateCase): unknown => {
      for (const key of Object.keys(c.env)) {
        if (!isEnvName(key)) throw new Error('the env key "' + key + '" is not a variable name')
      }
      return assertSshLaunchCommand(c.env, c.argv)
    }
    const mutant2 = (c: LaunchGateCase): unknown => assertSshLaunchCommand(c.env, c.argv.length > 0 ? [c.argv[0]!.trim(), ...c.argv.slice(1)] : [])
    // When running 200 random combined-fault cases plus deterministic witnesses
    const report = forAll(ARB_LAUNCH_GATE, (c) => {
      expect(matchesOracle(outcomeOf(() => assertSshLaunchCommand(c.env, c.argv)), oracleLaunchGate(c))).toBe(true)
    }, { seed: 0x51e2001, runs: 200 })
    // Then every case matches the precedence oracle and both mutants are caught
    expect(report.passed).toBe(200)
    const expBlank = errOutcome('the harness adapter returned no command')
    expect(matchesOracle(outcomeOf(() => assertSshLaunchCommand(wBlank.env, wBlank.argv)), expBlank)).toBe(true)
    expect(matchesOracle(outcomeOf(() => mutant1(wBlank)), expBlank)).toBe(false)
    expect(matchesOracle(outcomeOf(() => mutant2(wTabDash)), oracleLaunchGate(wTabDash))).toBe(false)
    expect(outcomeOf(() => assertSshLaunchCommand(wTabDash.env, wTabDash.argv))).toEqual({ ok: true, value: undefined })
    expect(outcomeOf(() => assertSshLaunchCommand(Object.fromEntries([['1B', 'x'], ['2A', 'y']]), ['echo']))).toEqual(
      errOutcome('the env key "1B" is not a variable name'),
    )
    expect(outcomeOf(() => assertSshLaunchCommand(Object.fromEntries([['__proto__', 'ok'], ['A_1', '\n']]), [CJK]))).toEqual({ ok: true, value: undefined })
  })

type RegOp = { kind: 'reg'; slot: number; fault: number } | { kind: 'disp'; index: number }
const REG_IDS = ['alpha', 'beta', 'constructor', 'a-b-1', 'to-string', 'z'.repeat(48)]
const PROTO_KIND_SET = new Set(['acp', 'claude-stream-json', 'codex-app-server'])

function makeAdapter(id: string, extra: Record<string, unknown> = {}): HarnessAdapter {
  return {
    id, label: 'L-' + id, description: 'D-' + id, defaultCommand: 'bin-' + id,
    invocation: () => ({ argv: ['bin'] }), interpret: () => ({ ok: true, text: 'ok' }),
    ...extra,
  } as HarnessAdapter
}

function specAdapter(slot: number, fault: number): HarnessAdapter {
  const id = REG_IDS[slot % REG_IDS.length]!
  const extras: Record<string, unknown> = slot === 0
    ? { defaultArgs: ['--a', '--b'], protocol: { kind: 'acp', launch: () => ({ argv: ['bin'] }) } }
    : slot === 1 ? { docsUrl: 'https://example.invalid/doc' } : slot === 2 ? { defaultArgs: [] } : {}
  const faults: Record<string, unknown>[] = [
    {},
    { label: '   ' },
    { description: '' },
    { defaultCommand: '\t' },
    { protocol: { kind: 'unknown-kind', launch: () => ({ argv: [] }) } },
    { protocol: { kind: 'acp' } },
    { protocol: null },
    { invocation: 'not-fn' },
    { id: 'Bad_Id' },
    { id: '-lead' },
  ]
  return makeAdapter(id, { ...extras, ...faults[fault % faults.length] })
}

function infoOracle(a: HarnessAdapter): Record<string, unknown> {
  const info: Record<string, unknown> = {
    id: a.id, label: a.label, description: a.description, defaultCommand: a.defaultCommand,
    defaultArgs: a.defaultArgs === undefined ? [] : [...a.defaultArgs],
  }
  if (a.docsUrl !== undefined) info.docsUrl = a.docsUrl
  if (a.protocol !== undefined) info.protocol = a.protocol.kind
  return info
}

function isAdapterSlug(id: unknown): id is string {
  if (typeof id !== 'string' || id.length < 1 || id.length > 48) return false
  const alnum = (c: number): boolean => (c >= 97 && c <= 122) || (c >= 48 && c <= 57)
  if (!alnum(id.charCodeAt(0))) return false
  for (let i = 1; i < id.length; i += 1) {
    const c = id.charCodeAt(i)
    if (!alnum(c) && c !== 45) return false
  }
  return true
}

function validateAdapterModel(a: HarnessAdapter): string | undefined {
  if (!isAdapterSlug(a.id)) return 'a harness adapter id must be a lowercase slug of at most 48 characters'
  if (typeof a.label !== 'string' || a.label.trim() === '') return 'harness adapter ' + String(a.id) + ' has no label'
  if (typeof a.description !== 'string' || a.description.trim() === '') return 'harness adapter ' + a.id + ' has no description'
  if (typeof a.defaultCommand !== 'string' || a.defaultCommand.trim() === '') return 'harness adapter ' + a.id + ' has no default command'
  if (typeof a.invocation !== 'function' || typeof a.interpret !== 'function') return 'harness adapter ' + a.id + ' must implement invocation and interpret'
  const p: unknown = a.protocol
  if (p !== undefined) {
    if (p === null || typeof p !== 'object') return 'harness adapter ' + a.id + ' has an invalid protocol descriptor'
    const kind = (p as { kind?: unknown }).kind
    if (typeof kind !== 'string' || !PROTO_KIND_SET.has(kind)) return 'harness adapter ' + a.id + ' names an unknown protocol kind'
    if (typeof (p as { launch?: unknown }).launch !== 'function') return 'harness adapter ' + a.id + ' must implement protocol.launch'
  }
  return undefined
}

interface RegRunResult {
  ids: string[]
  infos: unknown[]
  errors: Outcome[]
  badCalls: number
  notifications: string[][]
}

function runRegistryReal(ops: readonly RegOp[]): RegRunResult {
  const registry = new HarnessAdapterRegistry()
  const state = { badCalls: 0, notifications: [] as string[][] }
  registry.onChange(() => { state.badCalls += 1; throw new Error('boom') })
  registry.onChange(() => { state.notifications.push(registry.list().map(a => a.id)) })
  const handles: Array<{ adapter: HarnessAdapter; dispose: () => void }> = []
  const errors: Outcome[] = []
  for (const op of ops) {
    if (op.kind === 'reg') {
      const adapter = specAdapter(op.slot, op.fault)
      const res = outcomeOf(() => registry.register(adapter))
      if (res.ok) {
        handles.push({ adapter, dispose: res.value as () => void })
        errors.push({ ok: true, value: 'registered' })
      } else errors.push(res)
    } else if (handles.length > 0) {
      const target = handles[op.index % handles.length]!
      target.dispose()
      target.dispose()
    }
  }
  return { ids: registry.list().map(a => a.id), infos: registry.infos(), errors, badCalls: state.badCalls, notifications: state.notifications }
}

function runRegistryModel(ops: readonly RegOp[]): RegRunResult {
  const map = new Map<string, HarnessAdapter>()
  const handles: Array<{ adapter: HarnessAdapter; active: boolean }> = []
  const errors: Outcome[] = []
  let badCalls = 0
  const notifications: string[][] = []
  const emit = (): void => { badCalls += 1; notifications.push([...map.keys()]) }
  for (const op of ops) {
    if (op.kind === 'reg') {
      const adapter = specAdapter(op.slot, op.fault)
      let msg = validateAdapterModel(adapter)
      if (msg === undefined && map.has(adapter.id)) msg = 'harness adapter "' + adapter.id + '" is already registered'
      if (msg !== undefined) errors.push(errOutcome(msg))
      else {
        map.set(adapter.id, adapter)
        handles.push({ adapter, active: true })
        errors.push({ ok: true, value: 'registered' })
        emit()
      }
    } else if (handles.length > 0) {
      const h = handles[op.index % handles.length]!
      if (h.active) {
        h.active = false
        if (map.get(h.adapter.id) === h.adapter) { map.delete(h.adapter.id); emit() }
      }
    }
  }
  return { ids: [...map.keys()], infos: [...map.values()].map(infoOracle), errors, badCalls, notifications }
}

const ARB_REG_OPS: Arbitrary<RegOp[]> = {
  generate(rng) {
    const n = rng.int(2, 36)
    const ops: RegOp[] = []
    for (let i = 0; i < n; i += 1) {
      if (rng.bool(0.68)) ops.push({ kind: 'reg', slot: rng.int(0, 5), fault: rng.pick([0, 0, 0, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9]) })
      else ops.push({ kind: 'disp', index: rng.int(0, 10) })
    }
    return ops
  },
  shrink(value) { return shrinkList(value) },
}

  it('operator registering harness adapters enforces slug metadata capability rules disposer identity and listener isolation', () => {
    // Given random register/dispose operation scripts with invalid metadata duplicates and stale disposers
    const report = forAll(ARB_REG_OPS, (ops) => {
      expect(matchesOracle(runRegistryReal(ops), runRegistryModel(ops))).toBe(true)
    }, { seed: 0x51e3001, runs: 200 })
    // When running targeted sequences for stale disposer identity, info immutability and onChange unsubscribe
    const staleWitness: RegOp[] = [
      { kind: 'reg', slot: 0, fault: 0 }, { kind: 'disp', index: 0 },
      { kind: 'reg', slot: 0, fault: 0 }, { kind: 'disp', index: 0 }, { kind: 'disp', index: 1 },
    ]
    const realStale = runRegistryReal(staleWitness)
    const a = makeAdapter('copy-check', { defaultArgs: ['--keep'] })
    const info = adapterInfo(a)
    const expInfo = infoOracle(a)
    const mutant1 = (x: HarnessAdapter): Record<string, unknown> => ({
      id: x.id, label: x.label, description: x.description, defaultCommand: x.defaultCommand,
      defaultArgs: x.defaultArgs, docsUrl: undefined, protocol: undefined,
    })
    const mutant2 = (steps: readonly string[]): string[] => {
      const box = new Map<string, string>()
      for (const s of steps) {
        if (s === 'regA') box.set('x', 'A')
        else if (s === 'regB') box.set('x', 'B')
        else if (s === 'dispA') box.delete('x')
      }
      return [...box.keys()]
    }
    const seq = ['regA', 'dispA', 'regB', 'dispA']
    const regSeq = new HarnessAdapterRegistry()
    const dA = regSeq.register(makeAdapter('x'))
    dA()
    const bInst = makeAdapter('x')
    regSeq.register(bInst)
    dA()
    let extraCalls = 0
    const off = regSeq.onChange(() => { extraCalls += 1 })
    off()
    regSeq.register(makeAdapter('after-unsub'))
    // Then info copies args, stale disposer never deletes replacement, throwing listener never blocks peers
    expect(report.passed).toBe(200)
    expect(matchesOracle(realStale, runRegistryModel(staleWitness))).toBe(true)
    expect(realStale.ids).toEqual([])
    expect(runRegistryReal(staleWitness.slice(0, 4)).ids).toEqual(['alpha'])
    expect(matchesOracle(runRegistryReal(staleWitness.slice(0, 4)), runRegistryModel(staleWitness.slice(0, 4)))).toBe(true)
    expect(matchesOracle(info, expInfo)).toBe(true)
    const mutArgs = info.defaultArgs as string[]
    mutArgs.push('--mutate')
    expect(a.defaultArgs).toEqual(['--keep'])
    expect(matchesOracle(mutant1(a), expInfo)).toBe(false)
    expect(regSeq.get('x')).toBe(bInst)
    expect(matchesOracle(regSeq.list().map(x => x.id).filter(x => x === 'x'), ['x'])).toBe(true)
    expect(matchesOracle(mutant2(seq), ['x'])).toBe(false)
    expect(extraCalls).toBe(0)
  })

type NdStep = { kind: 'push'; bytes: number[] } | { kind: 'flush' }
type NdEvent = { kind: 'line'; text: string } | { kind: 'oversize'; bytes: number }

function makeNdModel(maxBytes: number, stripCr = true): { events: NdEvent[]; push: (chunk: number[]) => void; flush: () => void } {
  let pending: number[] = []
  let dropping = false
  const events: NdEvent[] = []
  const emitLine = (raw: number[]): void => {
    const decoded = Buffer.from(raw).toString('utf8')
    const text = stripCr && decoded.endsWith('\r') ? decoded.slice(0, -1) : decoded
    if (text.trim() !== '') events.push({ kind: 'line', text })
  }
  return {
    events,
    push(chunk) {
      if (chunk.length === 0) return
      let piece: number[] = []
      for (const byte of chunk) {
        if (byte === 10) {
          if (dropping) { dropping = false; pending = [] }
          else {
            const line = [...pending, ...piece]
            pending = []
            if (line.length > maxBytes) events.push({ kind: 'oversize', bytes: line.length })
            else emitLine(line)
          }
          piece = []
        } else piece.push(byte)
      }
      if (piece.length > 0 && !dropping) {
        for (const byte of piece) pending.push(byte)
        if (pending.length > maxBytes) {
          dropping = true
          pending = []
          events.push({ kind: 'oversize', bytes: maxBytes })
        }
      }
    },
    flush() {
      if (dropping) { dropping = false; pending = []; return }
      const rest = pending
      pending = []
      emitLine(rest)
    },
  }
}

function runNdOracle(steps: readonly NdStep[], maxBytes: number, stripCr = true): NdEvent[] {
  const model = makeNdModel(maxBytes, stripCr)
  for (const s of steps) {
    if (s.kind === 'push') model.push(s.bytes)
    else model.flush()
  }
  return model.events
}

function runNaiveByteCounter(steps: readonly NdStep[], maxBytes: number): NdEvent[] {
  let pending: number[] = []
  let dropping = false
  const events: NdEvent[] = []
  const finish = (): void => {
    const text = Buffer.from(pending).toString('utf8').replace(/\r$/, '')
    if (text.trim() !== '') events.push({ kind: 'line', text })
    pending = []
  }
  for (const s of steps) {
    if (s.kind === 'flush') { dropping = false; finish(); continue }
    for (const b of s.bytes) {
      if (b === 10) { dropping = false; finish(); continue }
      if (dropping) continue
      pending.push(b)
      if (pending.length > maxBytes) {
        events.push({ kind: 'oversize', bytes: pending.length })
        dropping = true
        pending = []
      }
    }
  }
  return events
}

interface NdCase { maxBytes: number; steps: NdStep[] }

const ARB_NDJSON: Arbitrary<NdCase> = {
  generate(rng) {
    const maxBytes = rng.int(1, 32)
    const pool = [
      Buffer.from('{"k":1}\n'), Buffer.from('abc\r\n'), Buffer.from('\r\n'), Buffer.from('\n'),
      Buffer.from('   \t \n'), Buffer.from('  x  \r'), Buffer.from(CJK + '\n'), Buffer.from(SMP + '\r\n'),
      Buffer.from('z'.repeat(rng.int(5, 90)) + '\n'), Buffer.from('q'.repeat(rng.int(10, 70))), Buffer.from(''),
    ]
    const parts: Buffer[] = []
    const count = rng.int(2, 18)
    for (let i = 0; i < count; i += 1) parts.push(rng.pick(pool))
    const all = Array.from(Buffer.concat(parts))
    const steps: NdStep[] = []
    let pos = 0
    while (pos < all.length) {
      if (rng.bool(0.14)) steps.push({ kind: 'flush' })
      const next = Math.min(all.length, pos + rng.int(1, 45))
      steps.push({ kind: 'push', bytes: all.slice(pos, next) })
      pos = next
    }
    if (rng.bool(0.5)) steps.push({ kind: 'push', bytes: [] })
    steps.push({ kind: 'flush' })
    return { maxBytes, steps }
  },
  shrink(value) {
    const out: NdCase[] = []
    if (value.maxBytes > 1) out.push({ maxBytes: 1, steps: value.steps })
    for (const steps of shrinkList(value.steps)) out.push({ maxBytes: value.maxBytes, steps })
    return out
  },
}

  it('operator decoding NDJSON byte chunks matches reference framing across splits CRLF oversize drops and flush', () => {
    // Given random byte streams mixing UTF-8, CRLF, blank lines and oversize runs split at arbitrary chunk boundaries
    const report = forAll(ARB_NDJSON, ({ maxBytes, steps }) => {
      const realEvents: NdEvent[] = []
      const reader = new NdjsonLineReader(
        line => realEvents.push({ kind: 'line', text: line }),
        bytes => realEvents.push({ kind: 'oversize', bytes }),
        maxBytes,
      )
      for (const s of steps) {
        if (s.kind === 'push') reader.push(Buffer.from(s.bytes))
        else reader.flush()
      }
      reader.flush()
      expect(matchesOracle(realEvents, runNdOracle(steps, maxBytes))).toBe(true)
      expect(realEvents).toEqual(runNdOracle(steps, maxBytes))
    }, { seed: 0x51e4001, runs: 200 })
    // When running a cross-chunk oversize line witness through the real reader and two faulty decoders
    const wSteps: NdStep[] = [{ kind: 'push', bytes: Array.from(Buffer.from('ab')) }, { kind: 'push', bytes: Array.from(Buffer.from('cdefghijkl\nok\r\n')) }, { kind: 'flush' }]
    const expW: NdEvent[] = [{ kind: 'oversize', bytes: 12 }, { kind: 'line', text: 'ok' }]
    const mutant1 = (steps: readonly NdStep[]): NdEvent[] => runNdOracle(steps, 16, false)
    const mutant2 = (steps: readonly NdStep[]): NdEvent[] => runNaiveByteCounter(steps, 4)
    const realW: NdEvent[] = []
    const readerW = new NdjsonLineReader(
      text => realW.push({ kind: 'line', text }),
      bytes => realW.push({ kind: 'oversize', bytes }),
      4,
    )
    for (const s of wSteps) {
      if (s.kind === 'push') readerW.push(Buffer.from(s.bytes))
      else readerW.flush()
    }
    const crWitness: NdStep[] = [{ kind: 'push', bytes: Array.from(Buffer.from('hello\r\n')) }]
    // Then all 200 framing runs match exactly and mutants fail on CR stripping and oversize byte counts
    expect(report.passed).toBe(200)
    expect(matchesOracle(realW, expW)).toBe(true)
    expect(realW).toEqual(expW)
    expect(matchesOracle(mutant2(wSteps), expW)).toBe(false)
    expect(matchesOracle(mutant1(crWitness), runNdOracle(crWitness, 16))).toBe(false)
    expect(runNdOracle(crWitness, 16)).toEqual([{ kind: 'line', text: 'hello' }])
  })

function runNdSteps(steps: readonly NdStep[], maxBytes: number): NdEvent[] {
  const events: NdEvent[] = []
  const reader = new NdjsonLineReader(
    line => events.push({ kind: 'line', text: line }),
    bytes => events.push({ kind: 'oversize', bytes }),
    maxBytes,
  )
  for (const s of steps) {
    if (s.kind === 'push') reader.push(Buffer.from(s.bytes))
    else reader.flush()
  }
  return events
}

function ndPush(text: string): NdStep {
  return { kind: 'push', bytes: Array.from(Buffer.from(text, 'utf8')) }
}

function ndPushBytes(bytes: readonly number[]): NdStep {
  return { kind: 'push', bytes: [...bytes] }
}

const ND_FLUSH: NdStep = { kind: 'flush' }

const ARB_NDJSON_RAW: Arbitrary<NdCase> = {
  generate(rng) {
    const maxBytes = rng.pick([0, 1, 2, 3, 4, 5, 7, 8, 15, 16, 31, 64, rng.int(0, 48)])
    const pool: readonly Buffer[] = [
      Buffer.from('\n'), Buffer.from('\r\n'), Buffer.from('\r'), Buffer.from('\r\r'), Buffer.from('\r\r\n'),
      Buffer.from(' \t\r\n'), Buffer.from('\t\v\f'), Buffer.from('\u00a0\n'), Buffer.from('\ufeff'), Buffer.from('\u2003'),
      Buffer.from('中'), Buffer.from(CJK), Buffer.from(SMP), Buffer.from(SMP + '\n'),
      Buffer.from([0xe4, 0xb8]), Buffer.from([0xad, 0x0a]), Buffer.from([0xed, 0xa0, 0x80, 0x0a]), Buffer.from([0x80, 0xff, 0xc0]),
      Buffer.from([0x00, 0x0a]), Buffer.from('{"k":1}'), Buffer.from('  pad  '), Buffer.from(''),
      Buffer.from('q'.repeat(rng.int(1, 96))), Buffer.from('z'.repeat(rng.int(5, 24)) + '\n'),
    ]
    const parts: Buffer[] = []
    const count = rng.int(2, 20)
    for (let i = 0; i < count; i += 1) parts.push(rng.pick(pool))
    const all = Buffer.concat(parts)
    const maxChunk = rng.pick([2, 4, 9, 24, 80])
    const steps: NdStep[] = []
    let pos = 0
    while (pos < all.length) {
      if (rng.bool(0.12)) steps.push(ND_FLUSH)
      if (rng.bool(0.08)) steps.push({ kind: 'push', bytes: [] })
      const next = Math.min(all.length, pos + rng.int(1, maxChunk))
      steps.push({ kind: 'push', bytes: Array.from(all.subarray(pos, next)) })
      pos = next
    }
    if (rng.bool(0.7)) steps.push(ND_FLUSH)
    return { maxBytes, steps }
  },
  shrink(value) {
    const out: NdCase[] = []
    if (value.maxBytes > 0) out.push({ maxBytes: 0, steps: value.steps })
    for (const steps of shrinkList(value.steps)) out.push({ maxBytes: value.maxBytes, steps })
    return out
  },
}

interface NdFaults {
  oversizePendingCount?: boolean
  earlyReturnOnLineOversize?: boolean
  decodePerChunk?: boolean
  stripAllCr?: boolean
  dropFlushPending?: boolean
}

function runNdFaultModel(steps: readonly NdStep[], maxBytes: number, fault: NdFaults): NdEvent[] {
  let pending: number[] = []
  let pendingText = ''
  let dropping = false
  const events: NdEvent[] = []

  const emit = (raw: readonly number[], textOverride?: string): void => {
    const decoded = textOverride ?? Buffer.from(raw).toString('utf8')
    const text = fault.stripAllCr ? decoded.replace(/\r+$/, '') : decoded.replace(/\r$/, '')
    if (text.trim() !== '') events.push({ kind: 'line', text })
  }

  const push = (chunk: readonly number[]): void => {
    if (chunk.length === 0) return
    let piece: number[] = []
    for (const byte of chunk) {
      if (byte === 10) {
        if (dropping) {
          dropping = false
          pending = []
          pendingText = ''
        } else {
          const rawLine = [...pending, ...piece]
          const pieceText = Buffer.from(piece).toString('utf8')
          const decodedLine = pendingText + pieceText
          pending = []
          pendingText = ''
          if (rawLine.length > maxBytes) {
            events.push({ kind: 'oversize', bytes: rawLine.length })
            if (fault.earlyReturnOnLineOversize) return
          } else emit(rawLine, fault.decodePerChunk ? decodedLine : undefined)
        }
        piece = []
      } else piece.push(byte)
    }
    if (piece.length > 0 && !dropping) {
      if (fault.decodePerChunk) pendingText += Buffer.from(piece).toString('utf8')
      for (const byte of piece) pending.push(byte)
      if (pending.length > maxBytes) {
        const reported = fault.oversizePendingCount ? pending.length : maxBytes
        dropping = true
        pending = []
        pendingText = ''
        events.push({ kind: 'oversize', bytes: reported })
      }
    }
  }

  const flush = (): void => {
    if (dropping) {
      dropping = false
      pending = []
      pendingText = ''
      return
    }
    const rest = pending
    const restText = pendingText
    pending = []
    pendingText = ''
    if (fault.dropFlushPending) return
    emit(rest, fault.decodePerChunk ? restText : undefined)
  }

  for (const s of steps) {
    if (s.kind === 'push') push(s.bytes)
    else flush()
  }
  return events
}

interface NdMutantCase {
  name: string
  fault: NdFaults
  witness: NdCase
  expected: NdEvent[]
}

const zhBytes = Array.from(Buffer.from('中', 'utf8'))
const smpBytes = Array.from(Buffer.from(SMP, 'utf8'))

const ND_MUTANTS: readonly NdMutantCase[] = [
  {
    name: 'reports overflowed pending bytes instead of maxBytes on mid-push oversize',
    fault: { oversizePendingCount: true },
    witness: { maxBytes: 4, steps: [ndPush('ab'), ndPush('cdef'), ndPush('zzz\nok\n'), ND_FLUSH] },
    expected: [{ kind: 'oversize', bytes: 4 }, { kind: 'line', text: 'ok' }],
  },
  {
    name: 'returns early after newline-terminated oversize and discards rest of chunk',
    fault: { earlyReturnOnLineOversize: true },
    witness: { maxBytes: 4, steps: [ndPush('ab'), ndPush('cdefghijkl\nok\r\n'), ND_FLUSH] },
    expected: [{ kind: 'oversize', bytes: 12 }, { kind: 'line', text: 'ok' }],
  },
  {
    name: 'decodes chunks independently and corrupts cross-chunk UTF-8',
    fault: { decodePerChunk: true },
    witness: {
      maxBytes: 64,
      steps: [
        ndPushBytes(zhBytes.slice(0, 2)),
        ndPushBytes([zhBytes[2] ?? 0xad, 10, ...smpBytes.slice(0, 2)]),
        ndPushBytes(smpBytes.slice(2)),
        ndPush('\n'),
      ],
    },
    expected: [{ kind: 'line', text: '中' }, { kind: 'line', text: SMP }],
  },
  {
    name: 'strips every trailing CR instead of a single CR',
    fault: { stripAllCr: true },
    witness: { maxBytes: 64, steps: [ndPush('x\r\r\ny\r\r'), ND_FLUSH] },
    expected: [{ kind: 'line', text: 'x\r' }, { kind: 'line', text: 'y\r' }],
  },
  {
    name: 'discards unterminated pending bytes on flush',
    fault: { dropFlushPending: true },
    witness: { maxBytes: 64, steps: [ndPush('tail-without-newline'), ND_FLUSH, ndPush('second\r'), ND_FLUSH, ND_FLUSH] },
    expected: [{ kind: 'line', text: 'tail-without-newline' }, { kind: 'line', text: 'second' }],
  },
]

  it('operator NDJSON framing pins exact oversize timing byte counts CR whitespace and every UTF-8 split point', () => {
    // Given boundary counterexamples for mid-push vs newline oversize, drop resets, CR runs and whitespace-only lines
    const cases: readonly { maxBytes: number; steps: NdStep[]; expected: NdEvent[] }[] = [
      {
        maxBytes: 4,
        steps: [ndPush('ab'), ndPush(''), ndPush('cd'), ndPush('e'), ndPush('fg'), ndPush(''), ND_FLUSH, ndPush('ok\r\n'), ND_FLUSH],
        expected: [{ kind: 'oversize', bytes: 4 }, { kind: 'line', text: 'ok' }],
      },
      {
        maxBytes: 4,
        steps: [ndPush('abcde'), ndPush('fg\nhi'), ndPush('jkl'), ndPush('\nxyz\n')],
        expected: [{ kind: 'oversize', bytes: 4 }, { kind: 'oversize', bytes: 4 }, { kind: 'line', text: 'xyz' }],
      },
      {
        maxBytes: 4,
        steps: [ndPush('123456\r\nok\n12345\nz\n')],
        expected: [{ kind: 'oversize', bytes: 7 }, { kind: 'line', text: 'ok' }, { kind: 'oversize', bytes: 5 }, { kind: 'line', text: 'z' }],
      },
      {
        maxBytes: 64,
        steps: [
          ndPush('x\r\r\n\r\r\n \t x \t\n'),
          ndPush('\u00a0\n\ufeff\u2003\n'),
          ndPush('end\r\r'),
          ND_FLUSH,
          ndPush('\r'),
          ND_FLUSH,
        ],
        expected: [{ kind: 'line', text: 'x\r' }, { kind: 'line', text: ' \t x \t' }, { kind: 'line', text: 'end\r' }],
      },
      {
        maxBytes: 0,
        steps: [ndPush('\n'), ndPush('a\n'), ndPush('ab'), ndPush('\n\n'), ND_FLUSH],
        expected: [{ kind: 'oversize', bytes: 1 }, { kind: 'oversize', bytes: 0 }],
      },
      {
        maxBytes: 64,
        steps: [ndPushBytes([0x00, 0xe4, 0xb8]), ndPushBytes([0x0a])],
        expected: [{ kind: 'line', text: '\u0000\uFFFD' }],
      },
    ]
    // When running each boundary script while checking oracle state after every single push and flush
    for (const c of cases) {
      const realEvents: NdEvent[] = []
      const reader = new NdjsonLineReader(
        line => realEvents.push({ kind: 'line', text: line }),
        bytes => realEvents.push({ kind: 'oversize', bytes }),
        c.maxBytes,
      )
      for (const [i, s] of c.steps.entries()) {
        if (s.kind === 'push') reader.push(Buffer.from(s.bytes))
        else reader.flush()
        expect(realEvents).toEqual(runNdOracle(c.steps.slice(0, i + 1), c.maxBytes))
      }
      expect(realEvents).toEqual(c.expected)
      expect(runNdOracle(c.steps, c.maxBytes)).toEqual(c.expected)
    }
    // Then every two-way and three-way byte split of a CRLF UTF-8 line decodes identically with maxBytes=0 boundaries intact
    const sample = Buffer.from('A中' + SMP + 'B\r\n', 'utf8')
    const expectedSample: NdEvent[] = [{ kind: 'line', text: 'A中' + SMP + 'B' }]
    for (let i = 0; i <= sample.length; i += 1) {
      const twoWay = [ndPushBytes(Array.from(sample.subarray(0, i))), ndPushBytes(Array.from(sample.subarray(i)))]
      expect(runNdSteps(twoWay, 64)).toEqual(expectedSample)
      for (let j = i; j <= sample.length; j += 1) {
        const threeWay = [
          ndPushBytes(Array.from(sample.subarray(0, i))),
          ndPushBytes(Array.from(sample.subarray(i, j))),
          ndPushBytes(Array.from(sample.subarray(j))),
        ]
        expect(runNdSteps(threeWay, 64)).toEqual(expectedSample)
      }
    }
    const maxSized = ndPush('x'.repeat(64))
    expect(runNdSteps([maxSized, ND_FLUSH], 64)).toEqual([{ kind: 'line', text: 'x'.repeat(64) }])
    expect(runNdSteps([maxSized, ndPush('y'), ND_FLUSH], 64)).toEqual([{ kind: 'oversize', bytes: 64 }])
  })

  it('operator NDJSON raw-byte boundary PBT matches independent oracle at every step prefix', () => {
    // Given seeded raw byte streams with dense CR LF invalid UTF-8 multibyte fragments and maxBytes zero
    const report = forAll(ARB_NDJSON_RAW, ({ maxBytes, steps }) => {
      const realEvents: NdEvent[] = []
      const reader = new NdjsonLineReader(
        line => realEvents.push({ kind: 'line', text: line }),
        bytes => realEvents.push({ kind: 'oversize', bytes }),
        maxBytes,
      )
      if (!matchesOracle(runNdFaultModel(steps, maxBytes, {}), runNdOracle(steps, maxBytes))) return false
      for (const [i, s] of steps.entries()) {
        if (s.kind === 'push') reader.push(Buffer.from(s.bytes))
        else reader.flush()
        if (!matchesOracle(realEvents, runNdOracle(steps.slice(0, i + 1), maxBytes))) return false
      }
      return matchesOracle(realEvents, runNdOracle(steps, maxBytes))
    }, { seed: 0x51e4002, runs: 400 })
    // When checking the fault-model baseline itself against the reference model on all 400 generated cases
    // Then all 400 cases and every intermediate step prefix match without a counterexample
    expect(report.passed).toBe(400)
  })

  it('operator NDJSON multi-chunk assembly round-trips large UTF-8 and 2000 JSON lines through JSON.parse', () => {
    // Given 200 KB UTF-8 and JSON lines split at pseudo-random irregular offsets interleaved with oversized lines
    const maxBytes = 256 * 1024
    const bigLine = 'L'.repeat(70_000) + SMP.repeat(20_000) + CJK.repeat(10_000)
    const overNewline = 'z'.repeat(300_000)
    const records = Array.from({ length: 2000 }, (_, i) => ({
      i,
      text: 'message-' + String(i) + '-' + (i % 5 === 0 ? CJK + SMP : 'v'.repeat(i % 70)),
      ok: i % 3 !== 0,
    }))
    const jsonBody = records.map((r, i) => JSON.stringify(r) + (i % 2 === 0 ? '\r\n' : '\n')).join('')
    const combined = Buffer.from(overNewline + '\n' + bigLine + '\r\n' + jsonBody + '{"tail":true}', 'utf8')
    const rng = createPrng(0x51e4003)
    const steps: NdStep[] = []
    let pos = 0
    while (pos < combined.length) {
      const size = rng.pick([1, 2, 7, 4095, 4096, 4097, 16384, 32768])
      const next = Math.min(combined.length, pos + size)
      steps.push({ kind: 'push', bytes: Array.from(combined.subarray(pos, next)) })
      pos = next
    }
    steps.push(ND_FLUSH)
    // When decoding through the real reader and running JSON.parse on every JSON payload line
    const events = runNdSteps(steps, maxBytes)
    const oracle = runNdOracle(steps, maxBytes)
    const lines = events.filter((e): e is { kind: 'line'; text: string } => e.kind === 'line').map(e => e.text)
    const parsedTail = JSON.parse(lines[lines.length - 1] ?? 'null') as unknown
    const parsedRecords = lines.slice(1, -1).map(line => JSON.parse(line) as unknown)
    // Then every event matches the oracle, mid-push oversize reports maxBytes, and all parsed objects survive intact
    expect(matchesOracle(events, oracle)).toBe(true)
    expect(events[0]).toEqual({ kind: 'oversize', bytes: maxBytes })
    expect(lines[0]).toBe(bigLine)
    expect(lines).toHaveLength(2002)
    expect(parsedRecords).toEqual(records)
    expect(parsedTail).toEqual({ tail: true })
  })

  it('operator NDJSON faulty chunk reader mutants fail witnesses and property checks', () => {
    // Given five faulty decoders covering oversize counts drop continuation per-chunk decode CR runs and flush loss
    // When each mutant runs its targeted witness and the raw-byte property suite
    const mutantOutputs = ND_MUTANTS.map(m => ({
      mutant: m,
      real: runNdSteps(m.witness.steps, m.witness.maxBytes),
      oracle: runNdOracle(m.witness.steps, m.witness.maxBytes),
      output: runNdFaultModel(m.witness.steps, m.witness.maxBytes, m.fault),
      pbtKilled: false,
    }))
    for (const item of mutantOutputs) {
      let killed = false
      try {
        forAll(ARB_NDJSON_RAW, ({ maxBytes, steps }) => (
          matchesOracle(runNdFaultModel(steps, maxBytes, item.mutant.fault), runNdOracle(steps, maxBytes))
        ), { seed: 0x51e4004, runs: 300 })
      } catch {
        killed = true
      }
      item.pbtKilled = killed
    }
    // Then real reader and oracle agree on all witnesses while every mutant disagrees and fails PBT
    expect(runNdFaultModel([ndPush('a\r\nb'), ND_FLUSH], 8, {})).toEqual(runNdOracle([ndPush('a\r\nb'), ND_FLUSH], 8))
    for (const item of mutantOutputs) {
      expect(item.real, item.mutant.name).toEqual(item.mutant.expected)
      expect(item.oracle, item.mutant.name).toEqual(item.mutant.expected)
      expect(matchesOracle(item.output, item.mutant.expected), item.mutant.name).toBe(false)
      expect(item.pbtKilled, item.mutant.name).toBe(true)
    }
  })

interface NdPushable {
  push(chunk: Buffer): void
  flush(): void
}

type NdReaderFactory = (
  onLine: (line: string) => void,
  onOversize: (bytes: number) => void,
  maxBytes: number,
) => NdPushable

const REAL_ND_FACTORY: NdReaderFactory = (onLine, onOversize, maxBytes) => new NdjsonLineReader(onLine, onOversize, maxBytes)

class AliasingTailFaultReader implements NdPushable {
  private readonly chunks: Buffer[] = []
  private pendingBytes = 0
  private dropping = false
  private readonly onLine: (line: string) => void
  private readonly onOversize: (bytes: number) => void
  private readonly maxBytes: number

  constructor(onLine: (line: string) => void, onOversize: (bytes: number) => void, maxBytes: number) {
    this.onLine = onLine
    this.onOversize = onOversize
    this.maxBytes = maxBytes
  }

  push(chunk: Buffer): void {
    if (chunk.length === 0) return
    let start = 0
    for (;;) {
      const newline = chunk.indexOf(0x0a, start)
      if (newline < 0) {
        if (this.dropping) return
        const tailLength = chunk.length - start
        if (this.pendingBytes + tailLength > this.maxBytes) {
          this.dropping = true
          this.chunks.length = 0
          this.pendingBytes = 0
          this.onOversize(this.maxBytes)
          return
        }
        if (tailLength > 0) {
          this.chunks.push(start === 0 ? chunk : chunk.subarray(start))
          this.pendingBytes += tailLength
        }
        return
      }
      if (this.dropping) {
        this.dropping = false
        start = newline + 1
        continue
      }
      const tailLength = newline - start
      const lineLength = this.pendingBytes + tailLength
      if (lineLength > this.maxBytes) {
        this.chunks.length = 0
        this.pendingBytes = 0
        this.onOversize(lineLength)
      } else {
        let text: string
        if (this.chunks.length === 0) text = chunk.toString('utf8', start, newline)
        else {
          if (tailLength > 0) this.chunks.push(chunk.subarray(start, newline))
          text = Buffer.concat(this.chunks, lineLength).toString('utf8')
        }
        this.chunks.length = 0
        this.pendingBytes = 0
        if (text.endsWith('\r')) text = text.slice(0, -1)
        if (text.trim() !== '') this.onLine(text)
      }
      start = newline + 1
    }
  }

  flush(): void {
    if (this.dropping) {
      this.dropping = false
      this.chunks.length = 0
      this.pendingBytes = 0
      return
    }
    if (this.pendingBytes === 0) return
    const lineBuffer = this.chunks.length === 1 ? this.chunks[0] : Buffer.concat(this.chunks, this.pendingBytes)
    this.chunks.length = 0
    this.pendingBytes = 0
    let text = lineBuffer.toString('utf8')
    if (text.endsWith('\r')) text = text.slice(0, -1)
    if (text.trim() !== '') this.onLine(text)
  }
}

const ALIAS_ND_FACTORY: NdReaderFactory = (onLine, onOversize, maxBytes) => new AliasingTailFaultReader(onLine, onOversize, maxBytes)

interface NdMutItem { step: NdStep; fill: number | null }

function runNdMutItems(makeReader: NdReaderFactory, maxBytes: number, items: readonly NdMutItem[]): { events: NdEvent[]; perStepMatch: boolean } {
  const events: NdEvent[] = []
  const reader = makeReader(
    line => events.push({ kind: 'line', text: line }),
    bytes => events.push({ kind: 'oversize', bytes }),
    maxBytes,
  )
  let perStepMatch = true
  for (const [i, item] of items.entries()) {
    if (item.step.kind === 'flush') reader.flush()
    else {
      const pad = (i * 5) % 9
      const payload = Buffer.from(item.step.bytes)
      const scratch = Buffer.alloc(pad + payload.length + 4, 0x41)
      payload.copy(scratch, pad)
      reader.push(scratch.subarray(pad, pad + payload.length))
      if (item.fill !== null) scratch.fill(item.fill)
    }
    const prefix = items.slice(0, i + 1).map(entry => entry.step)
    if (!matchesOracle(events, runNdOracle(prefix, maxBytes))) perStepMatch = false
  }
  return { events, perStepMatch }
}

function checkNdSnapshotProperty(makeReader: NdReaderFactory, maxBytes: number, steps: readonly NdStep[]): boolean {
  const realEvents: NdEvent[] = []
  const model = makeNdModel(maxBytes)
  const reader = makeReader(
    line => realEvents.push({ kind: 'line', text: line }),
    bytes => realEvents.push({ kind: 'oversize', bytes }),
    maxBytes,
  )
  for (const [i, s] of steps.entries()) {
    if (s.kind === 'flush') {
      reader.flush()
      model.flush()
    } else {
      const pad = (i * 7) % 11
      const payload = Buffer.from(s.bytes)
      const scratch = Buffer.alloc(pad + payload.length + 6, 0x41)
      payload.copy(scratch, pad)
      reader.push(scratch.subarray(pad, pad + payload.length))
      const mode = i % 4
      if (mode === 0) scratch.fill(0x0a)
      else if (mode === 1) scratch.fill(0x0d)
      else if (mode === 2) {
        for (let k = 0; k < scratch.length; k += 1) scratch[k] = (scratch[k] ?? 0) ^ 0xff
      }
      model.push(s.bytes)
    }
    if (!matchesOracle(realEvents, model.events)) return false
  }
  return matchesOracle(realEvents, runNdOracle(steps, maxBytes))
}

  it('operator NDJSON snapshots pushed tails before caller buffer mutation across multiple tails and flush', () => {
    // Given multi-tail scripts whose backing scratch buffers (including pushed subarray slices) are overwritten after push
    const items1: readonly NdMutItem[] = [
      { step: ndPush('ab'), fill: 0x0a },
      { step: ndPush('cd'), fill: 0x0a },
      { step: ndPush('ef\r'), fill: 0x20 },
      { step: ndPush('\npartial'), fill: 0x0a },
      { step: ND_FLUSH, fill: null },
      { step: ndPush('after'), fill: 0x0a },
      { step: ND_FLUSH, fill: null },
    ]
    const expected1: NdEvent[] = [{ kind: 'line', text: 'abcdef' }, { kind: 'line', text: 'partial' }, { kind: 'line', text: 'after' }]
    const items2: readonly NdMutItem[] = [
      { step: ndPush('ab'), fill: 0x0a },
      { step: ndPush('cdef'), fill: 0x0a },
      { step: ndPush('zz'), fill: 0x0a },
      { step: ndPush('\nok\n'), fill: 0x0a },
      { step: ndPush('tail'), fill: 0x0a },
      { step: ND_FLUSH, fill: null },
    ]
    const expected2: NdEvent[] = [{ kind: 'oversize', bytes: 4 }, { kind: 'line', text: 'ok' }, { kind: 'line', text: 'tail' }]
    // When pushing real and aliasing readers over those scripts while mutating caller buffers immediately after each push
    const real1 = runNdMutItems(REAL_ND_FACTORY, 32, items1)
    const real2 = runNdMutItems(REAL_ND_FACTORY, 4, items2)
    const alias1 = runNdMutItems(ALIAS_ND_FACTORY, 32, items1)
    // Then snapshot reader matches exact events at every step while the aliasing mutant diverges on fake newline injection
    expect(real1.perStepMatch).toBe(true)
    expect(real1.events).toEqual(expected1)
    expect(real2.perStepMatch).toBe(true)
    expect(real2.events).toEqual(expected2)
    expect(alias1.perStepMatch).toBe(false)
    expect(matchesOracle(alias1.events, expected1)).toBe(false)
  })

  it('operator NDJSON snapshot tails hold during reentrant push and callback-time buffer writes', () => {
    // Given callback scripts that push and then mutate reentrant buffers, overwrite unread outer chunk bytes, and overwrite prior tails
    const runReentrantLine = (makeReader: NdReaderFactory): NdEvent[] => {
      const events: NdEvent[] = []
      let bufMain: Buffer | undefined
      const reader = makeReader(
        (text) => {
          events.push({ kind: 'line', text })
          if (events.length === 1) {
            const reBuf = Buffer.from('RE-')
            reader.push(reBuf)
            reBuf.fill(0x59)
            bufMain?.fill(0x5a, 6)
          }
        },
        bytes => events.push({ kind: 'oversize', bytes }),
        32,
      )
      const bufTail = Buffer.from('pre-')
      reader.push(bufTail)
      bufTail.fill(0x58)
      bufMain = Buffer.from('L1\nL2\nmid')
      reader.push(bufMain)
      bufMain.fill(0x21, 6)
      reader.flush()
      return events
    }
    const runReentrantOversize = (makeReader: NdReaderFactory): NdEvent[] => {
      const events: NdEvent[] = []
      let reentered = false
      const reader = makeReader(
        line => events.push({ kind: 'line', text: line }),
        (bytes) => {
          events.push({ kind: 'oversize', bytes })
          if (bytes === 4 && !reentered) {
            reentered = true
            const re = Buffer.from('dropme\ninner\n')
            reader.push(re)
            re.fill(0x5a)
          }
        },
        4,
      )
      const a = Buffer.from('ab')
      reader.push(a)
      a.fill(0x0a)
      const b = Buffer.from('cdefg')
      reader.push(b)
      b.fill(0x0a)
      reader.flush()
      return events
    }
    const expectedReentrantLine: NdEvent[] = [{ kind: 'line', text: 'pre-L1' }, { kind: 'line', text: 'RE-L2' }, { kind: 'line', text: 'ZZZ' }]
    const expectedReentrantOversize: NdEvent[] = [{ kind: 'oversize', bytes: 4 }, { kind: 'oversize', bytes: 5 }]
    // When running real and aliasing readers on both reentrant mutation scripts
    const realLine = runReentrantLine(REAL_ND_FACTORY)
    const realOver = runReentrantOversize(REAL_ND_FACTORY)
    const aliasLine = runReentrantLine(ALIAS_ND_FACTORY)
    // Then real reader matches the original 5d6b9444c outputs and aliasing reader is rejected on mutated tail snapshot
    expect(realLine).toEqual(expectedReentrantLine)
    expect(realOver).toEqual(expectedReentrantOversize)
    expect(matchesOracle(aliasLine, expectedReentrantLine)).toBe(false)
  })

  it('operator NDJSON snapshot property survives post-push buffer mutation and kills aliasing mutants', () => {
    // Given 500 seeded raw-byte scripts whose pushed subarray slices are overwritten with LF CR or inverted bytes after push
    const report = forAll(ARB_NDJSON_RAW, ({ maxBytes, steps }) => checkNdSnapshotProperty(REAL_ND_FACTORY, maxBytes, steps), {
      seed: 0x51e4005,
      runs: 500,
    })
    let aliasKilled = false
    try {
      forAll(ARB_NDJSON_RAW, ({ maxBytes, steps }) => checkNdSnapshotProperty(ALIAS_ND_FACTORY, maxBytes, steps), {
        seed: 0x51e4005,
        runs: 300,
      })
    } catch {
      aliasKilled = true
    }
    // When running the identical snapshot property against the reference model and against the aliasing reader
    // Then every real reader run matches snapshot oracle events at every step and the aliasing mutant fails the property
    expect(report.passed).toBe(500)
    expect(aliasKilled).toBe(true)
  })

const TOOL_STATUS_MAP = new Map<string, string>([
  ['pending', 'pending'],
  ['in_progress', 'in_progress'], ['inProgress', 'in_progress'], ['running', 'in_progress'], ['started', 'in_progress'],
  ['completed', 'completed'], ['ok', 'completed'], ['done', 'completed'], ['success', 'completed'],
  ['failed', 'failed'], ['error', 'failed'], ['cancelled', 'failed'], ['canceled', 'failed'], ['interrupted', 'failed'], ['declined', 'failed'],
])

function statusRef(value: unknown): string {
  return typeof value === 'string' ? (TOOL_STATUS_MAP.get(value) ?? 'unknown') : 'unknown'
}

const PERM_KIND_POOL: readonly HarnessPermissionKind[] = [
  'allow_once', 'allow_once', 'allow_once', 'allow_always', 'allow_always', 'reject_once', 'reject_always',
]

function choiceRef(options: readonly HarnessPermissionOption[]): boolean {
  let once = 0
  let always = 0
  for (const o of options) {
    if (o.kind === 'allow_once') once += 1
    else if (o.kind === 'allow_always') always += 1
  }
  return once > 1 || always > 1
}

function pickRef(options: readonly HarnessPermissionOption[]): HarnessPermissionOption | undefined {
  if (choiceRef(options)) return undefined
  for (const o of options) if (o.kind === 'allow_once') return o
  for (const o of options) if (o.kind === 'allow_always') return o
  return undefined
}

interface DriverHelperCase { raw: unknown; options: HarnessPermissionOption[] }

const ARB_DRIVER_HELPERS: Arbitrary<DriverHelperCase> = {
  generate(rng) {
    const strings = ['pending', 'in_progress', 'inProgress', 'running', 'started', 'completed', 'ok', 'done', 'success', 'failed', 'error', 'cancelled', 'canceled', 'interrupted', 'declined', 'Pending', 'Completed', 'in-progress', 'done ', '', '-', 'a'.repeat(300), CJK, SMP]
    const nonStrings: unknown[] = [undefined, null, 0, -1, Number.MAX_SAFE_INTEGER, true, false, {}, [], ['ok']]
    const raw = rng.bool(0.8) ? rng.pick(strings) : rng.pick(nonStrings)
    const n = rng.int(0, 7)
    const options: HarnessPermissionOption[] = []
    for (let i = 0; i < n; i += 1) {
      const optionId = rng.pick(['o0', 'o1', '-x', '', CJK, SMP])
      options.push({ optionId, name: 'n' + String(i), kind: rng.pick(PERM_KIND_POOL) })
    }
    return { raw, options }
  },
  shrink(value) {
    const out: DriverHelperCase[] = []
    for (const options of shrinkList(value.options)) out.push({ raw: value.raw, options })
    if (typeof value.raw === 'string') {
      for (const raw of shrinkCodePoints(value.raw)) out.push({ raw, options: value.options })
    }
    return out
  },
}

  it('operator classifying tool status and auto permission options matches canonical mapping and choice refusal', () => {
    // Given random tool status tokens and permission option lists with duplicate allow kinds
    const mutant1 = (value: unknown): string => typeof value === 'string' ? (TOOL_STATUS_MAP.get(value.toLowerCase()) ?? 'unknown') : 'unknown'
    const mutant2 = (options: readonly HarnessPermissionOption[]): HarnessPermissionOption | undefined => options.find(o => o.kind === 'allow_once' || o.kind === 'allow_always')
    const wRaw = 'Completed'
    const oA: HarnessPermissionOption = { optionId: 'a', name: 'A', kind: 'allow_once' }
    const oB: HarnessPermissionOption = { optionId: 'b', name: 'B', kind: 'allow_once' }
    const wOpts = [oA, oB]
    // When running 200 random cases against independent mapping and selection oracles
    const report = forAll(ARB_DRIVER_HELPERS, ({ raw, options }) => {
      expect(matchesOracle(harnessToolStatus(raw), statusRef(raw))).toBe(true)
      const picked = pickAutoPermissionOption(options)
      const expPick = pickRef(options)
      if (expPick === undefined) expect(picked).toBe(undefined)
      else expect(picked).toBe(expPick)
      expect(matchesOracle(picked, expPick)).toBe(true)
      expect(isPermissionChoice(options)).toBe(choiceRef(options))
      if (picked !== undefined) expect(isPermissionChoice(options)).toBe(false)
    }, { seed: 0x51e5001, runs: 200 })
    // Then all 200 runs match and both faulty classifiers are refuted on boundary witnesses
    expect(report.passed).toBe(200)
    expect(harnessToolStatus('ok')).toBe('completed')
    expect(harnessToolStatus('inProgress')).toBe('in_progress')
    expect(harnessToolStatus('canceled')).toBe('failed')
    expect(harnessToolStatus('Pending')).toBe('unknown')
    expect(harnessToolStatus(123)).toBe('unknown')
    expect(matchesOracle(mutant1(wRaw), statusRef(wRaw))).toBe(false)
    expect(matchesOracle(mutant2(wOpts), pickRef(wOpts))).toBe(false)
    expect(pickAutoPermissionOption(wOpts)).toBe(undefined)
    expect(isPermissionChoice(wOpts)).toBe(true)
    expect(pickAutoPermissionOption([{ optionId: 'r', name: 'R', kind: 'reject_once' }])).toBe(undefined)
  })

function settingsModel(value: unknown, limitDepth = 16): boolean {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  if (settingsTreeUnsafe(value, 0, limitDepth)) return false
  try {
    const text = JSON.stringify(value)
    return typeof text === 'string' && Buffer.byteLength(text, 'utf8') <= 32768
  } catch {
    return false
  }
}

function nestSettings(levels: number): Record<string, unknown> {
  let cur: Record<string, unknown> = { v: 'ok' }
  for (let i = 1; i < levels; i += 1) cur = { v: cur }
  return cur
}

function genSettingsValue(rng: Prng, depth: number): unknown {
  const branch = rng.int(0, 9)
  if (depth >= 18 || branch <= 2) {
    return rng.pick(['', ' ', 'x', CJK, SMP, '__proto__', null, true, false, 0, -3, Number.MAX_SAFE_INTEGER])
  }
  if (branch === 3 && rng.bool(0.25)) return CJK.slice(0, 1).repeat(rng.pick([8000, 10900, 10930, 11000]))
  if (branch <= 5) {
    const n = rng.int(0, 4)
    return Array.from({ length: n }, () => genSettingsValue(rng, depth + 1))
  }
  const out: Record<string, unknown> = {}
  const keys = rng.int(0, 4)
  for (let i = 0; i < keys; i += 1) {
    const key = rng.pick(['a', 'b', 'constructor', 'prototype', CJK, 'k' + String(i)])
    out[key] = genSettingsValue(rng, depth + 1)
  }
  if (rng.bool(0.2)) Object.defineProperty(out, '__proto__', { value: genSettingsValue(rng, depth + 1), enumerable: true, writable: true, configurable: true })
  return out
}

const ARB_SETTINGS: Arbitrary<unknown> = {
  generate(rng) {
    if (rng.bool(0.14)) return nestSettings(rng.int(14, 18))
    if (rng.bool(0.12)) return { blob: rng.pick(['a', '\u4e2d', SMP]).repeat(rng.int(4000, 12000)) }
    return genSettingsValue(rng, 0)
  },
  shrink(value) {
    if (typeof value === 'string') return shrinkCodePoints(value)
    if (Array.isArray(value)) return shrinkList(value)
    if (typeof value === 'object' && value !== null) {
      const out: unknown[] = [{}]
      for (const k of Object.keys(value)) out.push({ ...(value as Record<string, unknown>), [k]: null })
      return out
    }
    return []
  },
}


function settingsTreeUnsafe(node: unknown, depth: number, limit = 16): boolean {
  if (depth > limit) return true
  if (node === null || typeof node !== 'object') return false
  if (Array.isArray(node)) {
    for (const item of node) if (settingsTreeUnsafe(item, depth + 1, limit)) return true
    return false
  }
  for (const key of Object.keys(node)) {
    if (key === '__proto__') return true
    if (settingsTreeUnsafe((node as Record<string, unknown>)[key], depth + 1, limit)) return true
  }
  return false
}

  it('operator validating harness settings JSON objects enforces byte cap depth 16 and proto pollution ban', () => {
    // Given nested settings objects with proto keys, deep chains and multibyte payloads around byte caps
    const mutant1 = (value: unknown): boolean => settingsModel(value, 15)
    const mutant2 = (value: unknown): boolean => {
      if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
      if (settingsTreeUnsafe(value, 0, 16)) return false
      const text = JSON.stringify(value)
      return typeof text === 'string' && text.length <= 32768
    }
    const wDepth16 = nestSettings(16)
    const wDepth17 = nestSettings(17)
    const wBytes: Record<string, unknown> = { blob: SMP.repeat(9000) }
    // When checking isValidHarnessSettings and its consistency with gateHarnessDraft
    const report = forAll(ARB_SETTINGS, (value) => {
      const expected = settingsModel(value)
      expect(matchesOracle(isValidHarnessSettings(value), expected)).toBe(true)
      const draft = { name: 'S', adapter: 'claude-code', settings: value }
      const gated = gateHarnessDraft(draft)
      expect('value' in gated).toBe(expected)
    }, { seed: 0x51e6001, runs: 200 })
    const circular: Record<string, unknown> = {}
    circular.self = circular
    // Then all 200 runs match and exact depth, byte and prototype boundary witnesses hold
    expect(report.passed).toBe(200)
    expect(isValidHarnessSettings(wDepth16)).toBe(true)
    expect(isValidHarnessSettings(wDepth17)).toBe(false)
    expect(matchesOracle(mutant1(wDepth16), settingsModel(wDepth16))).toBe(false)
    expect(matchesOracle(mutant2(wBytes), settingsModel(wBytes))).toBe(false)
    expect(isValidHarnessSettings(wBytes)).toBe(false)
    expect(isValidHarnessSettings({ blob: 'x'.repeat(32757) })).toBe(true)
    expect(isValidHarnessSettings({ blob: 'x'.repeat(32758) })).toBe(false)
    expect(isValidHarnessSettings({ constructor: 'ok', prototype: 1 })).toBe(true)
    expect(isValidHarnessSettings(Object.fromEntries([['__proto__', { a: 1 }]]))).toBe(false)
    expect(isValidHarnessSettings([1, 2])).toBe(false)
    expect(isValidHarnessSettings(null)).toBe(false)
    expect(isValidHarnessSettings(circular)).toBe(false)
    expect(isValidHarnessSettings({ big: BigInt(1) })).toBe(false)
  })

const RESERVED_TOOL_SET = new Set(['subagent', 'subagent_fork', 'list_subagent_models', 'send_message', 'wait_agent', 'interrupt_agent'])
const PERM_MODE_SET = new Set(['auto', 'manual'])
const DRAFT_ALLOWED_SET = new Set(['id', 'name', 'adapter', 'description', 'enabled', 'command', 'model', 'reasoningEffort', 'cliProfile', 'settingsPath', 'settings', 'appDataDir', 'agent', 'sessionMode', 'authMethod', 'args', 'env', 'cwd', 'transport', 'sshHost', 'timeoutMs', 'permissions'])

function isHarnessIdModel(v: unknown): v is string {
  if (typeof v !== 'string' || v.length < 1 || v.length > 48) return false
  const alnum = (c: number): boolean => (c >= 97 && c <= 122) || (c >= 48 && c <= 57)
  if (!alnum(v.charCodeAt(0)) || !alnum(v.charCodeAt(v.length - 1))) return false
  for (let i = 1; i < v.length - 1; i += 1) {
    const c = v.charCodeAt(i)
    if (!alnum(c) && c !== 45) return false
  }
  return true
}

function isCliProfileModel(v: string): boolean {
  if (v.length < 1 || v.length > 64) return false
  for (let i = 0; i < v.length; i += 1) {
    const c = v.charCodeAt(i)
    if (!((c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c === 95 || c === 45)) return false
  }
  return true
}

type TextCheck = { v: string | undefined } | { reason: string }

function refTextField(value: unknown, field: string, max: number): TextCheck {
  if (value === undefined) return { v: undefined }
  if (typeof value !== 'string') return { reason: 'the ' + field + ' must be text' }
  if (value.length > max) return { reason: 'the ' + field + ' is ' + String(value.length) + ' characters and the cap is ' + String(max) }
  const t = value.trim()
  return { v: t === '' ? undefined : t }
}

function isPlainRec(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

interface DraftHeadOk {
  ok: true; idVal: string | undefined; name: string; adapter: string; descVal: string | undefined; cliVal: string | undefined
}
interface ReasonFail { ok: false; reason: string }
const draftFail = (reason: string): ReasonFail => ({ ok: false, reason })

function gateDraftHead(d: Record<string, unknown>): DraftHeadOk | ReasonFail {
  const unknownKeys = Object.keys(d).filter(k => !DRAFT_ALLOWED_SET.has(k))
  if (unknownKeys.length > 0) {
    const names = unknownKeys.slice(0, 3).map(k => k.length > 24 ? k.slice(0, 24) + '...' : k)
    return draftFail('the harness draft carries a field this Host does not accept: ' + names.join(', '))
  }
  if (typeof d.name !== 'string') return draftFail('the name must be text')
  const name = d.name.trim()
  if (name === '') return draftFail('the name must not be blank')
  if (name.length > 120) return draftFail('the name is ' + String(name.length) + ' characters and the cap is 120')
  if (name.includes(NUL)) return draftFail('the name must not contain a NUL byte')
  let idVal: string | undefined
  if (d.id !== undefined) {
    if (!isHarnessIdModel(d.id)) return draftFail('the harness id must be a lowercase id of at most 48 characters')
    const tool = 'subagent_' + d.id.replaceAll('-', '_')
    if (RESERVED_TOOL_SET.has(tool)) return draftFail('the harness id "' + d.id + '" derives the reserved tool name "' + tool + '"')
    idVal = d.id
  }
  if (typeof d.adapter !== 'string') return draftFail('the adapter must be text')
  const adapter = d.adapter.trim()
  if (adapter === '') return draftFail('the adapter must not be blank')
  if (adapter.includes(NUL)) return draftFail('the adapter must not contain a NUL byte')
  if (adapter.length > 64) return draftFail('the adapter is ' + String(adapter.length) + ' characters and the cap is 64')
  if (d.enabled !== undefined && typeof d.enabled !== 'boolean') return draftFail('the enabled flag must be a boolean')
  const desc = refTextField(d.description, 'description', 2000)
  if ('reason' in desc) return draftFail(desc.reason)
  if (desc.v !== undefined && desc.v.includes(NUL)) return draftFail('the description must not contain a NUL byte')
  const cli = refTextField(d.cliProfile, 'CLI profile', 200)
  if ('reason' in cli) return draftFail(cli.reason)
  if (cli.v !== undefined && !isCliProfileModel(cli.v)) return draftFail('CLI profile must be 1-64 letters, digits, underscores or hyphens (no dots or path separators)')
  return { ok: true, idVal, name, adapter, descVal: desc.v, cliVal: cli.v }
}


type DraftFault = 'allow-missing-ssh' | 'keep-local-ssh' | undefined

function gateDraftModel(value: unknown, fault?: DraftFault): Record<string, unknown> {
  if (!isPlainRec(value)) return { reason: 'the harness draft must be an object' }
  const head = gateDraftHead(value)
  if (!head.ok) return { reason: head.reason }
  let envOut: Record<string, string> | undefined
  if (value.env !== undefined) {
    if (!isPlainRec(value.env)) return { reason: 'the env must be an object of KEY=VALUE text' }
    const keys = Object.keys(value.env)
    if (keys.length > 64) return { reason: 'the env carries ' + String(keys.length) + ' entries and the cap is 64' }
    envOut = {}
    for (const key of keys) {
      if (!isEnvName(key)) return { reason: 'the env key "' + key + '" is not a variable name' }
      const entry = value.env[key]
      if (typeof entry !== 'string' || entry.length > 4000) return { reason: 'each env value must be text of at most 4000 characters' }
      if (entry.includes(NUL)) return { reason: 'an env value must not contain a NUL byte' }
      Object.defineProperty(envOut, key, { value: entry, enumerable: true, writable: true, configurable: true })
    }
  }
  const transport = value.transport === undefined ? 'local' : value.transport
  if (transport !== 'local' && transport !== 'ssh') return { reason: 'the transport must be local or ssh' }
  const ssh = refTextField(value.sshHost, 'ssh host', 200)
  if ('reason' in ssh) return { reason: ssh.reason }
  if (ssh.v !== undefined && ssh.v.includes(NUL)) return { reason: 'the ssh host must not contain a NUL byte' }
  if (transport === 'ssh' && ssh.v === undefined && fault !== 'allow-missing-ssh') return { reason: 'an ssh harness names one dsh-ssh host alias' }
  if (value.timeoutMs !== undefined && (typeof value.timeoutMs !== 'number' || !Number.isInteger(value.timeoutMs) || value.timeoutMs < 1000 || value.timeoutMs > 86400000)) {
    return { reason: 'the timeout must be a whole number of milliseconds between 1000 and 86400000' }
  }
  if (value.permissions !== undefined && (typeof value.permissions !== 'string' || !PERM_MODE_SET.has(value.permissions))) {
    return { reason: 'the permissions must be one of auto, manual' }
  }
  return {
    value: {
      ...(head.idVal === undefined ? {} : { id: head.idVal }),
      name: head.name,
      adapter: head.adapter,
      ...(head.descVal === undefined ? {} : { description: head.descVal }),
      enabled: value.enabled === undefined ? true : value.enabled,
      ...(head.cliVal === undefined ? {} : { cliProfile: head.cliVal }),
      ...(envOut === undefined ? {} : { env: envOut }),
      transport,
      ...((transport === 'ssh' || fault === 'keep-local-ssh') && ssh.v !== undefined ? { sshHost: ssh.v } : {}),
      ...(value.timeoutMs === undefined ? {} : { timeoutMs: value.timeoutMs }),
      ...(value.permissions === undefined ? {} : { permissions: value.permissions }),
    },
  }
}

const ARB_GATE_DRAFT: Arbitrary<unknown> = {
  generate(rng) {
    if (rng.bool(0.08)) return rng.pick<unknown>([null, [], 42, 'draft', undefined, true])
    const d: Record<string, unknown> = {}
    d.name = rng.pick(['N', '  Name  ', '', '   ', 'a'.repeat(120), 'b'.repeat(121), 'a'.repeat(120) + NUL, CJK, SMP, 123, undefined])
    if (rng.bool(0.92)) d.adapter = rng.pick(['claude-code', ' agy ', '', '  ', 'x' + NUL, 'a'.repeat(64), 'b'.repeat(65) + NUL, 'c'.repeat(65), 7, undefined])
    if (rng.bool(0.3)) d.id = rng.pick(['ok-id', 'a', 'fork', 'a--b', 'a-', '-a', 'A', 'a'.repeat(48), 'a'.repeat(49), 'subagent_fork'])
    if (rng.bool(0.25)) d.enabled = rng.pick<unknown>([true, false, undefined, 'true', 0, null])
    if (rng.bool(0.25)) d.description = rng.pick<unknown>([undefined, '  hi  ', '   ', NUL, 'a'.repeat(2001), 5])
    if (rng.bool(0.25)) d.cliProfile = rng.pick<unknown>([undefined, 'deep-review_2', '-work_1', 'foo.bar', 'a/b', '', 'a'.repeat(64), 'a'.repeat(65), 'x' + NUL])
    if (rng.bool(0.35)) {
      const pairs: Array<[string, unknown]> = []
      const n = rng.int(0, 4)
      for (let i = 0; i < n; i += 1) {
        const k = rng.pick(['PATH', '__proto__', '_X', '1A', 'A B', '', 'A-B'])
        pairs.push([k, rng.pick<unknown>(['ok', '', ' ' + NUL, 'v'.repeat(4001), 42])])
      }
      d.env = Object.fromEntries(pairs)
    }
    if (rng.bool(0.35)) d.transport = rng.pick<unknown>(['local', 'ssh', 'ftp', undefined, null, 1])
    if (rng.bool(0.35)) d.sshHost = rng.pick<unknown>([undefined, 'dev', '  dev  ', '  ', 'h' + NUL, 'a'.repeat(201), 9])
    if (rng.bool(0.3)) d.timeoutMs = rng.pick<unknown>([undefined, 1000, 999, 86400000, 86400001, 0, -5, 1.5, Number.MAX_SAFE_INTEGER, Number.NaN])
    if (rng.bool(0.2)) d.permissions = rng.pick<unknown>([undefined, 'auto', 'manual', 'AUTO', '', 1])
    if (rng.bool(0.2)) {
      const pool = ['extra', 'extra0', 'x'.repeat(30), 'extra2']
      const chosen = new Set<string>()
      const count = rng.int(1, 4)
      for (let i = 0; i < count; i += 1) chosen.add(rng.pick(pool))
      for (const k of chosen) d[k] = 1
    }
    return d
  },
  shrink(value) {
    if (!isPlainRec(value)) return [{}]
    return shrinkList(Object.keys(value)).map(keys => Object.fromEntries(keys.map(k => [k, value[k]])))
  },
}

  it('operator gating harness profile drafts validates field limits exact precedence and ssh transport settings', () => {
    // Given mixed valid and hostile profile drafts with boundary lengths, NUL bytes, unknown fields and env maps
    const wSshMissing = { name: 'N', adapter: 'a', transport: 'ssh' }
    const wLocalHost = { name: 'N', adapter: 'a', transport: 'local', sshHost: 'dev' }
    const mutant1 = (input: unknown): unknown => gateDraftModel(input, 'allow-missing-ssh')
    const mutant2 = (input: unknown): unknown => gateDraftModel(input, 'keep-local-ssh')
    // When comparing gateHarnessDraft against the full restricted-field oracle across 200 runs
    const report = forAll(ARB_GATE_DRAFT, (input) => {
      expect(matchesOracle(gateHarnessDraft(input), gateDraftModel(input))).toBe(true)
    }, { seed: 0x51e7001, runs: 200 })
    const protoEnv = gateHarnessDraft({ name: 'N', adapter: 'a', env: Object.fromEntries([['__proto__', 'abc'], ['PATH', '/bin']]) })
    // Then all 200 runs match, proto env keys survive as own properties and faulty transport rules are refuted
    expect(report.passed).toBe(200)
    expect(matchesOracle(gateHarnessDraft(wSshMissing), gateDraftModel(wSshMissing))).toBe(true)
    expect(matchesOracle(mutant1(wSshMissing), gateDraftModel(wSshMissing))).toBe(false)
    expect(matchesOracle(mutant2(wLocalHost), gateDraftModel(wLocalHost))).toBe(false)
    expect(gateHarnessDraft({ name: 'N', adapter: 'a', id: 'fork' })).toEqual({ reason: 'the harness id "fork" derives the reserved tool name "subagent_fork"' })
    expect('sshHost' in (gateHarnessDraft(wLocalHost) as { value: Record<string, unknown> }).value).toBe(false)
    expect('value' in protoEnv).toBe(true)
    if ('value' in protoEnv) {
      expect(Object.keys(protoEnv.value.env ?? {})).toHaveLength(2)
      expect(protoEnv.value.env?.['__proto__']).toBe('abc')
    }
    expect(gateHarnessDraft({ name: 'a'.repeat(121) + NUL, adapter: 'b'.repeat(65) + NUL })).toEqual({
      reason: 'the name is 122 characters and the cap is 120',
    })
    expect(gateHarnessDraft({ name: 'ok', adapter: 'b'.repeat(65) + NUL })).toEqual({
      reason: 'the adapter must not contain a NUL byte',
    })
  })

const LIVE_FIELDS = ['id', 'callId', 'parentSessionId', 'runId', 'profileId'] as const
const LIVE_FIELD_SET = new Set<string>(LIVE_FIELDS)

function isOpaqueHandleModel(v: unknown): v is string {
  if (typeof v !== 'string' || v.length === 0 || v.length > 256) return false
  for (let i = 0; i < v.length; i += 1) {
    const code = v.charCodeAt(i)
    if (code < 32 || code === 127) return false
  }
  return true
}

function liveQueryModel(search: string, lastWins = false): unknown {
  const raw = search.startsWith('?') ? search.slice(1) : search
  if (raw === '') return {}
  const params = new URLSearchParams(raw)
  for (const key of params.keys()) if (!LIVE_FIELD_SET.has(key)) return undefined
  const out: Record<string, string> = {}
  let matched = false
  for (const f of LIVE_FIELDS) {
    const values = params.getAll(f)
    if (values.length === 0) continue
    const v = lastWins ? values[values.length - 1]! : (params.get(f) as string)
    if (!isOpaqueHandleModel(v)) return undefined
    out[f] = v
    matched = true
  }
  return matched ? out : undefined
}

function messageBodyModel(value: unknown, trimText = false): unknown {
  if (!isPlainRec(value)) return undefined
  const allowed = new Set(['id', 'text'])
  for (const k of Object.keys(value)) if (!allowed.has(k)) return undefined
  if (!isOpaqueHandleModel(value.id)) return undefined
  if (typeof value.text !== 'string' || value.text.length > 32000 || value.text.trim() === '') return undefined
  return { id: value.id, text: trimText ? value.text.trim() : value.text }
}

interface ParseCase { search: string; msg: Record<string, unknown> }

const ARB_PARSE_CASE: Arbitrary<ParseCase> = {
  generate(rng) {
    const keys = ['id', 'callId', 'parentSessionId', 'runId', 'profileId', 'unknownKey']
    const vals = ['s1', ' ', '  ', '', 'a b', CJK, SMP, '-', '0', 'x'.repeat(256), 'z'.repeat(257), 'nul' + NUL, 'del' + String.fromCharCode(127), 'tab' + String.fromCharCode(9)]
    const pairs: string[] = []
    const count = rng.int(0, 5)
    for (let i = 0; i < count; i += 1) {
      const k = rng.bool(0.88) ? rng.pick(keys.slice(0, 5)) : rng.pick(['sessionId', 'foo'])
      pairs.push(encodeURIComponent(k) + '=' + encodeURIComponent(rng.pick(vals)))
    }
    const prefix = rng.bool(0.7) ? '?' : ''
    const joiner = rng.bool(0.85) ? '&' : '&&'
    const search = count === 0 && rng.bool(0.5) ? rng.pick(['?', '', '?&&', '&']) : prefix + pairs.join(joiner)
    const msg: Record<string, unknown> = {}
    if (rng.bool(0.92)) msg.id = rng.pick<unknown>(['s1', '  ', '', 'a b', CJK, SMP, 'x'.repeat(256), 'x'.repeat(257), NUL, String.fromCharCode(127), 1, null, undefined])
    if (rng.bool(0.92)) msg.text = rng.pick<unknown>(['  hi  ', '', '   ', '\n\thi\n', CJK + SMP, 'x'.repeat(32000), 'y'.repeat(32001), 42, null, undefined])
    if (rng.bool(0.15)) msg.extra = 1
    return { search, msg }
  },
  shrink(value) {
    const out: ParseCase[] = []
    for (const search of shrinkCodePoints(value.search)) out.push({ ...value, search })
    for (const msg of shrinkList(Object.keys(value.msg)).map(keys => Object.fromEntries(keys.map(k => [k, value.msg[k]])))) out.push({ ...value, msg })
    return out
  },
}

  it('operator parsing live session queries and message bodies enforces allowlists handle control bans and exact text', () => {
    // Given query strings with duplicate keys, encodings, control characters and message bodies with extra fields
    const mutant1 = (search: string): unknown => liveQueryModel(search, true)
    const mutant2 = (value: unknown): unknown => messageBodyModel(value, true)
    // When checking both parsers against independent reference parsers across 200 runs
    const report = forAll(ARB_PARSE_CASE, ({ search, msg }) => {
      expect(matchesOracle(parseHarnessLiveQuery(search), liveQueryModel(search))).toBe(true)
      expect(matchesOracle(parseHarnessMessageBody(msg), messageBodyModel(msg))).toBe(true)
    }, { seed: 0x51e8001, runs: 200 })
    // Then all 200 runs match and last-wins or text-trimming mutants are refuted on exact witnesses
    expect(report.passed).toBe(200)
    expect(parseHarnessLiveQuery('?id=first&id=second')).toEqual({ id: 'first' })
    expect(matchesOracle(mutant1('?id=first&id=second'), liveQueryModel('?id=first&id=second'))).toBe(false)
    expect(parseHarnessLiveQuery('?&&')).toBe(undefined)
    expect(parseHarnessLiveQuery('?')).toEqual({})
    expect(parseHarnessLiveQuery('')).toEqual({})
    expect(parseHarnessLiveQuery('?id=a%20b')).toEqual({ id: 'a b' })
    expect(parseHarnessLiveQuery('?id=')).toBe(undefined)
    const wMsg = { id: 's1', text: '  hello  ' }
    expect(parseHarnessMessageBody(wMsg)).toEqual({ id: 's1', text: '  hello  ' })
    expect(matchesOracle(mutant2(wMsg), messageBodyModel(wMsg))).toBe(false)
    expect(parseHarnessMessageBody({ id: 's1', text: '   ' })).toBe(undefined)
    expect(parseHarnessMessageBody({ id: 's1', text: 'hi', id2: 1 })).toBe(undefined)
  })

interface PairIds { id: string; name: string }

function makeTeamT(id: string, name: string, order: number | undefined, createdAt: number, members: readonly PairIds[]): TeamDefinition {
  return {
    id, name, ...(order === undefined ? {} : { order }), createdAt, updatedAt: createdAt,
    members: members.map(m => ({ id: m.id, teamId: id, name: m.name, createdAt, updatedAt: createdAt })),
  }
}

function makeHarnessH(id: string, name: string): HarnessProfile {
  return { id, name, adapter: 'fake', enabled: true, transport: 'local', createdAt: 1, updatedAt: 1 }
}

const delegateErr = (code: string, message: string): Outcome => ({ ok: false, name: 'AgentsError', code, message })

function handleModel(team: TeamDefinition, member: MemberDefinition, teams: readonly TeamDefinition[]): string {
  const base = team.name + ' / ' + member.name
  let count = 0
  for (const t of teams) {
    for (const m of t.members) if (t.name + ' / ' + m.name === base) count += 1
  }
  return count > 1 ? team.id + ' / ' + member.id : base
}

function ambiguousModel(raw: string, candidates: readonly string[]): Outcome {
  const shown = candidates.slice(0, 3).join(', ')
  const more = candidates.length > 3 ? ', ...' : ''
  return delegateErr('invalid-request', 'target "' + raw + '" is ambiguous (' + String(candidates.length) + ' matches: ' + shown + more + '); use one of those exact targets')
}

function sortTeamsModel(teams: readonly TeamDefinition[]): TeamDefinition[] {
  return teams.map((t, i) => ({ t, i })).sort((a, b) => {
    const ao = a.t.order === undefined ? Number.POSITIVE_INFINITY : a.t.order
    const bo = b.t.order === undefined ? Number.POSITIVE_INFINITY : b.t.order
    if (ao !== bo) return ao < bo ? -1 : 1
    if (a.t.createdAt !== b.t.createdAt) return a.t.createdAt < b.t.createdAt ? -1 : 1
    if (a.t.id !== b.t.id) return a.t.id < b.t.id ? -1 : 1
    return a.i - b.i
  }).map(x => x.t)
}

type LookupH = { profile: HarnessProfile | undefined; err?: undefined } | { err: Outcome; profile?: undefined }

function harnessLookupModel(name: string, harnesses: readonly HarnessProfile[]): LookupH {
  for (const p of harnesses) if (p.id === name) return { profile: p }
  const byName: HarnessProfile[] = []
  for (const p of harnesses) if (p.name === name) byName.push(p)
  if (byName.length > 1) return { err: ambiguousModel(name, byName.map(p => 'harness:' + p.id)) }
  return { profile: byName[0] }
}

interface TargetPair { team: TeamDefinition; member: MemberDefinition }

function collectByField(teams: readonly TeamDefinition[], value: string, byId: boolean): TargetPair[] {
  const out: TargetPair[] = []
  for (const team of teams) {
    for (const member of team.members) {
      if ((byId ? member.id : member.name) === value) out.push({ team, member })
    }
  }
  return out
}

function memberDecision(matches: readonly TargetPair[], raw: string, teams: readonly TeamDefinition[]): { done: boolean; outcome?: Outcome } {
  if (matches.length === 0) return { done: false }
  if (matches.length > 1) return { done: true, outcome: ambiguousModel(raw, matches.map(e => handleModel(e.team, e.member, teams))) }
  const only = matches[0]!
  return { done: true, outcome: { ok: true, value: { kind: 'member', team: only.team, member: only.member } } }
}

function qualifiedModel(raw: string, teams: readonly TeamDefinition[]): { done: boolean; outcome?: Outcome } {
  const parts = raw.split('/').map(p => p.trim())
  if (parts.length < 2) return { done: false }
  const matches: TargetPair[] = []
  for (let i = 1; i < parts.length; i += 1) {
    const tp = parts.slice(0, i).join('/').trim()
    const mp = parts.slice(i).join('/').trim()
    if (tp === '' || mp === '') continue
    for (const team of teams) {
      if (tp !== team.id && tp !== team.name) continue
      for (const member of team.members) {
        if (mp === member.id || mp === member.name) matches.push({ team, member })
      }
    }
  }
  return memberDecision(matches, raw, teams)
}

function resolveModel(rawTarget: string, view: DelegateTargetView, nameFirst = false): Outcome {
  const raw = rawTarget.trim()
  if (raw === '') return delegateErr('invalid-request', 'a delegation target must not be blank')
  const teams = sortTeamsModel(view.teams)
  if (raw.startsWith('harness:')) {
    const name = raw.slice('harness:'.length).trim()
    if (name === '') return delegateErr('invalid-request', 'a harness target needs a profile id or name after harness:')
    const lk = harnessLookupModel(name, view.harnesses)
    if (lk.err !== undefined) return lk.err
    if (lk.profile === undefined) return delegateErr('harness-not-found', 'no harness profile matches "' + name + '"')
    return { ok: true, value: { kind: 'harness', profile: lk.profile } }
  }
  const fields = nameFirst ? [false, true] : [true, false]
  for (const byId of fields) {
    const d = memberDecision(collectByField(teams, raw, byId), raw, teams)
    if (d.done) return d.outcome as Outcome
  }
  const q = qualifiedModel(raw, teams)
  if (q.done) return q.outcome as Outcome
  const lk = harnessLookupModel(raw, view.harnesses)
  if (lk.err !== undefined) return lk.err
  if (lk.profile !== undefined) return { ok: true, value: { kind: 'harness', profile: lk.profile } }
  return delegateErr('invalid-request', 'no squad member or harness profile matches target "' + raw + '"; use a target from the team roster')
}

interface DelegateCase { rawTarget: string; view: DelegateTargetView }

const ARB_DELEGATE: Arbitrary<DelegateCase> = {
  generate(rng) {
    const teamNames = ['Squad A', 'Squad B', 'a/b', 'Dup', 't0', CJK]
    const mNames = ['m', 'Dup', 'a', 'b/c', 'c', 'h0']
    const mIds = ['m1', 'm2', 'm3']
    const teams: TeamDefinition[] = []
    const tCount = rng.int(1, 4)
    for (let i = 0; i < tCount; i += 1) {
      const members: PairIds[] = []
      const mCount = rng.int(1, 4)
      for (let j = 0; j < mCount; j += 1) members.push({ id: rng.pick(mIds), name: rng.pick(mNames) })
      const order = rng.pick<unknown>([undefined, -1, 0, 2, Number.MAX_SAFE_INTEGER]) as number | undefined
      teams.push(makeTeamT('t' + String(i), rng.pick(teamNames), order, rng.pick([100, 200, 300]), members))
    }
    const harnesses: HarnessProfile[] = []
    const hCount = rng.int(0, 3)
    for (let i = 0; i < hCount; i += 1) harnesses.push(makeHarnessH(rng.pick(['h0', 'h1', 'm1']), rng.pick(['H0', 'Dup', 'm', 'h0'])))
    const view: DelegateTargetView = { teams, harnesses }
    const t = rng.pick(teams)
    const m = rng.pick(t.members)
    const candidates = [
      '', '   ', 'harness:', 'harness:   ', 'harness:h0', 'harness:H0', 'harness:missing', 'harness:m',
      'm1', 'm2', 'm', 'Dup', 'a', 'b/c', 'c', 'h0', 'H0', 't0', 'a/b/c', 'a/b / c', 'nope', CJK, SMP,
      t.name + ' / ' + m.name, ' ' + t.name + ' / ' + m.name + ' ', t.id + '/' + m.id, m.name + '/' + t.name,
    ]
    const rawTarget = rng.bool(0.9) ? rng.pick(candidates) : genShellText(rng, 5, true).replaceAll(NUL, '')
    return { rawTarget, view }
  },
  shrink(value) {
    const out: DelegateCase[] = []
    for (const rawTarget of shrinkCodePoints(value.rawTarget)) out.push({ ...value, rawTarget })
    for (const ts of shrinkList(value.view.teams)) out.push({ ...value, view: { teams: ts, harnesses: value.view.harnesses } })
    return out
  },
}

  it('operator resolving delegation targets applies handle collisions priority order and ambiguity codes', () => {
    // Given squads and harness profiles with colliding names, ids, slashes in names and harness prefixes
    const report = forAll(ARB_DELEGATE, ({ rawTarget, view }) => {
      const before = view.teams.map(t => t.id)
      expect(matchesOracle(outcomeOf(() => resolveDelegateTarget(rawTarget, view)), resolveModel(rawTarget, view))).toBe(true)
      expect(view.teams.map(t => t.id)).toEqual(before)
      for (const team of view.teams) {
        for (const member of team.members) {
          expect(memberTargetHandle(team, member, view)).toBe(handleModel(team, member, view.teams))
        }
      }
      for (const h of view.harnesses) expect(harnessTargetHandle(h)).toBe('harness:' + h.id)
    }, { seed: 0x51e9001, runs: 200 })
    // When running priority and collision witnesses through real SUT and faulty mutants
    const wView: DelegateTargetView = { teams: [makeTeamT('tA', 'TeamA', undefined, 100, [{ id: 'shared', name: 'alpha' }, { id: 'm-b', name: 'shared' }])], harnesses: [] }
    const mutant1 = (raw: string, v: DelegateTargetView): Outcome => resolveModel(raw, v, true)
    const mutant2 = (team: TeamDefinition, member: MemberDefinition): string => team.name + ' / ' + member.name
    const w2Teams = [makeTeamT('t0', 'Dup', undefined, 1, [{ id: 'm0', name: 'same' }]), makeTeamT('t1', 'Dup', undefined, 2, [{ id: 'm1', name: 'same' }])]
    const m0 = w2Teams[0]!.members[0]!
    // Then all 200 runs match and faulty priority/handle rules fail while real SUT satisfies exact outcomes
    expect(report.passed).toBe(200)
    const realW = resolveDelegateTarget('shared', wView)
    expect(realW.kind).toBe('member')
    if (realW.kind === 'member') expect(realW.member.id).toBe('shared')
    expect(matchesOracle(mutant1('shared', wView), resolveModel('shared', wView))).toBe(false)
    expect(memberTargetHandle(w2Teams[0]!, m0, { teams: w2Teams })).toBe('t0 / m0')
    expect(matchesOracle(mutant2(w2Teams[0]!, m0), handleModel(w2Teams[0]!, m0, w2Teams))).toBe(false)
    expect(outcomeOf(() => resolveDelegateTarget('   ', wView))).toEqual({
      ok: false, name: 'AgentsError', code: 'invalid-request', message: 'a delegation target must not be blank',
    })
    expect(outcomeOf(() => resolveDelegateTarget('harness:missing', wView))).toEqual({
      ok: false, name: 'AgentsError', code: 'harness-not-found', message: 'no harness profile matches "missing"',
    })
  })

const STATUS_TABLE_REF: Record<AgentsErrorCode, number> = {
  'ask-stale': 409,
  'ask-version-mismatch': 409,
  'ask-already-answered': 409,
  'ask-not-pending': 409,
  'ask-invalid-answer': 400,
  'ask-unavailable': 503,
  'formation-unavailable': 503,
  'formation-not-found': 404,
  'formation-paused': 409,
  'formation-gate': 409,
  'objective-outside-workspace': 400,
  'invalid-request': 400,
  'body-too-large': 413,
  'json-required': 415,
  'method-not-allowed': 405,
  forbidden: 403,
  'team-not-found': 404,
  'member-not-found': 404,
  'preset-registry-unavailable': 503,
  'preset-unknown': 409,
  'preset-unavailable': 409,
  'workspace-unavailable': 503,
  'workspace-unknown': 409,
  'model-pin-invalid': 409,
  'session-create-failed': 502,
  'session-rename-failed': 502,
  'session-pin-failed': 502,
  'session-prompt-failed': 502,
  'permission-dispatcher-unavailable': 503,
  'ledger-corrupt': 503,
  'ledger-owned': 503,
  'ledger-write-failed': 500,
  'describe-unavailable': 503,
  'describe-failed': 502,
  'harness-not-found': 404,
  'harness-disabled': 409,
  'harness-adapter-unavailable': 503,
  'harness-probe-failed': 502,
  'harness-start-failed': 502,
  'harness-ssh-unavailable': 503,
  'harness-ssh-host-unknown': 409,
  'harness-session-not-found': 404,
  'harness-session-busy': 409,
  'harness-session-closed': 409,
  'harness-session-limit': 503,
  'harness-permission-unknown': 409,
  'internal-error': 500,
}

function modelPinRef(model: string | undefined): unknown {
  if (model === undefined) return undefined
  const raw = model.trim()
  if (raw === '') return undefined
  const slash = raw.indexOf('/')
  if (slash < 0) return { model: raw }
  const provider = raw.slice(0, slash).trim()
  const modelId = raw.slice(slash + 1).trim()
  if (provider === '' || modelId === '') return undefined
  return { provider, model: modelId }
}

interface PinErrCase { pin: string | undefined; code: AgentsErrorCode; providerId: string }

const ARB_PIN_ERR: Arbitrary<PinErrCase> = {
  generate(rng) {
    const pieces = ['a', 'p', '/', ' / ', ' ', '', '-x', '0', CJK, SMP, 'p/m', 'a/b/c']
    let pinText = ''
    const n = rng.int(0, 5)
    for (let i = 0; i < n; i += 1) pinText += rng.pick(pieces)
    const pin = rng.bool(0.15) ? undefined : pinText
    const code = AGENTS_ERROR_CODES[rng.int(0, AGENTS_ERROR_CODES.length - 1)]!
    const providerId = rng.pick(['', 'a', '-', ':', CJK, SMP, 'p'.repeat(128), '  x  ', '__proto__'])
    return { pin, code, providerId }
  },
  shrink(value) {
    const out: PinErrCase[] = []
    if (value.pin !== undefined) {
      for (const pin of shrinkCodePoints(value.pin)) out.push({ ...value, pin })
      out.push({ ...value, pin: undefined })
    }
    return out
  },
}

  it('operator parsing model pins error status codes and provider prefixes matches exact reference mappings', () => {
    // Given model strings with multiple slashes and whitespace plus all error codes and odd profile ids
    const mutant1 = (m: string | undefined): unknown => {
      if (m === undefined || m.trim() === '') return undefined
      const r = m.trim()
      const i = r.lastIndexOf('/')
      if (i < 0) return { model: r }
      const p = r.slice(0, i).trim()
      const mm = r.slice(i + 1).trim()
      return p === '' || mm === '' ? undefined : { provider: p, model: mm }
    }
    const mutant2 = (code: AgentsErrorCode): number => code.endsWith('not-found') ? 400 : STATUS_TABLE_REF[code]
    class SubAgentsError extends AgentsError {}
    // When running 200 random pin, status code and provider prefix cases against independent oracles
    const report = forAll(ARB_PIN_ERR, ({ pin, code, providerId }) => {
      expect(matchesOracle(parseModelPin(pin), modelPinRef(pin))).toBe(true)
      expect(statusForCode(code)).toBe(STATUS_TABLE_REF[code])
      expect(harnessProviderName(providerId)).toBe('agents-harness:' + providerId)
      const err = new AgentsError(code, 'msg-' + providerId)
      expect(isAgentsError(err)).toBe(true)
      expect(err.name).toBe('AgentsError')
      expect(statusForCode(err.code)).toBe(STATUS_TABLE_REF[code])
    }, { seed: 0x51ea001, runs: 200 })
    // Then all 200 runs pass and status/pin mappings cover exact boundaries and negative classifications
    expect(report.passed).toBe(200)
    expect(AGENTS_ERROR_CODES).toHaveLength(47)
    expect(new Set(AGENTS_ERROR_CODES).size).toBe(47)
    for (const code of AGENTS_ERROR_CODES) expect(Object.hasOwn(STATUS_TABLE_REF, code)).toBe(true)
    expect(parseModelPin('  p / a/b  ')).toEqual({ provider: 'p', model: 'a/b' })
    expect(parseModelPin('solo')).toEqual({ model: 'solo' })
    expect(parseModelPin('/m')).toBe(undefined)
    expect(parseModelPin('p/')).toBe(undefined)
    expect(parseModelPin('   ')).toBe(undefined)
    expect(matchesOracle(mutant1('p/a/b'), modelPinRef('p/a/b'))).toBe(false)
    expect(matchesOracle(mutant2('harness-session-not-found'), STATUS_TABLE_REF['harness-session-not-found'])).toBe(false)
    expect(statusForCode('harness-session-not-found')).toBe(404)
    expect(statusForCode('harness-disabled')).toBe(409)
    expect(isAgentsError(new SubAgentsError('forbidden', 'x'))).toBe(true)
    expect(isAgentsError(new Error('x'))).toBe(false)
    expect(isAgentsError({ code: 'forbidden', message: 'x' })).toBe(false)
    expect(isAgentsError(null)).toBe(false)
  })

type CatalogArg = Parameters<typeof preferredModelRoute>[0]

function nonEmptyStr(v: unknown): string | undefined { return typeof v === 'string' && v !== '' ? v : undefined }

function effortIdsRef(reasoning: Record<string, unknown>, provider: string, hideOff: boolean): string[] {
  const hidesOff = hideOff && (provider === 'deepseek-account' || provider === 'deepseek-official')
  const defaultEffort = nonEmptyStr(reasoning.defaultEffort)
  const rawEffs = Array.isArray(reasoning.efforts) ? reasoning.efforts : []
  const seen = new Set<string>()
  const ids: string[] = []
  for (const e of rawEffs) {
    const id = isPlainRec(e) ? nonEmptyStr(e.id) : undefined
    if (id === undefined || seen.has(id)) continue
    if (hidesOff && id === 'off' && id !== defaultEffort) continue
    seen.add(id)
    ids.push(id)
  }
  return ids
}

function catalogModel(value: unknown, hideOff = true): Record<string, unknown> | undefined {
  const groupsVal = isPlainRec(value) ? value.groups : undefined
  const groups = Array.isArray(groupsVal) ? groupsVal : []
  const models: Array<Record<string, unknown>> = []
  const efforts: string[] = []
  const effSet = new Set<string>()
  const offered = new Set<string>()
  for (const g0 of groups) {
    if (!isPlainRec(g0)) continue
    const provider = nonEmptyStr(g0.id) ?? nonEmptyStr(g0.provider)
    if (provider === undefined) continue
    for (const m0 of Array.isArray(g0.models) ? g0.models : []) {
      if (!isPlainRec(m0)) continue
      const id = nonEmptyStr(m0.id)
      if (id === undefined) continue
      const route = provider + '/' + id
      if (offered.has(route)) continue
      offered.add(route)
      const reasoning = isPlainRec(m0.reasoning) ? m0.reasoning : undefined
      const declared = reasoning === undefined ? undefined : effortIdsRef(reasoning, provider, hideOff)
      if (declared !== undefined) {
        for (const lv of declared) if (!effSet.has(lv)) { effSet.add(lv); efforts.push(lv) }
      }
      const label = nonEmptyStr(m0.name)
      models.push({ provider, model: id, ...(label === undefined ? {} : { label }), ...(declared === undefined ? {} : { efforts: declared }) })
    }
  }
  if (models.length === 0) return undefined
  const fallback = isPlainRec(value) && isPlainRec(value.default) ? value.default : undefined
  const dp = fallback === undefined ? undefined : nonEmptyStr(fallback.provider)
  const dm = fallback === undefined ? undefined : nonEmptyStr(fallback.model)
  return { models, efforts, ...(dp === undefined || dm === undefined ? {} : { defaultRoute: { provider: dp, model: dm } }) }
}

function preferredModelRef(cat: CatalogArg): { provider: string; model: string } | undefined {
  if (cat === undefined) return undefined
  if (cat.defaultRoute !== undefined) return cat.defaultRoute
  const first = cat.models[0]
  return first === undefined ? undefined : { provider: first.provider, model: first.model }
}

const ARB_CATALOG: Arbitrary<unknown> = {
  generate(rng) {
    if (rng.bool(0.15)) return rng.pick<unknown>([null, undefined, 5, 'x', []])
    const groups: unknown[] = []
    const gn = rng.int(0, 4)
    for (let i = 0; i < gn; i += 1) {
      if (rng.bool(0.1)) { groups.push(rng.pick<unknown>([null, 1, 'g'])); continue }
      const models: unknown[] = []
      const mn = rng.int(0, 4)
      for (let j = 0; j < mn; j += 1) {
        const m: Record<string, unknown> = { id: rng.pick<unknown>(['m1', 'm2', 'm3', '', ' ', CJK, SMP, 1, undefined]) }
        if (rng.bool(0.4)) m.name = rng.pick<unknown>(['Label', '', ' ', undefined, 5])
        if (rng.bool(0.6)) {
          const effs: unknown[] = []
          const en = rng.int(0, 5)
          for (let k = 0; k < en; k += 1) effs.push(rng.pick<unknown>([{ id: 'off' }, { id: 'low' }, { id: 'high' }, { id: '' }, { id: ' ' }, null, 'high', 3]))
          m.reasoning = { defaultEffort: rng.pick<unknown>(['off', 'high', undefined]), efforts: rng.bool(0.85) ? effs : 'bad' }
        }
        models.push(m)
      }
      groups.push({ id: rng.pick<unknown>(['deepseek-official', 'deepseek-account', 'openai', ' ', '__proto__', '', undefined]), provider: rng.pick<unknown>(['fallback-prov', 'openai', '', undefined]), models })
    }
    const v: Record<string, unknown> = { groups: rng.bool(0.9) ? groups : 'not-array' }
    if (rng.bool(0.4)) v.default = rng.bool(0.85) ? { provider: rng.pick<unknown>(['openai', '', undefined]), model: rng.pick<unknown>(['m1', '', undefined]) } : null
    return v
  },
  shrink(value) {
    if (!isPlainRec(value) || !Array.isArray(value.groups)) return []
    return shrinkList(value.groups).map(groups => ({ ...value, groups }))
  },
}

  it('operator normalizing model catalogs and preferred routes deduplicates routes levels and hides off effort', () => {
    // Given catalog groups with duplicate routes, provider fallback spellings, hidden off levels and default routes
    const mutant1 = (v: unknown): unknown => catalogModel(v, false)
    const mutant2 = (cat: CatalogArg): unknown => cat === undefined ? undefined : (cat.defaultRoute ?? cat.models[0])
    const wCat = { groups: [{ id: 'deepseek-official', models: [{ id: 'm1', reasoning: { defaultEffort: 'high', efforts: [{ id: 'off' }, { id: 'high' }] } }] }] }
    const wOptCat = { models: [{ provider: 'p', model: 'm', label: 'L', efforts: ['high'] }], efforts: ['high'] } as unknown as CatalogArg
    // When reading model catalogs and preferred routes across 200 generated inputs
    const report = forAll(ARB_CATALOG, (input) => {
      const real = readModelCatalog(input)
      expect(matchesOracle(real, catalogModel(input))).toBe(true)
      expect(matchesOracle(preferredModelRoute(real), preferredModelRef(real))).toBe(true)
      if (real?.defaultRoute !== undefined) expect(preferredModelRoute(real)).toBe(real.defaultRoute)
    }, { seed: 0x51eb001, runs: 200 })
    // Then all 200 runs match and hiding-off / route-stripping rules hold against mutants
    expect(report.passed).toBe(200)
    expect(matchesOracle(readModelCatalog(wCat), catalogModel(wCat))).toBe(true)
    expect(matchesOracle(mutant1(wCat), catalogModel(wCat))).toBe(false)
    expect(preferredModelRoute(wOptCat)).toEqual({ provider: 'p', model: 'm' })
    expect(matchesOracle(mutant2(wOptCat), preferredModelRef(wOptCat))).toBe(false)
    expect(preferredModelRoute({ models: [], efforts: [] })).toBe(undefined)
    expect(preferredModelRoute(undefined)).toBe(undefined)
  })

function nonEmptyAcp(v: unknown): string | undefined { return typeof v === 'string' && v.trim() !== '' ? v : undefined }

function collectConfigRef(options: unknown, trimVal = false): Array<Record<string, unknown>> {
  if (!Array.isArray(options)) return []
  const out: Array<Record<string, unknown>> = []
  for (const entry of options) {
    if (!isPlainRec(entry)) continue
    const v = nonEmptyAcp(entry.value)
    if (v !== undefined) {
      const d = nonEmptyAcp(entry.description)
      out.push({ value: trimVal ? v.trim() : v, name: nonEmptyAcp(entry.name) ?? v, ...(d === undefined ? {} : { description: d }) })
    } else if (Array.isArray(entry.options)) {
      for (const sub of collectConfigRef(entry.options, trimVal)) out.push(sub)
    }
  }
  return out
}

function findOptionRef(configOptions: unknown, kind: 'model' | 'effort' | 'mode'): Record<string, unknown> | undefined {
  const list = Array.isArray(configOptions) ? configOptions : []
  for (const entry of list) {
    if (!isPlainRec(entry) || typeof entry.id !== 'string') continue
    const cat = typeof entry.category === 'string' ? entry.category : ''
    const match = kind === 'model'
      ? cat === 'model' || entry.id === 'model'
      : kind === 'effort'
        ? cat === 'thought_level' || cat === 'reasoning_effort' || entry.id === 'thought_level' || entry.id === 'reasoning_effort' || entry.id === 'effort' || entry.id === 'thinking'
        : cat === 'mode' || entry.id === 'mode'
    if (match) return entry
  }
  return undefined
}

function readCurrentRef(configOptions: unknown, result?: unknown): Record<string, unknown> {
  const model = nonEmptyAcp(findOptionRef(configOptions, 'model')?.currentValue)
    ?? nonEmptyAcp(isPlainRec(result) && isPlainRec(result.models) ? result.models.currentModelId : undefined)
  const effort = nonEmptyAcp(findOptionRef(configOptions, 'effort')?.currentValue)
  const mode = nonEmptyAcp(findOptionRef(configOptions, 'mode')?.currentValue)
    ?? nonEmptyAcp(isPlainRec(result) && isPlainRec(result.modes) ? result.modes.currentModeId : undefined)
  return {
    ...(model === undefined ? {} : { model }),
    ...(effort === undefined ? {} : { reasoningEffort: effort }),
    ...(mode === undefined ? {} : { sessionMode: mode }),
  }
}

function authMethodsModel(init: unknown, noDedup = false): Array<Record<string, unknown>> {
  const list = isPlainRec(init) && Array.isArray(init.authMethods) ? init.authMethods : []
  const out: Array<Record<string, unknown>> = []
  const seen = new Set<string>()
  for (const entry of list) {
    if (!isPlainRec(entry)) continue
    const id = nonEmptyAcp(entry.id)
    if (id === undefined) continue
    if (!noDedup && seen.has(id)) continue
    if (out.length >= 200) continue
    seen.add(id)
    const desc = nonEmptyAcp(entry.description)
    out.push({ value: id, label: nonEmptyAcp(entry.name) ?? id, ...(desc === undefined ? {} : { description: desc }) })
  }
  return out
}

function acpAuthModel(error: unknown): boolean {
  if (isPlainRec(error) && error.code === -32000) return true
  const msg = (error instanceof Error ? error.message : String(error)).toLowerCase()
  return msg.includes('authentication required') || msg.includes('not authenticated') || msg.includes('unauthorized')
}

interface AcpCase { config: unknown; result: unknown; init: unknown; err: unknown }

function genCfgList(rng: Prng, depth: number): unknown {
  if (rng.bool(0.1)) return rng.pick<unknown>([null, 'bad', {}])
  const list: unknown[] = []
  const n = rng.int(0, 5)
  for (let i = 0; i < n; i += 1) {
    if (rng.bool(0.1)) { list.push(rng.pick<unknown>([null, 1, 'x'])); continue }
    const item: Record<string, unknown> = {}
    if (depth === 0 && rng.bool(0.6)) item.id = rng.pick(['model', 'thought_level', 'effort', 'thinking', 'mode', 'custom'])
    if (depth === 0 && rng.bool(0.5)) item.category = rng.pick(['model', 'thought_level', 'reasoning_effort', 'mode', 'other'])
    if (rng.bool(0.7)) item.value = rng.pick<unknown>(['v1', ' v2 ', '', '  ', undefined, 123])
    if (rng.bool(0.5)) item.currentValue = rng.pick<unknown>([' m1 ', '', '   ', 'low', 'm2', undefined])
    if (rng.bool(0.4)) item.name = rng.pick<unknown>(['N1', ' ', '', undefined])
    if (rng.bool(0.3)) item.description = rng.pick<unknown>(['D1', ' ', undefined])
    if (depth < 3 && rng.bool(0.6)) item.options = genCfgList(rng, depth + 1)
    list.push(item)
  }
  return list
}

const ARB_ACP: Arbitrary<AcpCase> = {
  generate(rng) {
    const config = genCfgList(rng, 0)
    const result = rng.bool(0.6) ? { models: rng.bool(0.8) ? { currentModelId: rng.pick(['rm1', '', undefined]) } : null, modes: { currentModeId: rng.pick(['rmode', '', undefined]) } } : rng.pick<unknown>([null, undefined, 3])
    const authMethods: unknown[] = []
    const an = rng.int(0, 12)
    for (let i = 0; i < an; i += 1) {
      authMethods.push(rng.bool(0.9) ? { id: rng.pick(['a', 'b', 'c', '', ' ', CJK]), name: rng.pick<unknown>(['N', ' ', '', undefined]), description: rng.pick<unknown>(['D', '', undefined]) } : rng.pick<unknown>([null, 'x']))
    }
    const init = rng.bool(0.85) ? { authMethods: rng.bool(0.9) ? authMethods : 'bad' } : null
    const err = rng.pick<unknown>([new Error('Unauthorized'), new Error('AUTHENTICATION REQUIRED'), new Error('Not Authenticated!'), new Error('boom'), { code: -32000 }, { code: -32000, message: 'x' }, { code: -32001 }, 'unauthorized request', 'Not Authenticated', null, undefined, -32000])
    return { config, result, init, err }
  },
  shrink(value) {
    const out: AcpCase[] = []
    if (Array.isArray(value.config)) {
      for (const config of shrinkList(value.config)) out.push({ ...value, config })
    }
    if (isPlainRec(value.init) && Array.isArray(value.init.authMethods)) {
      for (const authMethods of shrinkList(value.init.authMethods)) out.push({ ...value, init: { authMethods } })
    }
    return out
  },
}

  it('operator reading ACP auth methods config values and current values matches recursive extraction rules', () => {
    // Given nested ACP config option groups, auth method lists with duplicates and JSON-RPC error shapes
    const mutant1 = (options: unknown): unknown => collectConfigRef(options, true)
    const mutant2 = (e: unknown): boolean => isPlainRec(e) && e.code === -32000 ? false : acpAuthModel(e)
    const wVal = [{ value: ' m1 ', name: 'Model One' }]
    const wErr = { code: -32000 }
    // When comparing ACP extraction helpers against independent reference models over 200 runs
    const report = forAll(ARB_ACP, ({ config, result, init, err }) => {
      expect(matchesOracle(collectConfigValues(config), collectConfigRef(config))).toBe(true)
      expect(matchesOracle(readCurrentAcpValues(config, result), readCurrentRef(config, result))).toBe(true)
      expect(matchesOracle(readAcpAuthMethods(init), authMethodsModel(init))).toBe(true)
      expect(isAcpAuthRequired(err)).toBe(acpAuthModel(err))
    }, { seed: 0x51ec001, runs: 200 })
    const many = Array.from({ length: 205 }, (_, i) => ({ id: 'a-' + String(i % 210), name: 'N' }))
    // Then all 200 runs match and value trimming, auth code, dedup and cap rules hold on exact witnesses
    expect(report.passed).toBe(200)
    expect(matchesOracle(mutant1(wVal), collectConfigRef(wVal))).toBe(false)
    expect(matchesOracle(mutant2(wErr), acpAuthModel(wErr))).toBe(false)
    expect(isAcpAuthRequired({ code: -32000 })).toBe(true)
    expect(isAcpAuthRequired('UNAUTHORIZED')).toBe(true)
    expect(isAcpAuthRequired(new Error('boom'))).toBe(false)
    expect(matchesOracle(readAcpAuthMethods({ authMethods: many }), authMethodsModel({ authMethods: many }))).toBe(true)
    expect(readAcpAuthMethods({ authMethods: many })).toHaveLength(200)
    expect(collectConfigValues([{ value: 'a', options: [{ value: 'nested' }] }])).toEqual([{ value: 'a', name: 'a' }])
  })

function defuseTags(t: string): string { return t.split('</squad>').join('</ squad>').split('</intent>').join('</ intent>') }

function describeUserRef(facts: { name: string; intent?: string }): string {
  const intent = (facts.intent === undefined ? '' : facts.intent).trim()
  const clipped = intent.length <= 1000 ? intent : intent.slice(0, 1000) + ' [truncated]'
  return ['<squad>', defuseTags(facts.name.trim()), '</squad>', '<intent>', defuseTags(clipped), '</intent>'].join('\n')
}

function extractRef(reply: string, trimCut = true): string | undefined {
  const stripped = reply.replace(/```[a-zA-Z]*\s*/g, '')
  const start = stripped.indexOf('{')
  const end = stripped.lastIndexOf('}')
  if (start === -1 || end <= start) return undefined
  let parsed: unknown
  try { parsed = JSON.parse(stripped.slice(start, end + 1)) } catch { return undefined }
  if (typeof parsed !== 'object' || parsed === null) return undefined
  const raw = (parsed as { description?: unknown }).description
  if (typeof raw !== 'string') return undefined
  const collapsed = raw.replace(/\s+/gu, ' ').trim()
  if (collapsed === '') return undefined
  if (collapsed.length <= 2000) return collapsed
  const cut = collapsed.slice(0, 2000)
  return trimCut ? cut.trim() : cut
}

interface DescribeCase { name: string; intent: string | undefined; reply: string }

const ARB_DESCRIBE: Arbitrary<DescribeCase> = {
  generate(rng) {
    const tagPieces = ['a', ' ', '\n', '</squad>', '</intent>', '<squad>', '</ intent>', CJK, SMP]
    let name = ''
    for (let i = 0, n = rng.int(0, 8); i < n; i += 1) name += rng.pick(tagPieces)
    let intent: string | undefined
    if (rng.bool(0.75)) {
      intent = ''
      for (let i = 0, n = rng.int(0, 30); i < n; i += 1) intent += rng.pick(tagPieces)
      if (rng.bool(0.2)) intent = rng.pick(['a'.repeat(995) + '</intent>', 'x'.repeat(1000), 'y'.repeat(1001)])
    }
    const descPool = ['hello', '\n\t ', CJK, SMP, '```json\n', '</squad>']
    let desc = ''
    for (let i = 0, n = rng.int(0, 10); i < n; i += 1) desc += rng.pick(descPool)
    if (rng.bool(0.2)) desc = rng.pick(['a'.repeat(1999) + ' ' + 'b'.repeat(20), 'a'.repeat(2000), 'a'.repeat(2005), '  ' + 'c'.repeat(2500)])
    const json = JSON.stringify({ description: desc })
    const replies = [json, '```json\n' + json + '\n```', 'Intro text\n' + json + '\nOutro', 'prefix {bad} ' + json, '```' + json + '```', '{"description":""}', '{"description":"  \n "}', '{"description":7}', '{}', 'null', '{{}}', 'no json', '}{', JSON.stringify({ description: desc }) + '{}']
    return { name, intent, reply: rng.pick(replies) }
  },
  shrink(value) {
    const out: DescribeCase[] = []
    for (const name of shrinkCodePoints(value.name)) out.push({ ...value, name })
    for (const reply of shrinkCodePoints(value.reply)) out.push({ ...value, reply })
    return out
  },
}

  it('operator building description prompts and extracting replies escapes closing tags and bounds length', () => {
    // Given names and intents containing closing tag injections and replies wrapped in fences or prose
    const wF = { name: 'evil</squad>', intent: 'x</intent>y' }
    const mutant1 = (facts: { name: string; intent?: string }): string => ['<squad>', facts.name.trim(), '</squad>', '<intent>', (facts.intent ?? '').trim(), '</intent>'].join('\n')
    const wReply = JSON.stringify({ description: 'a'.repeat(1999) + ' ' + 'b'.repeat(20) })
    const mutant2 = (reply: string): unknown => extractRef(reply, false)
    // When building prompts and extracting replies across 200 runs
    const report = forAll(ARB_DESCRIBE, ({ name, intent, reply }) => {
      const facts = intent === undefined ? { name } : { name, intent }
      const text = describeUserText(facts)
      expect(matchesOracle(text, describeUserRef(facts))).toBe(true)
      expect(text.split('</squad>').length - 1).toBe(1)
      expect(text.split('</intent>').length - 1).toBe(1)
      const innerName = text.slice(8, text.indexOf('\n</squad>'))
      const innerIntent = text.slice(text.indexOf('<intent>\n') + 9, text.indexOf('\n</intent>'))
      expect(innerName).toBe(defuseTags(name.trim()))
      expect(extractDescriptionReply(reply)).toBe(extractRef(reply))
      expect(matchesOracle(extractDescriptionReply(reply), extractRef(reply))).toBe(true)
      const rawT = (intent === undefined ? '' : intent).trim()
      const expInnerIntent = defuseTags(rawT.length <= 1000 ? rawT : rawT.slice(0, 1000) + ' [truncated]')
      expect(innerIntent).toBe(expInnerIntent)
    }, { seed: 0x51ed001, runs: 200 })
    // Then delimiter counts stay exactly one and reply extraction matches bounded paragraph oracle
    expect(report.passed).toBe(200)
    expect(matchesOracle(mutant1(wF), describeUserRef(wF))).toBe(false)
    expect(mutant1(wF).split('</squad>').length - 1).toBe(2)
    expect(describeUserRef({ name: 'n', intent: 'x'.repeat(1001) }).endsWith(' [truncated]\n</intent>')).toBe(true)
    expect(extractDescriptionReply(wReply)).toBe('a'.repeat(1999))
    expect(matchesOracle(mutant2(wReply), extractRef(wReply))).toBe(false)
    expect(extractDescriptionReply('```json\n{"description":"line1\\nline2"}\n```')).toBe('line1 line2')
    expect(extractDescriptionReply('{"description":"   "}')).toBe(undefined)
    expect(extractDescriptionReply('prefix {x} {"description":"ok"}')).toBe(undefined)
  })

interface BoolField { v?: boolean; err?: string }

function boolFieldModel(val: unknown, def: boolean, field: string, coerceStrings: boolean): BoolField {
  if (val === undefined || val === null) return { v: def }
  if (typeof val === 'boolean') return { v: val }
  if (coerceStrings && typeof val === 'string') return { v: Boolean(val) }
  return { err: '$.' + field + ' expected boolean but got ' + String(val) }
}

function cfgErr(message: string): Outcome { return { ok: false, name: 'ValidationError', code: '', message } }

function configModel(input: unknown, announceDefault = false, coerceStrings = false, autoOpenDefault = true): Outcome {
  if (input !== undefined && input !== null) {
    if (typeof input !== 'object' || Array.isArray(input)) return cfgErr('expected object but got ' + String(input))
  }
  const rec: Record<string, unknown> = input === undefined || input === null ? {} : (input as Record<string, unknown>)
  const en = boolFieldModel(rec.enabled, true, 'enabled', coerceStrings)
  if (en.err !== undefined) return cfgErr(en.err)
  const an = boolFieldModel(rec.announceToAgent, announceDefault, 'announceToAgent', coerceStrings)
  if (an.err !== undefined) return cfgErr(an.err)
  const ao = boolFieldModel(rec.autoOpenTeamLive, autoOpenDefault, 'autoOpenTeamLive', coerceStrings)
  if (ao.err !== undefined) return cfgErr(ao.err)
  const extras: Record<string, unknown> = {}
  for (const k of Object.keys(rec)) if (k !== 'enabled' && k !== 'announceToAgent' && k !== 'autoOpenTeamLive') extras[k] = rec[k]
  return {
    ok: true,
    value: { enabled: en.v, announceVolatile: an.v, autoOpenVolatile: ao.v, volatileOwnKeys: ['get'], autoOpenVolatileOwnKeys: ['get'], extras },
  }
}

function projectRealConfig(out: Record<string, unknown>): Record<string, unknown> {
  const av = out.announceToAgent
  const ao = out.autoOpenTeamLive
  const getOk = typeof av === 'object' && av !== null && typeof (av as { get?: unknown }).get === 'function'
  const autoGetOk = typeof ao === 'object' && ao !== null && typeof (ao as { get?: unknown }).get === 'function'
  const extras: Record<string, unknown> = {}
  for (const k of Object.keys(out)) if (k !== 'enabled' && k !== 'announceToAgent' && k !== 'autoOpenTeamLive') extras[k] = out[k]
  return {
    enabled: out.enabled,
    announceVolatile: getOk ? (av as { get: () => unknown }).get() : 'MISSING_GETTER',
    autoOpenVolatile: autoGetOk ? (ao as { get: () => unknown }).get() : 'MISSING_GETTER',
    volatileOwnKeys: typeof av === 'object' && av !== null ? Object.keys(av) : ['BAD'],
    autoOpenVolatileOwnKeys: typeof ao === 'object' && ao !== null ? Object.keys(ao) : ['BAD'],
    extras,
  }
}

const ARB_CONFIG_INPUT: Arbitrary<unknown> = {
  generate(rng) {
    if (rng.bool(0.12)) return rng.pick<unknown>([null, undefined, true, 0, -1, Number.MAX_SAFE_INTEGER, 'x', [], [1, 2]])
    const fieldPool: unknown[] = [undefined, null, true, false, 'true', 'false', '', 'yes', '-x', '   ', 0, 1, -1, Number.NaN, Number.MAX_SAFE_INTEGER, CJK, SMP, 'x'.repeat(300), {}, { a: 1 }, [], [1, 2]]
    const obj: Record<string, unknown> = {}
    if (rng.bool(0.85)) obj.enabled = rng.pick(fieldPool)
    if (rng.bool(0.85)) obj.announceToAgent = rng.pick(fieldPool)
    if (rng.bool(0.85)) obj.autoOpenTeamLive = rng.pick(fieldPool)
    if (rng.bool(0.2)) obj.extraTag = rng.pick<unknown>(['keep', '', 0, -1, CJK, SMP, { k: 1 }])
    return obj
  },
  shrink(value) {
    if (!isPlainRec(value)) return [{}]
    const out: unknown[] = [{}]
    if ('enabled' in value) out.push({ enabled: value.enabled })
    if ('announceToAgent' in value) out.push({ announceToAgent: value.announceToAgent })
    if ('autoOpenTeamLive' in value) out.push({ autoOpenTeamLive: value.autoOpenTeamLive })
    return out
  },
}

  it('operator validating plugin Config settings defaults volatile announce flags and rejects non-boolean values', () => {
    // Given config inputs with omitted/null fields, non-boolean coercions, extra keys and invalid root shapes
    const parseCfg = Config as unknown as (input?: unknown) => Record<string, unknown>
    const mutant1 = (input: unknown): Outcome => configModel(input, true, false, false)
    const mutant2 = (input: unknown): Outcome => configModel(input, false, true, false)
    // When running Config schema resolution against independent settings oracle over 200 runs
    const report = forAll(ARB_CONFIG_INPUT, (input) => {
      const real = outcomeOf(() => projectRealConfig(parseCfg(input)))
      expect(matchesOracle(real, configModel(input))).toBe(true)
    }, { seed: 0x51ee001, runs: 200 })
    const emptyA = Config({})
    const emptyB = Config({})
    const enabledOnly = Config({ enabled: false })
    // Then defaults match repo announcement contract, volatile refs are independent and mutants are refuted
    expect(report.passed).toBe(200)
    expect(emptyA.enabled).toBe(true)
    expect(typeof (emptyA.announceToAgent as { get?: unknown }).get).toBe('function')
    expect((emptyA.announceToAgent as { get: () => boolean }).get()).toBe(false)
    expect(emptyA.announceToAgent === emptyB.announceToAgent).toBe(false)
    expect(enabledOnly.enabled).toBe(false)
    expect((enabledOnly.announceToAgent as { get: () => boolean }).get()).toBe(false)
    expect(matchesOracle(mutant1({}), configModel({}))).toBe(false)
    expect(matchesOracle(mutant2({ enabled: 'yes' }), configModel({ enabled: 'yes' }))).toBe(false)
    expect(outcomeOf(() => parseCfg({ enabled: 'yes' }))).toEqual({
      ok: false, name: 'ValidationError', code: '', message: '$.enabled expected boolean but got yes',
    })
    expect(outcomeOf(() => parseCfg({ announceToAgent: 'bad' }))).toEqual({
      ok: false, name: 'ValidationError', code: '', message: '$.announceToAgent expected boolean but got bad',
    })
    expect((emptyA.autoOpenTeamLive as { get: () => boolean }).get()).toBe(true)
    expect(emptyA.autoOpenTeamLive === emptyB.autoOpenTeamLive).toBe(false)
    expect((enabledOnly.autoOpenTeamLive as { get: () => boolean }).get()).toBe(true)
    expect(outcomeOf(() => parseCfg({ autoOpenTeamLive: 'bad' }))).toEqual({
      ok: false, name: 'ValidationError', code: '', message: '$.autoOpenTeamLive expected boolean but got bad',
    })
    expect(outcomeOf(() => parseCfg([]))).toEqual({
      ok: false, name: 'ValidationError', code: '', message: 'expected object but got ',
    })
    expect(Config({ enabled: null, announceToAgent: null } as never).enabled).toBe(true)
  })
})
