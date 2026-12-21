/**
 * Safe remote probe & execution builders for multi-device DSH project aggregation.
 * Scripts and structured JSON inputs travel over stdin (`node -`), avoiding shell
 * interpolation and ARG_MAX limits; stdout uses a framed envelope (`DSH_SSH_RP_V1:`)
 * with automatic gzip compression so login banners never corrupt responses.
 */

import { gunzipSync } from 'node:zlib'
import type {
  RemoteAgentPresetOption,
  RemoteModelOption,
  RemoteModelSelection,
  RemotePinnedProject,
  RemotePromptImageMediaType,
  RemoteProjectSkill,
  RemoteProjectFileMatch,
  RemoteProjectSummary,
  RemoteSessionPage,
  RemoteSessionStats,
  RemoteSessionSummary,
} from '../protocol.ts'
import {
  REMOTE_PROMPT_IMAGE_MAX_BYTES,
  REMOTE_PROMPT_IMAGE_MAX_COUNT,
  REMOTE_PROMPT_IMAGE_MAX_TOTAL_BYTES,
} from '../protocol.ts'

export const ENVELOPE_PREFIX = 'DSH_SSH_RP_V1:'
const SCRIPT_EMIT = String.raw`function emit(obj) {
  const json = JSON.stringify(obj);
  if (json.length >= 1536) {
    const gz = zlib.gzipSync(Buffer.from(json, 'utf8')).toString('base64');
    process.stdout.write('DSH_SSH_RP_V1:gz:' + gz + '\n');
  } else {
    process.stdout.write('DSH_SSH_RP_V1:raw:' + json + '\n');
  }
}`
const SCRIPT_EMIT_RAW = String.raw`function emit(obj) {
  process.stdout.write('DSH_SSH_RP_V1:raw:' + JSON.stringify(obj) + '\n');
}`
const SCRIPT_EXPAND_HOME = String.raw`function expandHome(p) {
  if (!p) return p;
  if (p === '~') return os.homedir();
  if (p.startsWith('~/')) return path.join(os.homedir(), p.slice(2));
  return p;
}`
const SCRIPT_IS_INSIDE = String.raw`function isInside(parent, child) {
  const rel = path.relative(parent, child);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}`
const SCRIPT_PRELUDE_EMIT_HOME = SCRIPT_EMIT + '\n\n' + SCRIPT_EXPAND_HOME
const SCRIPT_PRELUDE_EMIT_HOME_INSIDE = SCRIPT_PRELUDE_EMIT_HOME + '\n\n' + SCRIPT_IS_INSIDE
const SCRIPT_PRELUDE_RAW_EMIT_HOME = SCRIPT_EMIT_RAW + '\n\n' + SCRIPT_EXPAND_HOME
const SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f) return true
  }
  return false
}
const ALLOWED_PERMISSION_MODES = new Set(['read-only', 'workspace-write', 'danger-full-access'])
const MODEL_TOKEN_RE = /^[A-Za-z0-9._:/@-]{1,160}$/
const EFFORT_TOKEN_RE = /^[a-z0-9_-]{1,32}$/
const AGENT_PRESET_TOKEN_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
const ATTACHMENT_ID_RE = /^sha256:[a-f0-9]{64}$/
const RASTER_PATH_EXT_RE = /\.(?:png|jpe?g|webp|gif)$/i

export function validateAgentPreset(value: string): string {
  const trimmed = value.trim()
  if (!AGENT_PRESET_TOKEN_RE.test(trimmed)) {
    throw new Error('invalid agentPreset')
  }
  return trimmed
}

export function validateAttachmentId(id: string): string {
  const trimmed = id.trim()
  if (!ATTACHMENT_ID_RE.test(trimmed)) {
    throw new Error('invalid attachmentId')
  }
  return trimmed
}

export function validateRasterImagePath(rawPath: string): string {
  const safe = validateRemotePath(rawPath, 'path')
  if (!RASTER_PATH_EXT_RE.test(safe)) {
    throw new Error('unsupported image extension')
  }
  return safe
}

export function validateModelToken(value: string, label: string): string {
  const trimmed = value.trim()
  if (!MODEL_TOKEN_RE.test(trimmed)) {
    throw new Error(`invalid ${label}`)
  }
  return trimmed
}

export function validateReasoningEffort(value?: string): string | undefined {
  if (value === undefined || value.trim() === '') return undefined
  const trimmed = value.trim()
  if (!EFFORT_TOKEN_RE.test(trimmed)) {
    throw new Error(`invalid reasoningEffort: ${value}`)
  }
  return trimmed
}

export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`
}

export function validateSessionId(sessionId: string): string {
  const trimmed = sessionId.trim()
  if (!SESSION_ID_RE.test(trimmed) || trimmed.includes('..')) {
    throw new Error(`invalid sessionId: ${sessionId}`)
  }
  return trimmed
}

export function validateRemotePath(remotePath: string, label = 'path'): string {
  const trimmed = remotePath.trim()
  if (trimmed === '' || hasControlChar(trimmed)) {
    throw new Error(`invalid ${label}`)
  }
  return trimmed
}

export function validatePermissionMode(mode?: string): string | undefined {
  if (mode === undefined || mode === '') return undefined
  if (!ALLOWED_PERMISSION_MODES.has(mode)) {
    throw new Error(`unsupported permissionMode: ${mode}`)
  }
  return mode
}

/**
 * Augments PATH for non-interactive SSH exec channels where shell rc files do not run.
 */
export const REMOTE_PATH_SETUP = [
  'export PATH="$HOME/.local/bin:$HOME/Library/pnpm/bin:$HOME/Library/pnpm:$HOME/.volta/bin:$HOME/.fnm/current/bin:$HOME/.local/share/fnm/aliases/default/bin:$HOME/Library/Application Support/fnm/aliases/default/bin:$HOME/.npm-global/bin:$HOME/.local/share/pnpm:$HOME/.local/share/pnpm/bin:$HOME/.bun/bin:$HOME/.yarn/bin:$HOME/.asdf/shims:/opt/homebrew/bin:/usr/local/bin:$PATH"',
  'for _d in "$HOME/.nvm/versions/node"/*/bin "$HOME/.local/share/fnm/node-versions"/*/installation/bin "$HOME/Library/Application Support/fnm/node-versions"/*/installation/bin; do',
  '  if [ -x "$_d/node" ] || [ -x "$_d/dsh" ]; then PATH="$_d:$PATH"; fi',
  'done',
  'export PATH',
].join('\n')

export const REMOTE_NODE_COMMAND = `sh -c ${shellQuote(`${REMOTE_PATH_SETUP}\nexec node -`)}`

export interface DecodedEnvelope<T> {
  payload: T
  compressed: boolean
  wireBytes: number
}

export function decodeFramedEnvelope<T>(stdout: Buffer): DecodedEnvelope<T> {
  const text = stdout.toString('utf8')
  const lines = text.split('\n')
  let markerLine: string | undefined
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const candidate = lines[i]?.trim()
    if (candidate !== undefined && candidate.startsWith(ENVELOPE_PREFIX)) {
      markerLine = candidate
      break
    }
  }
  if (markerLine === undefined) {
    throw new Error('remote probe returned no valid DSH_SSH_RP_V1 envelope')
  }
  const rest = markerLine.slice(ENVELOPE_PREFIX.length)
  const wireBytes = Buffer.byteLength(markerLine, 'utf8')
  if (rest.startsWith('gz:')) {
    const raw = Buffer.from(rest.slice(3), 'base64')
    const json = gunzipSync(raw).toString('utf8')
    return { payload: JSON.parse(json) as T, compressed: true, wireBytes }
  }
  if (rest.startsWith('raw:')) {
    return { payload: JSON.parse(rest.slice(4)) as T, compressed: false, wireBytes }
  }
  throw new Error('remote probe envelope encoding is unsupported')
}

export interface RemoteIndexProbeInput {
  dshHome?: string
  dshBin?: string
  previousFingerprint?: string
  pinnedProjects: RemotePinnedProject[]
  maxSessionsPerProject?: number
}

export interface RemoteIndexProbeOutput {
  ok: boolean
  unchanged?: boolean
  fingerprint?: string
  hostname?: string
  platform?: string
  dshHome?: string
  dshAvailable?: boolean
  dshPath?: string
  hostTurnAvailable?: boolean
  hostTurnPresetsAvailable?: boolean
  models?: RemoteModelOption[]
  defaultModel?: RemoteModelSelection
  agentPresets?: RemoteAgentPresetOption[]
  projects?: RemoteProjectSummary[]
  ungroupedSessions?: RemoteSessionSummary[]
  error?: string
}

export const INDEX_PROBE_CACHE_FILE = 'dsh-ssh-index-cache-v1.json'
export const INDEX_PROBE_CACHE_VERSION = 1
const PROBE_CACHE_ROOTS = ['sessions', 'storages', 'profiles', 'settings.yaml', 'dsh-ssh-host-turn.sock']
const PROBE_CACHE_MARKER = 'DSH_SSH_PROBE_CACHE:'
const PROBE_CACHE_MAX_BYTES = 1024 * 1024
const SCRIPT_PROBE_CACHE_KEY = String.raw`function probeCacheInputKey(input) {
  return JSON.stringify([
    input && input.dshHome ? input.dshHome : '',
    input && Array.isArray(input.pinnedProjects) ? input.pinnedProjects : [],
    input && input.maxSessionsPerProject ? input.maxSessionsPerProject : 60,
    input && input.dshBin ? input.dshBin : '',
  ]);
}`

export function indexProbeCacheInputKey(input: RemoteIndexProbeInput): string {
  return JSON.stringify([
    input.dshHome ? input.dshHome : '',
    Array.isArray(input.pinnedProjects) ? input.pinnedProjects : [],
    input.maxSessionsPerProject ? input.maxSessionsPerProject : 60,
    input.dshBin ? input.dshBin : '',
  ])
}

export type IndexCacheCheckResult =
  | { status: 'fresh'; payload: RemoteIndexProbeOutput }
  | { status: 'miss' }
  | { status: 'stale' }

function shellPathExpression(raw: string | undefined, fallback: string): string {
  const value = raw ?? ''
  if (value === '') return fallback
  if (value === '~') return '"$HOME"'
  if (value.startsWith('~/')) return '"$HOME"/' + shellQuote(value.slice(2))
  return shellQuote(value)
}

export function buildIndexCacheCheckCommand(input: { dshHome?: string; dshBin?: string }): string {
  const homeExpr = shellPathExpression(input.dshHome, '"${DSH_HOME:-$HOME/.dsh}"')
  const customBin = input.dshBin ?? ''
  const binSelect = customBin === ''
    ? 'D=$(command -v dsh 2>/dev/null)'
    : 'if [ -x ' + shellPathExpression(customBin, '') + ' ]; then D=' + shellPathExpression(customBin, '') + '; else D=$(command -v dsh 2>/dev/null); fi'
  const script = [
    'H=' + homeExpr,
    'C="$H/' + INDEX_PROBE_CACHE_FILE + '"',
    'S="$C.stamp"',
    'if [ ! -f "$C" ] || [ ! -f "$S" ]; then printf \'DSH_SSH_PROBE_CACHE:miss\\n\'; exit 0; fi',
    binSelect,
    'set --',
    'R=""',
    'for P in "$H/sessions" "$H/storages" "$H/profiles" "$H/settings.yaml" "$H/dsh-ssh-host-turn.sock"; do if [ -e "$P" ]; then R="${R}1"; set -- "$@" "$P"; else R="${R}0"; fi; done',
    'if [ -n "$D" ] && [ -e "$D" ]; then set -- "$@" "$D"; fi',
    'if [ "$#" -gt 0 ]; then',
    '  N=$(find -H "$@" \\( -newer "$S" -o -cnewer "$S" \\) -print 2>/dev/null) || { printf \'DSH_SSH_PROBE_CACHE:stale\\n\'; exit 0; }',
    '  if [ -n "$N" ]; then printf \'DSH_SSH_PROBE_CACHE:stale\\n\'; exit 0; fi',
    'fi',
    'IFS= read -r J < "$C"',
    'if [ -z "$J" ]; then printf \'DSH_SSH_PROBE_CACHE:stale\\n\'; exit 0; fi',
    'printf \'DSH_SSH_PROBE_CACHE:fresh\\n%s\\n%s\\n%s\\n\' "$R" "$D" "$J"',
  ].join('\n')
  return `sh -c ${shellQuote(REMOTE_PATH_SETUP + '\n' + script)}`
}

export function decodeIndexCacheCheck(stdout: string, input: RemoteIndexProbeInput): IndexCacheCheckResult | undefined {
  const lines = stdout.split(/\r?\n/)
  let markerIndex = -1
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]
    if (line !== undefined && line.startsWith(PROBE_CACHE_MARKER)) { markerIndex = i; break }
  }
  if (markerIndex < 0) return undefined
  const verdict = lines[markerIndex]!.slice(PROBE_CACHE_MARKER.length).trim()
  if (verdict === 'miss') return { status: 'miss' }
  if (verdict === 'stale') return { status: 'stale' }
  if (verdict !== 'fresh') return undefined
  const rootsLine = lines[markerIndex + 1]
  const binLine = lines[markerIndex + 2]
  if (rootsLine === undefined || binLine === undefined) return undefined
  const body = lines.slice(markerIndex + 3).join('\n').trim()
  if (body === '') return undefined
  let parsed: unknown
  try { parsed = JSON.parse(body) } catch { return undefined }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined
  const entry = parsed as { version?: unknown; inputKey?: unknown; roots?: unknown; result?: unknown }
  if (entry.version !== INDEX_PROBE_CACHE_VERSION) return undefined
  if (entry.inputKey !== indexProbeCacheInputKey(input)) return undefined
  if (entry.roots !== rootsLine.trim()) return undefined
  const result = entry.result
  if (typeof result !== 'object' || result === null || Array.isArray(result)) return undefined
  const record = result as { ok?: unknown; unchanged?: unknown; dshPath?: unknown }
  if (record.ok !== true || record.unchanged === true) return undefined
  const cachedBin = typeof record.dshPath === 'string' ? record.dshPath.trim() : ''
  if (cachedBin !== binLine.trim()) return undefined
  return { status: 'fresh', payload: result as RemoteIndexProbeOutput }
}

const INDEX_PROBE_BODY = String.raw`
${SCRIPT_PROBE_CACHE_KEY}
function __makeIndexProbe() {
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const zlib = require('node:zlib');
const crypto = require('node:crypto');
const net = require('node:net');

${SCRIPT_PRELUDE_EMIT_HOME}

function findDshBin(customBin) {
  if (customBin) {
    const p = expandHome(customBin);
    try { fs.accessSync(p, fs.constants.X_OK); return p; } catch { /* fall through */ }
  }
  const envPath = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const dir of envPath) {
    const candidate = path.join(dir, 'dsh');
    try { fs.accessSync(candidate, fs.constants.X_OK); return candidate; } catch {}
  }
  return undefined;
}

function safeStat(p) {
  try { return fs.statSync(p); } catch { return null; }
}

function pickSessionFile(sessionDir) {
  let entries;
  try { entries = fs.readdirSync(sessionDir); } catch { return null; }
  const jsonl = entries.filter(f => /^session\.v\d+\.jsonl(?:\.zstd)?$/.test(f) || f.endsWith('.jsonl') || f.endsWith('.jsonl.zstd'));
  if (jsonl.length === 0) return null;
  jsonl.sort().reverse();
  const full = path.join(sessionDir, jsonl[0]);
  const st = safeStat(full);
  if (!st || !st.isFile()) return null;
  return { filePath: full, size: st.size, mtimeMs: Math.trunc(st.mtimeMs) };
}

function readPlainFirstLine(filePath, maxBytes) {
  let fd;
  try {
    fd = fs.openSync(filePath, 'r');
    const chunks = [];
    let total = 0;
    const buf = Buffer.alloc(4096);
    while (total < maxBytes) {
      const n = fs.readSync(fd, buf, 0, Math.min(buf.length, maxBytes - total), total);
      if (n <= 0) break;
      const slice = buf.subarray(0, n);
      const nl = slice.indexOf(0x0a);
      if (nl >= 0) {
        chunks.push(slice.subarray(0, nl));
        return Buffer.concat(chunks).toString('utf8');
      }
      chunks.push(Buffer.from(slice));
      total += n;
    }
    return Buffer.concat(chunks).toString('utf8');
  } catch {
    return null;
  } finally {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch {} }
  }
}

function readZstdFirstLine(filePath) {
  return new Promise(function(resolve) {
    let settled = false;
    let acc = '';
    const src = fs.createReadStream(filePath);
    const dec = zlib.createZstdDecompress();
    const done = function(value) {
      if (settled) return;
      settled = true;
      try { src.destroy(); } catch {}
      try { dec.destroy(); } catch {}
      resolve(value);
    };
    dec.setEncoding('utf8');
    dec.on('data', function(chunk) {
      acc += chunk;
      const nl = acc.indexOf('\n');
      if (nl >= 0) done(acc.slice(0, nl));
      else if (acc.length > 4 * 1024 * 1024) done(null);
    });
    dec.on('end', function() { done(acc); });
    dec.on('error', function() { done(null); });
    src.on('error', function() { done(null); });
    src.pipe(dec);
  });
}

async function readSessionHeader(filePath) {
  try {
    const st = fs.statSync(filePath);
    let first;
    if (filePath.endsWith('.zstd')) {
      if (st.size > 16 * 1024 * 1024) return null;
      if (typeof zlib.createZstdDecompress === 'function') {
        first = await readZstdFirstLine(filePath);
      } else if (typeof zlib.zstdDecompressSync === 'function') {
        const text = zlib.zstdDecompressSync(fs.readFileSync(filePath)).toString('utf8');
        const nl = text.indexOf('\n');
        first = nl >= 0 ? text.slice(0, nl) : text;
      } else {
        return null;
      }
    } else {
      first = readPlainFirstLine(filePath, Math.min(st.size, 128 * 1024));
    }
    if (typeof first !== 'string') return null;
    const h = JSON.parse(first);
    if (h && h.type === 'session') return h;
  } catch {}
  return null;
}

const headerCache = new Map();
const jsonCache = new Map();
const HEADER_CACHE_LIMIT = 4096;
const JSON_CACHE_LIMIT = 2048;

async function readSessionHeaderCached(sf) {
  const cached = headerCache.get(sf.filePath);
  if (cached && cached.mtimeMs === sf.mtimeMs && cached.size === sf.size) return cached.header;
  const header = await readSessionHeader(sf.filePath);
  if (headerCache.size >= HEADER_CACHE_LIMIT) {
    const oldest = headerCache.keys().next().value;
    if (oldest !== undefined) headerCache.delete(oldest);
  }
  headerCache.set(sf.filePath, { mtimeMs: sf.mtimeMs, size: sf.size, header: header });
  return header;
}

function readJsonCached(filePath, mtimeMs, size) {
  const cached = jsonCache.get(filePath);
  if (cached && cached.mtimeMs === mtimeMs && cached.size === size) return cached.data;
  let data = null;
  try { data = JSON.parse(fs.readFileSync(filePath, 'utf8')); } catch {}
  if (jsonCache.size >= JSON_CACHE_LIMIT) {
    const oldest = jsonCache.keys().next().value;
    if (oldest !== undefined) jsonCache.delete(oldest);
  }
  jsonCache.set(filePath, { mtimeMs: mtimeMs, size: size, data: data });
  return data;
}

