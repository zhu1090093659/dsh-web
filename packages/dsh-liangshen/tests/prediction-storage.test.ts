import { describe, expect, it } from 'vitest'
import {
  PREDICTION_STORAGE_KEY,
  PREDICTION_STORAGE_MAX_CHARS,
  PREDICTION_STORAGE_MAX_SESSIONS,
  PREDICTION_STORAGE_VERSION,
  PREDICTION_FEEDBACK_MAX_ENTRIES,
  PREDICTION_FEEDBACK_STORAGE_KEY,
  PREDICTION_FEEDBACK_STORAGE_MAX_CHARS,
  PREDICTION_FEEDBACK_STORAGE_VERSION,
  PredictionFeedbackStore,
  PredictionStorageStore,
  parsePredictionFeedbackEnvelope,
  parsePersistedPredictionRecord,
  parsePredictionStorageEnvelope,
  type NewPersistedPredictionRecord,
  type StorageLike,
} from '../src/client/prediction-storage.ts'

function fakeStorage(initial: Record<string, string> = {}) {
  const data = new Map<string, string>(Object.entries(initial))
  const errors = { get: false, set: false, remove: false }
  const storage: StorageLike = {
    getItem(key) {
      if (errors.get) throw new Error('quota or security get failure')
      return data.has(key) ? data.get(key)! : null
    },
    setItem(key, value) {
      if (errors.set) throw new Error('quota exceeded on set')
      data.set(key, String(value))
    },
    removeItem(key) {
      if (errors.remove) throw new Error('remove failed')
      data.delete(key)
    },
  }
  return { storage, data, errors }
}

function sample(overrides: Partial<NewPersistedPredictionRecord> = {}): NewPersistedPredictionRecord {
  return {
    sessionId: 's-1',
    turn: 3,
    seq: 42,
    signature: '1|3|deepseek/deepseek-chat|3|42',
    effectiveRoute: 'deepseek/deepseek-chat',
    candidates: ['补充单元测试', '运行集成验证'],
    visible: true,
    dismissed: false,
    consumed: false,
    ...overrides,
  }
}

function envelopeOf(entries: Record<string, unknown>, version = PREDICTION_STORAGE_VERSION): string {
  return JSON.stringify({ version, entries })
}

