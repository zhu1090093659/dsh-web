/**
 * The catalog reads the request's scoped tool surface, installs registry
 * restrictions for paged namespaces, and publishes a durable summary. An
 * unreadable surface keeps the last publication instead of claiming no tools.
 */

import {
  DEFAULT_IDLE_RECLAIM_STEPS,
  DEFAULT_MAX_ACTIVE_NAMESPACES,
  TOOL_ACTIVATE_NAME,
  integerAtLeast,
  latestVisiblePluginMessage,
  namespaceOf,
  partitionWireTools,
  reconcileStepMessage,
  replayActivations,
  sessionEvents,
  summarizeInactive,
  validatePagedToolPatterns,
} from './paging.mjs'
import { publishWirePresentation } from './wire-presentation.mjs'

export const name = 'liangshen-tool-catalog'

export const inject = ['systemPrompt']

/**
 * Publish the pre-restriction partition for tool-activate; scoped readers
 * cannot recover paged names after the restriction is installed.
 */
const pagedSurfaceByAgent = new WeakMap()
const pagedSurfaceBySession = new WeakMap()

function publishPagedSurface(agent, surface) {
  if (agent === undefined || agent === null) return
  const session = agent.session
  if (surface === undefined) {
    pagedSurfaceByAgent.delete(agent)
    if (session !== undefined && session !== null) pagedSurfaceBySession.delete(session)
    return
  }
  pagedSurfaceByAgent.set(agent, surface)
  if (session !== undefined && session !== null) pagedSurfaceBySession.set(session, surface)
}

export function pagedNamespacesFor(agent) {
  if (agent === undefined || agent === null) return undefined
  const byAgent = pagedSurfaceByAgent.get(agent)
  if (byAgent !== undefined) return byAgent
  const session = agent.session
  if (session === undefined || session === null) return undefined
  return pagedSurfaceBySession.get(session)
}

const DEFAULT_DESCRIPTION_MAX_LENGTH = 200

export const PRESENTATION_MODES = ['native', 'ptc']

/** A missing code runtime degrades to native instead of advertising `run_code`. */
export const DEFAULT_PRESENTATION = 'ptc'

/**
 * The resident-token ceiling is diagnostic only: crossing it warns once and
 * never drops a tool the session may need.
 */
export const DEFAULT_MAX_RESIDENT_TOKENS = 8000

function schemaCharacters(schema) {
  try {
    return JSON.stringify(schema)?.length ?? 0
  } catch {
    return 0
  }
}

export function estimateSurfaceTokens(schemas) {
  let characters = 0
  for (const schema of Array.isArray(schemas) ? schemas : []) {
    if (schema === null || schema === undefined) continue
    characters += schemaCharacters(schema)
  }
  return Math.ceil(characters / 4)
}

function measureSurface(schemas, count = 3) {
  let characters = 0
  const heaviest = []
  for (const schema of Array.isArray(schemas) ? schemas : []) {
    if (schema === null || schema === undefined) continue
    const own = schemaCharacters(schema)
    characters += own
    const tokens = Math.ceil(own / 4)
    const entry = { name: typeof schema?.name === 'string' ? schema.name : '(unnamed)', tokens }
    let index = 0
    while (index < heaviest.length && heaviest[index].tokens >= tokens) index += 1
    if (index >= count) continue
    heaviest.splice(index, 0, entry)
    if (heaviest.length > count) heaviest.length = count
  }
  return { tokens: Math.ceil(characters / 4), heaviest }
}

const MAX_SIGNATURE_DEPTH = 4

const SCALAR_TYPES = new Set(['string', 'number', 'integer', 'boolean', 'null'])

function optionalBoolean(value, field, fallback) {
  if (value === undefined) return fallback
  if (typeof value !== 'boolean') {
    throw new TypeError(`${name}: ${field} must be a boolean`)
  }
  return value
}

/** Normalize legacy `both` and boolean `ptcPresentation` values with one-time warnings. */
function resolvePresentation(config, warn) {
  const explicit = config?.presentation
  if (explicit !== undefined) {
    if (explicit === 'both') {
      if (config?.ptcPresentation !== undefined) {
        optionalBoolean(config.ptcPresentation, 'ptcPresentation', true)
        warn('the ptcPresentation key is deprecated — presentation takes precedence over it')
      }
      warn("the 'both' presentation was removed in 0.2.1; mapping 'both' -> 'ptc'")
      return 'ptc'
    }
    if (!PRESENTATION_MODES.includes(explicit)) {
      throw new TypeError(`${name}: presentation must be one of ${JSON.stringify(PRESENTATION_MODES)}`)
    }
    if (config?.ptcPresentation !== undefined) {
      optionalBoolean(config.ptcPresentation, 'ptcPresentation', true)
      warn('the ptcPresentation key is deprecated — presentation takes precedence over it')
    }
    return explicit
  }
  if (config?.ptcPresentation !== undefined) {
    const legacy = optionalBoolean(config.ptcPresentation, 'ptcPresentation', true)
    warn(`the ptcPresentation key is deprecated; use presentation instead (mapping ${legacy ? "true -> 'ptc'" : "false -> 'native'"})`)
    return legacy ? 'ptc' : 'native'
  }
  return DEFAULT_PRESENTATION
}

function validateRetiredAnchorTools(value) {
  if (value === undefined) return
  if (!Array.isArray(value)) {
    throw new TypeError(`${name}: anchorTools must be an array of tool names`)
  }
  for (const entry of value) {
    if (typeof entry !== 'string' || entry.trim() === '') {
      throw new TypeError(`${name}: anchorTools entries must be non-empty tool names`)
    }
  }
}

