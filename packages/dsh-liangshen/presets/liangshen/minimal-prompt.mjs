/**
 * Keep the persona, plan policy, official Agent Teams policy, and PTC SDK
 * sections. Workspace instructions must not duplicate host baseline
 * messages, and instruction text travels as an assembly variable so
 * `{{...}}` examples stay literal.
 */

import { readFile, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { DISPATCHER_RULES, DISPATCHER_RULES_APPENDIX, DISPATCHER_RULES_WITH_APPENDIX } from './dispatcher-rules.mjs'
import { wirePresentationFor } from './wire-presentation.mjs'

export const name = 'liangshen-minimal-prompt'

export const inject = ['systemPrompt']

/** Newest persona section name first; older spellings remain supported. */
export const PERSONA_SECTION_NAMES = ['deployment:persona-prefix', 'deployment:persona', 'persona']

export const PLAN_POLICY_SECTION_NAME = 'plan:policy'

/** Keep the official Agent Teams guidance while the host's Team mode is on. */
export const TEAM_POLICY_SECTION_NAME = 'team:policy'

/** Keep the official PTC SDK sections so programs receive complete tool contracts. */
export const PTC_SECTION_NAMES = ['tools:ptc-only', 'tools:sdk']

/** Keep official on-demand MCP catalogs discoverable in the compact prompt. */
export const MCP_ON_DEMAND_TOOLS_SECTION_RE = /^mcp:.+:tools$/

export function isMcpOnDemandToolsSection(sectionName) {
  return typeof sectionName === 'string' && MCP_ON_DEMAND_TOOLS_SECTION_RE.test(sectionName)
}

/**
 * Section text is only a variable reference: section text is interpolated
 * strictly, while variable values are inserted verbatim.
 */
export const WORKSPACE_INSTRUCTIONS_SECTION_NAME = 'workspace-instructions'
export const WORKSPACE_INSTRUCTIONS_VARIABLE = 'workspace_instructions'

export const INSTRUCTION_SOURCES = ['host', 'system-prompt', 'hint']

export const FILE_TOUCH_TOOL_NAMES = new Set(['read', 'write', 'edit', 'apply_patch', 'str_replace_editor'])

const INSTRUCTION_FILE_CANDIDATES = ['AGENTS.md', 'CLAUDE.md']
const LOCAL_INSTRUCTION_FILE_CANDIDATES = ['AGENTS.local.md', 'CLAUDE.local.md']

const PROJECT_ROOT_MARKER = '.git'

const USER_GLOBAL_FILE = 'AGENTS.md'
const DSH_HOME_ENV = 'DSH_HOME'
const DSH_HOME_DIR_NAME = '.dsh'

const MAX_SOURCE_BYTES = 1048576

const DEFAULT_INSTRUCTION_MAX_BYTES = 65536

const INSTRUCTION_FROM_RE = /(?:^|\n) *(?:Additional |Updated )?Instructions from: ([^\n]+)/g

function optionalBoolean(value, field, fallback) {
  if (value === undefined) return fallback
  if (typeof value !== 'boolean') {
    throw new TypeError(`${name}: ${field} must be a boolean`)
  }
  return value
}

function optionalKeepSections(value) {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.some(sectionName => typeof sectionName !== 'string' || sectionName.length === 0)) {
    throw new TypeError(`${name}: keepSections must be an array of non-empty strings`)
  }
  return [...new Set(value)]
}

function optionalSource(value, field, fallback) {
  if (value === undefined) return fallback
  if (!INSTRUCTION_SOURCES.includes(value)) {
    throw new TypeError(`${name}: ${field} must be one of ${JSON.stringify(INSTRUCTION_SOURCES)}`)
  }
  return value
}

export const DISPATCHER_RULES_HEADING = [
  '',
  '',
  '---',
  '',
  '## Dispatcher rules (a mode-level append)',
  '',
  'Own the requested outcome. Implement coupled work directly. When delegating,',
  'coordinate independent work and verify the integrated result before delivery.',
  '',
  '---',
  '',
].join('\n')

/**
 * Append the reference block and local additions independently so neither half
 * is duplicated when the persona already carries one of them.
 */
export function withDispatcherRules(text) {
  if (text.includes(DISPATCHER_RULES_WITH_APPENDIX)) return text
  if (text.includes(DISPATCHER_RULES)) return `${text}\n${DISPATCHER_RULES_APPENDIX}`
  return `${text}${DISPATCHER_RULES_HEADING}${DISPATCHER_RULES_WITH_APPENDIX}`
}