describe('liangshen prediction local storage helper', () => {
  it('user saved records round-trip through a fresh store with exact candidates and versioned envelope fields only', () => {
    // Given: a fake StorageLike and one saved non-tombstone record
    const backing = fakeStorage()
    const first = new PredictionStorageStore({ storage: backing.storage, now: () => 12_345 })
    first.save(sample())
    // When: a new store instance reads the same backing storage and we inspect persisted JSON
    const second = new PredictionStorageStore({ storage: backing.storage })
    const restored = second.read('s-1')
    const raw = backing.data.get(PREDICTION_STORAGE_KEY)
    const parsed = JSON.parse(raw ?? '{}') as { version?: number; entries?: Record<string, Record<string, unknown>> }
    const expectedSnapshot = { ...restored, candidates: restored ? [...restored.candidates] : [] }
    restored?.candidates.push('不应污染内部状态')
    // Then: exact candidates, fields, updatedAt round-trip, envelope carries version 1, and internal arrays are not aliased
    expect(expectedSnapshot).toEqual(sample({ updatedAt: 12_345 }))
    expect(expectedSnapshot.candidates).toEqual(['补充单元测试', '运行集成验证'])
    expect(expectedSnapshot.updatedAt).toBe(12_345)
    expect(second.read('s-1')?.candidates).toEqual(['补充单元测试', '运行集成验证'])
    expect(parsed.version).toBe(1)
    expect(Object.keys(parsed.entries ?? {})).toEqual(['s-1'])
    expect(Object.keys(parsed.entries?.['s-1'] ?? {}).sort()).toEqual([
      'candidates', 'consumed', 'dismissed', 'effectiveRoute', 'seq', 'sessionId', 'signature', 'turn', 'updatedAt', 'visible',
    ].sort())
  })

  it('user corrupt JSON unknown version oversized payload and invalid fields drop safely without throwing', () => {
    // Given: malformed envelopes and records alongside one valid sibling entry
    const good = { ...sample({ sessionId: 'good' }), updatedAt: 10 }
    const badRecords = [
      { ...sample(), turn: -1, updatedAt: 1 },
      { ...sample(), seq: 1.5, updatedAt: 1 },
      { ...sample(), signature: '', updatedAt: 1 },
      { ...sample(), signature: 'x'.repeat(1_100), updatedAt: 1 },
      { ...sample(), effectiveRoute: 'r'.repeat(400), updatedAt: 1 },
      { ...sample(), candidates: ['短'], updatedAt: 1 },
      { ...sample(), candidates: ['这条候选以逗号结尾，'], updatedAt: 1 },
      { ...sample(), candidates: Array.from({ length: 4 }, (_, i) => '第' + String(i) + '条足够长的候选指令'), updatedAt: 1 },
      { ...sample(), visible: true, dismissed: true, updatedAt: 1 },
      { ...sample(), updatedAt: -5 },
      { ...sample(), updatedAt: Infinity },
      { ...sample(), sessionId: 'different-from-key', updatedAt: 1 },
    ]
    // When: envelope parser and record parser run over all of them
    const corruptedJson = new PredictionStorageStore({ storage: fakeStorage({ [PREDICTION_STORAGE_KEY]: '{broken' }).storage })
    const wrongVersion = parsePredictionStorageEnvelope(envelopeOf({ good }, 99))
    const oversizedRaw = parsePredictionStorageEnvelope(' '.repeat(PREDICTION_STORAGE_MAX_CHARS + 1))
    const parsedBad = badRecords.map(item => parsePersistedPredictionRecord(item, 's-1'))
    const entries: Record<string, unknown> = { good }
    badRecords.forEach((item, index) => { entries['bad-' + String(index)] = item })
    const mixed = parsePredictionStorageEnvelope(envelopeOf(entries))
    const notObject = parsePredictionStorageEnvelope('[]')
    // Then: corrupt/oversized envelopes yield empty maps, bad fields are rejected, and only valid sibling survives
    expect(corruptedJson.read('s-1')).toBeUndefined()
    expect(wrongVersion.size).toBe(0)
    expect(oversizedRaw.size).toBe(0)
    expect(notObject.size).toBe(0)
    expect(parsedBad.every(item => item === undefined)).toBe(true)
    expect([...mixed.keys()]).toEqual(['good'])
    expect(PREDICTION_STORAGE_MAX_SESSIONS).toBe(64)
  })

  it('user oversized stored map with over 64 sessions on disk clamps to 64 newest records', () => {
    // Given: a valid envelope on disk holding 90 valid session records with ascending updatedAt
    const entries: Record<string, unknown> = {}
    for (let i = 0; i < 90; i += 1) {
      const id = 'sess-' + String(i)
      entries[id] = { ...sample({ sessionId: id }), updatedAt: i }
    }
    // When: a store loads that envelope
    const store = new PredictionStorageStore({ storage: fakeStorage({ [PREDICTION_STORAGE_KEY]: envelopeOf(entries) }).storage })
    const oldestKept = store.read('sess-26')
    const dropped = store.read('sess-25')
    const newest = store.read('sess-89')
    // Then: exactly the 64 newest sessions survive
    expect(dropped).toBeUndefined()
    expect(oldestKept?.sessionId).toBe('sess-26')
    expect(newest?.sessionId).toBe('sess-89')
  })

  it('user storage get set and remove exceptions and null storage degrade safely without blocking callers', () => {
    // Given: storage fakes that throw on get, set, or remove and a null storage store
    const backing = fakeStorage({ [PREDICTION_STORAGE_KEY]: envelopeOf({}) })
    backing.errors.get = true
    const loadFailStore = new PredictionStorageStore({ storage: backing.storage })
    backing.errors.get = false
    backing.errors.set = true
    const nullStore = new PredictionStorageStore({ storage: null })
    // When: saves, reads, and clears run while backing methods throw
    let threw = false
    try {
      loadFailStore.save(sample())
      backing.errors.set = false
      loadFailStore.clear('s-1')
      backing.errors.remove = true
      backing.errors.set = true
      loadFailStore.save(sample())
      loadFailStore.clear('s-1')
      nullStore.save(sample())
      nullStore.clear('s-1')
    } catch {
      threw = true
    }
    // Then: nothing throws and in-memory reads remain consistent for current session
    expect(threw).toBe(false)
    expect(loadFailStore.read('s-1')).toBeUndefined()
    expect(nullStore.read('s-1')).toBeUndefined()
  })

  it('user 64-session LRU evicts oldest on 65th write and recency bump keeps refreshed entries on reload', () => {
    // Given: a store with monotonic injected clock writing 64 sessions
    const backing = fakeStorage()
    let clock = 1_000
    const store = new PredictionStorageStore({ storage: backing.storage, now: () => { clock += 1; return clock } })
    for (let i = 0; i < PREDICTION_STORAGE_MAX_SESSIONS; i += 1) {
      store.save(sample({ sessionId: 's-' + String(i), signature: 'sig-' + String(i) }))
    }
    const reloadedBefore = new PredictionStorageStore({ storage: backing.storage })
    // When: 65th session is added, then oldest remaining is bumped before adding one more
    store.save(sample({ sessionId: 's-64', signature: 'sig-64' }))
    const after65 = new PredictionStorageStore({ storage: backing.storage })
    after65.save(sample({ sessionId: 's-1', signature: 'sig-1-updated' }))
    after65.save(sample({ sessionId: 's-65', signature: 'sig-65' }))
    const after66 = new PredictionStorageStore({ storage: backing.storage })
    // Then: s-0 was evicted at 65, s-1 survived after refresh while next oldest s-2 was evicted at 66
    expect(reloadedBefore.read('s-0')?.sessionId).toBe('s-0')
    expect(after65.read('s-0')).toBeUndefined()
    expect(after65.read('s-1')?.sessionId).toBe('s-1')
    expect(after65.read('s-64')?.sessionId).toBe('s-64')
    expect(after66.read('s-1')?.signature).toBe('sig-1-updated')
    expect(after66.read('s-2')).toBeUndefined()
    expect(after66.read('s-65')?.sessionId).toBe('s-65')
    const savedEntries = JSON.parse(backing.data.get(PREDICTION_STORAGE_KEY) ?? '{}') as { entries?: Record<string, unknown> }
    expect(Object.keys(savedEntries.entries ?? {})).toHaveLength(64)
  })

  it('user default storage resolution is isolated per store in non-browser runtimes without shared localStorage', () => {
    // Given: two stores created without an injected storage where localStorage is absent
    const a = new PredictionStorageStore()
    const b = new PredictionStorageStore()
    // When: only store A saves a record
    a.save(sample())
    // Then: store B never sees it
    expect(a.read('s-1')?.sessionId).toBe('s-1')
    expect(b.read('s-1')).toBeUndefined()
  })
})