async function run(input, ctx) {
  const scanStartMs = Date.now();
  if (ctx && ctx.tryShortCircuit) {
    const quick = ctx.tryShortCircuit(input);
    if (quick) return quick;
  }
  const scanToken = ctx && ctx.beginScan ? ctx.beginScan() : 0;
try {
  const dshHome = expandHome(input.dshHome || process.env.DSH_HOME || path.join(os.homedir(), '.dsh'));
  const maxSessions = Math.max(5, Math.min(200, Number(input.maxSessionsPerProject || 60)));
  const wsPath = path.join(dshHome, 'storages', 'workspace.json');
  const projCacheDir = path.join(dshHome, 'storages', 'session_projcache', 'sessions');
  const sessionsRoot = path.join(dshHome, 'sessions');

  const fpParts = [];
  const wsStat = safeStat(wsPath);
  if (wsStat) fpParts.push('ws:' + Math.trunc(wsStat.mtimeMs) + ':' + wsStat.size);
  else fpParts.push('ws:none');

  const pinnedKey = (input.pinnedProjects || []).map(p => p.path + '=' + (p.title || '')).sort().join('|');
  fpParts.push('pin:' + pinnedKey);

  const projCacheFiles = new Map();
  const pcStat = safeStat(projCacheDir);
  if (pcStat && pcStat.isDirectory()) {
    try {
      const names = fs.readdirSync(projCacheDir).sort();
      for (const name of names) {
        if (!name.endsWith('.json')) continue;
        const full = path.join(projCacheDir, name);
        const st = safeStat(full);
        if (!st || !st.isFile()) continue;
        const sid = name.slice(0, -5);
        projCacheFiles.set(sid, { full, mtimeMs: Math.trunc(st.mtimeMs), size: st.size });
        fpParts.push('pc:' + sid + ':' + Math.trunc(st.mtimeMs) + ':' + st.size);
      }
    } catch {}
  }

  const diskSessionFiles = new Map();
  const srStat = safeStat(sessionsRoot);
  if (srStat && srStat.isDirectory()) {
    try {
      const wsDirs = fs.readdirSync(sessionsRoot).sort();
      for (const wd of wsDirs) {
        if (wd.startsWith('.')) continue;
        const wdPath = path.join(sessionsRoot, wd);
        const wdSt = safeStat(wdPath);
        if (!wdSt || !wdSt.isDirectory()) continue;
        let sDirs = [];
        try { sDirs = fs.readdirSync(wdPath).sort(); } catch { continue; }
        for (const sd of sDirs) {
          const sdPath = path.join(wdPath, sd);
          const sdSt = safeStat(sdPath);
          if (!sdSt || !sdSt.isDirectory()) continue;
          const picked = pickSessionFile(sdPath);
          if (!picked) continue;
          diskSessionFiles.set(sd, picked);
          fpParts.push('sf:' + sd + ':' + picked.mtimeMs + ':' + picked.size);
        }
      }
    } catch {}
  }

  const modelConfigPaths = [
    path.join(dshHome, 'settings.yaml'),
    path.join(dshHome, 'profiles', 'headless', 'cordis.patch.yml'),
    path.join(dshHome, 'profiles', 'desktop', 'cordis.patch.yml'),
    path.join(dshHome, 'profiles', 'web', 'cordis.patch.yml'),
  ];
  for (const cfgPath of modelConfigPaths) {
    try {
      const st = fs.statSync(cfgPath);
      fpParts.push('mc:' + path.basename(path.dirname(cfgPath)) + '/' + path.basename(cfgPath) + ':' + Math.trunc(st.mtimeMs) + ':' + st.size);
    } catch {}
  }

  const hostTurnSocketPath = path.join(dshHome, 'dsh-ssh-host-turn.sock');
  let hostTurnAvailable = false;
  try {
    hostTurnAvailable = fs.statSync(hostTurnSocketPath).isSocket();
  } catch {}
  if (hostTurnAvailable) hostTurnAvailable = await readHostTurnHello(hostTurnSocketPath);
  fpParts.push('ht:' + (hostTurnAvailable ? '1' : '0'));
  fpParts.push('pv:3');

  function readHostTurnHello(sockPath) {
    return new Promise(function(resolve) {
      let settled = false;
      let data = '';
      const conn = net.createConnection(sockPath);
      const finish = function(value) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try { conn.destroy(); } catch {}
        resolve(value);
      };
      const timer = setTimeout(function() { finish(false); }, 400);
      conn.setEncoding('utf8');
      conn.on('connect', function() { conn.write(JSON.stringify({ op: 'hello' }) + '\n'); });
      conn.on('data', function(chunk) {
        data += chunk;
        const line = data.split('\n').find(function(l) { return l.trim() !== ''; });
        if (!line) return;
        try {
          const parsed = JSON.parse(line);
          finish(Boolean(parsed && parsed.type === 'ready'));
        } catch { finish(false); }
      });
      conn.on('end', function() { finish(false); });
      conn.on('error', function() { finish(false); });
    });
  }

  function readHostTurnPresets(sockPath) {
    return new Promise(function(resolve) {
      let settled = false;
      let data = '';
      const conn = net.createConnection(sockPath);
      const finish = function(value) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try { conn.destroy(); } catch {}
        resolve(value);
      };
      const timer = setTimeout(function() { finish({ ok: false, presets: [] }); }, 400);
      conn.setEncoding('utf8');
      conn.on('connect', function() { conn.write(JSON.stringify({ op: 'list-presets' }) + '\n'); });
      conn.on('data', function(chunk) { data += chunk; });
      conn.on('end', function() {
        try {
          const line = data.split('\n').find(function(l) { return l.trim() !== ''; }) || '';
          const parsed = JSON.parse(line);
          if (!parsed || parsed.type !== 'presets' || !Array.isArray(parsed.presets)) { finish({ ok: false, presets: [] }); return; }
          const out = [];
          for (const item of parsed.presets) {
            if (!item || typeof item.id !== 'string' || item.id.trim() === '') continue;
            out.push({
              id: item.id,
              ...(typeof item.name === 'string' && item.name !== '' ? { name: item.name } : {}),
              ...(typeof item.description === 'string' && item.description !== '' ? { description: item.description } : {}),
              ...(typeof item.order === 'number' && isFinite(item.order) ? { order: item.order } : {}),
              ...(item.isDefault === true ? { isDefault: true } : {}),
            });
          }
          finish({ ok: true, presets: out });
        } catch { finish({ ok: false, presets: [] }); }
      });
      conn.on('error', function() { finish({ ok: false, presets: [] }); });
    });
  }

  function readPresetMetaFromPatch(file, fallbackId) {
    let text;
    try { text = fs.readFileSync(file, 'utf8'); } catch { return null; }
    const lines = text.split('\n');
    const meta = { id: fallbackId };
    let inConfig = false;
    let configIndent = -1;
    for (const raw of lines) {
      const trimmed = raw.trim();
      if (trimmed === '' || trimmed.startsWith('#')) continue;
      const indent = raw.length - raw.trimStart().length;
      if (!inConfig) {
        if (trimmed === 'config:') { inConfig = true; configIndent = indent; }
        continue;
      }
      if (indent <= configIndent) break;
      if (indent !== configIndent + 2) continue;
      const m = trimmed.match(/^(id|name|description|order):\s*(.+)$/);
      if (!m) continue;
      const key = m[1];
      const value = unquoteYaml(m[2]);
      if (key === 'order') {
        const order = Number(value);
        if (isFinite(order)) meta.order = order;
      } else if (value !== '') {
        meta[key] = value;
      }
    }
    if (typeof meta.id !== 'string' || meta.id.trim() === '') return null;
    return meta;
  }

  function discoverHeadlessPresets(binPath, homeDir) {
    const results = [];
    const seen = new Set();
    if (binPath) {
      let realBin = null;
      try { realBin = fs.realpathSync(binPath); } catch {}
      if (realBin) {
        let req = null;
        try { req = require('node:module').createRequire(realBin); } catch {}
        if (req) {
          const dirs = [];
          for (const pkgName of ['@deepseek-ai/dsh-web-app', '@deepseek-ai/dsh-sdk-preset']) {
            try {
              dirs.push(path.join(path.dirname(req.resolve(pkgName + '/package.json')), 'presets'));
            } catch {}
          }
          for (const id of ['standard', 'chat', 'ptc', 'minimal', 'cordis']) {
            for (const dir of dirs) {
              const file = path.join(dir, id + '.patch.yml');
              if (!fs.existsSync(file)) continue;
              const meta = readPresetMetaFromPatch(file, id);
              if (meta && !seen.has(meta.id)) {
                seen.add(meta.id);
                results.push(meta);
              }
              break;
            }
          }
        }
      }
    }
    for (const profile of ['web', 'desktop', 'headless', 'sdk-preset']) {
      const pkgDir = path.join(homeDir, 'profiles', profile, 'node_modules', '@linxin666', 'dsh-liangshen');
      if (!fs.existsSync(path.join(pkgDir, 'package.json'))) continue;
      const meta = { id: 'liangshen', name: '梁神模式' };
      try {
        const yaml = fs.readFileSync(path.join(pkgDir, 'presets', 'liangshen', 'preset.yml'), 'utf8');
        for (const raw of yaml.split('\n')) {
          const line = raw.trim();
          const m = line.match(/^(name|description|order):\s*(.+)$/);
          if (!m) continue;
          const value = unquoteYaml(m[2]);
          if (m[1] === 'order') {
            const order = Number(value);
            if (isFinite(order)) meta.order = order;
          } else if (value !== '') {
            meta[m[1]] = value;
          }
        }
      } catch {}
      if (!seen.has('liangshen')) {
        seen.add('liangshen');
        results.push(meta);
      }
      break;
    }
    results.sort(function(a, b) {
      const ao = typeof a.order === 'number' ? a.order : 999;
      const bo = typeof b.order === 'number' ? b.order : 999;
      if (ao !== bo) return ao - bo;
      return a.id < b.id ? -1 : (a.id > b.id ? 1 : 0);
    });
    return results;
  }

  const dshPath = findDshBin(input.dshBin);
  let hostTurnPresetsAvailable = false;
  let hostAgentPresets = [];
  if (hostTurnAvailable) {
    const roster = await readHostTurnPresets(hostTurnSocketPath);
    hostTurnPresetsAvailable = roster.ok;
    hostAgentPresets = roster.presets;
  }
  if (!hostTurnPresetsAvailable) {
    const fallback = discoverHeadlessPresets(dshPath, dshHome);
    if (fallback.length > 0) hostAgentPresets = fallback;
  }
  fpParts.push('ap:' + (hostAgentPresets.length > 0
    ? crypto.createHash('sha1').update(JSON.stringify(hostAgentPresets)).digest('hex').slice(0, 12)
    : 'none'));
  fpParts.push('hp:' + (hostTurnPresetsAvailable ? '1' : '0'));

  const fingerprint = crypto.createHash('sha1').update(fpParts.join('\n')).digest('hex').slice(0, 16);
  if (input.previousFingerprint && input.previousFingerprint === fingerprint) {
    const same = { ok: true, unchanged: true, fingerprint: fingerprint, hostTurnAvailable: hostTurnAvailable, hostTurnPresetsAvailable: hostTurnPresetsAvailable };
    if (ctx && ctx.endScan) ctx.endScan(scanToken, input, same);
    return same;
  }

  const wsJson = wsStat ? readJsonCached(wsPath, Math.trunc(wsStat.mtimeMs), wsStat.size) : null;

  const globalState = (wsJson && wsJson.global) || {};
  const wsTable = (wsJson && wsJson.tables && wsJson.tables.workspaces) || {};
  const workspaceOrder = Array.isArray(globalState.workspaceIds) ? globalState.workspaceIds : Object.keys(wsTable);
  const pinnedSet = new Set(Array.isArray(globalState.pinnedSessionIds) ? globalState.pinnedSessionIds : []);
  const archivedSet = new Set(Array.isArray(globalState.archivedSessionIds) ? globalState.archivedSessionIds : []);

  const sessionMap = new Map();
  const allSessionIds = new Set([...projCacheFiles.keys(), ...diskSessionFiles.keys()]);
  for (const wid of workspaceOrder) {
    const w = wsTable[wid];
    if (w && Array.isArray(w.sessionIds)) {
      for (const sid of w.sessionIds) allSessionIds.add(sid);
    }
  }

  for (const sid of allSessionIds) {
    const pc = projCacheFiles.get(sid);
    const sf = diskSessionFiles.get(sid);
    let cwd = '';
    let title = '';
    let createdAt = sf ? sf.mtimeMs : 0;
    let updatedAt = sf ? sf.mtimeMs : 0;
    let blank = false;
    let running = false;
    let turns = 0;
    let steps = 0;
    let model;
    let provider;
    let latestSeq;
    let origin;

    if (pc) {
      try {
        const parsed = readJsonCached(pc.full, pc.mtimeMs, pc.size);
        const rec = parsed && parsed.record;
        if (rec) {
          const id = rec.identity || {};
          const rows = rec.rows || {};
          if (typeof id.cwd === 'string') cwd = id.cwd;
          if (typeof id.createdAt === 'number') createdAt = id.createdAt;
          if (rows.workingDirectory && typeof rows.workingDirectory.val === 'string') {
            cwd = rows.workingDirectory.val;
          }
          if (rows.title && typeof rows.title.val === 'string') {
            title = rows.title.val.trim();
          } else if (rows.titleSnapshot && rows.titleSnapshot.val && typeof rows.titleSnapshot.val.title === 'string') {
            title = rows.titleSnapshot.val.title.trim();
          }
          if (rows.sessionListMetadata && rows.sessionListMetadata.val) {
            const meta = rows.sessionListMetadata.val;
            if (typeof meta.blank === 'boolean') blank = meta.blank;
            if (typeof meta.lastPromptAt === 'number' && meta.lastPromptAt > updatedAt) updatedAt = meta.lastPromptAt;
          }
          if (rows.turnBoundary) {
            if (typeof rows.turnBoundary.seq === 'number') latestSeq = rows.turnBoundary.seq;
            if (rows.turnBoundary.val && rows.turnBoundary.val.openTurnStartSeq !== null && rows.turnBoundary.val.openTurnStartSeq !== undefined) {
              running = true;
            }
          }
          if (rows.sessionStats && rows.sessionStats.val) {
            if (typeof rows.sessionStats.val.turns === 'number') turns = rows.sessionStats.val.turns;
            if (typeof rows.sessionStats.val.steps === 'number') steps = rows.sessionStats.val.steps;
          }
          if (rows.subagent && rows.subagent.val && rows.subagent.val.identity) {
            origin = 'subagent';
          }
          if (rows.modelSelection && rows.modelSelection.val && rows.modelSelection.val.lastUsed) {
            const lu = rows.modelSelection.val.lastUsed;
            if (typeof lu.model === 'string') model = lu.model;
            if (typeof lu.provider === 'string') provider = lu.provider;
          }
          if (pc.mtimeMs > updatedAt) updatedAt = pc.mtimeMs;
        }
      } catch {}
    }
    if (origin !== 'subagent' && sf) {
      const h = await readSessionHeaderCached(sf);
      if (h) {
        if (typeof h.origin === 'string') origin = h.origin;
        if (!cwd && typeof h.cwd === 'string') cwd = h.cwd;
        if (createdAt === 0 && typeof h.createdAt === 'number') createdAt = h.createdAt;
      }
    }
    // Subagent and side children are never sidebar rows on the native client.
    if (origin === 'subagent' || origin === 'side') continue;

    if (sf && sf.mtimeMs > updatedAt) updatedAt = sf.mtimeMs;
    if (createdAt === 0) createdAt = updatedAt;

    sessionMap.set(sid, {
      id: sid,
      cwd,
      title,
      createdAt,
      updatedAt,
      pinned: pinnedSet.has(sid),
      archived: archivedSet.has(sid),
      blank,
      running,
      turns,
      steps,
      ...(model ? { model } : {}),
      ...(provider ? { provider } : {}),
      ...(sf ? { filePath: sf.filePath, fileSize: sf.size, fileMtimeMs: sf.mtimeMs } : {}),
      ...(latestSeq !== undefined ? { latestSeq } : {}),
    });
  }

  const projects = [];
  const projectsByPath = new Map();
  const accountedSessions = new Set();

  for (const wid of workspaceOrder) {
    const w = wsTable[wid];
    if (!w || typeof w.path !== 'string') continue;
    const sList = [];
    const seenIds = new Set();
    if (Array.isArray(w.sessionIds)) {
      for (const sid of w.sessionIds) {
        if (seenIds.has(sid)) continue;
        seenIds.add(sid);
        const s = sessionMap.get(sid);
        if (!s) continue;
        accountedSessions.add(sid);
        sList.push({ ...s, workspaceId: wid, cwd: s.cwd || w.path });
      }
    }
    const proj = {
      id: wid,
      alias: '',
      path: w.path,
      title: (typeof w.title === 'string' && w.title.trim()) ? w.title.trim() : (path.basename(w.path) || w.path),
      ...(typeof w.createdAt === 'string' ? { createdAt: w.createdAt } : {}),
      ...(typeof w.updatedAt === 'string' ? { updatedAt: w.updatedAt } : {}),
      manual: false,
      sessions: sList,
    };
    projects.push(proj);
    projectsByPath.set(w.path, proj);
  }

  for (const pinned of (input.pinnedProjects || [])) {
    if (!pinned || typeof pinned.path !== 'string') continue;
    if (projectsByPath.has(pinned.path)) continue;
    const proj = {
      id: 'pinned:' + crypto.createHash('sha1').update(pinned.path).digest('hex').slice(0, 12),
      alias: '',
      path: pinned.path,
      title: pinned.title || path.basename(pinned.path) || pinned.path,
      manual: true,
      sessions: [],
    };
    projects.push(proj);
    projectsByPath.set(pinned.path, proj);
  }

  const ungroupedSessions = [];
  for (const [sid, s] of sessionMap.entries()) {
    if (accountedSessions.has(sid)) continue;
    if (s.cwd && projectsByPath.has(s.cwd)) {
      const proj = projectsByPath.get(s.cwd);
      proj.sessions.push({ ...s, workspaceId: proj.id });
    } else {
      ungroupedSessions.push(s);
    }
  }

  const sortSessions = (arr) => arr
    .sort((a, b) => {
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
      return (b.updatedAt || 0) - (a.updatedAt || 0);
    })
    .slice(0, maxSessions);

  for (const proj of projects) {
    proj.sessions = sortSessions(proj.sessions);
  }

  function unquoteYaml(raw) {
    const t = String(raw || '').replace(/\s+#.*$/, '').trim();
    if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) {
      return t.slice(1, -1);
    }
    return t;
  }

  function scanModelCatalog(homeDir, sessionsMap) {
    const modelMap = new Map();
    let defaultModel = null;
    const addModel = (entry) => {
      if (!entry || !entry.provider || !entry.id) return;
      const key = entry.provider + '\0' + entry.id;
      const prev = modelMap.get(key);
      if (!prev) {
        modelMap.set(key, {
          provider: entry.provider,
          ...(entry.providerName ? { providerName: entry.providerName } : {}),
          id: entry.id,
          name: entry.name || entry.id,
          ...(entry.contextWindow ? { contextWindow: entry.contextWindow } : {}),
          ...(entry.reasoningEfforts && entry.reasoningEfforts.length > 0 ? { reasoningEfforts: entry.reasoningEfforts } : {}),
        });
      } else {
        if (!prev.providerName && entry.providerName) prev.providerName = entry.providerName;
        if (prev.name === prev.id && entry.name) prev.name = entry.name;
        if (!prev.contextWindow && entry.contextWindow) prev.contextWindow = entry.contextWindow;
        if ((!prev.reasoningEfforts || prev.reasoningEfforts.length === 0) && entry.reasoningEfforts && entry.reasoningEfforts.length > 0) {
          prev.reasoningEfforts = entry.reasoningEfforts;
        }
      }
    };

    const parseSafeYamlFile = (filePath) => {
      let text;
      try { text = fs.readFileSync(filePath, 'utf8'); } catch { return; }
      const lines = text.split('\n');
      let inDefaultBlock = false;
      let defaultIndent = -1;
      const foundDefault = {};
      let currentProvider = '';
      let currentProviderIndent = -1;
      let currentProviderDisplay = '';
      let inModels = false;
      let modelsIndent = -1;
      let curModel = null;
      let inEfforts = false;
      let effortsIndent = -1;
      let effortItemIndent = -1;

      const flushModel = () => {
        if (curModel && curModel.id && currentProvider) {
          addModel({
            provider: currentProvider,
            providerName: currentProviderDisplay || undefined,
            id: curModel.id,
            name: curModel.name || curModel.id,
            contextWindow: curModel.contextWindow,
            reasoningEfforts: curModel.efforts,
          });
        }
        curModel = null;
        inEfforts = false;
        effortItemIndent = -1;
      };

      for (const rawLine of lines) {
        if (/^\s*$/.test(rawLine) || /^\s*#/.test(rawLine)) continue;
        const indent = rawLine.length - rawLine.trimStart().length;
        const trimmed = rawLine.trim();

        // Skip sensitive lines completely so credentials are never parsed or retained.
        if (/^(?:apiKey|token|secret|password|authorization|headers)\s*:/i.test(trimmed)) continue;

        if (trimmed.startsWith('- id: agent-default-model') || trimmed === 'agent-default-model:') {
          flushModel();
          inDefaultBlock = true;
          defaultIndent = indent;
          continue;
        }
        if (inDefaultBlock) {
          if (indent <= defaultIndent && (trimmed.startsWith('- ') || /^[A-Za-z0-9_-]+\s*:/.test(trimmed))) {
            inDefaultBlock = false;
          } else {
            const mProv = trimmed.match(/^provider\s*:\s*(.+)$/);
            const mMod = trimmed.match(/^model\s*:\s*(.+)$/);
            const mEff = trimmed.match(/^reasoningEffort\s*:\s*(.+)$/);
            if (mProv) foundDefault.provider = unquoteYaml(mProv[1]);
            if (mMod) foundDefault.model = unquoteYaml(mMod[1]);
            if (mEff) foundDefault.reasoningEffort = unquoteYaml(mEff[1]).toLowerCase();
            continue;
          }
        }

        if (trimmed.startsWith('- id: llm-deepseek')) {
          flushModel();
          currentProvider = 'deepseek-account';
          currentProviderDisplay = 'DeepSeek';
          currentProviderIndent = indent;
          inModels = false;
          continue;
        }
        if (trimmed === 'providers:') {
          flushModel();
          currentProvider = '';
          currentProviderDisplay = '';
          currentProviderIndent = indent;
          inModels = false;
          continue;
        }
        if (currentProviderIndent >= 0 && indent <= currentProviderIndent && trimmed.startsWith('- ')) {
          flushModel();
          currentProvider = '';
          currentProviderDisplay = '';
          currentProviderIndent = -1;
          inModels = false;
        }
        if (currentProviderIndent >= 0 && indent === currentProviderIndent + 2 && /^[A-Za-z0-9._-]+\s*:$/.test(trimmed) && !['config:', 'models:', 'providers:', 'reasoningEfforts:'].includes(trimmed)) {
          flushModel();
          currentProvider = trimmed.slice(0, -1);
          currentProviderDisplay = '';
          inModels = false;
          continue;
        }
        if (currentProvider && trimmed.startsWith('displayName:')) {
          currentProviderDisplay = unquoteYaml(trimmed.slice('displayName:'.length));
          continue;
        }
        if (currentProvider && trimmed === 'models:') {
          flushModel();
          inModels = true;
          modelsIndent = indent;
          continue;
        }
        if (inModels) {
          if (indent <= modelsIndent) {
            flushModel();
            inModels = false;
            continue;
          }
          if (inEfforts && indent <= effortsIndent) {
            inEfforts = false;
            effortItemIndent = -1;
          }
          if (inEfforts && curModel) {
            if (effortItemIndent < 0) effortItemIndent = indent;
            if (indent === effortItemIndent) {
              const em = trimmed.match(/^(?:-\s+)?([a-z0-9_-]+)(?:\s*:|$)/i);
              if (em) {
                const eff = em[1].toLowerCase();
                if (!curModel.efforts.includes(eff)) curModel.efforts.push(eff);
              }
            }
            continue;
          }
          if (trimmed.startsWith('- id:')) {
            flushModel();
            curModel = { id: unquoteYaml(trimmed.slice('- id:'.length)), name: '', efforts: [] };
            continue;
          }
          if (curModel) {
            if (trimmed.startsWith('name:')) {
              curModel.name = unquoteYaml(trimmed.slice('name:'.length));
            } else if (trimmed.startsWith('contextWindow:')) {
              const n = Number(unquoteYaml(trimmed.slice('contextWindow:'.length)));
              if (Number.isFinite(n) && n > 0) curModel.contextWindow = n;
            } else if (trimmed === 'reasoningEfforts:') {
              inEfforts = true;
              effortsIndent = indent;
              effortItemIndent = -1;
            } else if (trimmed.startsWith('reasoningEfforts:')) {
              const arrMatch = trimmed.match(/\[([^\]]+)\]/);
              if (arrMatch) {
                for (const part of arrMatch[1].split(',')) {
                  const v = unquoteYaml(part).toLowerCase();
                  if (v && !curModel.efforts.includes(v)) curModel.efforts.push(v);
                }
              }
            }
          }
        }
      }
      flushModel();
      if (!defaultModel && foundDefault.provider && foundDefault.model) {
        defaultModel = {
          provider: foundDefault.provider,
          model: foundDefault.model,
          ...(foundDefault.reasoningEffort ? { reasoningEffort: foundDefault.reasoningEffort } : {}),
        };
      }
    };

    const probeOrder = [
      path.join(homeDir, 'profiles', 'headless', 'cordis.patch.yml'),
      path.join(homeDir, 'profiles', 'desktop', 'cordis.patch.yml'),
      path.join(homeDir, 'profiles', 'web', 'cordis.patch.yml'),
      path.join(homeDir, 'settings.yaml'),
    ];
    for (const f of probeOrder) parseSafeYamlFile(f);
    if (defaultModel) {
      addModel({ provider: defaultModel.provider, id: defaultModel.model, name: defaultModel.model });
    }
    for (const s of sessionsMap.values()) {
      if (s.provider && s.model) {
        addModel({ provider: s.provider, id: s.model, name: s.model });
      }
    }
    return { models: Array.from(modelMap.values()), defaultModel };
  }

  const catalog = scanModelCatalog(dshHome, sessionMap);

  const result = {
    ok: true,
    unchanged: false,
    fingerprint,
    hostname: os.hostname(),
    platform: process.platform,
    dshHome,
    dshAvailable: Boolean(dshPath),
    hostTurnAvailable,
    hostTurnPresetsAvailable,
    ...(dshPath ? { dshPath } : {}),
    ...(catalog.models.length > 0 ? { models: catalog.models } : {}),
    ...(catalog.defaultModel ? { defaultModel: catalog.defaultModel } : {}),
    ...(hostAgentPresets.length > 0 ? { agentPresets: hostAgentPresets } : {}),
    projects,
    ungroupedSessions: sortSessions(ungroupedSessions),
  };
  try {
    const cacheRoots = ${JSON.stringify(PROBE_CACHE_ROOTS)}.map(function (rel) {
      try { return fs.existsSync(path.join(dshHome, rel)) ? '1' : '0'; } catch { return '0'; }
    }).join('');
    const cachePayload = JSON.stringify({ version: ${INDEX_PROBE_CACHE_VERSION}, inputKey: probeCacheInputKey(input), roots: cacheRoots, result: result });
    if (Buffer.byteLength(cachePayload, 'utf8') <= ${PROBE_CACHE_MAX_BYTES}) {
      const cachePath = path.join(dshHome, '${INDEX_PROBE_CACHE_FILE}');
      const cacheTmp = cachePath + '.' + process.pid + '.' + Math.random().toString(36).slice(2) + '.tmp';
      fs.writeFileSync(cacheTmp, cachePayload, { mode: 0o600 });
      try { fs.chmodSync(cacheTmp, 0o600); } catch {}
      // Backdate snapshot mtime 2s before scan start so concurrent input edits never compare older.
      const cacheMtimeSec = Math.floor((scanStartMs - 2000) / 1000);
      fs.utimesSync(cacheTmp, cacheMtimeSec, cacheMtimeSec);
      fs.renameSync(cacheTmp, cachePath);
      // Companion stamp holds exact scan-start mtime so the shell check is not skewed by the 2s backdate.
      const stampPath = cachePath + '.stamp';
      const stampTmp = stampPath + '.' + process.pid + '.' + Math.random().toString(36).slice(2) + '.tmp';
      fs.writeFileSync(stampTmp, String(scanStartMs), { mode: 0o600 });
      try { fs.chmodSync(stampTmp, 0o600); } catch {}
      fs.utimesSync(stampTmp, scanStartMs / 1000, scanStartMs / 1000);
      fs.renameSync(stampTmp, stampPath);
    } else {
      try { fs.unlinkSync(path.join(dshHome, '${INDEX_PROBE_CACHE_FILE}')); } catch {}
      try { fs.unlinkSync(path.join(dshHome, '${INDEX_PROBE_CACHE_FILE}') + '.stamp'); } catch {}
    }
  } catch {}
  if (ctx && ctx.endScan) ctx.endScan(scanToken, input, result);
  return result;
} catch (err) {
  return { ok: false, error: err && err.message ? err.message : String(err) };
}
}
return { run: run, emit: emit };
}
`

export function buildIndexProbeStdin(input: RemoteIndexProbeInput): string {
  return `const __INPUT__ = ${JSON.stringify(input)};\n${INDEX_PROBE_BODY}\nconst __INDEX_PROBE = __makeIndexProbe();\n__INDEX_PROBE.run(__INPUT__).then(function (out) { __INDEX_PROBE.emit(out); });`
}

export interface RemoteProjectSkillsInput {
  cwd: string
  dshHome?: string
}

export interface RemoteProjectSkillsOutput {
  ok: boolean
  skills?: RemoteProjectSkill[]
  error?: string
}

const PROJECT_SKILLS_BODY = String.raw`
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const zlib = require('node:zlib');