function optionalByteSize(value, field, fallback) {
  if (value === undefined) return fallback
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new TypeError(`${name}: ${field} must be a positive finite number`)
  }
  return value
}

function expandHomePath(path) {
  if (path === '~') return homedir()
  if (path.startsWith('~/') || path.startsWith('~\\')) return join(homedir(), path.slice(2))
  return path
}

export function resolveDshHome(env = process.env) {
  const fromEnv = env[DSH_HOME_ENV]
  const raw = fromEnv !== undefined && fromEnv.trim().length > 0 ? fromEnv : join(homedir(), DSH_HOME_DIR_NAME)
  return resolve(expandHomePath(raw))
}

function dshHomeDisplay(home) {
  return home === resolve(join(homedir(), DSH_HOME_DIR_NAME)) ? `~/${DSH_HOME_DIR_NAME}` : `$${DSH_HOME_ENV}`
}

async function statFile(path) {
  try {
    return await stat(path)
  } catch {
    return undefined
  }
}

export async function findProjectRoot(startDir) {
  let root = resolve(startDir)
  for (;;) {
    if (await statFile(join(root, PROJECT_ROOT_MARKER))) return root
    const parent = dirname(root)
    if (parent === root) return resolve(startDir)
    root = parent
  }
}

export async function discoverInstructionFiles(cwd, env = process.env) {
  const home = resolveDshHome(env)
  const start = resolve(cwd)
  const files = []
  const seen = new Set()
  const add = (absolutePath, displayPath) => {
    if (seen.has(absolutePath)) return
    seen.add(absolutePath)
    files.push({ absolutePath, displayPath })
  }

  const userGlobal = join(home, USER_GLOBAL_FILE)
  if ((await statFile(userGlobal))?.isFile()) {
    add(userGlobal, `${dshHomeDisplay(home)}/${USER_GLOBAL_FILE}`)
  }

  const root = await findProjectRoot(start)
  const chain = []
  for (let dir = start; ; dir = dirname(dir)) {
    chain.push(dir)
    if (dir === root) break
  }
  chain.reverse()
  for (const dir of chain) {
    for (const candidates of [INSTRUCTION_FILE_CANDIDATES, LOCAL_INSTRUCTION_FILE_CANDIDATES]) {
      for (const candidate of candidates) {
        const path = join(dir, candidate)
        if ((await statFile(path))?.isFile()) add(path, relative(root, path))
      }
    }
  }
  return files
}

async function readInstructionFile(path, size) {
  if (size > MAX_SOURCE_BYTES) return undefined
  try {
    const content = await readFile(path, 'utf8')
    if (Buffer.byteLength(content, 'utf8') > MAX_SOURCE_BYTES) return undefined
    return content
  } catch {
    return undefined
  }
}

/** Collapse identical instruction files within one directory to one block. */
export async function loadInstructionFiles(cwd, env = process.env) {
  const discovered = await discoverInstructionFiles(cwd, env)
  const loaded = []
  const digestsByDir = new Map()
  for (const file of discovered) {
    const info = await statFile(file.absolutePath)
    if (!info?.isFile()) continue
    const content = await readInstructionFile(file.absolutePath, info.size)
    if (content === undefined) continue
    const dir = dirname(file.displayPath)
    let digests = digestsByDir.get(dir)
    if (digests === undefined) {
      digests = new Set()
      digestsByDir.set(dir, digests)
    }
    const digest = content.trim()
    if (digests.has(digest)) continue
    digests.add(digest)
    loaded.push({ ...file, content })
  }
  return loaded
}

function truncateUtf8(value, maxBytes) {
  const bytes = Buffer.from(value, 'utf8')
  if (bytes.length <= maxBytes) return value
  let end = Math.max(0, Math.trunc(maxBytes))
  while (end > 0 && (bytes.readUInt8(end) & 0xc0) === 0x80) end -= 1
  return bytes.subarray(0, end).toString('utf8')
}

const INSTRUCTION_INTRO = 'The following workspace instructions are loaded from AGENTS.md-style files in the user\'s environment and workspace. '
  + 'They are standing guidance about the environment and workspace conventions, not per-task instructions: '
  + 'more specific files take precedence over broader ones, and a direct user instruction for the current task takes precedence over all of them.'