/**
 * Curated lines override mechanical truncation only for tools this preset
 * mounts; every other tool keeps its capped schema description.
 */

export const CURATED_TOOL_SUMMARIES = new Map([
  ['bash', 'Run a command in a fresh bash shell (`command`, optional `timeoutMs`, `workdir`, `run_in_background`).'],
  ['pwsh', 'Run a command in a fresh PowerShell process (`command`, optional `timeoutMs`, `workdir`, `run_in_background`); native Windows paths and `$env:NAME` variables.'],
  ['read', 'Read one UTF-8 text file as line-numbered content (`file_path`, optional `offset` and `limit`).'],
  ['read_image', 'Read a PNG/JPEG/WebP/GIF image file and return the image itself (`file_path`); large images are downscaled automatically.'],
  ['write', 'Create or fully replace one UTF-8 text file (`file_path`, `content`).'],
  ['edit', 'Replace literal text in one existing file (`file_path`, `old_string`, `new_string`, optional `replace_all`).'],
  ['apply_patch', 'Apply a structured multi-file patch in one call (`input`, using `*** Begin Patch` / `*** Add File:` / `*** Update File:` / `*** Delete File:` / `*** End Patch`).'],
  ['str_replace_editor', 'View, create, and edit files (`command`, `path`, `file_text`, `old_str` / `new_str`, `insert_line`, `view_range`); local-only, in remote execution hosts use read/write/edit/apply_patch.'],
  ['glob', 'Find files whose paths match a glob pattern (`pattern`, optional `path`); up to 100 paths in modification-time order.'],
  ['grep', 'Search file contents with a ripgrep expression (`pattern`, optional `path`, optional `include`); matching lines with line numbers.'],
  ['job_output', 'Read a background job: output since the previous read, or the finished result (`job_id`, optional `wait`, `timeout_ms`).'],
  ['job_list', 'List the background jobs started by this session with their ids, kinds, and statuses.'],
  ['job_kill', 'Request cancellation of a running background job (`job_id`, optional `reason`).'],
  ['todo_write', 'Record and update the plan as one todo per concrete step (`todos`: content and status); skip it for trivial single-step work.'],
  ['create_goal', 'Create a persisted goal that keeps this session working across automatic continuation rounds (`objective`, optional `max_goal_rounds`).'],
  ['get_goal', 'Read the current session goal, including the id and revision that update_goal requires.'],
  ['update_goal', 'Change one goal: edit, pause, resume, complete or blocked (`goal_id`, `revision`, `action`, plus `objective`, `max_goal_rounds`, `blocked_reason`).'],
  ['exit_plan_mode', 'Present the completed plan for user review (`plan`, markdown starting with a title); approval is the only way out of plan mode.'],
  ['subagent', 'Delegate a self-contained task to a subagent that works in its own context and returns its result, not its steps (`description`, `prompt`, optional `provider` / `model` / `reasoning_effort`).'],
  ['subagent_fork', 'Delegate a task to a subagent seeded with this conversation (`description`, `prompt`); it inherits the parent route, so route fields are not accepted.'],
  ['list_subagent_models', 'Discover the subagent routes this session authorizes (`provider`, optional `model`); the returned ids feed the delegation tools.'],
  ['send_message', 'Send a message to an agent in the subagent tree (`agent`, `message`); a working agent receives it at its next step, an idle one starts a new turn.'],
  ['list_agents', 'List the entire subagent tree, the caller included, as rows of name, status and description; it takes no arguments.'],
  ['wait_agent', 'Wait for input at the next step: agent messages, completion notifications and user steering (`timeout_ms`, 10000 to 3600000, default 30000).'],
  ['interrupt_agent', 'Ask a subagent to stop its current work (`agent`); the call returns without waiting for it to settle.'],
  ['ask_user_question', 'Ask the user a concise question and wait for the answer (`questions`: id, question, optional header, options, and custom input).'],
  ['web_search', 'Search the web for current information (one to four `queries`); returns a merged summary and its source URLs.'],
  ['skill', 'Load the full instructions of one session skill (`name`); call it before acting on a task that names or matches a skill.'],
  ['tool_activate', 'Load one paged tool namespace back onto the wire and into the generated SDK (`namespace`, exactly as the catalog names it).'],
  ['fact_register', 'Pin one key fact into the working context (`fact`, optional `tag`), or unpin with `revoke`; at most twelve short facts stay pinned.'],
  ['ralph', 'Run a foreground fresh-agent Ralph loop toward one immutable objective (`objective`, optional `maxRounds`); only when the human explicitly asks for it.'],
  ['list_mcp_resources', 'List the resources an MCP server exposes (`server`, optional `cursor`).'],
  ['list_mcp_resource_templates', 'List the parameterized resource URI templates of one MCP server (`server`, optional `cursor`).'],
  ['read_mcp_resource', 'Read one MCP resource by URI from the named server (`server`, `uri`).'],
])

export function catalogDescription(value, maxLength) {
  const normalized = String(value ?? '').replaceAll(/\s+/g, ' ').trim()
  if (maxLength === undefined || maxLength <= 0 || normalized.length <= maxLength) return normalized
  return `${normalized.slice(0, maxLength - 3)}...`
}