${SCRIPT_PRELUDE_EMIT_HOME}

function parseFrontmatter(text) {
  const lines = text.split('\n');
  if ((lines[0] || '').replace(/\r$/, '') !== '---') return null;
  let end = -1;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i].replace(/\r$/, '') === '---') { end = i; break; }
  }
  if (end < 0) return null;
  const data = {};
  for (let i = 1; i < end; i++) {
    const rawLine = lines[i].replace(/\r$/, '');
    if (!rawLine || /^\s*#/.test(rawLine)) continue;
    const m = /^([A-Za-z0-9_-]+):(?:\s*(.*))?$/.exec(rawLine);
    if (!m) continue;
    const key = m[1];
    let value = m[2] === undefined ? '' : m[2];
    if (/^(?:>|\|)[+-]?$/.test(value.trim())) {
      const block = [];
      let j = i + 1;
      while (j < end) {
        const bl = lines[j].replace(/\r$/, '');
        if (bl.trim() === '') { block.push(''); j++; continue; }
        if (!/^\s/.test(bl)) break;
        block.push(bl.replace(/^\s+/, ''));
        j++;
      }
      i = j - 1;
      value = block.join(value.trim().startsWith('>') ? ' ' : '\n').trim();
    } else {
      value = value.trim();
      if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
        if (value.startsWith('"')) {
          try { value = JSON.parse(value); } catch { value = value.slice(1, -1); }
        } else {
          value = value.slice(1, -1).replace(/''/g, "'");
        }
      } else {
        value = value.replace(/\s+#.*$/, '').trim();
      }
    }
    data[key] = value;
  }
  return data;
}

function findProjectRoot(start) {
  let dir = path.resolve(start);
  while (true) {
    try {
      if (fs.existsSync(path.join(dir, '.git'))) return dir;
    } catch {}
    const parent = path.dirname(dir);
    if (parent === dir) return path.resolve(start);
    dir = parent;
  }
}

function scanSkillRoot(rootPath, source, rank, skipSystem) {
  const found = [];
  let entries;
  try { entries = fs.readdirSync(rootPath, { withFileTypes: true }); } catch { return found; }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const ent of entries) {
    if (skipSystem && ent.name === '.system') continue;
    const entryPath = path.join(rootPath, ent.name);
    let isDirectory = false;
    try { isDirectory = fs.statSync(entryPath).isDirectory(); } catch { continue; }
    let filePath = null;
    if (isDirectory) {
      const candidate = path.join(entryPath, 'SKILL.md');
      try { if (fs.statSync(candidate).isFile()) filePath = candidate; } catch {}
    } else if (ent.name.endsWith('.md')) {
      filePath = entryPath;
    }
    if (filePath === null) continue;
    let content;
    try {
      const st = fs.statSync(filePath);
      if (!st.isFile() || st.size > 1024 * 1024) continue;
      content = fs.readFileSync(filePath, 'utf8');
    } catch { continue; }
    const fm = parseFrontmatter(content);
    if (!fm) continue;
    const name = typeof fm.name === 'string' ? fm.name.trim() : '';
    const description = typeof fm.description === 'string' ? fm.description.trim() : '';
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name) || description === '') continue;
    const userFlag = fm['user-invocable'];
    const modelFlag = fm['disable-model-invocation'];
    found.push({
      name,
      description,
      userInvocable: !((userFlag === false) || userFlag === 'false' || userFlag === 'no' || userFlag === 'off' || userFlag === '0'),
      modelInvocable: !(modelFlag === true || modelFlag === 'true' || modelFlag === 'yes' || modelFlag === 'on' || modelFlag === '1'),
      source,
      rank,
    });
  }
  return found;
}