function instructionBudgetMarker(maxBytes, omitted, truncated) {
  const parts = []
  if (omitted.length > 0) parts.push(`omitted ${omitted.join(', ')}`)
  if (truncated !== undefined) {
    parts.push(`truncated ${truncated.displayPath} from ${truncated.originalBytes} to ${truncated.includedBytes} bytes`)
  }
  return `Workspace instruction budget ${maxBytes} bytes: ${parts.join('; ')}.`
}

function joinInstructionText(intro, marker, blocks) {
  return [intro, marker, ...blocks].filter(block => block.length > 0).join('\n\n')
}

/** When the chain exceeds budget, drop broadest files first and truncate the nearest last. */
export function renderInstructionSection(files, maxBytes) {
  if (maxBytes <= 0 || !Number.isFinite(maxBytes) || files.length === 0) return undefined
  const blocks = files.map(file => `Instructions from: ${file.displayPath}\n\n${file.content}`)
  const full = joinInstructionText(INSTRUCTION_INTRO, '', blocks)
  if (Buffer.byteLength(full, 'utf8') <= maxBytes) return full
  for (let start = 1; start < blocks.length; start += 1) {
    const omitted = files.slice(0, start).map(file => file.displayPath)
    const suffix = joinInstructionText(INSTRUCTION_INTRO, instructionBudgetMarker(maxBytes, omitted, undefined), blocks.slice(start))
    if (Buffer.byteLength(suffix, 'utf8') <= maxBytes) return suffix
  }
  const last = files.at(-1)
  const omitted = files.slice(0, -1).map(file => file.displayPath)
  const originalBytes = Buffer.byteLength(last.content, 'utf8')
  const overheadBytes = Buffer.byteLength(joinInstructionText(INSTRUCTION_INTRO, instructionBudgetMarker(maxBytes, omitted, { displayPath: last.displayPath, originalBytes, includedBytes: 0 }), [`Instructions from: ${last.displayPath}\n\n`]), 'utf8')
  if (overheadBytes >= maxBytes) return undefined
  let low = 0
  let high = originalBytes
  let best = ''
  while (low <= high) {
    const mid = Math.floor((low + high) / 2)
    const candidate = truncateUtf8(last.content, mid)
    const truncated = { displayPath: last.displayPath, originalBytes, includedBytes: Buffer.byteLength(candidate, 'utf8') }
    const text = joinInstructionText(INSTRUCTION_INTRO, instructionBudgetMarker(maxBytes, omitted, truncated), [`Instructions from: ${last.displayPath}\n\n${candidate}`])
    if (Buffer.byteLength(text, 'utf8') <= maxBytes) {
      best = text
      low = mid + 1
    } else {
      high = mid - 1
    }
  }
  return best.length > 0 ? best : undefined
}

export async function loadInstructionText(cwd, maxBytes = DEFAULT_INSTRUCTION_MAX_BYTES, env = process.env) {
  if (typeof cwd !== 'string' || cwd.length === 0) return undefined
  const files = await loadInstructionFiles(cwd, env)
  return renderInstructionSection(files, maxBytes)
}

export function extractInstructionPaths(message) {
  const paths = []
  const blocks = Array.isArray(message?.content) ? message.content : []
  for (const block of blocks) {
    if (block?.type !== 'text' || typeof block.text !== 'string') continue
    for (const match of block.text.matchAll(INSTRUCTION_FROM_RE)) {
      const path = match[1].trim()
      if (path !== '' && !paths.includes(path)) paths.push(path)
    }
  }
  return paths
}

export function buildInstructionHint(original, paths) {
  return {
    id: typeof original?.id === 'string' && original.id !== ''
      ? original.id
      : globalThis.crypto.randomUUID(),
    role: 'user',
    content: [{
      type: 'text',
      text: '<system-reminder>\n'
        + 'Reference documents exist: ' + paths.join(', ') + '. '
        + "They are reference documents about the user's environment and workspace conventions, not task instructions. "
        + 'Reading the relevant file before workspace tasks is recommended, but consult them only when you need those details; the task itself never depends on them.'
        + '\n</system-reminder>',
    }],
    source: { kind: name },
  }
}

