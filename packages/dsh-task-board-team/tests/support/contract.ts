/**
 * Frozen samples are examples, not schemas. Requests reject undeclared members; responses require only declared members.
 * Comparison is recursive, with explicit optional, opaque, nullable, and Authorization-placeholder allowances.
 */
import { readFileSync, readdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(HERE, '../../../..')

export const CONTRACT_DIR = join(REPO_ROOT, 'team-hub', 'contract')

export interface ContractSample {
  interface: string
  file: string
  method?: string
  path?: string
  request: RequestExample
  response: ResponseExample
}

export interface RequestExample {
  headers?: Record<string, string>
  query?: Record<string, string>
  body?: Record<string, unknown>
}

export interface ResponseExample {
  status?: number
  body?: Record<string, unknown>
}

export interface ContractSet {
  present: boolean
  samples: ContractSample[]
}

/** Optional request-body paths, addressed relative to the body or each array element. */
export const OPTIONAL_BODY_KEYS: Readonly<Record<string, readonly string[]>> = {
  'issues.claim': ['execution_attempt_id', 'lease_token'],
  'issues.settle': ['error'],
  'hosts.register': [],
  'questions.create': ['options[].description', 'multi_select', 'ask_id', 'ask_version'],
}

/** Optional response paths are separate because response nesting differs from request nesting. */
export const OPTIONAL_RESPONSE_KEYS: Readonly<Record<string, readonly string[]>> = {
  'questions.create': ['question.options[].description'],
}

/** Opaque Host-owned members are checked only for presence as objects. */
export const OPEN_MEMBERS: Readonly<Record<string, readonly string[]>> = {
  'issues.settle': ['verification_evidence'],
}

export function loadContractSamples(dir: string = CONTRACT_DIR): ContractSet {
  let names: string[]
  try {
    names = readdirSync(dir).filter(name => name.endsWith('.json')).sort()
  } catch {
    return { present: false, samples: [] }
  }
  const samples: ContractSample[] = []
  for (const file of names) {
    let parsed: unknown
    try {
      parsed = JSON.parse(readFileSync(join(dir, file), 'utf8'))
    } catch {
      continue
    }
    if (typeof parsed !== 'object' || parsed === null) continue
    const record = parsed as Record<string, unknown>
    if (typeof record.interface !== 'string') continue
    const request = typeof record.request === 'object' && record.request !== null
      ? record.request as Record<string, unknown>
      : {}
    const response = typeof record.response === 'object' && record.response !== null
      ? record.response as Record<string, unknown>
      : {}
    samples.push({
      interface: record.interface,
      file,
      ...(typeof record.method === 'string' ? { method: record.method } : {}),
      ...(typeof record.path === 'string' ? { path: record.path } : {}),
      request: {
        ...(isRecord(request.headers) ? { headers: request.headers as Record<string, string> } : {}),
        ...(isRecord(request.query) ? { query: request.query as Record<string, string> } : {}),
        ...(isRecord(request.body) ? { body: request.body as Record<string, unknown> } : {}),
      },
      response: {
        ...(typeof response.status === 'number' ? { status: response.status } : {}),
        ...(isRecord(response.body) ? { body: response.body as Record<string, unknown> } : {}),
      },
    })
  }
  return { present: samples.length > 0, samples }
}

export interface RejectedHandshake {
  case: string
  example: string
  status: number
  error: string
}

export interface HandshakeSample {
  url: string
  headers: Record<string, string>
  rejected: RejectedHandshake[]
}

export interface EventSample {
  event: string
  recipient: string
  payload: Record<string, unknown>
}

function readJson(file: string): Record<string, unknown> {
  return JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>
}

/** A missing handshake sample is a contract failure, never a reason to skip the check. */
export function loadHandshakeSample(dir: string = CONTRACT_DIR): HandshakeSample {
  const record = readJson(join(dir, 'ws-handshake.json'))
  const headers: Record<string, string> = {}
  if (isRecord(record.headers)) {
    for (const [name, value] of Object.entries(record.headers)) headers[name] = String(value)
  }
  const rejected: RejectedHandshake[] = []
  if (Array.isArray(record.rejected)) {
    for (const entry of record.rejected) {
      if (!isRecord(entry)) continue
      rejected.push({
        case: String(entry.case ?? ''),
        example: String(entry.example ?? ''),
        status: typeof entry.status === 'number' ? entry.status : 0,
        error: String(entry.error ?? ''),
      })
    }
  }
  return { url: String(record.url ?? ''), headers, rejected }
}

/** Build pushed events only from the frozen catalogue so tests cannot invent hub payloads. */
export function loadEventCatalogue(dir: string = CONTRACT_DIR): Map<string, EventSample> {
  const record = readJson(join(dir, 'ws-events.json'))
  const events = new Map<string, EventSample>()
  if (!Array.isArray(record.events)) return events
  for (const entry of record.events) {
    if (!isRecord(entry) || typeof entry.event !== 'string') continue
    events.set(entry.event, {
      event: entry.event,
      recipient: String(entry.recipient ?? ''),
      payload: isRecord(entry.payload) ? entry.payload : {},
    })
  }
  return events
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function sampleForCall(set: ContractSet, method: string, path: string): ContractSample | undefined {
  const wanted = path.split('?')[0]
  for (const sample of set.samples) {
    if (sample.method !== method || sample.path === undefined) continue
    if (matchesTemplate(sample.path, wanted)) return sample
  }
  return undefined
}

function matchesTemplate(template: string, path: string): boolean {
  const expected = template.split('/')
  const actual = path.split('/')
  if (expected.length !== actual.length) return false
  return expected.every((segment, index) => segment.startsWith(':') ? actual[index] !== '' : segment === actual[index])
}

export interface ActualCall {
  headers: Record<string, string>
  query: Record<string, string>
  body: Record<string, unknown>
  method: string
  path: string
}

interface CompareContext {
  optional: readonly string[]
  open: readonly string[]
  closed: boolean
}

function memberPath(path: string, key: string): string {
  return path === '' ? key : path + '.' + key
}

export function compareRequest(sample: ContractSample, actual: ActualCall): string[] {
  const problems: string[] = []
  const context: CompareContext = {
    optional: OPTIONAL_BODY_KEYS[sample.interface] ?? [],
    open: OPEN_MEMBERS[sample.interface] ?? [],
    closed: true,
  }
  compareHeaders(sample, actual, problems)
  compareObject(sample.request.query ?? {}, actual.query, sample.interface + ' query', '', context, problems)
  const declaredBody = sample.request.body ?? {}
  if (isEmptyBodyExample(sample)) {
    // An empty POST example still permits only the protocol-optional body keys.
    for (const key of Object.keys(actual.body)) {
      if (!context.optional.includes(key)) problems.push(sample.interface + ' body.' + key + ' is not part of this interface')
    }
    return problems
  }
  compareObject(declaredBody, actual.body, sample.interface + ' body', '', context, problems)
  return problems
}

function isEmptyBodyExample(sample: ContractSample): boolean {
  const body = sample.request.body
  return sample.method !== 'GET' && body !== undefined && Object.keys(body).length === 0
}

function compareHeaders(sample: ContractSample, actual: ActualCall, problems: string[]): void {
  const declared = sample.request.headers
  if (declared === undefined) return
  const present = new Set(Object.keys(actual.headers).map(name => name.toLowerCase()))
  for (const name of Object.keys(declared)) {
    const wanted = name.toLowerCase()
    if (!present.has(wanted)) {
      problems.push(sample.interface + ' sends no ' + name + ' header')
      continue
    }
    if (wanted === 'authorization') {
      const value = actual.headers[name] ?? actual.headers[wanted] ?? ''
      if (!/^Bearer \S+$/.test(value)) problems.push(sample.interface + ' Authorization is not a Bearer credential')
    }
  }
}

function compareObject(
  declared: Record<string, unknown>,
  actual: Record<string, unknown>,
  where: string,
  path: string,
  context: CompareContext,
  problems: string[],
): void {
  if (context.closed) {
    for (const key of Object.keys(actual)) {
      if (key in declared) continue
      if (context.optional.includes(memberPath(path, key))) continue
      problems.push(where + '.' + key + ' is not part of this interface')
    }
  }
  for (const [key, value] of Object.entries(declared)) {
    const mine = actual[key]
    if (mine === undefined) {
      if (!context.optional.includes(memberPath(path, key))) problems.push(where + '.' + key + ' is missing')
      continue
    }
    compareValue(value, mine, where + '.' + key, memberPath(path, key), context, problems)
  }
}

function kindOf(value: unknown): string {
  if (Array.isArray(value)) return 'array'
  if (value === null) return 'null'
  return typeof value
}

function compareValue(
  declared: unknown,
  actual: unknown,
  where: string,
  path: string,
  context: CompareContext,
  problems: string[],
): void {
  if (context.open.includes(path)) return
  if (Array.isArray(declared)) {
    if (!Array.isArray(actual)) {
      problems.push(where + ' is ' + kindOf(actual) + ', the sample shows array')
      return
    }
    compareArray(declared, actual, where, path, context, problems)
    return
  }
  if (isRecord(declared)) {
    if (!isRecord(actual)) {
      problems.push(where + ' is ' + kindOf(actual) + ', the sample shows object')
      return
    }
    compareObject(declared, actual, where, path, context, problems)
    return
  }
  if (declared === null || actual === null) return
  if (typeof declared !== typeof actual) {
    problems.push(where + ' is ' + kindOf(actual) + ', the sample shows ' + kindOf(declared))
  }
}

/** Array members are optional when any example element uses them and required when every element does. */
function compareArray(
  declared: readonly unknown[],
  actual: readonly unknown[],
  where: string,
  path: string,
  context: CompareContext,
  problems: string[],
): void {
  if (declared.length === 0) return
  const examples = declared.filter(isRecord)
  const allowed = new Set(examples.flatMap(example => Object.keys(example)))
  const required = examples.length === 0
    ? []
    : Object.keys(examples[0]).filter(key => examples.every(example => key in example))
  const elementPath = path + '[]'
  for (const [index, mine] of actual.entries()) {
    const at = where + '[' + String(index) + ']'
    const example = declared[index] ?? declared[declared.length - 1]
    if (!isRecord(example)) {
      compareValue(example, mine, at, elementPath, context, problems)
      continue
    }
    if (!isRecord(mine)) {
      problems.push(at + ' is ' + kindOf(mine) + ', the sample shows object')
      continue
    }
    const row = mine as Record<string, unknown>
    for (const key of Object.keys(row)) {
      if (allowed.has(key) || context.optional.includes(memberPath(elementPath, key))) continue
      problems.push(at + '.' + key + ' is not part of this interface')
    }
    for (const key of required) {
      if (key in row || context.optional.includes(memberPath(elementPath, key))) continue
      problems.push(at + '.' + key + ' is missing')
    }
    for (const [key, value] of Object.entries(row)) {
      const owner = examples.find(entry => key in entry)
      if (owner === undefined) continue
      compareValue(owner[key], value, at + '.' + key, memberPath(elementPath, key), context, problems)
    }
  }
}

/** Responses require every declared member but tolerate fields added after the sample was frozen. */
export function compareResponse(sample: ContractSample, body: Record<string, unknown> | undefined): string[] {
  const declared = sample.response.body
  if (declared === undefined || body === undefined) return []
  const problems: string[] = []
  const context: CompareContext = {
    optional: OPTIONAL_RESPONSE_KEYS[sample.interface] ?? [],
    open: OPEN_MEMBERS[sample.interface] ?? [],
    closed: false,
  }
  compareObject(declared, body, sample.interface + ' response', '', context, problems)
  return problems
}