try {
  const input = __INPUT__;
  const home = os.homedir();
  const dshHome = expandHome(input.dshHome || process.env.DSH_HOME || path.join(home, '.dsh'));
  const agentsHome = process.env.DSH_AGENTS_HOME
    ? expandHome(process.env.DSH_AGENTS_HOME)
    : path.join(home, '.agents');
  const cwd = expandHome(input.cwd || '');
  if (!cwd) {
    emit({ ok: false, error: 'cwd is required' });
    process.exit(0);
  }
  const projectRoot = findProjectRoot(cwd);
  const specs = [
    { path: path.join(projectRoot, '.dsh', 'skills'), source: 'project-dsh', rank: 100, skipSystem: false },
    { path: path.join(projectRoot, '.agents', 'skills'), source: 'project-agents', rank: 200, skipSystem: false },
    { path: path.join(dshHome, 'skills'), source: 'user-dsh', rank: 400, skipSystem: true },
    { path: path.join(agentsHome, 'skills'), source: 'user-agents', rank: 500, skipSystem: false },
  ];
  const byName = new Map();
  for (const spec of specs) {
    for (const skill of scanSkillRoot(spec.path, spec.source, spec.rank, spec.skipSystem)) {
      const existing = byName.get(skill.name);
      if (!existing || skill.rank < existing.rank) byName.set(skill.name, skill);
    }
  }
  const skills = Array.from(byName.values())
    .sort((a, b) => a.name.localeCompare(b.name))
    .slice(0, 300)
    .map(skill => ({
      name: skill.name,
      description: skill.description,
      userInvocable: skill.userInvocable,
      modelInvocable: skill.modelInvocable,
    }));
  emit({ ok: true, skills });
} catch (err) {
  emit({ ok: false, error: err && err.message ? err.message : String(err) });
}
`

export function buildProjectSkillsStdin(input: RemoteProjectSkillsInput): string {
  return `const __INPUT__ = ${JSON.stringify(input)};\n${PROJECT_SKILLS_BODY}`
}

export interface RemoteSessionReadInput {
  dshHome?: string
  sessionId: string
  filePath?: string
  previousFileVersion?: string
  limit: number
  beforeSeq?: number
  afterSeq?: number
  maxToolChars: number
  maxTextChars: number
  maxRawBytes: number
  maxProjectedFileBytes?: number
  /** Return raw JSONL header and event lines instead of projected page items. */
  raw?: boolean
}

export interface RemoteSessionReadOutput {
  ok: boolean
  unchanged?: boolean
  mode?: 'remote-projected' | 'raw-zstd' | 'raw-mirror'
  fileVersion?: string
  cwd?: string
  title?: string
  model?: string
  provider?: string
  reasoningEffort?: string
  permissionMode?: 'workspace-write' | 'danger-full-access' | 'read-only'
  agentPreset?: string
  stats?: RemoteSessionStats
  turns?: import('../protocol.ts').RemoteSessionTurn[]
  todos?: import('../protocol.ts').RemoteSessionTodo[]
  contextWindow?: number
  running?: boolean
  items?: RemoteSessionPage['items']
  earliestSeq?: number | null
  latestSeq?: number | null
  hasMoreBefore?: boolean
  totalItems?: number
  rawBase64?: string
  error?: string
}

const SESSION_READ_BODY = String.raw`
function __makeSessionRead() {
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const zlib = require('node:zlib');
const cp = require('node:child_process');

${SCRIPT_PRELUDE_EMIT_HOME_INSIDE}

function locateSessionFile(sessionsRoot, sessionId, hintPath) {
  let rootReal;
  try { rootReal = fs.realpathSync(sessionsRoot); } catch { return null; }

  if (hintPath) {
    try {
      const candidate = fs.realpathSync(hintPath);
      if (isInside(rootReal, candidate) && path.basename(path.dirname(candidate)) === sessionId) {
        const st = fs.statSync(candidate);
        if (st.isFile()) return { path: candidate, stat: st };
      }
    } catch {}
  }

  let wsDirs = [];
  try { wsDirs = fs.readdirSync(rootReal); } catch { return null; }
  for (const wd of wsDirs) {
    if (wd.startsWith('.')) continue;
    const sDir = path.join(rootReal, wd, sessionId);
    let entries;
    try { entries = fs.readdirSync(sDir); } catch { continue; }
    const jsonl = entries.filter(f => /^session\.v\d+\.jsonl(?:\.zstd)?$/.test(f) || f.endsWith('.jsonl') || f.endsWith('.jsonl.zstd'));
    if (jsonl.length === 0) continue;
    jsonl.sort().reverse();
    const candidate = fs.realpathSync(path.join(sDir, jsonl[0]));
    if (!isInside(rootReal, candidate)) continue;
    const st = fs.statSync(candidate);
    if (st.isFile()) return { path: candidate, stat: st };
  }
  return null;
}

function tryDecompress(raw, filePath) {
  const isZstd = raw.length >= 4 && raw[0] === 0x28 && raw[1] === 0xb5 && raw[2] === 0x2f && raw[3] === 0xfd;
  if (!isZstd) {
    const isGz = raw.length >= 2 && raw[0] === 0x1f && raw[1] === 0x8b;
    return isGz ? zlib.gunzipSync(raw).toString('utf8') : raw.toString('utf8');
  }
  if (typeof zlib.zstdDecompressSync === 'function') {
    return zlib.zstdDecompressSync(raw).toString('utf8');
  }
  try {
    return cp.execFileSync('zstd', ['-dc', filePath], { maxBuffer: 96 * 1024 * 1024 }).toString('utf8');
  } catch {
    return null;
  }
}

function truncateText(text, maxChars) {
  const totalBytes = Buffer.byteLength(text, 'utf8');
  if (text.length <= maxChars) return { text, truncated: false, totalBytes };
  return { text: text.slice(0, maxChars), truncated: true, totalBytes };
}

function stringifyArgs(v) {
  if (v === undefined || v === null) return undefined;
  if (typeof v === 'string') return v;
  try { return JSON.stringify(v); } catch { return String(v); }
}

const ATT_ID_RE = /^sha256:[a-f0-9]{64}$/;
const IMG_MIME_SET = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const DATA_IMG_RE = /^data:(image\/(?:png|jpeg|jpg|webp|gif));base64,[A-Za-z0-9+/=\s]+$/i;
const RASTER_EXT_RE = /\.(?:png|jpe?g|webp|gif)$/i;

function normImgMime(raw) {
  if (typeof raw !== 'string') return undefined;
  const low = raw.trim().toLowerCase();
  if (low === 'image/jpg') return 'image/jpeg';
  return IMG_MIME_SET.has(low) ? low : undefined;
}

function safeHttpImgUrl(raw) {
  if (typeof raw !== 'string') return undefined;
  const tr = raw.trim();
  if (!/^https?:\/\//i.test(tr)) return undefined;
  try {
    const u = new URL(tr);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return undefined;
    return u.toString();
  } catch { return undefined; }
}

function extractImageRef(part, eventSeq, partIndex) {
  const att = part.attachment && typeof part.attachment === 'object' ? part.attachment : null;
  const attId = (att && typeof att.attachmentId === 'string' ? att.attachmentId : (typeof part.attachmentId === 'string' ? part.attachmentId : ''));
  if (attId && ATT_ID_RE.test(attId)) {
    const mediaType = normImgMime((att && (att.mediaType || att.mimeType)) || part.mediaType);
    const width = typeof (att ? att.width : part.width) === 'number' ? (att ? att.width : part.width) : undefined;
    const height = typeof (att ? att.height : part.height) === 'number' ? (att ? att.height : part.height) : undefined;
    const bytes = typeof (att ? att.bytes : part.bytes) === 'number' ? (att ? att.bytes : part.bytes) : undefined;
    const name = typeof (att ? att.name : part.name) === 'string' ? (att ? att.name : part.name) : undefined;
    return {
      source: 'attachment',
      attachmentId: attId,
      ...(mediaType ? { mediaType } : {}),
      ...(width && width > 0 ? { width } : {}),
      ...(height && height > 0 ? { height } : {}),
      ...(bytes && bytes > 0 ? { bytes } : {}),
      ...(name ? { name } : {}),
    };
  }
  const srcObj = part.source && typeof part.source === 'object' ? part.source : null;
  const iuObj = part.image_url && typeof part.image_url === 'object' ? part.image_url : null;
  const urlCand = (iuObj && typeof iuObj.url === 'string' ? iuObj.url : (typeof part.image_url === 'string' ? part.image_url : (typeof part.url === 'string' ? part.url : undefined)));
  const dataCand = (typeof part.data === 'string' && part.data)
    || (srcObj && typeof srcObj.data === 'string' && srcObj.data)
    || (urlCand && DATA_IMG_RE.test(urlCand) ? urlCand : undefined);
  if (dataCand && eventSeq !== undefined) {
    const m = DATA_IMG_RE.exec(dataCand);
    const mediaType = normImgMime((m && m[1]) || part.mediaType || part.mimeType || (srcObj && (srcObj.media_type || srcObj.mediaType)));
    const name = typeof part.name === 'string' && part.name ? part.name : undefined;
    return {
      source: 'inline',
      seq: eventSeq,
      partIndex,
      ...(mediaType ? { mediaType } : {}),
      ...(name ? { name } : {}),
    };
  }
  const httpUrl = safeHttpImgUrl(urlCand);
  if (httpUrl) {
    const name = typeof part.name === 'string' && part.name ? part.name : undefined;
    return { source: 'url', url: httpUrl, ...(name ? { name } : {}) };
  }
  if (typeof part.path === 'string' && part.path && RASTER_EXT_RE.test(part.path)) {
    const name = typeof part.name === 'string' && part.name ? part.name : undefined;
    return { source: 'path', path: part.path, ...(name ? { name } : {}) };
  }
  return undefined;
}

function extractParts(content, eventSeq) {
  if (typeof content === 'string') return { text: content, reasoning: '', toolCalls: [], images: [] };
  if (!Array.isArray(content)) return { text: '', reasoning: '', toolCalls: [], images: [] };
  const tp = [], rp = [], tc = [], imgs = [];
  for (let idx = 0; idx < content.length; idx++) {
    const part = content[idx];
    if (typeof part === 'string') { tp.push(part); continue; }
    if (!part || typeof part !== 'object') continue;
    const k = part.type;
    if (k === 'text' || k === 'output_text' || k === 'input_text') {
      if (typeof part.text === 'string' && part.text) tp.push(part.text);
    } else if (k === 'reasoning' || k === 'thinking') {
      const r = typeof part.text === 'string' ? part.text : (typeof part.thinking === 'string' ? part.thinking : '');
      if (r) rp.push(r);
    } else if (k === 'tool-call' || k === 'tool_call' || k === 'tool_use') {
      const cid = (typeof part.id === 'string' && part.id) || (typeof part.callId === 'string' && part.callId) || ('call-' + tc.length);
      const args = stringifyArgs(part.arguments !== undefined ? part.arguments : part.input);
      tc.push({ callId: cid, name: typeof part.name === 'string' ? part.name : 'tool', ...(args !== undefined ? { arguments: args } : {}) });
    } else if (k === 'image' || k === 'image_url') {
      const imgRef = extractImageRef(part, eventSeq, idx);
      if (imgRef) imgs.push(imgRef);
      else tp.push('[image]');
    } else if (k === 'file' || k === 'attachment') {
      tp.push('[file: ' + (part.name || part.path || 'attachment') + ']');
    }
  }
  return { text: tp.join('\n'), reasoning: rp.join('\n'), toolCalls: tc, images: imgs };
}

function nonEmpty(v) {
  return typeof v === 'string' && v.length > 0 ? v : undefined;
}

function contextInfo(source, kind) {
  const changes = [];
  if (Array.isArray(source.changes)) {
    for (const entry of source.changes) {
      if (!entry || typeof entry !== 'object') continue;
      const path = nonEmpty(entry.path);
      if (!path) continue;
      const action = nonEmpty(entry.action);
      changes.push({ path, ...(action !== undefined ? { action } : {}) });
    }
  }
  const labels = [];
  if (Array.isArray(source.references)) {
    for (const entry of source.references) {
      if (!entry || typeof entry !== 'object') continue;
      const label = nonEmpty(entry.label);
      if (label !== undefined && !labels.includes(label)) labels.push(label);
    }
  }
  const name = nonEmpty(source.name);
  const form = nonEmpty(source.form);
  const summary = nonEmpty(source.summary);
  const ssid = nonEmpty(source.senderSessionId);
  const senderSessionId = ssid !== undefined ? ssid : nonEmpty(source.senderId);
  const sn = nonEmpty(source.senderName);
  const senderName = sn !== undefined ? sn : nonEmpty(source.label);
  const stopReason = nonEmpty(source.stopReason);
  const provider = nonEmpty(source.provider);
  return {
    kind,
    ...(form !== undefined ? { form } : {}),
    ...(source.baseline === true ? { baseline: true } : {}),
    ...(changes.length > 0 ? { changes } : {}),
    ...(labels.length > 0 ? { labels } : {}),
    ...(name !== undefined ? { name } : {}),
    ...(summary !== undefined ? { summary } : {}),
    ...(senderSessionId !== undefined ? { senderSessionId } : {}),
    ...(senderName !== undefined ? { senderName } : {}),
    ...(stopReason !== undefined ? { stopReason } : {}),
    ...(provider !== undefined ? { provider } : {}),
  };
}

const TRIGGER_SOURCE_KINDS = {
  'agent-message': true,
  'team-message': true,
  'subagent-settled': true,
  goal: true,
  schedule: true,
  webhook: true,
  'tool-jobs': true,
  'cordis-host-runner': true,
};

function readErrorInfoJs(raw) {
  if (typeof raw === 'string' && raw) return { message: raw };
  if (!raw || typeof raw !== 'object') return undefined;
  const message = typeof raw.message === 'string' && raw.message
    ? raw.message
    : (typeof raw.reason === 'string' && raw.reason ? raw.reason : (typeof raw.code === 'string' && raw.code ? raw.code : undefined));
  if (!message) return undefined;
  const code = typeof raw.code === 'string' && raw.code ? raw.code : undefined;
  return objectSpread({ message }, code ? { code } : {});
}

function objectSpread(base, extra) {
  for (const key of Object.keys(extra)) base[key] = extra[key];
  return base;
}

function readTurnEndJs(data) {
  const reasonObj = data.reason && typeof data.reason === 'object' ? data.reason : undefined;
  const reason = typeof data.reason === 'string' && data.reason
    ? data.reason
    : (reasonObj && typeof reasonObj.kind === 'string' && reasonObj.kind ? reasonObj.kind : undefined);
  const error = reasonObj ? readErrorInfoJs(reasonObj.error) : undefined;
  return { reason, error };
}

function readTodosJs(raw) {
  if (!Array.isArray(raw)) return undefined;
  const out = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    if (typeof item.content !== 'string' || !item.content) continue;
    if (item.status !== 'pending' && item.status !== 'in_progress' && item.status !== 'completed') continue;
    out.push({ content: item.content, status: item.status });
  }
  return out;
}

function findNestedCallJs(call, callId) {
  if (call.callId === callId) return call;
  const children = call.subCalls || [];
  for (const child of children) {
    const found = findNestedCallJs(child, callId);
    if (found) return found;
  }
  return undefined;
}

function projectJsonl(text, maxToolChars, maxTextChars) {
  let cwd, title, model, provider, reasoningEffort, permissionMode, agentPreset, openTurn = false, latestEventSeq = null;
  let turns = 0, steps = 0, uncachedInputTokens = 0, outputTokens = 0, cacheReadTokens = 0, cacheWriteTokens = 0;
  let lastContextTokens, currentTurnStart, currentTurnOutput = 0, lastDurationMs, lastOutputTokens;
  let currentTurnNo;
  let contextWindow, llmMs = 0, toolMs = 0, decodeMs = 0, decodeTokens = 0;
  const items = [];
  const toolIndex = new Map();
  const toolOwner = new Map();
  const turnMap = new Map();
  const stepStartTimes = new Map();
  const toolStartTimes = new Map();
  const retryItems = new Map();
  const commandItems = new Map();
  const pendingRetriesByTurn = new Map();
  const untaggedRetries = [];
  let hasCompaction = false;
  let todos;
  const ensureTurn = (turnNo) => {
    let entry = turnMap.get(turnNo);
    if (!entry) { entry = { turn: turnNo }; turnMap.set(turnNo, entry); }
    return entry;
  };
  const bumpItemSeq = (owner, eventSeq) => {
    if (!owner || eventSeq === undefined) return;
    const prev = owner.updatedSeq !== undefined ? owner.updatedSeq : owner.seq;
    if (eventSeq > prev) owner.updatedSeq = eventSeq;
  };
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i].trim();
    if (!l) continue;
    let e;
    try { e = JSON.parse(l); } catch { continue; }
    if (!e || typeof e !== 'object') continue;
    const type = e.type;
    if (type === 'session') {
      if (typeof e.cwd === 'string') cwd = e.cwd;
      continue;
    }
    const seq = typeof e.seq === 'number' && Number.isFinite(e.seq) ? e.seq : undefined;
    if (seq !== undefined) latestEventSeq = latestEventSeq === null ? seq : Math.max(latestEventSeq, seq);
    const time = typeof e.time === 'number' && Number.isFinite(e.time) ? e.time : 0;
    const data = e.data && typeof e.data === 'object' ? e.data : {};

    if (type === 'session/title') {
      if (typeof data.title === 'string' && data.title.trim()) title = data.title.trim();
    } else if (type === 'working-directory/change' || type === 'workspace-root/change') {
      const nc = typeof data.cwd === 'string' ? data.cwd : data.path;
      if (typeof nc === 'string' && nc) cwd = nc;
    } else if (type === 'model/selection') {
      if (typeof data.model === 'string') model = data.model;
      if (typeof data.provider === 'string') provider = data.provider;
      if (typeof data.reasoningEffort === 'string') reasoningEffort = data.reasoningEffort;
    } else if (type === 'request/context') {
      if (typeof data.contextWindow === 'number' && Number.isFinite(data.contextWindow)) contextWindow = data.contextWindow;
    } else if (type === 'request/header') {
      const cfg = data.header && typeof data.header === 'object' && data.header.config && typeof data.header.config === 'object'
        ? data.header.config
        : null;
      if (cfg) {
        if (typeof cfg.model === 'string') model = cfg.model;
        if (typeof cfg.provider === 'string') provider = cfg.provider;
        if (typeof cfg.reasoningEffort === 'string') reasoningEffort = cfg.reasoningEffort;
      }
    } else if (type === 'permission/preset' || type === 'sandbox/mode') {
      const p = typeof data.preset === 'string' ? data.preset : (typeof data.mode === 'string' ? data.mode : data.value);
      if (p === 'workspace-write' || p === 'danger-full-access' || p === 'read-only') permissionMode = p;
    } else if (type === 'agent-preset/selected') {
      const p = typeof data.agentPreset === 'string' && data.agentPreset !== ''
        ? data.agentPreset
        : (typeof data.dshSshPreset === 'string' ? data.dshSshPreset : '');
      if (p !== '') agentPreset = p;
    } else if (type === 'turn/start') {
      openTurn = true;
      turns += 1;
      currentTurnStart = time > 0 ? time : undefined;
      currentTurnOutput = 0;
      const turnNo = typeof data.turn === 'number' ? data.turn : turns;
      currentTurnNo = turnNo;
      const entry = ensureTurn(turnNo);
      if (time > 0) entry.startedAt = time;
    } else if (type === 'step/start') {
      steps += 1;
      if (typeof data.turn === 'number' && typeof data.step === 'number' && time > 0) {
        stepStartTimes.set(data.turn + ':' + data.step, time);
      }
    } else if (type === 'turn/end') {
      openTurn = false;
      if (currentTurnStart !== undefined && time >= currentTurnStart) {
        lastDurationMs = Math.max(1, time - currentTurnStart);
        if (currentTurnOutput > 0) lastOutputTokens = currentTurnOutput;
      }
      const turnNo = typeof data.turn === 'number' ? data.turn : turns;
      if (currentTurnNo === turnNo) currentTurnNo = undefined;
      const entry = ensureTurn(turnNo);
      if (time > 0) entry.endedAt = time;
      const ended = readTurnEndJs(data);
      if (ended.reason) entry.reason = ended.reason;
      if (ended.error) entry.error = ended.error;
      const cancelScheduledRetry = (item) => {
        if (!item.retry || item.retry.state !== 'scheduled') return;
        item.retry = objectSpread(objectSpread({}, item.retry), { state: 'cancelled' });
        bumpItemSeq(item, seq);
      };
      const turnRetries = pendingRetriesByTurn.get(turnNo);
      if (turnRetries) {
        pendingRetriesByTurn.delete(turnNo);
        for (const item of turnRetries) cancelScheduledRetry(item);
      }
      if (untaggedRetries.length > 0) {
        for (const item of untaggedRetries.splice(0)) cancelScheduledRetry(item);
      }
      if (ended.reason === 'error') {
        const errItem = { seq: seq !== undefined ? seq : items.length, time, kind: 'turn-error', turn: turnNo, text: '' };
        if (ended.error) errItem.error = ended.error;
        items.push(errItem);
      } else if (ended.reason === 'max-tokens') {
        items.push({ seq: seq !== undefined ? seq : items.length, time, kind: 'turn-max-tokens', turn: turnNo, text: '' });
      }
    } else if (type === 'user/message') {
      const source = data.source && typeof data.source === 'object' ? data.source : {};
      const sourceKind = typeof source.kind === 'string' && source.kind ? source.kind : undefined;
      const ex = extractParts(data.content !== undefined ? data.content : (data.message && data.message.content), seq);
      const b = truncateText(ex.text, maxTextChars);
      if (!b.text && ex.images.length === 0) continue;
      if (sourceKind === 'compact-checkpoint') {
        if (!hasCompaction) {
          hasCompaction = true;
          items.push({
            seq: seq !== undefined ? seq : items.length,
            time,
            kind: 'compaction',
            text: b.text,
            ...(b.truncated ? { truncated: true, totalBytes: b.totalBytes } : {}),
          });
        }
        continue;
      }
      if (sourceKind !== undefined && sourceKind !== 'user') {
        items.push({
          seq: seq !== undefined ? seq : items.length,
          time,
          kind: TRIGGER_SOURCE_KINDS[sourceKind] === true ? 'trigger' : 'context',
          text: b.text,
          sourceKind,
          ...(currentTurnNo !== undefined ? { turn: currentTurnNo } : {}),
          context: contextInfo(source, sourceKind),
          ...(ex.images.length > 0 ? { images: ex.images } : {}),
          ...(b.truncated ? { truncated: true, totalBytes: b.totalBytes } : {}),
        });
        continue;
      }
      items.push({
        seq: seq !== undefined ? seq : items.length,
        time,
        kind: 'user',
        text: b.text,
        ...(currentTurnNo !== undefined ? { turn: currentTurnNo } : {}),
        ...(sourceKind !== undefined ? { sourceKind } : {}),
        ...(ex.images.length > 0 ? { images: ex.images } : {}),
        ...(b.truncated ? { truncated: true, totalBytes: b.totalBytes } : {}),
      });
    } else if (type === 'assistant/message') {
      const msg = data.message && typeof data.message === 'object' ? data.message : data;
      const ex = extractParts(msg.content, seq);
      const rRaw = ex.reasoning || (typeof msg.reasoning === 'string' ? msg.reasoning : (typeof msg.reasoning_content === 'string' ? msg.reasoning_content : ''));
      const bt = truncateText(ex.text, maxTextChars);
      const br = rRaw ? truncateText(rRaw, maxTextChars).text : undefined;
      const bTools = ex.toolCalls.map(tc => {
        const ab = tc.arguments !== undefined ? truncateText(tc.arguments, maxToolChars) : undefined;
        const call = {
          callId: tc.callId,
          name: tc.name,
          ...(time > 0 ? { time } : {}),
          ...(typeof data.step === 'number' ? { step: data.step } : {}),
          done: false,
          ...(ab !== undefined ? { arguments: ab.text } : {}),
        };
        if (call.callId) toolIndex.set(call.callId, call);
        return call;
      });
      if (!bt.text && !br && bTools.length === 0 && ex.images.length === 0) continue;
      const u = data.usage && typeof data.usage === 'object' ? data.usage : null;
      let msgInputTokens = undefined;
      if (u) {
        const uCr = typeof u.cacheReadTokens === 'number' ? u.cacheReadTokens : (typeof u.cachedInputTokens === 'number' ? u.cachedInputTokens : 0);
        const uCw = typeof u.cacheWriteTokens === 'number' ? u.cacheWriteTokens : 0;
        const rawTotalIn = typeof u.inputTokens === 'number' ? u.inputTokens : (typeof u.prompt_tokens === 'number' ? u.prompt_tokens : undefined);
        const uIn = typeof u.uncachedInputTokens === 'number'
          ? u.uncachedInputTokens
          : (rawTotalIn !== undefined ? Math.max(0, rawTotalIn - uCr - uCw) : 0);
        const uOut = typeof u.outputTokens === 'number' ? u.outputTokens : (typeof u.completion_tokens === 'number' ? u.completion_tokens : 0);
        uncachedInputTokens += uIn;
        outputTokens += uOut;
        cacheReadTokens += uCr;
        cacheWriteTokens += uCw;
        currentTurnOutput += uOut;
        const totalIn = rawTotalIn !== undefined ? rawTotalIn : (uIn + uCr + uCw);
        if (totalIn > 0) {
          lastContextTokens = totalIn;
          msgInputTokens = totalIn;
        }
      }
      const msgOutputTokens = u && typeof u.outputTokens === 'number'
        ? u.outputTokens
        : (u && typeof u.completion_tokens === 'number' ? u.completion_tokens : undefined);
      const usage = u && (msgInputTokens !== undefined || msgOutputTokens !== undefined || typeof u.reasoningTokens === 'number') ? {
        ...(msgInputTokens !== undefined ? { inputTokens: msgInputTokens } : {}),
        ...(msgOutputTokens !== undefined ? { outputTokens: msgOutputTokens } : {}),
        ...(typeof u.reasoningTokens === 'number' ? { reasoningTokens: u.reasoningTokens } : {}),
        ...(u && typeof u.uncachedInputTokens === 'number'
          ? { uncachedInputTokens: u.uncachedInputTokens }
          : (msgInputTokens !== undefined ? { uncachedInputTokens: Math.max(0, msgInputTokens - (typeof u.cacheReadTokens === 'number' ? u.cacheReadTokens : 0) - (typeof u.cacheWriteTokens === 'number' ? u.cacheWriteTokens : 0)) } : {})),
        ...(u && typeof u.cacheReadTokens === 'number' ? { cacheReadTokens: u.cacheReadTokens } : {}),
        ...(u && typeof u.cacheWriteTokens === 'number' ? { cacheWriteTokens: u.cacheWriteTokens } : {}),
        ...((msgInputTokens !== undefined || msgOutputTokens !== undefined)
          ? { totalTokens: (msgInputTokens || 0) + (msgOutputTokens || 0) }
          : {}),
      } : undefined;
      if (typeof data.turn === 'number' && typeof data.step === 'number') {
        const stepStart = stepStartTimes.get(data.turn + ':' + data.step);
        if (stepStart !== undefined && time >= stepStart) {
          const elapsed = Math.max(0, time - stepStart);
          llmMs += elapsed;
          decodeMs += elapsed;
          decodeTokens += (usage && typeof usage.outputTokens === 'number') ? usage.outputTokens : 0;
        }
      }
      const assistantItem = {
        seq: seq !== undefined ? seq : items.length,
        time,
        kind: 'assistant',
        ...(typeof data.turn === 'number' ? { turn: data.turn } : {}),
        ...(typeof data.step === 'number' ? { step: data.step } : {}),
        text: bt.text,
        ...(ex.images.length > 0 ? { images: ex.images } : {}),
        ...(br ? { reasoning: br } : {}),
        ...(bTools.length > 0 ? { toolCalls: bTools } : {}),
        ...(typeof msg.model === 'string' ? { model: msg.model } : (model ? { model } : {})),
        ...(typeof msg.provider === 'string' ? { provider: msg.provider } : (provider ? { provider } : {})),
        ...(usage ? { usage } : {}),
        ...(data.interrupted === true ? { interrupted: true } : {}),
        ...(bt.truncated ? { truncated: true, totalBytes: bt.totalBytes } : {}),
      };
      items.push(assistantItem);
      for (const tc of bTools) {
        if (tc.callId) toolOwner.set(tc.callId, assistantItem);
      }
    } else if (type === 'tool/call') {
      const cid = typeof data.callId === 'string' ? data.callId : '';
      const args = stringifyArgs(data.arguments);
      const ab = args !== undefined ? truncateText(args, maxToolChars) : undefined;
      if (cid && toolIndex.has(cid)) {
        const ex = toolIndex.get(cid);
        let changed = false;
        if (time > 0 && ex.time !== time) { ex.time = time; changed = true; }
        if (ex.step === undefined && typeof data.step === 'number') { ex.step = data.step; changed = true; }
        if (!toolStartTimes.has(cid) && time > 0) toolStartTimes.set(cid, time);
        if (ex.arguments === undefined && ab !== undefined) {
          ex.arguments = ab.text;
          changed = true;
        }
        if (changed) bumpItemSeq(toolOwner.get(cid), seq);
        continue;
      }
      const call = {
        callId: cid || ('call-' + (seq !== undefined ? seq : items.length)),
        name: typeof data.name === 'string' ? data.name : 'tool',
        ...(time > 0 ? { time } : {}),
        ...(typeof data.step === 'number' ? { step: data.step } : {}),
        done: false,
        ...(ab !== undefined ? { arguments: ab.text } : {}),
      };
      if (call.callId) {
        toolIndex.set(call.callId, call);
        if (time > 0) toolStartTimes.set(call.callId, time);
      }
      const prev = items[items.length - 1];
      if (prev && prev.kind === 'assistant' && (typeof data.turn !== 'number' || prev.turn === data.turn)) {
        if (prev.toolCalls) prev.toolCalls.push(call);
        else prev.toolCalls = [call];
        if (call.callId) toolOwner.set(call.callId, prev);
        bumpItemSeq(prev, seq);
      } else {
        const toolTurn = typeof data.turn === 'number' ? data.turn : currentTurnNo;
        const toolItem = { seq: seq !== undefined ? seq : items.length, time, kind: 'assistant', ...(toolTurn !== undefined ? { turn: toolTurn } : {}), text: '', toolCalls: [call] };
        items.push(toolItem);
        if (call.callId) toolOwner.set(call.callId, toolItem);
      }
    } else if (type === 'tool/ptc-dispatch-start' || type === 'tool/ptc-dispatch') {
      const rootId = typeof data.rootCallId === 'string' && data.rootCallId ? data.rootCallId : '';
      const parentId = typeof data.parentCallId === 'string' && data.parentCallId ? data.parentCallId : rootId;
      const subId = typeof data.subCallId === 'string' && data.subCallId ? data.subCallId : '';
      const root = rootId ? toolIndex.get(rootId) : undefined;
      if (!root) continue;
      const parent = parentId === rootId || parentId === '' ? root : findNestedCallJs(root, parentId);
      if (!parent) continue;
      const subIdFinal = subId || ('sub-' + (seq !== undefined ? seq : items.length));
      const name = typeof data.name === 'string' ? data.name : 'tool';
      const args = stringifyArgs(data.arguments);
      const ab = args !== undefined ? truncateText(args, maxToolChars) : undefined;
      if (!parent.subCalls) parent.subCalls = [];
      let sub = parent.subCalls.find(call => call.callId === subIdFinal);
      if (!sub) {
        sub = {
          callId: subIdFinal,
          name,
          ...(time > 0 ? { time } : {}),
          done: false,
          ...(ab !== undefined ? { arguments: ab.text } : {}),
        };
        parent.subCalls.push(sub);
      }
      if (type === 'tool/ptc-dispatch') {
        const ex = extractParts(data.content, seq);
        const errText = typeof data.error === 'string'
          ? data.error
          : (data.error && typeof data.error.message === 'string' ? data.error.message : undefined);
        const bt = truncateText(ex.text || errText || '', maxToolChars);
        sub.output = bt.text;
        sub.outputTruncated = bt.truncated;
        sub.outputTotalBytes = bt.totalBytes;
        if (ex.images.length > 0) sub.images = ex.images;
        if (data.isError === true || errText !== undefined) sub.isError = true;
        if (errText !== undefined) sub.error = errText;
        sub.done = true;
      }
      bumpItemSeq(toolOwner.get(rootId), seq);
    } else if (type === 'tool/result') {
      const msg = data.message && typeof data.message === 'object' ? data.message : {};
      const src = msg.source && typeof msg.source === 'object' ? msg.source : {};
      const cid = (typeof msg.toolCallId === 'string' && msg.toolCallId) || (typeof src.callId === 'string' && src.callId) || (typeof data.callId === 'string' && data.callId) || '';
      const ex = extractParts(msg.content, seq);
      const errText = typeof data.error === 'string' ? data.error : (data.error && typeof data.error.message === 'string' ? data.error.message : undefined);
      const b = truncateText(ex.text || errText || '', maxToolChars);
      if (cid && toolIndex.has(cid)) {
        const t = toolIndex.get(cid);
        t.done = true;
        t.output = b.text;
        t.outputTruncated = b.truncated;
        t.outputTotalBytes = b.totalBytes;
        if (ex.images.length > 0) t.images = ex.images;
        if (msg.isError || errText !== undefined) t.isError = true;
        if (errText !== undefined) t.error = errText;
        const startTime = toolStartTimes.get(cid);
        if (startTime !== undefined && time >= startTime) toolMs += Math.max(0, time - startTime);
        bumpItemSeq(toolOwner.get(cid), seq);
      }
    } else if (type === 'todo/write') {
      todos = readTodosJs(data.todos) || [];
    } else if (type === 'llm/retry') {
      const retryId = typeof data.retryId === 'string' ? data.retryId : '';
      const failure = data.failure && typeof data.failure === 'object' ? data.failure : {};
      const retry = {
        retryId,
        retry: typeof data.retry === 'number' ? data.retry : 1,
        ...(typeof data.maxRetries === 'number' ? { maxRetries: data.maxRetries } : {}),
        delayMs: typeof data.delayMs === 'number' ? data.delayMs : 0,
        message: typeof failure.message === 'string' ? failure.message : (typeof failure.reason === 'string' ? failure.reason : 'request failed'),
        ...(typeof failure.code === 'string' ? { code: failure.code } : {}),
        state: 'scheduled',
        ...(typeof data.provider === 'string' ? { provider: data.provider } : {}),
      };
      const item = {
        seq: seq !== undefined ? seq : items.length,
        time,
        kind: 'retry',
        ...(typeof data.turn === 'number' ? { turn: data.turn } : {}),
        ...(typeof data.step === 'number' ? { step: data.step } : {}),
        text: '',
        retry,
      };
      items.push(item);
      if (retryId) retryItems.set(retryId, item);
      if (typeof data.turn === 'number') {
        const pending = pendingRetriesByTurn.get(data.turn);
        if (pending) pending.push(item);
        else pendingRetriesByTurn.set(data.turn, [item]);
      } else {
        untaggedRetries.push(item);
      }
    } else if (type === 'llm/retry-started') {
      const retryId = typeof data.retryId === 'string' ? data.retryId : '';
      const item = retryId ? retryItems.get(retryId) : undefined;
      if (item && item.retry) {
        item.retry = objectSpread(objectSpread({}, item.retry), { state: 'started' });
        bumpItemSeq(item, seq);
      }
    } else if (type === 'command/run') {
      const commandId = typeof data.commandId === 'string' ? data.commandId : '';
      const item = {
        seq: seq !== undefined ? seq : items.length,
        time,
        kind: 'command',
        ...(typeof data.turn === 'number' ? { turn: data.turn } : {}),
        text: '',
        command: {
          commandId,
          name: typeof data.name === 'string' ? data.name : 'command',
          ...(typeof data.args === 'string' ? { args: data.args } : {}),
          status: 'running',
        },
      };
      items.push(item);
      if (commandId) commandItems.set(commandId, item);
    } else if (type === 'command/done') {
      const commandId = typeof data.commandId === 'string' ? data.commandId : '';
      const item = commandId ? commandItems.get(commandId) : undefined;
      if (item && item.command) {
        item.command = objectSpread(objectSpread({}, item.command), {
          status: data.kind === 'error' ? 'error' : 'success',
          ...(typeof data.text === 'string' ? { output: data.text } : {}),
        });
        bumpItemSeq(item, seq);
      }
    } else if (type === 'compaction/summary') {
      const ex = extractParts(data.summary);
      const b = truncateText(ex.text, maxTextChars);
      if (b.text) {
        hasCompaction = true;
        items.push({ seq: seq !== undefined ? seq : items.length, time, kind: 'compaction', text: b.text, ...(b.truncated ? { truncated: true, totalBytes: b.totalBytes } : {}) });
      }
    }
  }
  const effectiveTurns = turns > 0 ? turns : items.filter(x => x.kind === 'user').length;
  const effectiveSteps = steps > 0 ? steps : items.filter(x => x.kind === 'assistant').length;
  const stats = (effectiveTurns > 0 || effectiveSteps > 0 || uncachedInputTokens > 0 || outputTokens > 0 || cacheReadTokens > 0) ? {
    turns: effectiveTurns,
    steps: effectiveSteps,
    uncachedInputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    ...(lastContextTokens !== undefined ? { contextTokens: lastContextTokens } : {}),
    ...(lastDurationMs !== undefined ? { lastDurationMs } : {}),
    ...(lastOutputTokens !== undefined ? { lastOutputTokens } : {}),
    ...(llmMs > 0 ? { llmMs } : {}),
    ...(toolMs > 0 ? { toolMs } : {}),
    ...(decodeMs > 0 ? { decodeMs } : {}),
    ...(decodeTokens > 0 ? { decodeTokens } : {}),
  } : undefined;
  return {
    cwd, title, model, provider, reasoningEffort, permissionMode, agentPreset, stats, running: openTurn, items, latestEventSeq,
    turns: Array.from(turnMap.values()).sort((a, b) => a.turn - b.turn),
    ...(todos !== undefined ? { todos } : {}),
    ...(contextWindow !== undefined ? { contextWindow } : {}),
  };
}