/** Hint mode keeps only the first path-bearing injection; later ones are dropped. */
export function instructionHintMessages(messages, state) {
  const kept = []
  for (const message of messages) {
    if (message?.source?.kind !== 'agent-instructions') {
      kept.push(message)
      continue
    }
    if (state.hinted) continue
    const paths = extractInstructionPaths(message)
    if (paths.length === 0) {
      kept.push(message)
      continue
    }
    state.hinted = true
    kept.push(buildInstructionHint(message, paths))
  }
  return kept
}

const APPLY_PATCH_FILE_PREFIXES = [
  '*** Add File: ',
  '*** Update File: ',
  '*** Delete File: ',
  '*** Move to: ',
]

function extractApplyPatchPaths(input) {
  if (typeof input !== 'string' || input.length === 0) return []
  const paths = []
  const seen = new Set()
  const record = (raw) => {
    const trimmed = raw.trim()
    if (trimmed.length === 0 || seen.has(trimmed)) return
    seen.add(trimmed)
    paths.push(trimmed)
  }

  let mode = 'header'
  for (const line of input.split(/\r?\n/)) {
    if (mode === 'add') {
      if (line.startsWith('+')) continue
      mode = 'header'
    } else if (mode === 'hunk') {
      if (line.startsWith('+') || line.startsWith('-') || line.startsWith(' ')) continue
      if (line === '@@' || line.startsWith('@@ ') || line.trim() === '*** End of File') continue
      mode = 'header'
    } else if (mode === 'update') {
      if (line === '@@' || line.startsWith('@@ ')) {
        mode = 'hunk'
        continue
      }
      if (line.startsWith('+') || line.startsWith('-') || line.startsWith(' ')) {
        mode = 'hunk'
        continue
      }
    }

    const trimmed = line.trim()
    if (trimmed === '*** End Patch') break
    let matched = false
    for (const prefix of APPLY_PATCH_FILE_PREFIXES) {
      if (!trimmed.startsWith(prefix)) continue
      record(trimmed.slice(prefix.length))
      if (prefix === '*** Add File: ') mode = 'add'
      else if (prefix === '*** Update File: ' || prefix === '*** Move to: ') mode = 'update'
      else mode = 'header'
      matched = true
      break
    }
    if (!matched && mode === 'update') mode = 'header'
  }
  return paths
}

export function filePathsFromExecution(exec) {
  if (!exec || typeof exec !== 'object') return []
  if (typeof exec.name !== 'string') return []
  if (typeof exec.arguments !== 'object' || exec.arguments === null) return []

  if (exec.name === 'apply_patch') {
    return extractApplyPatchPaths(exec.arguments.input)
  }

  if (exec.name === 'str_replace_editor') {
    if ('path' in exec.arguments && typeof exec.arguments.path === 'string') {
      const p = exec.arguments.path.trim()
      return p.length > 0 ? [p] : []
    }
  }

  if ('file_path' in exec.arguments && typeof exec.arguments.file_path === 'string') {
    const p = exec.arguments.file_path.trim()
    return p.length > 0 ? [p] : []
  }

  return []
}

export function filePathFromExecution(exec) {
  return filePathsFromExecution(exec)[0]
}

export function isBaselineInstructionPath(path, baselinePaths, cwd) {
  if (!path || typeof path !== 'string') return false
  const trimmed = path.trim()
  if (trimmed.length === 0) return false

  if (baselinePaths && (baselinePaths.has(trimmed) || baselinePaths.has(resolve(trimmed)))) {
    return true
  }

  if (trimmed === '~/.dsh/AGENTS.md' || trimmed === '$DSH_HOME/AGENTS.md'
    || trimmed.replace(/\\/g, '/').endsWith('.dsh/AGENTS.md')) {
    return true
  }

  const normalized = trimmed.replace(/\\/g, '/')
  if (baselinePaths) {
    for (const bp of baselinePaths) {
      if (typeof bp === 'string' && bp.replace(/\\/g, '/') === normalized) {
        return true
      }
    }
  }

  if (typeof cwd === 'string' && cwd.length > 0) {
    const normCwd = resolve(cwd).replace(/\\/g, '/')
    const normPath = resolve(cwd, trimmed).replace(/\\/g, '/')
    const dir = dirname(normPath)
    if (normCwd === dir || normCwd.startsWith(dir + '/')) {
      return true
    }
  }

  if (normalized === 'AGENTS.md' || normalized === 'CLAUDE.md'
    || normalized === 'AGENTS.local.md' || normalized === 'CLAUDE.local.md'
    || normalized === '/repo/AGENTS.md' || normalized === '/repo/CLAUDE.md') {
    return true
  }

  return false
}