export function toolSummary(schema, maxLength) {
  const name = schema?.name
  if (typeof name === 'string' && CURATED_TOOL_SUMMARIES.has(name)) {
    return CURATED_TOOL_SUMMARIES.get(name)
  }
  return catalogDescription(schema?.description, maxLength)
}

function renderLiteral(value) {
  const json = JSON.stringify(value)
  return json === undefined ? 'JsonValue' : json
}

export function renderJsonSchemaType(schema, depth = 0) {
  if (schema === null || typeof schema !== 'object' || Array.isArray(schema)) return 'JsonValue'
  const union = Array.isArray(schema.oneOf) ? schema.oneOf : Array.isArray(schema.anyOf) ? schema.anyOf : undefined
  if (union !== undefined && union.length > 0) {
    const parts = union.map(node => renderJsonSchemaType(node, depth))
    return [...new Set(parts)].join(' | ')
  }
  if (Object.hasOwn(schema, 'const')) return renderLiteral(schema.const)
  if (Array.isArray(schema.enum) && schema.enum.length > 0) return schema.enum.map(renderLiteral).join(' | ')
  if (Array.isArray(schema.type)) {
    const parts = schema.type.map(type => (typeof type === 'string' ? type : 'JsonValue'))
    return [...new Set(parts)].join(' | ')
  }
  if (SCALAR_TYPES.has(schema.type)) return schema.type === 'integer' ? 'number' : schema.type
  if (schema.type === 'array') {
    const items = schema.items === undefined ? 'JsonValue' : renderJsonSchemaType(schema.items, depth + 1)
    return items.includes('|') ? `(${items})[]` : `${items}[]`
  }
  if (schema.type === 'object' || schema.properties !== undefined) {
    if (depth >= MAX_SIGNATURE_DEPTH) return 'JsonValue'
    const properties = schema.properties !== undefined && typeof schema.properties === 'object' && !Array.isArray(schema.properties)
      ? Object.entries(schema.properties)
      : []
    if (properties.length === 0) return 'Record<string, JsonValue>'
    const required = new Set(Array.isArray(schema.required) ? schema.required : [])
    const fields = properties.map(([field, child]) => (
      `${field}${required.has(field) ? '' : '?'}: ${renderJsonSchemaType(child, depth + 1)}`
    ))
    return `{ ${fields.join(', ')} }`
  }
  return 'JsonValue'
}

export function renderSignature(parameters) {
  if (parameters === null || typeof parameters !== 'object' || Array.isArray(parameters)) return ''
  const type = renderJsonSchemaType(parameters)
  return type === 'JsonValue' ? '' : `(${type})`
}

/** Sort entries for stable text and omit `run_code`; the transport is not a catalog tool. */
export function catalogEntries(schemas, maxLength, options) {
  const patterns = Array.isArray(options?.patterns) ? options.patterns : []
  const entries = []
  for (const schema of Array.isArray(schemas) ? schemas : []) {
    const toolName = schema?.name
    if (typeof toolName !== 'string' || toolName === '') continue
    if (toolName === 'run_code') continue
    // Group paged-family tools by namespace instead of scattering them alphabetically.
    const namespace = namespaceOf(toolName, patterns)
    entries.push({
      name: toolName,
      signature: renderSignature(schema.parameters),
      description: toolSummary(schema, maxLength),
      ...(namespace === undefined ? {} : { namespace }),
    })
  }
  return entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
}

const PTC_PROGRAM_LINES = [
  '`run_code` is the only tool that can be called directly. Follow its SDK for syntax. Call listed tools with `await tools.<name>({ ... })` and show selected results with `inspect(...)`.',
  'Root programs run serially. Batch independent reads in one program with `Promise.all`. Use `Promise.allSettled` when partial results matter. Check rejected calls and retry only the missing work.',
]

/** Native lists wire tools; PTC lists SDK-reachable tools plus the program contract. */
export function renderCatalogText(entries, presentation = 'native', inactive = []) {
  const resident = entries.filter(entry => entry.namespace === undefined)
  const byNamespace = new Map()
  for (const entry of entries) {
    if (entry.namespace === undefined) continue
    if (!byNamespace.has(entry.namespace)) byNamespace.set(entry.namespace, [])
    byNamespace.get(entry.namespace).push(entry)
  }
  const lineOf = entry => `- \`${entry.name}${entry.signature}\`: ${entry.description}`
  const available = entries.length === 0
    ? ['No tools are currently available in this session.']
    : [
        '<available_tools>',
        ...resident.map(lineOf),
        ...[...byNamespace.entries()].flatMap(([namespace, group]) => [
          `- namespace \`${namespace}\` (activated):`,
          ...group.map(entry => `  ${lineOf(entry)}`),
        ]),
        '</available_tools>',
      ]
  const footer = inactive.length === 0
    ? 'This is the complete current list and replaces any earlier available-tools list in this session.'
    : 'This is the current on-wire list and replaces any earlier available-tools list in this session.'
  // State paged reachability explicitly because native and PTC expose different surfaces.
  const inactiveReachability = presentation === 'ptc'
    ? 'The page covers the whole surface here, not the wire alone: these namespaces are unreachable from inside a program too until they are activated.'
    : 'This presentation carries no program transport, so the wire is the only surface these namespaces can be reached through.'
  const activate = presentation === 'ptc' ? 'await tools.tool_activate' : 'tool_activate'
  const inactiveBlock = inactive.length === 0 ? [] : [
    '',
    'These tool namespaces are registered but currently paged out of the wire:',
    inactiveReachability,
    'Activate only the namespaces you need. Their tools become available on the next request.',
    '<inactive_namespaces>',
    ...inactive.map(ns => `- \`${ns.namespace}\` (${ns.count} tool${ns.count === 1 ? '' : 's'}${ns.sample === '' ? '' : `, e.g. \`${ns.sample}\``}): ${ns.description} Call \`${activate}({ namespace: ${JSON.stringify(ns.namespace)} })\` to activate it.`),
    '</inactive_namespaces>',
  ]
  const presentationLines = presentation === 'ptc'
    ? ['', ...PTC_PROGRAM_LINES]
    : ['', 'Call the listed tools directly. Submit independent read-only calls together in the same turn. Check each result before dependent work.']
  return [
    '<system-reminder>',
    'The following tools are available in this session:',
    '',
    ...available,
    '',
    footer,
    ...inactiveBlock,
    ...presentationLines,
    '</system-reminder>',
  ].join('\n')
}