function readProjCacheMeta(dshHome, sessionId) {
  try {
    const p = path.join(dshHome, 'storages', 'session_projcache', 'sessions', sessionId + '.json');
    const raw = JSON.parse(fs.readFileSync(p, 'utf8'));
    const rows = raw && raw.record && raw.record.rows ? raw.record.rows : null;
    if (!rows) return null;
    const out = {};
    if (rows.permissions && rows.permissions.val && typeof rows.permissions.val.preset === 'string') {
      out.permissionMode = rows.permissions.val.preset;
    } else if (rows.sandboxMode && typeof rows.sandboxMode.val === 'string') {
      out.permissionMode = rows.sandboxMode.val;
    }
    const ms = rows.modelSelection && rows.modelSelection.val ? (rows.modelSelection.val.pending || rows.modelSelection.val.lastUsed) : null;
    if (ms && typeof ms === 'object') {
      if (typeof ms.provider === 'string') out.provider = ms.provider;
      if (typeof ms.model === 'string') out.model = ms.model;
      if (typeof ms.reasoningEffort === 'string') out.reasoningEffort = ms.reasoningEffort;
    }
    if (rows.contextPressure && rows.contextPressure.val) {
      if (typeof rows.contextPressure.val.surfaceTokens === 'number') out.contextTokens = rows.contextPressure.val.surfaceTokens;
      if (typeof rows.contextPressure.val.contextWindow === 'number') out.contextWindow = rows.contextPressure.val.contextWindow;
    }
    if (rows.tokenUsage && rows.tokenUsage.val && rows.tokenUsage.val.totals) {
      out.tokenTotals = rows.tokenUsage.val.totals;
    }
    if (rows.turnBoundary && rows.turnBoundary.val && typeof rows.turnBoundary.val.lastTurn === 'number') {
      out.turns = rows.turnBoundary.val.lastTurn;
    }
    return out;
  } catch {
    return null;
  }
}

const parsedCache = new Map();
const PARSED_CACHE_LIMIT = 16;

async function run(input, ctx) {
try {
  const dshHome = expandHome(input.dshHome || process.env.DSH_HOME || path.join(os.homedir(), '.dsh'));
  const sessionsRoot = path.join(dshHome, 'sessions');
  const found = locateSessionFile(sessionsRoot, input.sessionId, input.filePath);
  if (!found) {
    return { ok: false, error: 'remote session not found: ' + input.sessionId };
  }
  const fileVersion = Math.trunc(found.stat.mtimeMs) + ':' + found.stat.size;
  if (input.previousFileVersion && input.previousFileVersion === fileVersion && input.afterSeq !== undefined) {
    return { ok: true, unchanged: true, fileVersion: fileVersion };
  }
  if (input.raw === true) {
    if (found.stat.size > input.maxRawBytes) {
      return { ok: false, error: 'remote session file exceeds raw transfer cap (' + found.stat.size + ' bytes)' };
    }
    const raw = fs.readFileSync(found.path);
    const text = tryDecompress(raw, found.path);
    if (text === null) {
      return { ok: true, unchanged: false, mode: 'raw-zstd', fileVersion: fileVersion, rawBase64: raw.toString('base64') };
    }
    if (Buffer.byteLength(text, 'utf8') > input.maxRawBytes * 8) {
      return { ok: false, error: 'remote session raw text exceeds cap' };
    }
    const rawLines = text.split('\n');
    let header = '';
    let headerIndex = -1;
    for (let i = 0; i < rawLines.length; i++) {
      const trimmed = rawLines[i].trim();
      if (trimmed !== '') { header = trimmed; headerIndex = i; break; }
    }
    if (headerIndex < 0) return { ok: false, error: 'remote session file is empty' };
    const afterSeq = typeof input.afterSeq === 'number' ? input.afterSeq : -1;
    const lines = [];
    for (let i = headerIndex + 1; i < rawLines.length; i++) {
      const line = rawLines[i].trim();
      if (line === '') continue;
      let parsedLine;
      try { parsedLine = JSON.parse(line); } catch { continue; }
      if (!parsedLine || typeof parsedLine !== 'object') continue;
      if (typeof parsedLine.seq !== 'number' || !Number.isFinite(parsedLine.seq) || parsedLine.seq <= afterSeq) continue;
      lines.push(line);
    }
    const packed = JSON.stringify({ header: header, lines: lines });
    return { ok: true, unchanged: false, mode: 'raw-mirror', fileVersion: fileVersion, rawBase64: Buffer.from(packed, 'utf8').toString('base64') };
  }
  const maxProjectedRead = Math.max(input.maxRawBytes, Number(input.maxProjectedFileBytes || (64 * 1024 * 1024)));
  if (found.stat.size > maxProjectedRead) {
    return { ok: false, error: 'remote session file exceeds read cap (' + found.stat.size + ' bytes)' };
  }
  const cached = parsedCache.get(found.path);
  let parsed;
  if (cached && cached.fileVersion === fileVersion && cached.maxToolChars === input.maxToolChars && cached.maxTextChars === input.maxTextChars) {
    parsed = cached.parsed;
  } else {
    const raw = fs.readFileSync(found.path);
    const text = tryDecompress(raw, found.path);
    if (text === null) {
      if (found.stat.size > input.maxRawBytes) {
        return { ok: false, error: 'remote session file exceeds raw transfer cap (' + found.stat.size + ' bytes)' };
      }
      return { ok: true, unchanged: false, mode: 'raw-zstd', fileVersion: fileVersion, rawBase64: raw.toString('base64') };
    }
    parsed = projectJsonl(text, input.maxToolChars, input.maxTextChars);
    if (parsedCache.size >= PARSED_CACHE_LIMIT) {
      const oldest = parsedCache.keys().next().value;
      if (oldest !== undefined) parsedCache.delete(oldest);
    }
    parsedCache.set(found.path, { fileVersion: fileVersion, maxToolChars: input.maxToolChars, maxTextChars: input.maxTextChars, parsed: parsed });
  }
  const limit = Math.max(1, Math.min(200, Number(input.limit || 40)));
  const all = parsed.items;
  let sliced;
  let hasMoreBefore = false;
  let latestSeq = null;
  if (input.afterSeq !== undefined) {
    const delta = all.filter(it => (it.updatedSeq !== undefined ? it.updatedSeq : it.seq) > input.afterSeq);
    sliced = delta.length > limit ? delta.slice(delta.length - limit) : delta;
    latestSeq = parsed.latestEventSeq !== null ? Math.max(parsed.latestEventSeq, input.afterSeq) : input.afterSeq;
    for (const it of sliced) {
      latestSeq = Math.max(latestSeq, it.updatedSeq !== undefined ? it.updatedSeq : it.seq);
    }
  } else {
    let end = all.length;
    if (input.beforeSeq !== undefined) {
      end = 0;
      while (end < all.length && all[end].seq < input.beforeSeq) end++;
    }
    const start = Math.max(0, end - limit);
    sliced = all.slice(start, end);
    hasMoreBefore = start > 0;
    let winMax = null;
    for (const it of sliced) {
      const eff = it.updatedSeq !== undefined ? it.updatedSeq : it.seq;
      winMax = winMax === null ? eff : Math.max(winMax, eff);
    }
    if (input.beforeSeq !== undefined) {
      latestSeq = winMax;
    } else if (parsed.latestEventSeq !== null) {
      latestSeq = winMax !== null ? Math.max(parsed.latestEventSeq, winMax) : parsed.latestEventSeq;
    } else {
      latestSeq = winMax;
    }
  }

  const pcMeta = readProjCacheMeta(dshHome, input.sessionId);
  const validPerm = (v) => (v === 'workspace-write' || v === 'danger-full-access' || v === 'read-only') ? v : undefined;
  const finalPermissionMode = validPerm(parsed.permissionMode) || validPerm(pcMeta && pcMeta.permissionMode);
  const finalModel = parsed.model || (pcMeta && pcMeta.model) || undefined;
  const finalProvider = parsed.provider || (pcMeta && pcMeta.provider) || undefined;
  const finalEffort = parsed.reasoningEffort || (pcMeta && pcMeta.reasoningEffort);
  let finalStats = parsed.stats ? { ...parsed.stats } : undefined;
  if (pcMeta) {
    if (!finalStats) {
      finalStats = { turns: pcMeta.turns || 0, steps: 0, uncachedInputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
    }
    if (pcMeta.turns && pcMeta.turns > finalStats.turns) finalStats.turns = pcMeta.turns;
    if (pcMeta.contextTokens !== undefined) finalStats.contextTokens = pcMeta.contextTokens;
    if (pcMeta.contextWindow !== undefined) finalStats.contextWindow = pcMeta.contextWindow;
    if (pcMeta.tokenTotals) {
      const tt = pcMeta.tokenTotals;
      const pcTotal = (tt.uncachedInputTokens || 0) + (tt.outputTokens || 0) + (tt.cacheReadTokens || 0) + (tt.cacheWriteTokens || 0);
      const parsedTotal = finalStats.uncachedInputTokens + finalStats.outputTokens + finalStats.cacheReadTokens + finalStats.cacheWriteTokens;
      if (pcTotal > parsedTotal) {
        finalStats.uncachedInputTokens = tt.uncachedInputTokens || 0;
        finalStats.outputTokens = tt.outputTokens || 0;
        finalStats.cacheReadTokens = tt.cacheReadTokens || 0;
        finalStats.cacheWriteTokens = tt.cacheWriteTokens || 0;
      }
    }
  }

  const result = {
    ok: true,
    unchanged: false,
    mode: 'remote-projected',
    fileVersion,
    cwd: parsed.cwd,
    title: parsed.title,
    model: finalModel,
    provider: finalProvider,
    ...(finalEffort ? { reasoningEffort: finalEffort } : {}),
    ...(finalPermissionMode ? { permissionMode: finalPermissionMode } : {}),
    ...(parsed.agentPreset ? { agentPreset: parsed.agentPreset } : {}),
    ...(finalStats ? { stats: finalStats } : {}),
    turns: parsed.turns,
    ...(parsed.todos !== undefined ? { todos: parsed.todos } : {}),
    ...(parsed.contextWindow !== undefined ? { contextWindow: parsed.contextWindow } : {}),
    running: parsed.running,
    items: sliced,
    earliestSeq: sliced.length > 0 ? sliced[0].seq : null,
    latestSeq,
    hasMoreBefore,
    totalItems: all.length,
  };
  return result;
} catch (err) {
  return { ok: false, error: err && err.message ? err.message : String(err) };
}
}
return { run: run, emit: emit };
}
`

export function buildSessionReadStdin(input: RemoteSessionReadInput): string {
  return `const __INPUT__ = ${JSON.stringify(input)};\n${SESSION_READ_BODY}\nconst __SESSION_READ = __makeSessionRead();\n__SESSION_READ.run(__INPUT__).then(function (out) { __SESSION_READ.emit(out); });`
}

const WORKER_MAIN_BODY = String.raw`
const __wfs = require('node:fs');
const __wpath = require('node:path');
const __wos = require('node:os');
const __wzlib = require('node:zlib');
const __probeRunner = __makeIndexProbe();
const __sessionRunner = __makeSessionRead();
let __changeGen = 0;
let __watchUsable = false;
let __watchedHome = '';
let __watchers = [];
let __lastProbe = null;
let __lastProbeMonoNs = null;
const __SHORT_CIRCUIT_TTL_MS = 30000;

function __expandHome(p) {
  if (!p) return p;
  if (p === '~') return __wos.homedir();
  if (p.startsWith('~/')) return __wpath.join(__wos.homedir(), p.slice(2));
  return p;
}

function __inputKey(input) {
  return probeCacheInputKey(input);
}

function __armWatchers(input) {
  const dshHome = __expandHome(String(input && input.dshHome ? input.dshHome : (process.env.DSH_HOME || __wpath.join(__wos.homedir(), '.dsh'))));
  if (__watchedHome === dshHome && __watchUsable) return;
  for (const w of __watchers) { try { w.close(); } catch {} }
  __watchers = [];
  __watchedHome = dshHome;
  __watchUsable = true;
  const targets = [
    [dshHome, false],
    [__wpath.join(dshHome, 'sessions'), true],
    [__wpath.join(dshHome, 'storages'), true],
    [__wpath.join(dshHome, 'profiles'), true],
  ];
  for (const target of targets) {
    try {
      if (!__wfs.existsSync(target[0])) { __watchUsable = false; continue; }
      const watcher = __wfs.watch(target[0], { recursive: target[1] }, function() { __changeGen += 1; });
      watcher.on('error', function() { __watchUsable = false; try { watcher.close(); } catch {} });
      __watchers.push(watcher);
    } catch {
      __watchUsable = false;
    }
  }
}

const __probeCtx = {
  beginScan: function() { return { gen: __changeGen }; },
  endScan: function(token, input, result) {
    if (!result || result.ok !== true) return;
    __lastProbe = {
      inputKey: __inputKey(input),
      fingerprint: result.fingerprint,
      hostTurnAvailable: result.hostTurnAvailable,
      hostTurnPresetsAvailable: result.hostTurnPresetsAvailable,
      gen: token ? token.gen : __changeGen,
      at: Date.now(),
    };
    __lastProbeMonoNs = process.hrtime.bigint();
  },
  tryShortCircuit: function(input) {
    if (!__watchUsable || __lastProbe === null || !input || !input.previousFingerprint) return null;
    if (__lastProbeMonoNs === null || Number(process.hrtime.bigint() - __lastProbeMonoNs) / 1e6 > __SHORT_CIRCUIT_TTL_MS) return null;
    if (__lastProbe.gen !== __changeGen) return null;
    if (__lastProbe.inputKey !== __inputKey(input)) return null;
    if (__lastProbe.fingerprint !== input.previousFingerprint) return null;
    return {
      ok: true,
      unchanged: true,
      fingerprint: __lastProbe.fingerprint,
      hostTurnAvailable: __lastProbe.hostTurnAvailable,
      hostTurnPresetsAvailable: __lastProbe.hostTurnPresetsAvailable,
    };
  },
};

function __send(id, obj) {
  const json = JSON.stringify(obj);
  if (json.length >= 1536) {
    const gz = __wzlib.gzipSync(Buffer.from(json, 'utf8')).toString('base64');
    process.stdout.write('DSH_SSH_RP_V1:' + id + ':gz:' + gz + '\n');
  } else {
    process.stdout.write('DSH_SSH_RP_V1:' + id + ':raw:' + json + '\n');
  }
}

function __handle(req) {
  const id = req && (typeof req.id === 'number' || typeof req.id === 'string') ? req.id : 0;
  const input = req && typeof req.input === 'object' && req.input !== null ? req.input : {};
  if (req && req.op === 'probe') {
    __armWatchers(input);
    __probeRunner.run(input, __probeCtx).then(
      function(out) { __send(id, out); },
      function(err) { __send(id, { ok: false, error: err && err.message ? err.message : String(err) }); }
    );
  } else if (req && req.op === 'session-read') {
    __sessionRunner.run(input, null).then(
      function(out) { __send(id, out); },
      function(err) { __send(id, { ok: false, error: err && err.message ? err.message : String(err) }); }
    );
  } else {
    __send(id, { ok: false, error: 'unknown worker op' });
  }
}

let __stdinBuf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', function(chunk) {
  __stdinBuf += chunk;
  let nl;
  while ((nl = __stdinBuf.indexOf('\n')) >= 0) {
    const line = __stdinBuf.slice(0, nl);
    __stdinBuf = __stdinBuf.slice(nl + 1);
    if (!line.trim()) continue;
    let req;
    try { req = JSON.parse(line); } catch { continue; }
    __handle(req);
  }
  if (__stdinBuf.length > 1024 * 1024) __stdinBuf = '';
});
process.stdin.on('end', function() { process.exit(0); });
process.on('exit', function() {
  for (const w of __watchers) { try { w.close(); } catch {} }
  try { if (typeof __filename === 'string') __wfs.unlinkSync(__filename); } catch {}
});
process.on('SIGTERM', function() { process.exit(0); });
process.on('SIGHUP', function() { process.exit(0); });
__send('ready', { ready: true, version: 1 });
`

export function buildRemoteWorkerScript(): string {
  return `${INDEX_PROBE_BODY}\n${SESSION_READ_BODY}\n${WORKER_MAIN_BODY}`
}

export interface DecodedWorkerEnvelope {
  id: string
  payload: unknown
  compressed: boolean
  wireBytes: number
}

export function decodeWorkerEnvelope(line: string): DecodedWorkerEnvelope | undefined {
  if (!line.startsWith(ENVELOPE_PREFIX)) return undefined
  const rest = line.slice(ENVELOPE_PREFIX.length)
  const separator = rest.indexOf(':')
  if (separator <= 0) return undefined
  const id = rest.slice(0, separator)
  const body = rest.slice(separator + 1)
  const wireBytes = Buffer.byteLength(line, 'utf8')
  if (body.startsWith('raw:')) {
    return { id, payload: JSON.parse(body.slice(4)), compressed: false, wireBytes }
  }
  if (body.startsWith('gz:')) {
    const raw = Buffer.from(body.slice(3), 'base64')
    return { id, payload: JSON.parse(gunzipSync(raw).toString('utf8')), compressed: true, wireBytes }
  }
  return undefined
}

export interface RemoteProjectFilesInput {
  cwd: string
  query?: string
  limit?: number
}

export interface RemoteProjectFilesOutput {
  ok: boolean
  files?: RemoteProjectFileMatch[]
  truncated?: boolean
  error?: string
}

const PROJECT_FILES_BODY = String.raw`
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const zlib = require('node:zlib');

${SCRIPT_PRELUDE_EMIT_HOME}

const IGNORE_DIRS = new Set(['.git', 'node_modules', '.pnpm-store', 'dist', 'build', '.next', 'target', '__pycache__', '.venv', '.cache', '.turbo', 'coverage']);

try {
  const input = __INPUT__;
  const root = expandHome(input.cwd);
  const q = (input.query || '').trim().toLowerCase();
  const limit = Math.max(1, Math.min(1600, Number(input.limit || 40)));
  const maxVisit = q ? 6000 : 1600;
  const maxDepth = 5;
  const matches = [];
  const queue = [{ dir: root, rel: '', depth: 0 }];
  let visited = 0;

  while (queue.length > 0 && visited < maxVisit) {
    const cur = queue.shift();
    let entries;
    try { entries = fs.readdirSync(cur.dir, { withFileTypes: true }); } catch { continue; }
    entries.sort((a, b) => {
      const ah = a.name.startsWith('.');
      const bh = b.name.startsWith('.');
      if (ah !== bh) return ah ? 1 : -1;
      return a.name.localeCompare(b.name);
    });
    for (const ent of entries) {
      if (visited >= maxVisit) break;
      const name = ent.name;
      if (ent.isDirectory() && IGNORE_DIRS.has(name)) continue;
      const rel = cur.rel ? (cur.rel + '/' + name) : name;
      visited += 1;
      const kind = ent.isDirectory() ? 'dir' : 'file';
      const lower = rel.toLowerCase();
      if (!q || lower.includes(q)) {
        const score = !q
          ? (cur.depth * 10 + (kind === 'file' ? 0 : 1))
          : (name.toLowerCase().startsWith(q) ? 0 : lower.startsWith(q) ? 1 : name.toLowerCase().includes(q) ? 2 : 3);
        matches.push({ path: rel, kind, score });
      }
      if (ent.isDirectory() && cur.depth < maxDepth && !name.startsWith('.')) {
        queue.push({ dir: path.join(cur.dir, name), rel, depth: cur.depth + 1 });
      }
    }
  }

  matches.sort((a, b) => a.score - b.score || a.path.length - b.path.length || a.path.localeCompare(b.path));
  emit({ ok: true, files: matches.slice(0, limit).map(m => ({ path: m.path, kind: m.kind })), truncated: visited >= maxVisit || matches.length > limit });
} catch (err) {
  emit({ ok: false, error: err && err.message ? err.message : String(err) });
}
`

export function buildProjectFilesStdin(input: RemoteProjectFilesInput): string {
  return `const __INPUT__ = ${JSON.stringify(input)};
${PROJECT_FILES_BODY}`
}

export interface RemoteProjectFileInput {
  cwd: string
  path: string
  content?: string
  write?: boolean
  maxBytes?: number
}

export interface RemoteProjectFileOutput {
  ok: boolean
  path?: string
  content?: string
  size?: number
  binary?: boolean
  truncated?: boolean
  error?: string
}

const PROJECT_FILE_BODY = String.raw`
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const zlib = require('node:zlib');

${SCRIPT_PRELUDE_EMIT_HOME_INSIDE}

try {
  const input = __INPUT__;
  const cwdReal = fs.realpathSync(expandHome(input.cwd));
  const rawTarget = expandHome(String(input.path || ''));
  if (!rawTarget) throw new Error('path is required');
  const target = path.resolve(cwdReal, rawTarget);
  const targetReal = fs.realpathSync(target);
  if (!isInside(cwdReal, targetReal)) throw new Error('path is outside the session working directory');
  const maxBytes = Math.max(1024, Math.min(2 * 1024 * 1024, Number(input.maxBytes || 1024 * 1024)));
  if (input.write === true) {
    if (typeof input.content !== 'string') throw new Error('content is required');
    const bytes = Buffer.byteLength(input.content, 'utf8');
    if (bytes > maxBytes) throw new Error('file content exceeds size limit');
    fs.writeFileSync(targetReal, input.content, 'utf8');
    emit({ ok: true, path: targetReal, size: bytes });
  } else {
    const stat = fs.statSync(targetReal);
    if (!stat.isFile()) throw new Error('path is not a file');
    const length = Math.min(stat.size, maxBytes);
    const buf = Buffer.alloc(length);
    const fd = fs.openSync(targetReal, 'r');
    try { fs.readSync(fd, buf, 0, length, 0); } finally { fs.closeSync(fd); }
    const head = buf.subarray(0, Math.min(buf.length, 8192));
    let binary = false;
    for (let i = 0; i < head.length; i++) { if (head[i] === 0) { binary = true; break; } }
    emit({
      ok: true,
      path: targetReal,
      size: stat.size,
      binary,
      truncated: stat.size > length,
      ...(binary ? {} : { content: buf.toString('utf8') }),
    });
  }
} catch (err) {
  emit({ ok: false, error: err && err.message ? err.message : String(err) });
}
`

export function buildProjectFileStdin(input: RemoteProjectFileInput): string {
  return `const __INPUT__ = ${JSON.stringify(input)};
${PROJECT_FILE_BODY}`
}

export interface RemoteProjectGitInput {
  cwd: string
  path?: string
}

export interface RemoteProjectGitOutput {
  ok: boolean
  repo?: boolean
  branch?: string
  files?: Array<{ path: string; status: string; staged: boolean }>
  diff?: string
  diffPath?: string
  diffTruncated?: boolean
  error?: string
}

const PROJECT_GIT_BODY = String.raw`
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const cp = require('node:child_process');
const zlib = require('node:zlib');

${SCRIPT_PRELUDE_EMIT_HOME_INSIDE}