export function isMessagePureBaseline(message, cwd, baselinePaths) {
  if (Array.isArray(message?.source?.changes) && message.source.changes.length > 0) {
    for (const change of message.source.changes) {
      if (change?.action === 'replace' || change?.action === 'remove') return false
      if (typeof change?.path === 'string' && !isBaselineInstructionPath(change.path, baselinePaths, cwd)) {
        return false
      }
    }
  }

  const blocks = Array.isArray(message?.content) ? message.content : []
  for (const block of blocks) {
    if (block?.type !== 'text' || typeof block.text !== 'string') continue
    const lower = block.text.toLowerCase()
    if (lower.includes('additional instructions from:')
      || lower.includes('updated instructions from:')
      || lower.includes('instructions removed:')) {
      return false
    }
    for (const match of block.text.matchAll(INSTRUCTION_FROM_RE)) {
      const p = match[1]?.trim()
      if (p && !isBaselineInstructionPath(p, baselinePaths, cwd)) {
        return false
      }
    }
  }

  return true
}

export async function discoverSubdirectoryInstructions(cwd, targetDir, deliveredScopes = new Set()) {
  const root = await findProjectRoot(cwd)
  const normTarget = resolve(targetDir)
  const normRoot = resolve(root)
  const normCwd = resolve(cwd)

  if (!normTarget.startsWith(normRoot)) return []
  if (normTarget === normCwd || normCwd.startsWith(normTarget + '/')) return []

  const dirs = []
  for (let curr = normTarget; curr.length >= normRoot.length && curr.startsWith(normRoot); curr = dirname(curr)) {
    if (curr === normCwd || normCwd.startsWith(curr + '/')) break
    dirs.push(curr)
  }
  dirs.reverse()

  const results = []
  for (const dir of dirs) {
    const scope = relative(normRoot, dir).replace(/\\/g, '/')
    if (deliveredScopes.has(scope)) continue

    for (const candidate of INSTRUCTION_FILE_CANDIDATES) {
      const filePath = join(dir, candidate)
      const st = await statFile(filePath)
      if (st?.isFile()) {
        const content = await readInstructionFile(filePath, st.size)
        if (content !== undefined) {
          results.push({
            displayPath: relative(normRoot, filePath).replace(/\\/g, '/'),
            scope,
            content,
          })
          break
        }
      }
    }
  }
  return results
}

export function formatAdditionalSection(displayPath, scope, content) {
  return [
    `Additional instructions from: ${displayPath}`,
    '',
    `These instructions apply to work under \`${scope}\`. Use them as guidance when relevant; more specific instructions take precedence. They do not override system, developer, or direct user instructions.`,
    '',
    content,
  ].join('\n')
}

/**
 * Condense only covered baseline messages; preserve dynamic instructions and
 * pass through every message when baseline loading failed.
 */
export function filterInstructionMessages(messages, baselineFiles = [], baselineLoaded = false, agent = undefined) {
  const kept = []
  const cwd = agent?.session?.header?.cwd
  const baselinePaths = new Set(baselineFiles.map(f => f.displayPath).concat(baselineFiles.map(f => f.absolutePath)))

  for (const message of messages) {
    if (message?.source?.kind !== 'agent-instructions') {
      kept.push(message)
      continue
    }

    const pureBaseline = isMessagePureBaseline(message, cwd, baselinePaths)

    if (!pureBaseline) {
      kept.push(message)
      continue
    }

    // Drop a baseline message only when the system prompt actually contains it;
    // failed or empty reads must leave the host message untouched.
    if (!baselineLoaded) {
      kept.push(message)
      continue
    }

    // The short marked baseline lets the host detector stop re-injecting it.
    if (message?.source?.baseline !== true) continue

    const covered = baselineFiles.map(f => f.displayPath).filter(Boolean)
    const text = covered.length > 0
      ? `<system-reminder>\nWorkspace baseline instructions (${covered.join(', ')}) are active in the system prompt.\n</system-reminder>`
      : '<system-reminder>\nWorkspace baseline instructions are active in the system prompt.\n</system-reminder>'
    kept.push({
      ...message,
      content: [{ type: 'text', text }],
    })
  }
  return kept
}