function catalogMessageFor(text) {
  return {
    id: globalThis.crypto.randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: name },
  }
}

export function createCatalogMessage(entries, presentation = 'native', inactive = []) {
  return catalogMessageFor(renderCatalogText(entries, presentation, inactive))
}

function isCatalogMessage(message) {
  const source = message?.source
  return source?.kind === name || (source?.kind === 'plugin' && source?.plugin === name)
}

function stateCatalogText(state) {
  if (typeof state.text !== 'string') state.text = renderCatalogText(state.entries, state.presentation, state.inactive)
  return state.text
}

const TS_IDENT_START_RE = /[A-Za-z_$]/
const TS_IDENT_PART_RE = /[A-Za-z0-9_$]/
const TS_WS_RE = /\s/
const TOOL_ARGS_MAP_RE = /^[ \t]*interface\s+ToolArgsMap\s*\{/m
const TOOL_SDK_BINDING_RE = /^[ \t]*tools(?:\.[A-Za-z_$][A-Za-z0-9_$]*|\["(?:\\.|[^"\\])*"\])\s*:\s*\(args:/m

function hasToolsSdkSurface(text) {
  return text.includes('interface ToolArgsMap') || text.includes('Available `run_code` tool')
}

function skipTsSpace(cursor) {
  const { text } = cursor
  let { pos } = cursor
  while (pos < text.length && TS_WS_RE.test(text[pos])) pos += 1
  cursor.pos = pos
}

function readTsBlockComment(cursor) {
  const end = cursor.text.indexOf('*/', cursor.pos + 2)
  const isDoc = cursor.text.startsWith('/**', cursor.pos)
  const inner = isDoc && end !== -1 ? cursor.text.slice(cursor.pos + 3, end).trim() : undefined
  cursor.pos = end === -1 ? cursor.text.length : end + 2
  return inner === undefined ? undefined : inner.replaceAll('*\\/', '*/')
}

function skipTsSpaceAndComments(cursor) {
  for (;;) {
    skipTsSpace(cursor)
    if (!cursor.text.startsWith('/*', cursor.pos)) return
    readTsBlockComment(cursor)
  }
}

function readTsString(cursor) {
  const quote = cursor.text[cursor.pos]
  const start = cursor.pos
  cursor.pos += 1
  let fallback = ''
  while (cursor.pos < cursor.text.length) {
    const ch = cursor.text[cursor.pos]
    if (ch === '\\') {
      const next = cursor.text[cursor.pos + 1]
      cursor.pos += 2
      if (next === undefined) return fallback
      if (next === 'n') fallback += '\n'
      else if (next === 'r') fallback += '\r'
      else if (next === 't') fallback += '\t'
      else if (next === 'b') fallback += '\b'
      else if (next === 'f') fallback += '\f'
      else fallback += next
      continue
    }
    cursor.pos += 1
    if (ch === quote) {
      if (quote === '"') {
        try { return JSON.parse(cursor.text.slice(start, cursor.pos)) } catch { return fallback }
      }
      return fallback
    }
    fallback += ch
  }
  return fallback
}

function readTsIdentifier(cursor) {
  const start = cursor.pos
  let pos = cursor.pos + 1
  while (pos < cursor.text.length && TS_IDENT_PART_RE.test(cursor.text[pos])) pos += 1
  cursor.pos = pos
  return cursor.text.slice(start, pos)
}

function skipTsGeneric(cursor) {
  let depth = 0
  while (cursor.pos < cursor.text.length) {
    const ch = cursor.text[cursor.pos]
    if (ch === '"' || ch === "'") {
      readTsString(cursor)
      continue
    }
    cursor.pos += 1
    if (ch === '<') depth += 1
    else if (ch === '>') {
      depth -= 1
      if (depth <= 0) return
    }
  }
}

function skipTsIndexSignature(cursor) {
  let close = cursor.pos + 1
  while (close < cursor.text.length && cursor.text[close] !== ']') close += 1
  cursor.pos = close < cursor.text.length ? close + 1 : cursor.text.length
  skipTsSpace(cursor)
  if (cursor.text[cursor.pos] === '?') cursor.pos += 1
  skipTsSpace(cursor)
  if (cursor.text[cursor.pos] === ':') {
    cursor.pos += 1
    parseTsType(cursor)
  }
  skipTsSpace(cursor)
  if (cursor.text[cursor.pos] === ';' || cursor.text[cursor.pos] === ',') cursor.pos += 1
}

function readTsMembers(cursor) {
  const members = []
  let pendingDoc = ''
  while (cursor.pos < cursor.text.length) {
    skipTsSpace(cursor)
    if (cursor.pos >= cursor.text.length) break
    const ch = cursor.text[cursor.pos]
    if (ch === '}') {
      cursor.pos += 1
      break
    }
    if (ch === '/' && cursor.text[cursor.pos + 1] === '*') {
      const doc = readTsBlockComment(cursor)
      if (doc !== undefined) pendingDoc = doc
      continue
    }
    if (ch === '[') {
      skipTsIndexSignature(cursor)
      pendingDoc = ''
      continue
    }
    if (ch !== '"' && ch !== "'" && !TS_IDENT_START_RE.test(ch)) {
      cursor.pos += 1
      pendingDoc = ''
      continue
    }
    const key = ch === '"' || ch === "'" ? readTsString(cursor) : readTsIdentifier(cursor)
    skipTsSpace(cursor)
    if (key === 'readonly' && ch !== '"' && ch !== "'" && cursor.text[cursor.pos] !== ':' && cursor.text[cursor.pos] !== '?') {
      pendingDoc = ''
      continue
    }
    let optional = false
    if (cursor.text[cursor.pos] === '?') {
      optional = true
      cursor.pos += 1
    }
    skipTsSpace(cursor)
    if (cursor.text[cursor.pos] !== ':') {
      pendingDoc = ''
      continue
    }
    cursor.pos += 1
    skipTsSpace(cursor)
    const typeStart = cursor.pos
    const schema = parseTsType(cursor)
    const typeText = cursor.text.slice(typeStart, cursor.pos).trim()
    skipTsSpace(cursor)
    if (cursor.text[cursor.pos] === ';' || cursor.text[cursor.pos] === ',') cursor.pos += 1
    if (key !== '') members.push({ key, optional, schema, description: pendingDoc, typeText })
    pendingDoc = ''
  }
  return members
}

function parseTsObjectType(cursor) {
  cursor.pos += 1
  const members = readTsMembers(cursor)
  const properties = {}
  const required = []
  for (const member of members) {
    properties[member.key] = member.schema
    if (!member.optional && !required.includes(member.key)) required.push(member.key)
  }
  return { type: 'object', properties, required }
}

function parseTsType(cursor) {
  const parts = []
  const partTexts = []
  for (;;) {
    skipTsSpaceAndComments(cursor)
    const start = cursor.pos
    const node = parsePrimaryTsType(cursor)
    if (cursor.pos === start) break
    parts.push(node)
    partTexts.push(cursor.text.slice(start, cursor.pos).trim())
    skipTsSpaceAndComments(cursor)
    if (cursor.text[cursor.pos] === '|' && cursor.text[cursor.pos + 1] !== '|') {
      cursor.pos += 1
      continue
    }
    break
  }
  if (parts.length === 0) return {}
  if (parts.length === 1) return parts[0]
  try {
    return { enum: partTexts.map(part => JSON.parse(part)) }
  } catch {
    return { oneOf: parts }
  }
}

function parsePrimaryTsType(cursor) {
  skipTsSpaceAndComments(cursor)
  const ch = cursor.text[cursor.pos]
  let node = {}
  if (ch === undefined || ch === ';' || ch === ',' || ch === '}' || ch === ')' || ch === ']') return node
  if (ch === '(') {
    cursor.pos += 1
    node = parseTsType(cursor)
    skipTsSpaceAndComments(cursor)
    if (cursor.text[cursor.pos] === ')') cursor.pos += 1
  } else if (ch === '{') {
    node = parseTsObjectType(cursor)
  } else if (ch === '"' || ch === "'") {
    node = { const: readTsString(cursor) }
  } else if (TS_IDENT_START_RE.test(ch)) {
    const word = readTsIdentifier(cursor)
    skipTsSpace(cursor)
    if (cursor.text[cursor.pos] === '<') {
      skipTsGeneric(cursor)
      node = word === 'Record' ? { type: 'object' } : {}
    } else if (word === 'string' || word === 'number' || word === 'boolean' || word === 'null') {
      node = { type: word }
    } else if (word === 'integer') {
      node = { type: 'number' }
    } else if (word === 'true' || word === 'false') {
      node = { const: word === 'true' }
    }
  } else if (ch === '-' || (ch >= '0' && ch <= '9')) {
    const start = cursor.pos
    cursor.pos += 1
    while (cursor.pos < cursor.text.length && /[0-9.eE+-]/.test(cursor.text[cursor.pos])) cursor.pos += 1
    const value = Number(cursor.text.slice(start, cursor.pos))
    node = Number.isFinite(value) ? { const: value } : {}
  } else {
    cursor.pos += 1
  }
  for (;;) {
    skipTsSpace(cursor)
    if (cursor.text[cursor.pos] !== '[') break
    let close = cursor.pos + 1
    while (close < cursor.text.length && TS_WS_RE.test(cursor.text[close])) close += 1
    if (cursor.text[close] !== ']') break
    cursor.pos = close + 1
    node = { type: 'array', items: node }
  }
  return node
}

function parseToolArgsMap(text) {
  const match = TOOL_ARGS_MAP_RE.exec(text)
  if (match === null) return undefined
  const openBrace = match.index + match[0].lastIndexOf('{')
  const members = readTsMembers({ text, pos: openBrace + 1 })
  const entries = []
  const seen = new Set()
  for (const member of members) {
    if (member.key === '' || member.key === 'run_code' || seen.has(member.key)) continue
    seen.add(member.key)
    const parameters = member.typeText.startsWith('{')
      ? member.schema
      : { type: 'object', properties: {}, required: [] }
    entries.push({ name: member.key, description: member.description, parameters })
  }
  return entries
}

function parseToolSdkSections(text) {
  const headings = [...text.matchAll(/^Available `run_code` tool `((?:\\.|[^`\\])*)`:[ \t]*$/gm)]
  if (headings.length === 0) {
    const hasPreambleFence = /^```ts[ \t]*\r?\n(?:type JsonValue|declare class Image|declare function inspect|declare class ToolCallError)[\s\S]*?^```/m.test(text)
    return hasPreambleFence ? [] : undefined
  }
  const entries = []
  const seen = new Set()
  for (let index = 0; index < headings.length; index += 1) {
    const match = headings[index]
    const toolName = match[1].replaceAll('\\`', '`')
    if (toolName === '' || toolName === 'run_code' || seen.has(toolName)) continue
    const headingEnd = match.index + match[0].length
    const nextHeading = headings[index + 1]
    const section = text.slice(headingEnd, nextHeading === undefined ? text.length : nextHeading.index)
    const fenceOpen = /^```ts[ \t]*(?:\r?\n|$)/m.exec(section)
    if (fenceOpen === null) continue
    const contentStart = fenceOpen.index + fenceOpen[0].length
    const afterOpen = section.slice(contentStart)
    const fenceClose = /^```[ \t]*(?:\r?\n|$)/m.exec(afterOpen)
    const fenceBody = fenceClose === null ? afterOpen : afterOpen.slice(0, fenceClose.index)
    const binding = TOOL_SDK_BINDING_RE.exec(fenceBody)
    if (binding === null) continue
    const argsSchema = parseTsType({ text: fenceBody, pos: binding.index + binding[0].length })
    const parameters = argsSchema.type === 'object'
      ? { type: 'object', properties: {}, required: [], ...argsSchema }
      : { type: 'object', properties: {}, required: [] }
    const description = section
      .slice(0, fenceOpen.index)
      .split(/\r?\n/)
      .map(line => line.trim())
      .filter(Boolean)
      .join(' ')
    seen.add(toolName)
    entries.push({ name: toolName, description, parameters })
  }
  return entries
}

/**
 * Under a PTC root, scoped reads expose only `run_code`; reconstruct bound
 * tools from the rendered `tools:sdk` section without private registry access.
 * Supports both legacy `interface ToolArgsMap` blocks and per-tool
 * `Available \`run_code\` tool \`...\`:` headings with `tools.<name>` fences.
 */
export function parseToolsSdkSurface(sdkText) {
  if (typeof sdkText !== 'string') return undefined
  return parseToolArgsMap(sdkText) ?? parseToolSdkSections(sdkText)
}

export function apply(ctx, config) {
  const descriptionMaxLength = integerAtLeast(
    name,
    config?.descriptionMaxLength,
    'descriptionMaxLength',
    1,
    DEFAULT_DESCRIPTION_MAX_LENGTH,
  )
  const pagedToolPatterns = validatePagedToolPatterns(name, config?.pagedToolPatterns)
  const maxActiveNamespaces = integerAtLeast(
    name,
    config?.maxActiveNamespaces,
    'maxActiveNamespaces',
    1,
    DEFAULT_MAX_ACTIVE_NAMESPACES,
  )
  const maxResidentTokens = integerAtLeast(
    name,
    config?.maxResidentTokens,
    'maxResidentTokens',
    1,
    DEFAULT_MAX_RESIDENT_TOKENS,
  )
  const idleReclaimSteps = integerAtLeast(
    name,
    config?.idleReclaimSteps,
    'idleReclaimSteps',
    0,
    DEFAULT_IDLE_RECLAIM_STEPS,
  )

  const warned = new Set()
  const warnOnce = (key, detail) => {
    if (warned.has(key)) return
    warned.add(key)
    try {
      ctx.logger?.warn?.(`${name}: ${detail}`)
    } catch {
    }
  }

  validateRetiredAnchorTools(config?.anchorTools)
  if (config?.anchorTools !== undefined) {
    warnOnce('anchor', 'anchor-turn staging is retired — the anchorTools key is accepted but no longer narrows the wire')
  }
  const presentation = resolvePresentation(config, detail => warnOnce(`presentation:${detail}`, detail))

  const agentCatalogState = new WeakMap()

  const agentBySession = new WeakMap()

  // Key restrictions by agent and retain their disposers so concurrent scopes
  // cannot lift each other's filters or leak stale state.
  const agentPaging = new WeakMap()

  // A PTC root exposes only `run_code`; cache parsed SDK bindings so paging can
  // still see preset-scoped tools.
  const agentSdkSurface = new WeakMap()

  const clearScopePaging = (agent) => {
    const state = agentPaging.get(agent)
    if (state === undefined) return
    agentPaging.delete(agent)
    try {
      state.dispose()
    } catch (err) {
      warnOnce('paging-dispose', `lifting an earlier tool restriction failed: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  /**
   * Recompute the restriction from durable events and store the withheld
   * namespaces for the catalog. A refused or unusable scoped view leaves the
   * scope unpaged.
   */
  const scopedToolsOf = (agent) => {
    const agentCtx = agent?.ctx
    if (agentCtx === undefined || agentCtx === null) return undefined
    if (typeof agentCtx.get === 'function') {
      const bound = agentCtx.get('tools')
      if (bound !== undefined) return bound
    }
    try {
      return agentCtx.tools
    } catch {
      return undefined
    }
  }

  const syncScopePaging = (agent) => {
    clearScopePaging(agent)
    // Retract first so every early return cannot leave a stale activation namespace.
    publishPagedSurface(agent, undefined)

    const tools = scopedToolsOf(agent)
    if (tools === undefined || typeof tools.restrict !== 'function') {
      warnOnce('paging-runtime', 'no scoped tools view to page through — the paged namespaces stay reachable through a program in this session')
      return undefined
    }

    // Read with the restriction lifted; an unpopulated registry is not an assembly failure.
    const fullSurface = readSurface(agent, undefined, { quiet: true, forPaging: true }) ?? []
    if (fullSurface.length === 0) return undefined
    // One full-surface partition feeds activation, restriction, and catalog summaries.
    const allPaged = partitionWireTools(fullSurface, pagedToolPatterns, [])
    // Publish before restricting so activation can still report fully active namespaces.
    publishPagedSurface(agent, allPaged.inactive)
    const active = replayActivations(sessionEvents(agent?.session), maxActiveNamespaces, pagedToolPatterns, undefined, idleReclaimSteps).active
    const activeNames = new Set(active)
    const withheld = []
    const inactive = new Map()
    for (const [namespace, group] of allPaged.inactive) {
      if (activeNames.has(namespace)) continue
      inactive.set(namespace, group)
      for (const tool of group) {
        if (typeof tool?.name !== 'string' || tool.name === '') continue
        if (tool.name === 'run_code') continue
        withheld.push(tool.name)
      }
    }
    if (withheld.length === 0) return undefined
    withheld.sort()

    try {
      const dispose = tools.restrict({ deny: withheld })
      if (typeof dispose !== 'function') {
        warnOnce('paging-runtime', 'the tool registry did not confirm the paging restriction — the paged namespaces stay reachable through a program in this session')
        return undefined
      }
      const state = { active, inactive, dispose }
      agentPaging.set(agent, state)
      return state
    } catch (err) {
      // A refused restriction must leave the session's tools untouched.
      warnOnce('paging-runtime', `paging could not restrict this scope's tools: ${err instanceof Error ? err.message : String(err)} — the paged namespaces stay reachable through a program in this session`)
      return undefined
    }
  }

  /**
   * Sync restrictions before prompt providers render; a restriction installed in
   * the assembly waterfall would affect only the next request.
   */
  const syncBeforeAssembly = (agent) => {
    if (agent === undefined) return undefined
    return syncScopePaging(agent)
  }


  const registry = () => ctx.get('tools')
  // The composition enables the PTC registry from this setting plus a mounted
  // runtime, so both facts are required to identify the effective wire.
  const collapsedTransport = () => presentation !== 'native' && ctx.get('ptcRuntime') !== undefined

  /** Read visible schemas through the root-aware API, with legacy fallbacks. */
  const resolveToolsService = (agent) => {
    const supportsRead = (candidate) => (
      typeof candidate?.getAll === 'function'
      || typeof candidate?.schemas === 'function'
      || typeof candidate?.sdkSchemas === 'function'
    )
    const scoped = scopedToolsOf(agent)
    if (supportsRead(scoped)) return scoped
    const reg = registry()
    if (supportsRead(reg)) return reg
    return scoped ?? reg
  }

  const mergeSchemasByName = (primary, secondary) => {
    const merged = []
    const seen = new Set()
    for (const list of [primary, secondary]) {
      for (const entry of Array.isArray(list) ? list : []) {
        const toolName = entry?.name
        if (typeof toolName !== 'string' || toolName === '' || toolName === 'run_code' || seen.has(toolName)) continue
        seen.add(toolName)
        merged.push(entry)
      }
    }
    return merged
  }

  /**
   * `[]` means the scope has no tools; `undefined` means the registry could not
   * be read. Under a PTC root, scoped reads expose only `run_code`, so paging
   * falls back to the unscoped registry and the rendered SDK bindings.
   */
  const readSurface = (agent, stepAdmission, options) => {
    if (Array.isArray(stepAdmission?.declarations)) {
      const declarations = stepAdmission.declarations
      const nonTransport = declarations.filter(entry => entry?.name && entry.name !== 'run_code')
      if (nonTransport.length > 0) return nonTransport
      if (declarations.some(entry => entry?.name === 'run_code')) {
        return options?.forPaging === true ? readUnscopedPagingSurface(agent) : undefined
      }
      return []
    }

    const tools = resolveToolsService(agent)
    if (tools === undefined) return undefined

    if (typeof tools.getAll === 'function') {
      try {
        const entries = tools.getAll(agent)
        if (Array.isArray(entries)) {
          const nonTransport = entries.filter(entry => entry?.name && entry.name !== 'run_code')
          if (nonTransport.length > 0) return nonTransport
          if (entries.some(entry => entry?.name === 'run_code')) {
            return options?.forPaging === true ? readUnscopedPagingSurface(agent, tools) : undefined
          }
          return []
        }
      } catch (err) {
        if (options?.quiet !== true) {
          warnOnce('surface', `no tool schemas available (${err instanceof Error ? err.message : String(err)}) — the catalog keeps its last published state`)
        }
        return undefined
      }
    }

    for (const method of ['schemas', 'sdkSchemas']) {
      if (typeof tools[method] !== 'function') continue
      try {
        const schemas = tools[method](agent, stepAdmission)
        if (Array.isArray(schemas)) return schemas.filter(entry => entry?.name && entry.name !== 'run_code')
      } catch (err) {
        if (options?.quiet !== true) {
          warnOnce('surface', `no tool schemas available (${err instanceof Error ? err.message : String(err)}) — the catalog keeps its last published state`)
        }
        return undefined
      }
    }
    return undefined
  }

  const readUnscopedPagingSurface = (agent, explicitTools) => {
    const tools = explicitTools ?? resolveToolsService(agent)
    let globalEntries = []
    if (typeof tools?.getAll === 'function') {
      try {
        const raw = tools.getAll()
        if (Array.isArray(raw)) globalEntries = raw
      } catch {
        globalEntries = []
      }
    }
    const cached = agent === undefined ? undefined : agentSdkSurface.get(agent)
    const merged = mergeSchemasByName(globalEntries, cached)
    return merged.length > 0 ? merged : undefined
  }

  // `agent/created` passes the payload object, not the agent. Page here before
  // the first assembly so resumed scopes are restricted on their first request.
  ctx.on('agent/created', ({ agent }) => {
    if (agent?.session !== undefined) agentBySession.set(agent.session, agent)
    syncBeforeAssembly(agent)
  })

  // Release the restriction with the agent so a recycled key cannot inherit it.
  ctx.on('agent/disposed', ({ agent }) => {
    agentCatalogState.delete(agent)
    agentSdkSurface.delete(agent)
    clearScopePaging(agent)
  })

  /** Resync only activations and calls into active or paged families; resident calls cannot move the page. */
  const mayMovePaging = (agent, toolName) => !agentPaging.has(agent)
    || typeof toolName !== 'string'
    || toolName === TOOL_ACTIVATE_NAME
    || toolName === 'run_code'
    || namespaceOf(toolName, pagedToolPatterns) !== undefined

  /** Resync after replay-relevant calls so the next assembly sees the updated page. */
  ctx.on('tools/post-execute', (exec, _result, next) => {
    const agent = exec?.agent
    if (mayMovePaging(agent, exec?.name)) syncBeforeAssembly(agent)
    return next()
  }, { prepend: true })

  ctx.on('system-prompt/assemble', async (assembly, context, next) => {
    const agent = context?.agent
    // `toolStep`/`toolSet` is the only request-specific tool surface a listener can read.
    const stepAdmission = context?.toolStep ?? context?.toolSet

    if (agent !== undefined && agent.session !== undefined) {
      agentBySession.set(agent.session, agent)
    }

    // Publish transport before downstream listeners so they read this request's mode.
    const effectivePresentation = collapsedTransport() ? 'ptc' : 'native'
    publishWirePresentation(agent, effectivePresentation)

    syncBeforeAssembly(agent)

    const assembled = await next()

    let surface = agent === undefined ? undefined : readSurface(agent, stepAdmission)
    if (agent !== undefined && surface === undefined) {
      const sdkSection = Array.isArray(assembled?.sections)
        ? assembled.sections.find(section => section?.name === 'tools:sdk')
        : undefined
      const sdkText = typeof sdkSection?.text === 'string'
        ? sdkSection.text
        : (typeof assembled?.prompt === 'string' && hasToolsSdkSurface(assembled.prompt) ? assembled.prompt : undefined)
      const parsed = sdkText === undefined ? undefined : parseToolsSdkSurface(sdkText)
      if (parsed !== undefined) {
        agentSdkSurface.set(agent, parsed)
        surface = parsed
      }
    }


    if (agent === undefined) return assembled
    if (surface === undefined) {
      const previous = agentCatalogState.get(agent)
      if (previous !== undefined && previous.presentation !== effectivePresentation) {
        agentCatalogState.set(agent, {
          entries: previous.entries,
          presentation: effectivePresentation,
          inactive: previous.inactive,
        })
      }
      return assembled
    }

    const { tokens: residentTokens, heaviest } = measureSurface(surface)
    if (residentTokens > maxResidentTokens) {
      const named = heaviest.map(entry => `${entry.name} (${entry.tokens})`).join(', ')
      warnOnce('resident-budget', `the resident tool surface is about ${residentTokens} tokens across ${surface.length} tools, over the ${maxResidentTokens}-token budget; heaviest: ${named} — add matching families to pagedToolPatterns so they are held off the wire until activated`)
    }

    // Advertise only what the installed restriction actually withholds.
    const pagingState = agentPaging.get(agent)
    const inactiveSummary = summarizeInactive(
      pagingState?.inactive ?? [],
      describe => catalogDescription(describe, descriptionMaxLength),
    )

    agentCatalogState.set(agent, {
      entries: catalogEntries(surface, descriptionMaxLength, { patterns: pagedToolPatterns }),
      presentation: effectivePresentation,
      inactive: inactiveSummary,
    })
    return assembled
  }, { prepend: true })

  ctx.on('agent/pre-step', async (payload, next) => {
    const decision = await next()
    if (decision.kind !== 'enter') return decision
    const agent = payload?.agent
    const state = agent === undefined ? undefined : agentCatalogState.get(agent)
    if (state === undefined) return decision

    const candidate = stateCatalogText(state)
    const history = latestVisiblePluginMessage(agent, isCatalogMessage)
    // Never publish the first empty surface; publish a later empty replacement
    // because it reflects a real catalog change.
    const silent = !history.published && state.entries.length === 0 && state.inactive.length === 0
    return reconcileStepMessage(
      decision,
      history,
      candidate,
      () => (silent ? undefined : catalogMessageFor(candidate)),
      isCatalogMessage,
    )
  }, { prepend: true })
}