function git(args, cwd, maxBuffer) {
  try {
    return cp.execFileSync('git', ['-C', cwd].concat(args), {
      encoding: 'utf8',
      maxBuffer: maxBuffer || (2 * 1024 * 1024),
      timeout: 8000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    return null;
  }
}

try {
  const input = __INPUT__;
  const cwdReal = fs.realpathSync(expandHome(input.cwd));
  const top = git(['rev-parse', '--show-toplevel'], cwdReal);
  if (top === null) {
    emit({ ok: true, repo: false, files: [] });
  } else {
    const root = fs.realpathSync(top.trim());
    const branchRaw = git(['rev-parse', '--abbrev-ref', 'HEAD'], root);
    const branch = branchRaw === null ? undefined : branchRaw.trim();
    const statusRaw = git(['status', '--porcelain=v1', '-z', '--untracked-files=all'], root, 4 * 1024 * 1024);
    const files = [];
    if (statusRaw) {
      const parts = statusRaw.split('\0');
      for (let i = 0; i < parts.length; i++) {
        const entry = parts[i];
        if (!entry || entry.length < 4) continue;
        const xy = entry.slice(0, 2);
        const filePath = entry.slice(3);
        const staged = xy[0] !== ' ' && xy[0] !== '?';
        files.push({ path: filePath, status: xy.trim() || '?', staged });
        if (xy[0] === 'R' || xy[0] === 'C' || xy[1] === 'R' || xy[1] === 'C') i += 1;
      }
    }
    const result = {
      ok: true,
      repo: true,
      ...(branch && branch !== 'HEAD' ? { branch } : {}),
      files,
    };
    if (typeof input.path === 'string' && input.path) {
      const target = path.resolve(root, expandHome(input.path));
      if (isInside(root, target) || target === root) {
        const rel = path.relative(root, target);
        const diffParts = [];
        const unstaged = git(['diff', '--no-color', '--', rel], root, 1024 * 1024) || '';
        const staged = git(['diff', '--cached', '--no-color', '--', rel], root, 1024 * 1024) || '';
        if (unstaged) diffParts.push(unstaged);
        if (staged) diffParts.push(staged);
        const diff = diffParts.join('');
        const limit = 200 * 1024;
        result.diffPath = rel;
        result.diff = diff.length > limit ? diff.slice(0, limit) : diff;
        result.diffTruncated = diff.length > limit;
      }
    }
    emit(result);
  }
} catch (err) {
  emit({ ok: false, error: err && err.message ? err.message : String(err) });
}
`

export function buildProjectGitStdin(input: RemoteProjectGitInput): string {
  return `const __INPUT__ = ${JSON.stringify(input)};
${PROJECT_GIT_BODY}`
}

export interface RemoteImageReadInput {
  source: 'attachment' | 'inline' | 'path'
  dshHome?: string
  attachmentId?: string
  sessionId?: string
  seq?: number
  partIndex?: number
  path?: string
  cwd?: string
  maxBytes?: number
}

export interface RemoteImageReadOutput {
  ok: boolean
  status?: number
  mediaType?: string
  base64?: string
  bytes?: number
  error?: string
}

const IMAGE_READ_BODY = String.raw`
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const zlib = require('node:zlib');
const cp = require('node:child_process');

${SCRIPT_PRELUDE_RAW_EMIT_HOME}

function detectRasterMime(buf) {
  if (!buf || buf.length < 12) return null;
  if (
    buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47
    && buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a
  ) return 'image/png';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  const hdr6 = buf.subarray(0, 6).toString('ascii');
  if (hdr6 === 'GIF87a' || hdr6 === 'GIF89a') return 'image/gif';
  if (
    buf.subarray(0, 4).toString('ascii') === 'RIFF'
    && buf.subarray(8, 12).toString('ascii') === 'WEBP'
  ) return 'image/webp';
  return null;
}

${SCRIPT_IS_INSIDE}

function tryDecompressZstd(rawBuf) {
  if (typeof zlib.zstdDecompressSync === 'function') {
    return zlib.zstdDecompressSync(rawBuf);
  }
  const r = cp.spawnSync('zstd', ['-dc'], { input: rawBuf, maxBuffer: 64 * 1024 * 1024 });
  if (r.status === 0 && Buffer.isBuffer(r.stdout)) return r.stdout;
  throw new Error('zstd decompression unavailable');
}

function findSessionFile(sessionsDir, sessionId) {
  let rootReal;
  try { rootReal = fs.realpathSync(sessionsDir); } catch { return null; }
  let wsDirs;
  try { wsDirs = fs.readdirSync(rootReal).sort(); } catch { return null; }
  for (const ws of wsDirs) {
    if (ws.startsWith('.')) continue;
    const base = path.join(rootReal, ws, sessionId);
    let entries;
    try { entries = fs.readdirSync(base); } catch { continue; }
    // Same version-agnostic ordering as locateSessionFile.
    const jsonl = entries.filter(f => /^session\.v\d+\.jsonl(?:\.zstd)?$/.test(f) || f.endsWith('.jsonl') || f.endsWith('.jsonl.zstd'));
    if (jsonl.length === 0) continue;
    jsonl.sort().reverse();
    for (const name of jsonl) {
      try {
        const realCand = fs.realpathSync(path.join(base, name));
        if (!isInside(rootReal, realCand)) continue;
        const st = fs.statSync(realCand);
        if (st.isFile() && st.size <= 64 * 1024 * 1024) {
          return { filePath: realCand, compressed: name.endsWith('.zstd') };
        }
      } catch {}
    }
  }
  return null;
}

function readBufferFile(filePath, maxBytes) {
  let st;
  try { st = fs.statSync(filePath); } catch {
    emit({ ok: false, status: 404, error: 'image not found' });
    return;
  }
  if (!st.isFile()) {
    emit({ ok: false, status: 404, error: 'image not found' });
    return;
  }
  if (st.size <= 0) {
    emit({ ok: false, status: 415, error: 'image file is empty' });
    return;
  }
  if (st.size > maxBytes) {
    emit({ ok: false, status: 413, error: 'image exceeds size limit' });
    return;
  }
  const buf = fs.readFileSync(filePath);
  const mime = detectRasterMime(buf);
  if (!mime) {
    emit({ ok: false, status: 415, error: 'unsupported non-raster image content' });
    return;
  }
  emit({ ok: true, mediaType: mime, bytes: buf.length, base64: buf.toString('base64') });
}

try {
  const input = __INPUT__;
  const dshHome = expandHome(input.dshHome || process.env.DSH_HOME || '~/.dsh');
  const maxBytes = Math.max(64 * 1024, Math.min(12 * 1024 * 1024, Number(input.maxBytes || 12 * 1024 * 1024)));

  if (input.source === 'attachment') {
    const m = /^sha256:([a-f0-9]{64})$/.exec(String(input.attachmentId || ''));
    if (!m) {
      emit({ ok: false, status: 400, error: 'invalid attachmentId' });
    } else {
      const hex = m[1];
      const objPath = path.join(dshHome, 'attachments', 'v1', 'objects', hex.slice(0, 2), hex);
      readBufferFile(objPath, maxBytes);
    }
  } else if (input.source === 'path') {
    const rawPath = String(input.path || '');
    if (!/\.(?:png|jpe?g|webp|gif)$/i.test(rawPath)) {
      emit({ ok: false, status: 400, error: 'unsupported image extension' });
    } else {
      const expanded = expandHome(rawPath);
      const resolved = path.isAbsolute(expanded)
        ? expanded
        : (input.cwd ? path.resolve(expandHome(input.cwd), expanded) : null);
      if (!resolved) {
        emit({ ok: false, status: 400, error: 'cwd required for relative image path' });
      } else {
        readBufferFile(resolved, maxBytes);
      }
    }
  } else if (input.source === 'inline') {
    const found = findSessionFile(path.join(dshHome, 'sessions'), String(input.sessionId || ''));
    if (!found) {
      emit({ ok: false, status: 404, error: 'session not found' });
    } else {
      const rawBuf = fs.readFileSync(found.filePath);
      const text = (found.compressed ? tryDecompressZstd(rawBuf) : rawBuf).toString('utf8');
      const targetSeq = Number(input.seq);
      const targetIdx = Number(input.partIndex);
      let b64 = null;
      for (const line of text.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        let ev;
        try { ev = JSON.parse(trimmed); } catch { continue; }
        if (!ev || ev.seq !== targetSeq) continue;
        const data = ev.data && typeof ev.data === 'object' ? ev.data : {};
        const content = Array.isArray(data.content)
          ? data.content
          : (data.message && Array.isArray(data.message.content) ? data.message.content : null);
        if (!content || targetIdx < 0 || targetIdx >= content.length) break;
        const part = content[targetIdx];
        if (!part || typeof part !== 'object') break;
        const srcObj = part.source && typeof part.source === 'object' ? part.source : null;
        const iuObj = part.image_url && typeof part.image_url === 'object' ? part.image_url : null;
        const rawData = (typeof part.data === 'string' && part.data)
          || (srcObj && typeof srcObj.data === 'string' && srcObj.data)
          || (iuObj && typeof iuObj.url === 'string' ? iuObj.url : (typeof part.image_url === 'string' ? part.image_url : (typeof part.url === 'string' ? part.url : null)));
        if (typeof rawData === 'string' && rawData) {
          const comma = /^data:/i.test(rawData) ? rawData.indexOf(',') : -1;
          b64 = comma >= 0 ? rawData.slice(comma + 1) : rawData;
        }
        break;
      }
      if (!b64) {
        emit({ ok: false, status: 404, error: 'inline image not found' });
      } else {
        const buf = Buffer.from(b64.replace(/\s+/g, ''), 'base64');
        if (buf.length > maxBytes) {
          emit({ ok: false, status: 413, error: 'image exceeds size limit' });
        } else {
          const mime = detectRasterMime(buf);
          if (!mime) {
            emit({ ok: false, status: 415, error: 'unsupported non-raster image content' });
          } else {
            emit({ ok: true, mediaType: mime, bytes: buf.length, base64: buf.toString('base64') });
          }
        }
      }
    }
  } else {
    emit({ ok: false, status: 400, error: 'unsupported image source' });
  }
} catch (err) {
  emit({ ok: false, status: 500, error: err && err.message ? err.message : String(err) });
}
`

export function buildImageReadStdin(input: RemoteImageReadInput): string {
  return `const __INPUT__ = ${JSON.stringify(input)};
${IMAGE_READ_BODY}`
}

export interface RemoteTurnCommandInput {
  cwd: string
  sessionId?: string
  fresh?: boolean
  runId?: string
  dshBin?: string
  dshHome?: string
  permissionMode?: string
  provider?: string
  model?: string
  reasoningEffort?: string
  agentPreset?: string
}

export interface RemoteTurnImageInput {
  mediaType: RemotePromptImageMediaType
  data: Buffer
  name?: string
}

const REMOTE_PROMPT_IMAGE_TYPES = new Set<RemotePromptImageMediaType>([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
])
export function satisfiesDshVersionRange(version: string, range: string): boolean {
  if (typeof version !== 'string' || typeof range !== 'string') return false
  const MAX_LEN = 256
  const MAX_SAFE = Number.MAX_SAFE_INTEGER || 9007199254740991
  const MAX_BUILD = 250
  const safe = (v: string): string => v.split('\\s*').join('\\s{0,1}').split('\\s+').join('\\s{1,1}')
    .split('\\d*').join('\\d{0,' + MAX_LEN + '}').split('\\d+').join('\\d{1,' + MAX_LEN + '}')
    .split('[a-zA-Z0-9-]*').join('[a-zA-Z0-9-]{0,' + MAX_BUILD + '}')
    .split('[a-zA-Z0-9-]+').join('[a-zA-Z0-9-]{1,' + MAX_BUILD + '}')
  const NID = '0|[1-9]\\d*'
  const NID_L = '\\d+'
  const NNID = '\\d*[a-zA-Z-][a-zA-Z0-9-]*'
  const PID = '(?:' + NNID + '|' + NID + ')'
  const PID_L = '(?:' + NNID + '|' + NID_L + ')'
  const MV = '(' + NID + ')\\.(' + NID + ')\\.(' + NID + ')'
  const MV_L = '(' + NID_L + ')\\.(' + NID_L + ')\\.(' + NID_L + ')'
  const PRE = '(?:-(' + PID + '(?:\\.' + PID + ')*))'
  const PRE_LOOSE = '(?:-?(' + PID_L + '(?:\\.' + PID_L + ')*))'
  const BID = '[a-zA-Z0-9-]+'
  const BLD = '(?:\\+(' + BID + ')(?:\\.' + BID + ')*)'
  const FP = 'v?' + MV + PRE + '?' + BLD + '?'
  const LP = '[v=\\s]*' + MV_L + PRE_LOOSE + '?' + BLD + '?'
  const XI = NID + '|x|X|\\*'
  const XIP = '[v=\\s]*(' + XI + ')(?:\\.(' + XI + ')(?:\\.(' + XI + ')(?:' + PRE + ')?' + BLD + '?)?)?'
  const GTLT = '((?:<|>)?=?)'
  const re = (src: string, g = false): RegExp => new RegExp(safe(src), g ? 'g' : '')
  const R_FULL = re('^' + FP + '$')
  const R_XR = re('^' + GTLT + '\\s*' + XIP + '$')
  const R_TI = re('^(?:~>?)' + XIP + '$')
  const R_CA = re('^\\^' + XIP + '$')
  const R_CMP = re('^' + GTLT + '\\s*(' + FP + ')$|^$')
  const R_HY = re('^\\s*(' + XIP + ')\\s+-\\s+(' + XIP + ')\\s*$')
  const R_STAR = re('(<|>)?=?\\s*\\*', false)
  const R_GTE0 = re('^\\s*>=\\s*0\\.0\\.0-0\\s*$')
  const R_BLD = re(BLD, true)
  const R_BLD_ONE = re(BLD, false)
  const R_CTRIM = re('(\\s*)' + GTLT + '\\s*(' + LP + '|' + XIP + ')', true)
  const R_TTRIM = re('(\\s*)(?:~>?)\\s+', true)
  const R_CATRIM = re('(\\s*)\\^\\s+', true)
  type ParsedVer = { major: number; minor: number; patch: number; pre: Array<string | number>; norm: string }
  type Comp = { op: string; any: boolean; ver: ParsedVer | null; value: string }
  const isX = (id: string | number | undefined): boolean => !id || String(id).toLowerCase() === 'x' || id === '*'
  const cmpId = (a: string | number, b: string | number): number => {
    if (typeof a === 'number' && typeof b === 'number') return a === b ? 0 : a < b ? -1 : 1
    const an = /^[0-9]+$/.test(String(a)), bn = /^[0-9]+$/.test(String(b))
    let x: string | number = a, y: string | number = b
    if (an && bn) { x = Number(a); y = Number(b); }
    if (x === y) return 0
    if (an && !bn) return -1
    if (bn && !an) return 1
    return x < y ? -1 : 1
  }
  const parseVer = (raw: string): ParsedVer | null => {
    if (typeof raw !== 'string' || raw.length > MAX_LEN) return null
    const m = raw.trim().match(R_FULL)
    if (!m) return null
    const major = +m[1], minor = +m[2], patch = +m[3]
    if (major > MAX_SAFE || minor > MAX_SAFE || patch > MAX_SAFE) return null
    const pre = !m[4] ? [] : m[4].split('.').map((id) => {
      if (/^[0-9]+$/.test(id)) { const n = +id; if (n >= 0 && n < MAX_SAFE) return n; }
      return id
    })
    let norm = major + '.' + minor + '.' + patch
    if (pre.length) norm += '-' + pre.map(String).join('.')
    return { major, minor, patch, pre, norm }
  }
  const compare = (a: ParsedVer, b: ParsedVer): number => {
    if (a.norm === b.norm) return 0
    if (a.major !== b.major) return a.major < b.major ? -1 : 1
    if (a.minor !== b.minor) return a.minor < b.minor ? -1 : 1
    if (a.patch !== b.patch) return a.patch < b.patch ? -1 : 1
    const ap = a.pre.length > 0, bp = b.pre.length > 0
    if (ap && !bp) return -1
    if (!ap && bp) return 1
    if (!ap && !bp) return 0
    let i = 0
    while (true) {
      const x = a.pre[i], y = b.pre[i]
      if (x === undefined && y === undefined) return 0
      if (y === undefined) return 1
      if (x === undefined) return -1
      if (x !== y) return cmpId(x, y)
      i++
    }
  }
  const replaceTilde = (comp: string): string => {
    return comp.replace(R_TI, (_s: string, M: string, m: string, p: string, pr: string) => {
      if (isX(M)) return ''
      if (isX(m)) return '>=' + M + '.0.0-0 <' + (+M + 1) + '.0.0-0'
      if (isX(p)) return '>=' + M + '.' + m + '.0-0 <' + M + '.' + (+m + 1) + '.0-0'
      if (pr) return '>=' + M + '.' + m + '.' + p + '-' + pr + ' <' + M + '.' + (+m + 1) + '.0-0'
      return '>=' + M + '.' + m + '.' + p + ' <' + M + '.' + (+m + 1) + '.0-0'
    })
  }
  const replaceCaret = (comp: string): string => {
    return comp.replace(R_CA, (_s: string, M: string, m: string, p: string, pr: string) => {
      if (isX(M)) return ''
      if (isX(m)) return '>=' + M + '.0.0-0 <' + (+M + 1) + '.0.0-0'
      if (isX(p)) {
        if (M === '0') return '>=' + M + '.' + m + '.0-0 <' + M + '.' + (+m + 1) + '.0-0'
        return '>=' + M + '.' + m + '.0-0 <' + (+M + 1) + '.0.0-0'
      }
      if (pr) {
        if (M === '0') {
          if (m === '0') return '>=' + M + '.' + m + '.' + p + '-' + pr + ' <' + M + '.' + m + '.' + (+p + 1) + '-0'
          return '>=' + M + '.' + m + '.' + p + '-' + pr + ' <' + M + '.' + (+m + 1) + '.0-0'
        }
        return '>=' + M + '.' + m + '.' + p + '-' + pr + ' <' + (+M + 1) + '.0.0-0'
      }
      if (M === '0') {
        if (m === '0') return '>=' + M + '.' + m + '.' + p + ' <' + M + '.' + m + '.' + (+p + 1) + '-0'
        return '>=' + M + '.' + m + '.' + p + ' <' + M + '.' + (+m + 1) + '.0-0'
      }
      return '>=' + M + '.' + m + '.' + p + ' <' + (+M + 1) + '.0.0-0'
    })
  }
  const replaceXRange = (comp: string): string => {
    return comp.trim().replace(R_XR, (ret: string, op: string, M: string, m0: string, p0: string, pr: string) => {
      let gtlt = op, m: string | number | undefined = m0, p: string | number | undefined = p0
      if ((isX(M) && !isX(m0)) || (isX(m0) && p0 && !isX(p0))) return comp
      const xM = isX(M)
      const xm = xM || isX(m0)
      const xp = xm || isX(p0)
      const anyX = xp
      if (gtlt === '=' && anyX) gtlt = ''
      pr = '-0'
      if (xM) return (gtlt === '>' || gtlt === '<') ? '<0.0.0-0' : '*'
      if (gtlt && anyX) {
        if (xm) m = 0
        p = 0
        if (gtlt === '>') {
          gtlt = '>='
          if (xm) { M = String(+M + 1); m = 0; p = 0; } else { m = Number(m) + 1; p = 0; }
        } else if (gtlt === '<=') {
          gtlt = '<'
          if (xm) M = String(+M + 1); else m = Number(m) + 1
        }
        if (gtlt === '<') pr = '-0'
        return gtlt + String(M) + '.' + String(m) + '.' + String(p) + pr
      }
      if (xm) return '>=' + M + '.0.0' + pr + ' <' + (+M + 1) + '.0.0-0'
      if (xp) return '>=' + M + '.' + String(m0) + '.0' + pr + ' <' + M + '.' + (+Number(m0) + 1) + '.0-0'
      return ret
    })
  }
  const mapTokens = (comp: string, fn: (c: string) => string): string => comp.trim().split(/\s+/).map(fn).join(' ')
  const parseComparator = (comp: string): string => {
    comp = comp.replace(R_BLD_ONE, '')
    comp = mapTokens(comp, replaceCaret)
    comp = mapTokens(comp, replaceTilde)
    comp = mapTokens(comp, replaceXRange)
    comp = comp.trim().replace(R_STAR, '')
    return comp
  }
  const parseComp = (comp: string): Comp => {
    comp = comp.trim().split(/\s+/).join(' ')
    const m = comp.match(R_CMP)
    if (!m) throw new Error('Invalid comparator')
    let op = m[1] !== undefined ? m[1] : ''
    if (op === '=') op = ''
    if (!m[2]) return { op: '', any: true, ver: null, value: '' }
    const ver = parseVer(m[2])
    if (!ver) throw new Error('Invalid semver')
    return { op, any: false, ver, value: op + ver.norm }
  }
  const hyphenReplace = (_m0: string, from: string, fM: string, fm: string, fp: string, fpr: string, _fb: string, to: string, tM: string, tm: string, tp: string, tpr: string): string => {
    let f: string, t: string
    if (isX(fM)) f = ''
    else if (isX(fm)) f = '>=' + fM + '.0.0-0'
    else if (isX(fp)) f = '>=' + fM + '.' + fm + '.0-0'
    else if (fpr) f = '>=' + from
    else f = '>=' + from + '-0'
    if (isX(tM)) t = ''
    else if (isX(tm)) t = '<' + (+tM + 1) + '.0.0-0'
    else if (isX(tp)) t = '<' + tM + '.' + (+Number(tm) + 1) + '.0-0'
    else if (tpr) t = '<=' + tM + '.' + tm + '.' + tp + '-' + tpr
    else t = '<' + tM + '.' + tm + '.' + (+Number(tp) + 1) + '-0'
    return (f + ' ' + t).trim()
  }
  const parseRange = (range: string): Comp[] => {
    range = range.replace(R_BLD, '')
    range = range.replace(R_HY, hyphenReplace)
    range = range.replace(R_CTRIM, '$1$2$3')
    range = range.replace(R_TTRIM, '$1~')
    range = range.replace(R_CATRIM, '$1^')
    const list = range.split(' ').map(parseComparator).join(' ').split(/\s+/).map((c: string) => c.trim().replace(R_GTE0, ''))
    const map = new Map()
    for (const c of list.map(parseComp)) {
      if (c.value === '<0.0.0-0') return [c]
      map.set(c.value, c)
    }
    if (map.size > 1 && map.has('')) map.delete('')
    return Array.from(map.values())
  }
  const testComp = (c: Comp, ver: ParsedVer): boolean => {
    if (c.any || c.ver === null) return true
    const cmp = compare(ver, c.ver)
    if (c.op === '>=') return cmp >= 0
    if (c.op === '>') return cmp > 0
    if (c.op === '<=') return cmp <= 0
    if (c.op === '<') return cmp < 0
    return cmp === 0
  }
  try {
    const ver = parseVer(version)
    if (!ver) return false
    const raw = range.trim().replace(/\s+/g, ' ')
    let set = raw.split('||').map((r: string) => parseRange(r.trim())).filter((c: Comp[]) => c.length > 0)
    if (!set.length) return false
    if (set.length > 1) {
      const first = set[0]
      set = set.filter(c => c[0].value !== '<0.0.0-0')
      if (!set.length) set = [first]
      else if (set.length > 1) {
        for (const c of set) {
          if (c.length === 1 && c[0].value === '') { set = [c]; break; }
        }
      }
    }
    for (const s of set) {
      let ok = true
      for (const c of s) { if (!testComp(c, ver)) { ok = false; break; } }
      if (ok) return true
    }
    return false
  } catch {
    return false
  }
}

const SCRIPT_PROC_IDENTITY = String.raw`function pidStartOf(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    const raw = fs.readFileSync('/proc/' + pid + '/stat', 'utf8');
    const close = raw.lastIndexOf(')');
    if (close < 0) return null;
    const fields = raw.slice(close + 1).trim().split(/\s+/);
    return fields.length > 19 && fields[19] ? fields[19] : null;
  } catch {
    return null;
  }
}
function pidIdentityAlive(pid, expectedStart) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  let alive = false;
  try { process.kill(pid, 0); alive = true; } catch (err) { alive = !!(err && err.code === 'EPERM'); }
  if (!alive) return false;
  if (typeof expectedStart === 'string' && expectedStart !== '') {
    const cur = pidStartOf(pid);
    return cur !== null && cur === expectedStart;
  }
  return true;
}`

// Consume only a session-cancel marker targeting this session within the 5s startup window.
const SCRIPT_SESSION_CANCEL_CHECK = String.raw`function consumeSessionCancel(dshHome, sessionId, startMs) {
  if (typeof sessionId !== 'string' || sessionId === '') return false;
  const dir = path.join(dshHome, 'dsh-ssh-turns', 'session-cancels');
  const file = path.join(dir, crypto.createHash('sha256').update(sessionId).digest('hex') + '.json');
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); } catch { return false; }
  let marker = null;
  try { marker = JSON.parse(raw); } catch {}
  const mine = marker && marker.sessionId === sessionId;
  const fresh = Boolean(mine && typeof marker.requestedAt === 'number' && marker.requestedAt >= startMs - 5000);
  try { fs.unlinkSync(file); } catch {}
  return fresh;
}`

const SDK_PRESET_TURN_LAUNCHER_SOURCE = String.raw`
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const cp = require('node:child_process');
const readline = require('node:readline');
const satisfiesDshVersionRange = ${satisfiesDshVersionRange.toString()};
${SCRIPT_PROC_IDENTITY}
${SCRIPT_SESSION_CANCEL_CHECK}