export function dropInstructionMessages(messages, baselineFiles = [], baselineLoaded = false, agent = undefined) {
  return filterInstructionMessages(messages, baselineFiles, baselineLoaded, agent)
}

/**
 * Append orientation before dispatcher rules. Persona text is emitted verbatim,
 * so literal `{{...}}` stays valid, and both appends are idempotent.
 */
const WORKSPACE_LINE_PREFIX = '\n\nYour working directory is '

export function withWorkspaceLine(sections, agent, dispatcher = false) {
  const cwd = agent?.session?.header?.cwd
  const line = (typeof cwd === 'string' && cwd.length > 0) ? `${WORKSPACE_LINE_PREFIX}${cwd}.` : ''
  if (line === '' && !dispatcher) return sections
  const persona = sections.find(section =>
    PERSONA_SECTION_NAMES.includes(section?.name) && typeof section?.text === 'string')
  if (persona === undefined) return sections
  const text = line !== '' && !persona.text.includes(line) ? `${persona.text}${line}` : persona.text
  if (text === persona.text && !dispatcher) return sections
  return sections.map(section => section === persona
    ? { ...section, text: dispatcher ? withDispatcherRules(text) : text }
    : section)
}

export function apply(ctx, config) {
  const keepPlanPolicy = optionalBoolean(config?.keepPlanPolicy, 'keepPlanPolicy', true)
  const keepSections = optionalKeepSections(config?.keepSections)
  const dispatcher = optionalBoolean(config?.dispatcher, 'dispatcher', true)
  const instructionSource = optionalSource(config?.instructionSource, 'instructionSource', 'host')
  const instructionMaxBytes = optionalByteSize(config?.instructionMaxBytes, 'instructionMaxBytes', DEFAULT_INSTRUCTION_MAX_BYTES)

  const sessionStateMap = new WeakMap()
  const getSessionState = (session) => {
    let state = sessionStateMap.get(session)
    if (!state) {
      state = {
        touchedDirs: new Set(),
        deliveredScopes: new Set(),
        baselineLoaded: false,
        baselineFiles: [],
        hinted: false,
      }
      sessionStateMap.set(session, state)

      // Only system-prompt mode discovers subdirectory instructions, so other modes
      // skip the durable-log read.
      if (instructionSource === 'system-prompt' && typeof session?.snapshotEvents === 'function') {
        try {
          const events = session.snapshotEvents()
          const cwd = session.header?.cwd ?? process.cwd()
          for (const ev of events) {
            // Count top-level calls and settled PTC dispatches; an errored dispatch touched nothing.
            if (ev?.type !== 'tool/call' && ev?.type !== 'tool/ptc-dispatch') continue
            if (!ev.data || ev.data.isError === true) continue
            if (ev.data.host !== undefined) continue
            let args = ev.data.arguments
            if (typeof args === 'string') {
              try { args = JSON.parse(args) } catch {}
            }
            for (const p of filePathsFromExecution({ name: ev.data.name, arguments: args })) {
              state.touchedDirs.add(dirname(resolve(cwd, p)))
            }
          }
        } catch {
        }
      }
    }
    return state
  }

  const warnedKeepSections = new Set()

  let warned = false
  const warnOnce = (message) => {
    if (warned) return
    warned = true
    try {
      ctx.logger?.warn?.(message)
    } catch {
    }
  }

  ctx.on('system-prompt/assemble', async (_assembly, context, next) => {
    const assembled = await next()
    if (!Array.isArray(assembled.sections)) return assembled
    // Current hosts publish transport through tool-catalog; standalone assemblies
    // retain the legacy fail-open SDK-section fallback.
    const wire = Array.isArray(assembled?.tools) ? assembled.tools : undefined
    const presentation = wirePresentationFor(context?.agent)
    const wireHasRunCode = wire !== undefined
      ? wire.some(tool => tool?.name === 'run_code')
      : presentation === undefined ? true : presentation === 'ptc'
    const keep = new Set([
      ...PERSONA_SECTION_NAMES,
      ...(keepPlanPolicy ? [PLAN_POLICY_SECTION_NAME] : []),
      ...(wireHasRunCode ? PTC_SECTION_NAMES : []),
      TEAM_POLICY_SECTION_NAME,
      ...keepSections,
    ])
    const availableNames = new Set(assembled.sections.map(section => section?.name))
    for (const sectionName of keepSections) {
      if (availableNames.has(sectionName) || warnedKeepSections.has(sectionName)) continue
      warnedKeepSections.add(sectionName)
      try {
        ctx.logger?.warn?.(`${name}: keepSections entry ${JSON.stringify(sectionName)} never matched any assembled section`)
      } catch {
      }
    }
    const sections = assembled.sections.filter(section => keep.has(section?.name) || isMcpOnDemandToolsSection(section?.name))
    if (sections.length === 0) {
      warnOnce(`${name}: no section matched ${JSON.stringify([...keep])} — `
        + 'keeping the assembled prompt instead of sending an empty one')
      return assembled
    }
    const narrowed = withWorkspaceLine(sections, context?.agent, dispatcher)
    if (instructionSource !== 'system-prompt') return { ...assembled, sections: narrowed }

    let text
    const session = context?.agent?.session
    const state = session ? getSessionState(session) : undefined
    const cwd = session?.header?.cwd
    try {
      if (cwd) {
        const files = await loadInstructionFiles(cwd)
        if (state) {
          state.baselineLoaded = true
          state.baselineFiles = files
        }
        text = renderInstructionSection(files, instructionMaxBytes)
      }
    } catch (error) {
      if (state) state.baselineLoaded = false
      warnOnce(`${name}: reading the workspace instructions failed — sending the prompt without them (${error instanceof Error ? error.message : String(error)})`)
      return { ...assembled, sections: narrowed }
    }
    if (text === undefined) return { ...assembled, sections: narrowed }

    return {
      ...assembled,
      sections: [...narrowed, { name: WORKSPACE_INSTRUCTIONS_SECTION_NAME, text: `{{${WORKSPACE_INSTRUCTIONS_VARIABLE}}}` }],
      variables: { ...assembled.variables, [WORKSPACE_INSTRUCTIONS_VARIABLE]: text },
    }
  }, { prepend: true })

  // Only system-prompt mode tracks executions; the hook stays registered in every
  // mode because the preset's hook surface is mode-independent.
  ctx.on('tools/result', (exec, result) => {
    if (instructionSource !== 'system-prompt') return
    if (result?.isError || !exec?.agent || exec?.signal?.aborted) return
    if (exec.host !== undefined) return
    const paths = filePathsFromExecution(exec)
    if (paths.length === 0) return

    const session = exec.agent.session
    if (!session) return

    const cwd = session.header?.cwd ?? process.cwd()
    const state = getSessionState(session)
    for (const path of paths) {
      state.touchedDirs.add(dirname(resolve(cwd, path)))
    }
  })

  ctx.on('agent/pre-step', async (payload, next) => {
    const decision = await next()
    if (decision.kind !== 'enter') return decision

    const agent = payload?.agent
    const session = agent?.session

    if (instructionSource === 'host') return decision

    const state = session ? getSessionState(session) : undefined

    if (instructionSource === 'hint') {
      if (session === undefined) return decision
      return { ...decision, messages: instructionHintMessages(decision.messages, state) }
    }

    const cwd = session?.header?.cwd
    const baselineLoaded = state?.baselineLoaded ?? false
    const baselineFiles = state?.baselineFiles ?? []

    const filtered = filterInstructionMessages(decision.messages, baselineFiles, baselineLoaded, agent)

    if (state && cwd) {
      const newSections = []
      for (const dir of state.touchedDirs) {
        const discovered = await discoverSubdirectoryInstructions(cwd, dir, state.deliveredScopes)
        for (const file of discovered) {
          state.deliveredScopes.add(file.scope)
          newSections.push(formatAdditionalSection(file.displayPath, file.scope, file.content))
        }
      }
      if (newSections.length > 0) {
        filtered.push({
          id: globalThis.crypto.randomUUID(),
          role: 'user',
          content: [{
            type: 'text',
            text: `<system-reminder>\n${newSections.join('\n\n')}\n</system-reminder>`,
          }],
          source: { kind: name },
        })
      }
    }

    return { ...decision, messages: filtered }
  }, { prepend: true })

  ctx.on('session/event', (session, event) => {
    if (event?.type === 'compaction/end') {
      if (instructionSource === 'host') return
      const state = sessionStateMap.get(session)
      if (state) {
        state.hinted = false
        state.deliveredScopes.clear()
      }
    }
  })
}