describe('liangshen prediction local feedback store', () => {
  it('user feedback isolates workspaces, overwrites opposite actions per candidate, and caps entries at 24', () => {
    // Given: a shared fake storage and a monotonically increasing clock
    const backing = fakeStorage()
    let clock = 1_000
    const store = new PredictionFeedbackStore({ storage: backing.storage, now: () => ++clock })
    // When: opposite actions overwrite the same workspace+candidate while another workspace stays independent, then 30 items cycle
    store.recordAdopted('/ws/a', 's1', '加缓存')
    const afterAdopt = store.select('/ws/a')
    store.recordDismissed('/ws/a', 's1', ['加缓存'])
    const afterDismiss = store.select('/ws/a')
    store.recordAdopted('/ws/b', 's2', '加缓存')
    const wsBIsolated = store.select('/ws/b')
    for (let i = 0; i < 30; i += 1) store.recordAdopted('/ws/a', 's1', '候选动作-' + String(i))
    const listed = store.list()
    const persisted = backing.data.get(PREDICTION_FEEDBACK_STORAGE_KEY) ?? ''
    // Then: latest action replaced the opposite one, workspaces never leak, cap is 24 and envelope version is 1
    expect(afterAdopt).toEqual({ adopted: ['加缓存'], dismissed: [] })
    expect(afterDismiss).toEqual({ adopted: [], dismissed: ['加缓存'] })
    expect(wsBIsolated).toEqual({ adopted: ['加缓存'], dismissed: [] })
    expect(PREDICTION_FEEDBACK_MAX_ENTRIES).toBe(24)
    expect(listed).toHaveLength(24)
    expect(listed.some(entry => entry.candidate === '候选动作-0')).toBe(false)
    expect(listed.some(entry => entry.candidate === '候选动作-29')).toBe(true)
    expect(persisted.length).toBeLessThanOrEqual(PREDICTION_FEEDBACK_STORAGE_MAX_CHARS)
    expect(JSON.parse(persisted).version).toBe(PREDICTION_FEEDBACK_STORAGE_VERSION)
    expect(PREDICTION_STORAGE_KEY).not.toBe(PREDICTION_FEEDBACK_STORAGE_KEY)
  })

  it('user feedback rejects corrupt, wrong-version, oversized, and invalid records and survives storage exceptions', () => {
    // Given: corrupt JSON, wrong version envelopes, mixed valid/invalid entries, and throwing storage backends
    const badJson = fakeStorage({ [PREDICTION_FEEDBACK_STORAGE_KEY]: '{broken-json' })
    const wrongVersion = fakeStorage({ [PREDICTION_FEEDBACK_STORAGE_KEY]: JSON.stringify({ version: 99, entries: [] }) })
    const mixed = fakeStorage({
      [PREDICTION_FEEDBACK_STORAGE_KEY]: JSON.stringify({
        version: PREDICTION_FEEDBACK_STORAGE_VERSION,
        entries: [
          { workspace: '/ws/a', sessionId: 's1', candidate: '有效候选', action: 'adopted', updatedAt: 10 },
          { workspace: '   ', sessionId: 's1', candidate: '空工作区', action: 'adopted', updatedAt: 11 },
          { workspace: '/ws/a', sessionId: 's1', candidate: 'x'.repeat(201), action: 'adopted', updatedAt: 12 },
          { workspace: '/ws/a', sessionId: 's1', candidate: '换\n行候选', action: 'adopted', updatedAt: 13 },
          { workspace: '/ws/a', sessionId: 's1', candidate: '未知动作', action: 'maybe', updatedAt: 14 },
          null,
        ],
      }),
    })
    const throwing = fakeStorage()
    throwing.errors.get = true
    throwing.errors.set = true
    // When: stores are constructed, queried with invalid workspaces, and written against throwing storage
    const sBad = new PredictionFeedbackStore({ storage: badJson.storage })
    const sVer = new PredictionFeedbackStore({ storage: wrongVersion.storage })
    const sMixed = new PredictionFeedbackStore({ storage: mixed.storage })
    const sThrow = new PredictionFeedbackStore({ storage: throwing.storage })
    sThrow.recordAdopted('/ws/a', 's1', '内存仍保留')
    sMixed.recordAdopted('', 's1', '不应记录')
    sMixed.recordDismissed('   ', 's1', ['不应记录'])
    for (let i = 0; i < 6; i += 1) sMixed.recordAdopted('/ws/a', 's1', '批量-' + String(i))
    // Then: corrupt states load empty, only the valid entry survives, exceptions do not throw, and select caps each kind at 4
    expect(sBad.list()).toEqual([])
    expect(sVer.list()).toEqual([])
    expect(parsePredictionFeedbackEnvelope('x'.repeat(PREDICTION_FEEDBACK_STORAGE_MAX_CHARS + 1))).toEqual([])
    expect(sThrow.list()).toEqual([{ workspace: '/ws/a', sessionId: 's1', candidate: '内存仍保留', action: 'adopted', updatedAt: expect.any(Number) }])
    expect(sMixed.list().some(entry => entry.candidate === '不应记录')).toBe(false)
    expect(sMixed.select('').adopted).toEqual([])
    expect(sMixed.select(undefined).adopted).toEqual([])
    expect(sMixed.select('/ws/a').adopted).toEqual(['批量-5', '批量-4', '批量-3', '批量-2'])
  })
})