const START_MS = Date.now();

function expandHome(value) {
  if (!value) return value;
  if (value === '~') return os.homedir();
  if (value.startsWith('~/')) return path.join(os.homedir(), value.slice(2));
  return value;
}

function emitLine(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n');
}

const runStatusPath = process.env.DSH_SSH_RUN_STATUS_PATH || '';
function writeRunStatus(patch) {
  if (!runStatusPath) return;
  try {
    let base = {};
    try { base = JSON.parse(fs.readFileSync(runStatusPath, 'utf8')); } catch {}
    const next = Object.assign({}, base, patch);
    const tmp = runStatusPath + '.tmp.' + process.pid;
    fs.writeFileSync(tmp, JSON.stringify(next), { mode: 0o600 });
    fs.renameSync(tmp, runStatusPath);
  } catch {}
}

function extractContent(raw) {
  const blocks = Array.isArray(raw) ? raw : [];
  let text = '';
  let reasoning = '';
  for (const block of blocks) {
    if (!block || typeof block !== 'object' || typeof block.text !== 'string') continue;
    if (block.type === 'text') text += block.text;
    else if (block.type === 'reasoning') reasoning += block.text;
  }
  return { text, reasoning };
}

function findPresetPluginPackage(dshHome, packageName) {
  const candidates = [
    ...['web', 'desktop', 'headless', 'sdk-preset'].map(profile => path.join(dshHome, 'profiles', profile, 'node_modules', packageName)),
    path.join(dshHome, 'profiles', 'node_modules', packageName),
  ];
  for (const candidate of candidates) {
    if (!fs.existsSync(path.join(candidate, 'package.json'))) continue;
    try { return fs.realpathSync(candidate); } catch { return candidate; }
  }
  return null;
}

function packageEntryPath(packageDir, pkg) {
  let entry = path.join(packageDir, 'lib', 'index.js');
  const exported = pkg.exports && pkg.exports['.'];
  if (exported) {
    const target = typeof exported === 'string' ? exported : (exported.import || exported.default);
    if (target) entry = path.resolve(packageDir, target);
  } else if (pkg.main) {
    entry = path.resolve(packageDir, pkg.main);
  }
  if (!fs.existsSync(entry)) throw new Error('preset plugin entry not found: ' + entry);
  return entry;
}

function listDshCandidates(configuredBin) {
  const out = [];
  const push = (candidate) => { if (candidate && out.indexOf(candidate) < 0) out.push(candidate); };
  const raw = expandHome((configuredBin || '').trim() || 'dsh');
  if (raw.includes('/')) {
    push(raw);
  } else {
    for (const dir of (process.env.PATH || '').split(path.delimiter).filter(Boolean)) {
      push(path.join(dir, raw));
    }
  }
  if (process.platform === 'darwin') {
    push('/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh');
    push(path.join(os.homedir(), 'Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh'));
  }
  return out;
}

function isExecutable(candidate) {
  try { fs.accessSync(candidate, fs.constants.X_OK); return true; } catch { return false; }
}

function chooseDshBin(configuredBin, requiredRange, env) {
  const seen = new Set();
  const candidates = [];
  for (const candidate of listDshCandidates(configuredBin)) {
    if (!isExecutable(candidate)) continue;
    let key = candidate;
    try { key = fs.realpathSync(candidate); } catch {}
    if (seen.has(key)) continue;
    seen.add(key);
    candidates.push(candidate);
  }
  if (!requiredRange) {
    return candidates[0] || expandHome(configuredBin || 'dsh');
  }
  const tried = [];
  for (const candidate of candidates) {
    const res = cp.spawnSync(candidate, ['--version'], { encoding: 'utf8', timeout: 20000, env });
    const match = String(res.stdout || '').match(/\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?/);
    const version = match ? match[0] : '';
    tried.push(candidate + ' (' + (version || 'unreadable') + ')');
    if (version && satisfiesDshVersionRange(version, requiredRange)) return candidate;
  }
  throw new Error('no remote dsh runtime satisfies required version ' + requiredRange + ': ' + tried.join(', '));
}

function buildTurnPatches(tempDir, dshHome, cfg) {
  const patchFiles = [];
  const headlessProfilePatch = path.join(dshHome, 'profiles', 'headless', 'cordis.patch.yml');
  if (fs.existsSync(headlessProfilePatch)) patchFiles.push(headlessProfilePatch);
  if (cfg.provider && cfg.model) {
    let yaml = '- id: agent-default-model\n  name: "@deepseek-ai/dsh-agent-default-model"\n  config:\n';
    yaml += '    provider: ' + JSON.stringify(cfg.provider) + '\n';
    yaml += '    model: ' + JSON.stringify(cfg.model) + '\n';
    if (cfg.reasoningEffort) yaml += '    reasoningEffort: ' + JSON.stringify(cfg.reasoningEffort) + '\n';
    const modelPath = path.join(tempDir, 'model.yml');
    fs.writeFileSync(modelPath, yaml, { mode: 0o600 });
    patchFiles.push(modelPath);
  }
  if (cfg.agentPreset) {
    const registryPath = path.join(tempDir, 'preset-default.yml');
    fs.writeFileSync(registryPath, '- id: agent-preset-registry\n  config:\n    default: ' + JSON.stringify(cfg.agentPreset) + '\n', { mode: 0o600 });
    patchFiles.push(registryPath);
  }
  let requiredRange = '';
  const liangshenDir = findPresetPluginPackage(dshHome, '@linxin666/dsh-liangshen');
  if (liangshenDir) {
    const pkg = JSON.parse(fs.readFileSync(path.join(liangshenDir, 'package.json'), 'utf8'));
    const entry = packageEntryPath(liangshenDir, pkg);
    const pluginPath = path.join(tempDir, 'preset-liangshen.yml');
    fs.writeFileSync(pluginPath, '- insert:\n    - id: dsh-ssh-preset-liangshen\n      name: ' + JSON.stringify(entry) + '\n', { mode: 0o600 });
    patchFiles.push(pluginPath);
    requiredRange = (pkg.dsh && pkg.dsh.engines && pkg.dsh.engines.dsh) || (pkg.engines && pkg.engines.dsh) || (pkg.peerDependencies && pkg.peerDependencies['@deepseek-ai/dsh']) || '';
  }
  if (cfg.permissionMode) {
    const yaml = [
      '- id: permission',
      '  name: "@deepseek-ai/dsh-permission-presets"',
      '  config:',
      '    presets:',
      '      read-only:',
      '        sandbox: read-only',
      '        approval: ask',
      '      workspace-write:',
      '        sandbox: workspace-write',
      '        approval: ask',
      '      danger-full-access:',
      '        sandbox: danger-full-access',
      '        approval: never',
      '    defaultPreset: ' + JSON.stringify(cfg.permissionMode),
      '',
    ].join('\n');
    const permissionPath = path.join(tempDir, 'permission.yml');
    fs.writeFileSync(permissionPath, yaml, { mode: 0o600 });
    patchFiles.push(permissionPath);
  }
  return { patchFiles, requiredRange };
}

function sleepMs(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function main() {
  let raw = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) raw += chunk;
  const payload = JSON.parse(raw || '{}');
  const cfg = payload.config || {};
  const cwd = expandHome(cfg.cwd || '');
  const prompt = typeof payload.prompt === 'string' ? payload.prompt : '';
  const images = Array.isArray(payload.images) ? payload.images : [];
  if (!cwd || !fs.existsSync(cwd)) throw new Error('cwd does not exist: ' + cwd);
  if (!cfg.provider || !cfg.model) throw new Error('provider and model are required for sdk-preset turn');
  const dshHome = expandHome(cfg.dshHome || process.env.DSH_HOME || path.join(os.homedir(), '.dsh'));
  const sessionId = typeof cfg.sessionId === 'string' && cfg.sessionId !== '' ? cfg.sessionId : ('session-' + crypto.randomUUID());
  const myStart = pidStartOf(process.pid);
  writeRunStatus({ pid: process.pid, sessionId, startedAt: Date.now(), done: false, ...(myStart !== null ? { pidStart: myStart } : {}) });
  const earlySessionCancel = consumeSessionCancel(dshHome, sessionId, START_MS);
  if ((runStatusPath && fs.existsSync(path.join(path.dirname(runStatusPath), 'cancel.json'))) || earlySessionCancel) {
    writeRunStatus({ done: true, exitCode: 130, finishedAt: Date.now() });
    process.exit(130);
  }

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-rp-sdk-'));
  fs.chmodSync(tempDir, 0o700);
  let child = null;
  let cleaned = false;
  const killChild = () => {
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    if (process.platform !== 'win32' && child.pid) {
      try { process.kill(-child.pid, 'SIGKILL'); return; } catch {}
    }
    try { child.kill('SIGKILL'); } catch {}
  };
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
  };
  process.on('exit', cleanup);
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.on(sig, () => { killChild(); cleanup(); writeRunStatus({ done: true, exitCode: 1, finishedAt: Date.now() }); process.exit(1); });
  }
  const heartbeat = setInterval(() => { emitLine({ type: 'heartbeat' }); }, Math.max(10, Number(process.env.DSH_SSH_TURN_HEARTBEAT_MS) || 30000));
  const stopHeartbeat = () => { clearInterval(heartbeat); };
  process.stdout.on('error', () => { stopHeartbeat(); killChild(); cleanup(); process.exit(1); });

  try {
    const prepared = buildTurnPatches(tempDir, dshHome, cfg);
    const childEnv = Object.assign({}, process.env, { DSH_HOME: dshHome });
    const dshBin = chooseDshBin(cfg.dshBin, prepared.requiredRange, childEnv);
    const args = ['--profile', 'sdk-preset'];
    for (const patchFile of prepared.patchFiles) args.push('--patch', patchFile);

    child = cp.spawn(dshBin, args, {
      cwd,
      env: childEnv,
      detached: process.platform !== 'win32',
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const childStart = child.pid ? pidStartOf(child.pid) : null;
    writeRunStatus({ childPid: child.pid || null, ...(childStart !== null ? { childStart } : {}) });

    let stderrTail = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      stderrTail = (stderrTail + chunk).slice(-4000);
      process.stderr.write(chunk);
    });

    const pendingRpc = new Map();
    let nextRpcId = 1;
    let inTurn = false;
    let activeSessionId = sessionId;
    let lastTurnReason = null;
    let lastAssistantText = '';

    const rejectAll = (err) => {
      for (const waiter of pendingRpc.values()) waiter.reject(err);
      pendingRpc.clear();
    };

    child.on('error', (err) => {
      rejectAll(new Error('failed to start dsh sdk-preset: ' + (err && err.message ? err.message : String(err))));
    });
    child.on('exit', (code, signal) => {
      const tail = stderrTail.trim().split('\n').slice(-3).join(' | ');
      rejectAll(new Error('sdk-preset runtime exited early (' + (signal || code) + ')' + (tail ? ': ' + tail : '')));
    });

    const rl = readline.createInterface({ input: child.stdout });
    rl.on('line', (line) => {
      if (!line.trim()) return;
      let msg;
      try { msg = JSON.parse(line); } catch { return; }
      if (!msg || typeof msg !== 'object') return;
      if (msg.id !== undefined && msg.method === undefined) {
        const waiter = pendingRpc.get(msg.id);
        if (!waiter) return;
        pendingRpc.delete(msg.id);
        if (msg.error) {
          const detail = msg.error.data && typeof msg.error.data === 'object' && msg.error.data.message
            ? ': ' + msg.error.data.message
            : '';
          waiter.reject(new Error(String(msg.error.message || 'SDK request failed') + detail));
        } else {
          waiter.resolve(msg.result);
        }
        return;
      }
      if (msg.method !== undefined && msg.id !== undefined) {
        let result;
        if (msg.method === 'approval/request') {
          result = { outcome: cfg.permissionMode === 'danger-full-access' ? 'allowed-once' : 'rejected' };
        } else if (msg.method === 'user-question/ask') {
          result = { cancelled: true };
        }
        const reply = result !== undefined
          ? { jsonrpc: '2.0', id: msg.id, result }
          : { jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'unsupported SDK client method' } };
        child.stdin.write(JSON.stringify(reply) + '\n');
        return;
      }
      if (msg.method !== 'session.event' || !inTurn) return;
      const params = msg.params || {};
      const event = params.event;
      if (params.sessionId !== activeSessionId || !event || typeof event.type !== 'string') return;
      const data = event.data && typeof event.data === 'object' ? event.data : {};
      if (event.type === 'assistant/message') {
        const message = data.message && typeof data.message === 'object' ? data.message : data;
        const extracted = extractContent(message.content);
        if (extracted.reasoning) emitLine({ type: 'thinking', text: extracted.reasoning });
        if (extracted.text) {
          lastAssistantText = extracted.text;
          emitLine({ type: 'text', text: extracted.text });
        }
      } else if (event.type === 'tool/call') {
        const argsRaw = data.arguments;
        emitLine({
          type: 'tool_call',
          ...(typeof data.callId === 'string' ? { callId: data.callId } : {}),
          name: typeof data.name === 'string' && data.name ? data.name : 'tool',
          ...(argsRaw !== undefined ? { arguments: typeof argsRaw === 'string' ? argsRaw : JSON.stringify(argsRaw) } : {}),
        });
      } else if (event.type === 'tool/result') {
        const message = data.message && typeof data.message === 'object' ? data.message : {};
        const callId = typeof message.toolCallId === 'string' ? message.toolCallId : (typeof data.callId === 'string' ? data.callId : '');
        const output = extractContent(message.content !== undefined ? message.content : data.content).text;
        const isError = message.isError === true || data.isError === true;
        emitLine({
          type: 'tool_result',
          ...(callId ? { callId } : {}),
          output,
          ...(isError ? { isError: true } : {}),
        });
      } else if (event.type === 'turn/end') {
        lastTurnReason = data.reason || { kind: 'completed' };
      }
    });

    const rpc = (method, params) => new Promise((resolve, reject) => {
      const id = 'req-' + (nextRpcId++);
      pendingRpc.set(id, { resolve, reject });
      const frame = { jsonrpc: '2.0', id, method };
      if (params !== undefined) frame.params = params;
      child.stdin.write(JSON.stringify(frame) + '\n');
    });

    await rpc('initialize', {
      cwd,
      provider: cfg.provider,
      model: cfg.model,
      ...(cfg.reasoningEffort ? { reasoningEffort: cfg.reasoningEffort } : {}),
      approvalRequests: true,
    });

    emitLine({ type: 'session', sessionId });
    if (cfg.sessionId) {
      if (cfg.fresh !== true) {
        await rpc('session/resume', {
          sessionId,
          ...(cfg.permissionMode ? { permissionMode: cfg.permissionMode } : {}),
        });
      }
    }

    lastTurnReason = null;
    lastAssistantText = '';
    inTurn = true;
    const contentBlocks = [];
    if (prompt.trim() !== '') contentBlocks.push({ type: 'text', text: prompt });
    for (const image of images) {
      if (!image || typeof image.data !== 'string' || typeof image.mediaType !== 'string') continue;
      contentBlocks.push({
        type: 'image',
        data: image.data,
        mimeType: image.mediaType,
        ...(typeof image.name === 'string' && image.name !== '' ? { name: image.name } : {}),
      });
    }
    if (contentBlocks.length === 0) throw new Error('prompt cannot be empty');
    await rpc('session/prompt', { sessionId, contentBlocks });
    let waitError = '';
    try {
      await rpc('session/wait', { sessionId });
    } catch (error) {
      waitError = error && error.message ? error.message : String(error);
    }
    inTurn = false;
    stopHeartbeat();
    const reason = waitError !== ''
      ? { kind: 'error', error: { message: waitError } }
      : (lastTurnReason || { kind: 'completed' });
    emitLine({ type: 'final', sessionId, text: lastAssistantText, reason });
    writeRunStatus({ done: true, exitCode: reason && reason.kind === 'completed' ? 0 : 1, finishedAt: Date.now() });

    try {
      await Promise.race([rpc('shutdown'), sleepMs(5000)]);
    } catch {}
    await Promise.race([new Promise(resolve => { if (child.exitCode !== null || child.signalCode !== null) resolve(); else child.once('exit', resolve); }), sleepMs(3000)]);
    killChild();
    cleanup();
    process.exit(reason && reason.kind === 'completed' ? 0 : 1);
  } catch (error) {
    stopHeartbeat();
    killChild();
    cleanup();
    emitLine({ type: 'error', message: error && error.message ? error.message : String(error) });
    writeRunStatus({ done: true, exitCode: 1, finishedAt: Date.now() });
    process.exit(1);
  }
}

main().catch((error) => {
  emitLine({ type: 'error', message: error && error.message ? error.message : String(error) });
  writeRunStatus({ done: true, exitCode: 1, finishedAt: Date.now() });
  process.exit(1);
});
`

interface NormalizedRemoteTurnInput {
  cwd: string
  sessionId?: string
  fresh: boolean
  runId?: string
  permissionMode?: string
  dshBin: string
  dshHome: string
  provider: string
  model: string
  reasoningEffort: string
  agentPreset: string
}

function normalizeRemoteTurnInput(input: RemoteTurnCommandInput): NormalizedRemoteTurnInput {
  const cwd = validateRemotePath(input.cwd, 'cwd')
  const sessionId = input.sessionId !== undefined && input.sessionId !== ''
    ? validateSessionId(input.sessionId)
    : undefined
  const runId = input.runId !== undefined && input.runId !== ''
    ? validateTurnRunId(input.runId)
    : undefined
  const permissionMode = validatePermissionMode(input.permissionMode)
  const dshBin = input.dshBin !== undefined && input.dshBin.trim() !== ''
    ? input.dshBin.trim()
    : 'dsh'
  if (dshBin.includes('\n') || dshBin.includes('\r') || dshBin.includes('\0')) throw new Error('invalid dshBin')
  const dshHome = input.dshHome !== undefined && input.dshHome.trim() !== ''
    ? validateRemotePath(input.dshHome, 'dshHome')
    : ''
  const provider = input.provider !== undefined && input.provider.trim() !== ''
    ? validateModelToken(input.provider, 'provider')
    : ''
  const model = input.model !== undefined && input.model.trim() !== ''
    ? validateModelToken(input.model, 'model')
    : ''
  const reasoningEffort = validateReasoningEffort(input.reasoningEffort) ?? ''
  const agentPreset = input.agentPreset !== undefined && input.agentPreset.trim() !== ''
    ? validateAgentPreset(input.agentPreset)
    : ''
  return { cwd, ...(sessionId !== undefined ? { sessionId } : {}), ...(runId !== undefined ? { runId } : {}), fresh: input.fresh === true, ...(permissionMode !== undefined ? { permissionMode } : {}), dshBin, dshHome, provider, model, reasoningEffort, agentPreset }
}

const RUN_ID_RE = /^[A-Za-z0-9_-]{1,64}$/

function validateTurnRunId(runId: string): string {
  const trimmed = runId.trim()
  if (!RUN_ID_RE.test(trimmed)) throw new Error('invalid runId')
  return trimmed
}

function buildNodeScriptCommand(source: string): string {
  const scriptB64 = Buffer.from(source, 'utf8').toString('base64')
  const body = `${REMOTE_PATH_SETUP}\nexec node -e 'eval(Buffer.from("${scriptB64}","base64").toString("utf8"))'`
  return `sh -c ${shellQuote(body)}`
}

const REMOTE_TURN_BOOTSTRAP_SOURCE = String.raw`
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');
const crypto = require('node:crypto');

${SCRIPT_SESSION_CANCEL_CHECK}

const START_MS = Date.now();
const LAUNCHER_SOURCE = Buffer.from('__LAUNCHER_B64__', 'base64').toString('utf8');

function expandHome(value) {
  if (!value) return value;
  if (value === '~') return os.homedir();
  if (value.startsWith('~/')) return path.join(os.homedir(), value.slice(2));
  return value;
}

function writeStatusSeed(file, status) {
  try {
    if (fs.existsSync(file)) return;
    const tmp = file + '.tmp.' + process.pid;
    fs.writeFileSync(tmp, JSON.stringify(status), { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch {}
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function main() {
  process.stdout.on('error', () => { process.exit(1); });
  let raw = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) raw += chunk;
  const payload = JSON.parse(raw || '{}');
  const cfg = payload.config || {};
  const dshHome = expandHome(cfg.dshHome || process.env.DSH_HOME || path.join(os.homedir(), '.dsh'));
  const rootDir = path.join(dshHome, 'dsh-ssh-turns');
  fs.mkdirSync(rootDir, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(rootDir, 0o700); } catch {}
  const runId = typeof cfg.runId === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(cfg.runId)
    ? cfg.runId
    : ('run-' + crypto.randomBytes(6).toString('hex'));
  const runDir = path.join(rootDir, runId);
  fs.mkdirSync(runDir, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(runDir, 0o700); } catch {}
  const inputPath = path.join(runDir, 'input.json');
  const runnerPath = path.join(runDir, 'runner.js');
  const eventsPath = path.join(runDir, 'events.jsonl');
  const stderrPath = path.join(runDir, 'stderr.log');
  const statusPath = path.join(runDir, 'status.json');
  fs.writeFileSync(inputPath, raw || '{}', { mode: 0o600 });
  fs.writeFileSync(runnerPath, LAUNCHER_SOURCE, { mode: 0o600 });
  const cancelMarkerPath = path.join(runDir, 'cancel.json');
  writeStatusSeed(statusPath, {
    pid: 0,
    runId,
    startedAt: Date.now(),
    done: false,
    sessionId: typeof cfg.sessionId === 'string' && cfg.sessionId !== '' ? cfg.sessionId : null,
  });
  const earlySessionCancel = consumeSessionCancel(dshHome, typeof cfg.sessionId === 'string' ? cfg.sessionId : '', START_MS);
  if (fs.existsSync(cancelMarkerPath) || earlySessionCancel) {
    fs.writeFileSync(statusPath, JSON.stringify({ pid: 0, runId, startedAt: Date.now(), done: true, exitCode: 130, finishedAt: Date.now() }), { mode: 0o600 });
    process.exitCode = 130;
    return;
  }

  const inFd = fs.openSync(inputPath, 'r');
  const outFd = fs.openSync(eventsPath, 'w', 0o600);
  const errFd = fs.openSync(stderrPath, 'w', 0o600);
  try { fs.fchmodSync(outFd, 0o600); } catch {}
  try { fs.fchmodSync(errFd, 0o600); } catch {}
  let child;
  try {
    child = cp.spawn(process.execPath, [runnerPath], {
      cwd: runDir,
      detached: true,
      stdio: [inFd, outFd, errFd],
      env: Object.assign({}, process.env, { DSH_SSH_RUN_STATUS_PATH: statusPath }),
    });
  } finally {
    fs.closeSync(inFd);
    fs.closeSync(outFd);
    fs.closeSync(errFd);
  }
  child.unref();

  let childDone = false;
  let exitCode = 1;
  child.on('exit', (code) => {
    if (childDone) return;
    childDone = true;
    exitCode = typeof code === 'number' ? code : 1;
  });
  child.on('error', (err) => {
    if (childDone) return;
    childDone = true;
    exitCode = 1;
    try {
      const efd = fs.openSync(stderrPath, 'a', 0o600);
      try { fs.writeSync(efd, String(err && err.message ? err.message : err) + '\n'); } finally { fs.closeSync(efd); }
    } catch {}
  });

  let offset = 0;
  let remainder = '';
  const drain = (finalFlush) => {
    let fd;
    try { fd = fs.openSync(eventsPath, 'r'); } catch { return; }
    try {
      const size = fs.fstatSync(fd).size;
      if (size > offset) {
        const buf = Buffer.alloc(size - offset);
        const read = fs.readSync(fd, buf, 0, buf.length, offset);
        offset += read;
        remainder += buf.slice(0, read).toString('utf8');
      }
    } finally {
      fs.closeSync(fd);
    }
    let nl = remainder.indexOf('\n');
    while (nl >= 0) {
      const line = remainder.slice(0, nl);
      remainder = remainder.slice(nl + 1);
      if (line.trim() !== '') process.stdout.write(line + '\n');
      nl = remainder.indexOf('\n');
    }
    if (finalFlush && remainder.trim() !== '') {
      process.stdout.write(remainder + '\n');
      remainder = '';
    }
  };

  let lastHeartbeat = Date.now();
  while (!childDone) {
    drain(false);
    const now = Date.now();
    if (now - lastHeartbeat >= 15000) {
      process.stdout.write(JSON.stringify({ type: 'heartbeat' }) + '\n');
      lastHeartbeat = now;
    }
    if (!childDone) await sleep(150);
  }
  await sleep(40);
  drain(true);
  process.exitCode = exitCode;
}

main().catch(error => {
  try { process.stderr.write(String(error && error.stack ? error.stack : error) + '\n'); } catch {}
  process.exitCode = 1;
});
`

const REMOTE_TURN_ACTIVE_RUNS_SOURCE = String.raw`
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cfg = __CONFIG_JSON__;
function expand(p) {
  if (!p) return '';
  if (p === '~') return os.homedir();
  if (p.startsWith('~/')) return path.join(os.homedir(), p.slice(2));
  return p;
}
const home = expand(cfg.dshHome || '') || process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
const rootDir = path.join(home, 'dsh-ssh-turns');
const now = Date.now();
const active = [];
${SCRIPT_PROC_IDENTITY}
function readStatus(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}
function writeStatus(file, status) {
  try {
    const tmp = file + '.tmp.' + process.pid;
    fs.writeFileSync(tmp, JSON.stringify(status), { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch {}
}
try {
  const names = fs.readdirSync(rootDir).filter(n => /^[A-Za-z0-9_-]{1,64}$/.test(n));
  for (const name of names) {
    const dir = path.join(rootDir, name);
    const statusFile = path.join(dir, 'status.json');
    let st;
    try { st = fs.statSync(dir); } catch { continue; }
    const status = readStatus(statusFile);
    const done = !!(status && status.done === true);
    const pid = status ? Number(status.pid) : 0;
    const alive = pidIdentityAlive(pid, status ? status.pidStart : null);
    const finishedAt = status && typeof status.finishedAt === 'number' ? status.finishedAt : st.mtimeMs;
    const expired = (done && now - finishedAt > 30 * 60 * 1000)
      || (!done && now - st.mtimeMs > 24 * 60 * 60 * 1000 && !alive);
    if (expired) {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
      continue;
    }
    if (done) continue;
    if (!alive) {
      if (pid <= 0 && now - st.mtimeMs < 15 * 1000) continue;
      const fresh = readStatus(statusFile);
      if (fresh && fresh.done !== true && !pidIdentityAlive(Number(fresh.pid), fresh.pidStart)) {
        fresh.done = true;
        fresh.exitCode = typeof fresh.exitCode === 'number' ? fresh.exitCode : 1;
        fresh.finishedAt = now;
        fresh.exitedUnexpectedly = true;
        writeStatus(statusFile, fresh);
      }
      continue;
    }
    if (typeof status.sessionId === 'string' && status.sessionId !== '') {
      active.push({ runId: name, sessionId: status.sessionId, pid, startedAt: status.startedAt });
    }
  }
} catch {}
try {
  const scDir = path.join(rootDir, 'session-cancels');
  for (const fn of fs.readdirSync(scDir)) {
    if (!fn.endsWith('.json')) continue;
    const fp = path.join(scDir, fn);
    try { if (now - fs.statSync(fp).mtimeMs > 24 * 60 * 60 * 1000) fs.unlinkSync(fp); } catch {}
  }
} catch {}
process.stdout.write(JSON.stringify({ ok: true, sessions: active }) + '\n');
`

const REMOTE_TURN_CANCEL_SOURCE = String.raw`
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const cfg = __CONFIG_JSON__;
function expand(p) {
  if (!p) return '';
  if (p === '~') return os.homedir();
  if (p.startsWith('~/')) return path.join(os.homedir(), p.slice(2));
  return p;
}
${SCRIPT_PROC_IDENTITY}
function sleep(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }
async function main() {
  const home = expand(cfg.dshHome || '') || process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
  const rootDir = path.join(home, 'dsh-ssh-turns');
  const wantedRunId = typeof cfg.runId === 'string' && cfg.runId !== '' ? cfg.runId : '';
  const wantedSessionId = typeof cfg.sessionId === 'string' && cfg.sessionId !== '' ? cfg.sessionId : '';
  const signalled = [];
  const targets = [];
  let markerWritten = false;
  const nowMs = Date.now();
  if (wantedSessionId !== '') {
    try {
      const scDir = path.join(rootDir, 'session-cancels');
      fs.mkdirSync(scDir, { recursive: true, mode: 0o700 });
      try { fs.chmodSync(scDir, 0o700); } catch {}
      const markerFile = path.join(scDir, crypto.createHash('sha256').update(wantedSessionId).digest('hex') + '.json');
      const tmpMarker = markerFile + '.tmp.' + process.pid;
      fs.writeFileSync(tmpMarker, JSON.stringify({ sessionId: wantedSessionId, requestedAt: nowMs }), { mode: 0o600 });
      try { fs.chmodSync(tmpMarker, 0o600); } catch {}
      fs.renameSync(tmpMarker, markerFile);
      markerWritten = true;
    } catch {}
  }
  try {
    for (const name of fs.readdirSync(rootDir)) {
      if (!/^[A-Za-z0-9_-]{1,64}$/.test(name)) continue;
      if (wantedRunId !== '' && name !== wantedRunId) continue;
      const statusFile = path.join(rootDir, name, 'status.json');
      let status;
      try { status = JSON.parse(fs.readFileSync(statusFile, 'utf8')); } catch { continue; }
      if (!status || status.done === true) continue;
      if (wantedRunId === '' && (wantedSessionId === '' || status.sessionId !== wantedSessionId)) continue;
      const pid = Number(status.pid);
      const childPid = Number(status.childPid);
      const validPid = Number.isInteger(pid) && pid > 0 ? pid : 0;
      const validChild = Number.isInteger(childPid) && childPid > 0 ? childPid : 0;
      const cancelFile = path.join(rootDir, name, 'cancel.json');
      try { fs.writeFileSync(cancelFile, JSON.stringify({ requestedAt: nowMs, sessionId: status.sessionId || wantedSessionId || null }), { mode: 0o600 }); markerWritten = true; } catch {}
      const runnerLive = pidIdentityAlive(validPid, status.pidStart);
      const childLive = validChild > 0 && pidIdentityAlive(validChild, status.childStart);
      if (!runnerLive && !childLive) continue;
      if (runnerLive) {
        try { process.kill(validPid, 'SIGTERM'); signalled.push(validPid); } catch {}
      } else if (childLive) {
        if (pidIdentityAlive(validChild, status.childStart)) {
          try { process.kill(validChild, 'SIGTERM'); signalled.push(validChild); } catch {}
        }
      }
      targets.push({ pid: validPid, pidStart: typeof status.pidStart === 'string' ? status.pidStart : null, childPid: validChild, childStart: typeof status.childStart === 'string' ? status.childStart : null });
    }
  } catch {}
  if (wantedRunId !== '') {
    const targetDir = path.join(rootDir, wantedRunId);
    const cancelFile = path.join(targetDir, 'cancel.json');
    try {
      if (!fs.existsSync(cancelFile)) {
        fs.mkdirSync(targetDir, { recursive: true, mode: 0o700 });
        fs.writeFileSync(cancelFile, JSON.stringify({ requestedAt: nowMs, sessionId: wantedSessionId || null }), { mode: 0o600 });
      }
      if (fs.existsSync(cancelFile)) markerWritten = true;
    } catch {}
  }
  if (targets.length > 0) {
    await sleep(1200);
    for (const target of targets) {
      if (target.childPid > 0 && pidIdentityAlive(target.childPid, target.childStart)) {
        try { process.kill(-target.childPid, 'SIGKILL'); } catch {}
        if (pidIdentityAlive(target.childPid, target.childStart)) {
          try { process.kill(target.childPid, 'SIGKILL'); } catch {}
        }
      }
      if (target.pid > 0 && pidIdentityAlive(target.pid, target.pidStart)) {
        try { process.kill(target.pid, 'SIGKILL'); } catch {}
      }
    }
  }
  process.stdout.write(JSON.stringify({ ok: true, signalled, markerWritten }) + '\n');
}
main().catch(() => {
  process.stdout.write(JSON.stringify({ ok: false, signalled: [], markerWritten: false }) + '\n');
});
`

export function buildRemoteTurnCommand(input: RemoteTurnCommandInput): string {
  normalizeRemoteTurnInput(input)
  const runnerB64 = Buffer.from(SDK_PRESET_TURN_LAUNCHER_SOURCE, 'utf8').toString('base64')
  const script = REMOTE_TURN_BOOTSTRAP_SOURCE.replace('__LAUNCHER_B64__', () => runnerB64)
  return buildNodeScriptCommand(script)
}

export function buildActiveRemoteTurnsCommand(input: { dshHome?: string } = {}): string {
  const dshHome = input.dshHome?.trim() ?? ''
  if (dshHome !== '') validateRemotePath(dshHome, 'dshHome')
  const script = REMOTE_TURN_ACTIVE_RUNS_SOURCE.replace('__CONFIG_JSON__', () => JSON.stringify({ dshHome }))
  return buildNodeScriptCommand(script)
}

export function buildRemoteTurnCancelCommand(
  input: { dshHome?: string; runId?: string; sessionId?: string },
): string {
  const dshHome = input.dshHome?.trim() ?? ''
  if (dshHome !== '') validateRemotePath(dshHome, 'dshHome')
  const runId = input.runId !== undefined && input.runId.trim() !== '' ? validateTurnRunId(input.runId) : ''
  const sessionId = input.sessionId !== undefined && input.sessionId.trim() !== '' ? validateSessionId(input.sessionId) : ''
  if (runId === '' && sessionId === '') throw new Error('runId or sessionId is required')
  const script = REMOTE_TURN_CANCEL_SOURCE.replace('__CONFIG_JSON__', () => JSON.stringify({ dshHome, runId, sessionId }))
  return buildNodeScriptCommand(script)
}

const HOST_TURN_SOCKET_CLIENT_SCRIPT = String.raw`
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
function expand(p) {
  if (!p) return '';
  if (p === '~') return os.homedir();
  if (p.startsWith('~/')) return path.join(os.homedir(), p.slice(2));
  return p;
}
const configured = expand(__DSH_HOME__);
const home = configured || process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
const sock = path.join(home, 'dsh-ssh-host-turn.sock');
let data = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => { data += chunk; });
process.stdin.on('end', () => {
  const line = data.trim() || '{"op":"hello"}';
  const conn = net.createConnection(sock);
  conn.setEncoding('utf8');
  let received = false;
  conn.on('connect', () => { conn.write(line + '\n'); });
  conn.on('data', chunk => { received = true; process.stdout.write(chunk); });
  const finish = () => {
    if (!received) {
      process.stderr.write('DSH_SSH_HOST_TURN_UNAVAILABLE:closed:host turn socket closed without a response');
      process.exit(42);
    }
    process.exit(0);
  };
  conn.on('end', finish);
  conn.on('close', finish);
  conn.on('error', err => {
    process.stderr.write('DSH_SSH_HOST_TURN_UNAVAILABLE:' + (err && err.code ? err.code : '') + ':' + (err && err.message ? err.message : String(err)));
    process.exit(42);
  });
});
`

export function buildHostTurnSocketCommand(input: { dshHome?: string } = {}): string {
  const dshHome = input.dshHome?.trim() ?? ''
  const script = HOST_TURN_SOCKET_CLIENT_SCRIPT.replace('__DSH_HOME__', JSON.stringify(dshHome))
  const body = `${REMOTE_PATH_SETUP}\nexec node -e ${shellQuote(script)}`
  return `sh -c ${shellQuote(body)}`
}

export function buildRemoteTurnStdin(
  input: RemoteTurnCommandInput,
  prompt: string,
  images: readonly RemoteTurnImageInput[] = [],
): string {
  const normalized = normalizeRemoteTurnInput(input)
  if (images.length > REMOTE_PROMPT_IMAGE_MAX_COUNT) throw new Error(`too many prompt images (max ${REMOTE_PROMPT_IMAGE_MAX_COUNT})`)
  if (prompt.trim() === '' && images.length === 0) throw new Error('prompt cannot be empty')
  let totalBytes = 0
  const encoded = images.map(image => {
    if (!REMOTE_PROMPT_IMAGE_TYPES.has(image.mediaType)) throw new Error(`unsupported prompt image media type: ${image.mediaType}`)
    if (!Buffer.isBuffer(image.data) || image.data.length === 0) throw new Error('prompt image data must be a non-empty Buffer')
    if (image.data.length > REMOTE_PROMPT_IMAGE_MAX_BYTES) throw new Error('prompt image exceeds size limit')
    totalBytes += image.data.length
    if (totalBytes > REMOTE_PROMPT_IMAGE_MAX_TOTAL_BYTES) throw new Error('prompt images exceed total size limit')
    const trimmedName = image.name?.trim()
    return {
      type: 'image',
      mediaType: image.mediaType,
      data: image.data.toString('base64'),
      ...(trimmedName !== undefined && trimmedName !== '' ? { name: trimmedName } : {}),
    }
  })
  return JSON.stringify({
    prompt,
    images: encoded,
    config: {
      cwd: normalized.cwd,
      ...(normalized.sessionId !== undefined ? { sessionId: normalized.sessionId } : {}),
      ...(normalized.fresh ? { fresh: true } : {}),
      ...(normalized.runId !== undefined ? { runId: normalized.runId } : {}),
      ...(normalized.permissionMode !== undefined ? { permissionMode: normalized.permissionMode } : {}),
      dshBin: normalized.dshBin,
      ...(normalized.dshHome !== '' ? { dshHome: normalized.dshHome } : {}),
      provider: normalized.provider,
      model: normalized.model,
      ...(normalized.reasoningEffort !== '' ? { reasoningEffort: normalized.reasoningEffort } : {}),
      ...(normalized.agentPreset !== '' ? { agentPreset: normalized.agentPreset } : {}),
    },
  })
}
export interface RemoteSessionMetaInput {
  alias: string
  paths: string[]
}

export interface RemoteSessionMetaOutput {
  ok: boolean
  device?: string
  branches?: Record<string, string | null>
  error?: string
}

const SESSION_META_BODY = String.raw`
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

${SCRIPT_EMIT}

function parseHead(raw) {
  const text = String(raw).trim();
  if (!text) return null;
  if (text.indexOf('ref:') === 0) {
    const ref = text.slice(4).trim();
    if (!ref) return null;
    if (ref.indexOf('refs/heads/') === 0) {
      const name = ref.slice('refs/heads/'.length);
      return name || null;
    }
    const slash = ref.lastIndexOf('/');
    return (slash >= 0 ? ref.slice(slash + 1) : ref) || null;
  }
  if (/^[0-9a-fA-F]{40}$/.test(text) || /^[0-9a-fA-F]{64}$/.test(text)) {
    return text.slice(0, 7);
  }
  return null;
}

function gitDirAt(dir) {
  const dotGit = path.join(dir, '.git');
  let st;
  try { st = fs.statSync(dotGit); } catch { return null; }
  if (st.isDirectory()) return dotGit;
  if (!st.isFile()) return null;
  let raw;
  try { raw = fs.readFileSync(dotGit, 'utf8'); } catch { return null; }
  const line = raw.trim();
  if (line.indexOf('gitdir:') !== 0) return null;
  const value = line.slice('gitdir:'.length).trim();
  if (!value) return null;
  return path.resolve(dir, value);
}

function branchFor(p) {
  if (typeof p !== 'string' || !path.isAbsolute(p)) return null;
  let dir = path.resolve(p);
  for (let depth = 0; depth <= 64; depth += 1) {
    const gitDir = gitDirAt(dir);
    if (gitDir) {
      try {
        return parseHead(fs.readFileSync(path.join(gitDir, 'HEAD'), 'utf8'));
      } catch {
        return null;
      }
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

try {
  const input = __INPUT__;
  const paths = Array.isArray(input.paths) ? input.paths : [];
  const branches = {};
  for (const p of paths) {
    if (typeof p !== 'string') continue;
    branches[p] = branchFor(p);
  }
  emit({ ok: true, device: input.alias, branches });
} catch (err) {
  emit({ ok: false, error: err && err.message ? err.message : String(err) });
}
`

export function buildSessionMetaStdin(input: RemoteSessionMetaInput): string {
  return `const __INPUT__ = ${JSON.stringify(input)};\n${SESSION_META_BODY}`
}

export interface RemoteWorkspaceFlagInput {
  dshHome?: string
  sessionId: string
  kind: 'pin' | 'archive'
  value: boolean
}

const WORKSPACE_FLAG_BODY = String.raw`
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

${SCRIPT_EMIT_RAW}

try {
  const input = __INPUT__;
  const sid = typeof input.sessionId === 'string' ? input.sessionId : '';
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(sid)) throw new Error('invalid sessionId');
  let home = typeof input.dshHome === 'string' ? input.dshHome.trim() : '';
  if (home === '~') home = os.homedir();
  else if (home.startsWith('~/')) home = path.join(os.homedir(), home.slice(2));
  if (!home) home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
  const wsPath = path.join(home, 'storages', 'workspace.json');
  if (!fs.existsSync(wsPath)) throw new Error('remote workspace registry file not found');
  const ws = JSON.parse(fs.readFileSync(wsPath, 'utf8'));
  if (!ws || typeof ws !== 'object') throw new Error('remote workspace registry is invalid');
  const globalState = ws.global && typeof ws.global === 'object' ? ws.global : (ws.global = {});
  let pinned = Array.isArray(globalState.pinnedSessionIds) ? globalState.pinnedSessionIds.filter(id => typeof id === 'string') : [];
  let archived = Array.isArray(globalState.archivedSessionIds) ? globalState.archivedSessionIds.filter(id => typeof id === 'string') : [];
  let known = pinned.includes(sid) || archived.includes(sid);
  const tables = ws.tables && typeof ws.tables === 'object' ? ws.tables.workspaces : null;
  if (!known && tables && typeof tables === 'object') {
    for (const w of Object.values(tables)) {
      if (w && Array.isArray(w.sessionIds) && w.sessionIds.includes(sid)) { known = true; break; }
    }
  }
  if (!known) {
    try { known = fs.existsSync(path.join(home, 'storages', 'session_projcache', 'sessions', sid + '.json')); } catch {}
  }
  if (!known) {
    emit({ ok: false, error: 'session not found in remote workspace registry: ' + sid, code: 'session/not-found' });
  } else {
    if (input.kind === 'pin') {
      pinned = input.value ? [sid, ...pinned.filter(id => id !== sid)] : pinned.filter(id => id !== sid);
    } else {
      archived = input.value ? [sid, ...archived.filter(id => id !== sid)] : archived.filter(id => id !== sid);
      if (input.value) pinned = pinned.filter(id => id !== sid);
    }
    globalState.pinnedSessionIds = pinned;
    globalState.archivedSessionIds = archived;
    const tmp = wsPath + '.' + process.pid + '.' + Date.now() + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(ws, null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(tmp, wsPath);
    emit({
      ok: true,
      pinned: pinned.includes(sid),
      archived: archived.includes(sid),
    });
  }
} catch (err) {
  emit({ ok: false, error: err && err.message ? err.message : String(err) });
}
`

export function buildWorkspaceFlagStdin(input: RemoteWorkspaceFlagInput): string {
  return `const __INPUT__ = ${JSON.stringify(input)};\n${WORKSPACE_FLAG_BODY}`
}
