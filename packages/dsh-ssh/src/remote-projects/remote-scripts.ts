/**
 * Safe remote probe & execution builders for multi-device DSH project aggregation.
 * Scripts and structured JSON inputs travel over stdin (`node -`), avoiding shell
 * interpolation and ARG_MAX limits; stdout uses a framed envelope (`DSH_SSH_RP_V1:`)
 * with automatic gzip compression so login banners never corrupt responses.
 */

import { gunzipSync } from 'node:zlib'
import type { RemotePinnedProject, RemoteProjectSummary, RemoteSessionPage, RemoteSessionSummary } from '../protocol.ts'

export const ENVELOPE_PREFIX = 'DSH_SSH_RP_V1:'
const SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f) return true
  }
  return false
}
const ALLOWED_PERMISSION_MODES = new Set(['read-only', 'workspace-write', 'danger-full-access'])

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
const REMOTE_PATH_SETUP = [
  'export PATH="$HOME/.local/bin:$HOME/.volta/bin:$HOME/.fnm/current/bin:$HOME/.npm-global/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"',
  'if ! command -v node >/dev/null 2>&1; then',
  '  for _d in "$HOME/.nvm/versions/node"/*/bin "$HOME/.local/share/fnm/node-versions"/*/installation/bin; do',
  '    [ -x "$_d/node" ] && PATH="$_d:$PATH"',
  '  done',
  'fi',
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
  projects?: RemoteProjectSummary[]
  ungroupedSessions?: RemoteSessionSummary[]
  error?: string
}

const INDEX_PROBE_BODY = String.raw`
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const zlib = require('node:zlib');
const crypto = require('node:crypto');

function emit(obj) {
  const json = JSON.stringify(obj);
  if (json.length >= 1536) {
    const gz = zlib.gzipSync(Buffer.from(json, 'utf8')).toString('base64');
    process.stdout.write('DSH_SSH_RP_V1:gz:' + gz + '\n');
  } else {
    process.stdout.write('DSH_SSH_RP_V1:raw:' + json + '\n');
  }
}

function expandHome(p) {
  if (!p) return p;
  if (p === '~') return os.homedir();
  if (p.startsWith('~/')) return path.join(os.homedir(), p.slice(2));
  return p;
}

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

function readHeaderFallback(filePath) {
  try {
    const raw = fs.readFileSync(filePath);
    let text;
    if (filePath.endsWith('.zstd') && typeof zlib.zstdDecompressSync === 'function') {
      text = zlib.zstdDecompressSync(raw).toString('utf8');
    } else if (!filePath.endsWith('.zstd')) {
      text = raw.toString('utf8');
    } else {
      return null;
    }
    const nl = text.indexOf('\n');
    const first = nl >= 0 ? text.slice(0, nl) : text;
    const h = JSON.parse(first);
    if (h && h.type === 'session') return h;
  } catch {}
  return null;
}

try {
  const input = __INPUT__;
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

  const fingerprint = crypto.createHash('sha1').update(fpParts.join('\n')).digest('hex').slice(0, 16);
  if (input.previousFingerprint && input.previousFingerprint === fingerprint) {
    emit({ ok: true, unchanged: true, fingerprint });
    process.exit(0);
  }

  const dshPath = findDshBin(input.dshBin);

  let wsJson = null;
  if (wsStat) {
    try { wsJson = JSON.parse(fs.readFileSync(wsPath, 'utf8')); } catch {}
  }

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

    if (pc) {
      try {
        const parsed = JSON.parse(fs.readFileSync(pc.full, 'utf8'));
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
          if (rows.modelSelection && rows.modelSelection.val && rows.modelSelection.val.lastUsed) {
            const lu = rows.modelSelection.val.lastUsed;
            if (typeof lu.model === 'string') model = lu.model;
            if (typeof lu.provider === 'string') provider = lu.provider;
          }
          if (pc.mtimeMs > updatedAt) updatedAt = pc.mtimeMs;
        }
      } catch {}
    } else if (sf && sf.size <= 512 * 1024) {
      const h = readHeaderFallback(sf.filePath);
      if (h) {
        if (typeof h.cwd === 'string') cwd = h.cwd;
        if (typeof h.createdAt === 'number') createdAt = h.createdAt;
      }
    }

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

  emit({
    ok: true,
    unchanged: false,
    fingerprint,
    hostname: os.hostname(),
    platform: process.platform,
    dshHome,
    dshAvailable: Boolean(dshPath),
    ...(dshPath ? { dshPath } : {}),
    projects,
    ungroupedSessions: sortSessions(ungroupedSessions),
  });
} catch (err) {
  emit({ ok: false, error: err && err.message ? err.message : String(err) });
}
`

export function buildIndexProbeStdin(input: RemoteIndexProbeInput): string {
  return `const __INPUT__ = ${JSON.stringify(input)};\n${INDEX_PROBE_BODY}`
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
}

export interface RemoteSessionReadOutput {
  ok: boolean
  unchanged?: boolean
  mode?: 'remote-projected' | 'raw-zstd'
  fileVersion?: string
  cwd?: string
  title?: string
  model?: string
  provider?: string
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
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const zlib = require('node:zlib');
const cp = require('node:child_process');

function emit(obj) {
  const json = JSON.stringify(obj);
  if (json.length >= 1536) {
    const gz = zlib.gzipSync(Buffer.from(json, 'utf8')).toString('base64');
    process.stdout.write('DSH_SSH_RP_V1:gz:' + gz + '\n');
  } else {
    process.stdout.write('DSH_SSH_RP_V1:raw:' + json + '\n');
  }
}

function expandHome(p) {
  if (!p) return p;
  if (p === '~') return os.homedir();
  if (p.startsWith('~/')) return path.join(os.homedir(), p.slice(2));
  return p;
}

function isInside(parent, child) {
  const rel = path.relative(parent, child);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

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

function extractParts(content) {
  if (typeof content === 'string') return { text: content, reasoning: '', toolCalls: [] };
  if (!Array.isArray(content)) return { text: '', reasoning: '', toolCalls: [] };
  const tp = [], rp = [], tc = [];
  for (const part of content) {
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
      tp.push('[image]');
    } else if (k === 'file' || k === 'attachment') {
      tp.push('[file: ' + (part.name || part.path || 'attachment') + ']');
    }
  }
  return { text: tp.join('\n'), reasoning: rp.join('\n'), toolCalls: tc };
}

function projectJsonl(text, maxToolChars, maxTextChars) {
  let cwd, title, model, provider, openTurn = false, latestEventSeq = null;
  const items = [];
  const toolIndex = new Map();
  const toolOwner = new Map();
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
    } else if (type === 'turn/start') {
      openTurn = true;
    } else if (type === 'turn/end') {
      openTurn = false;
    } else if (type === 'user/message') {
      const ex = extractParts(data.content !== undefined ? data.content : (data.message && data.message.content));
      const b = truncateText(ex.text, maxTextChars);
      items.push({ seq: seq !== undefined ? seq : items.length, time, kind: 'user', text: b.text, ...(b.truncated ? { truncated: true, totalBytes: b.totalBytes } : {}) });
    } else if (type === 'assistant/message') {
      const msg = data.message && typeof data.message === 'object' ? data.message : data;
      const ex = extractParts(msg.content);
      const rRaw = ex.reasoning || (typeof msg.reasoning === 'string' ? msg.reasoning : (typeof msg.reasoning_content === 'string' ? msg.reasoning_content : ''));
      const bt = truncateText(ex.text, maxTextChars);
      const br = rRaw ? truncateText(rRaw, maxTextChars).text : undefined;
      const bTools = ex.toolCalls.map(tc => {
        const ab = tc.arguments !== undefined ? truncateText(tc.arguments, maxToolChars) : undefined;
        const call = { callId: tc.callId, name: tc.name, ...(ab !== undefined ? { arguments: ab.text } : {}) };
        if (call.callId) toolIndex.set(call.callId, call);
        return call;
      });
      if (!bt.text && !br && bTools.length === 0) continue;
      const u = data.usage && typeof data.usage === 'object' ? data.usage : null;
      const usage = u && (typeof u.inputTokens === 'number' || typeof u.outputTokens === 'number') ? {
        ...(typeof u.inputTokens === 'number' ? { inputTokens: u.inputTokens } : {}),
        ...(typeof u.outputTokens === 'number' ? { outputTokens: u.outputTokens } : {}),
        ...(typeof u.reasoningTokens === 'number' ? { reasoningTokens: u.reasoningTokens } : {}),
      } : undefined;
      const assistantItem = {
        seq: seq !== undefined ? seq : items.length,
        time,
        kind: 'assistant',
        ...(typeof data.turn === 'number' ? { turn: data.turn } : {}),
        text: bt.text,
        ...(br ? { reasoning: br } : {}),
        ...(bTools.length > 0 ? { toolCalls: bTools } : {}),
        ...(typeof msg.model === 'string' ? { model: msg.model } : (model ? { model } : {})),
        ...(typeof msg.provider === 'string' ? { provider: msg.provider } : (provider ? { provider } : {})),
        ...(usage ? { usage } : {}),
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
        if (ex.arguments === undefined && ab !== undefined) {
          ex.arguments = ab.text;
          bumpItemSeq(toolOwner.get(cid), seq);
        }
        continue;
      }
      const call = { callId: cid || ('call-' + (seq !== undefined ? seq : items.length)), name: typeof data.name === 'string' ? data.name : 'tool', ...(ab !== undefined ? { arguments: ab.text } : {}) };
      if (call.callId) toolIndex.set(call.callId, call);
      const prev = items[items.length - 1];
      if (prev && prev.kind === 'assistant' && (typeof data.turn !== 'number' || prev.turn === data.turn)) {
        prev.toolCalls = (prev.toolCalls || []).concat([call]);
        if (call.callId) toolOwner.set(call.callId, prev);
        bumpItemSeq(prev, seq);
      } else {
        const toolItem = { seq: seq !== undefined ? seq : items.length, time, kind: 'assistant', ...(typeof data.turn === 'number' ? { turn: data.turn } : {}), text: '', toolCalls: [call] };
        items.push(toolItem);
        if (call.callId) toolOwner.set(call.callId, toolItem);
      }
    } else if (type === 'tool/result') {
      const msg = data.message && typeof data.message === 'object' ? data.message : {};
      const src = msg.source && typeof msg.source === 'object' ? msg.source : {};
      const cid = (typeof msg.toolCallId === 'string' && msg.toolCallId) || (typeof src.callId === 'string' && src.callId) || (typeof data.callId === 'string' && data.callId) || '';
      const ex = extractParts(msg.content);
      const errText = typeof data.error === 'string' ? data.error : (data.error && typeof data.error.message === 'string' ? data.error.message : undefined);
      const b = truncateText(ex.text || errText || '', maxToolChars);
      if (cid && toolIndex.has(cid)) {
        const t = toolIndex.get(cid);
        t.output = b.text;
        t.outputTruncated = b.truncated;
        t.outputTotalBytes = b.totalBytes;
        if (msg.isError || errText !== undefined) t.isError = true;
        if (errText !== undefined) t.error = errText;
        bumpItemSeq(toolOwner.get(cid), seq);
      }
    } else if (type === 'compaction/summary') {
      const ex = extractParts(data.summary);
      const b = truncateText(ex.text, maxTextChars);
      if (b.text) {
        items.push({ seq: seq !== undefined ? seq : items.length, time, kind: 'compaction', text: b.text, ...(b.truncated ? { truncated: true, totalBytes: b.totalBytes } : {}) });
      }
    }
  }
  return { cwd, title, model, provider, running: openTurn, items, latestEventSeq };
}

try {
  const input = __INPUT__;
  const dshHome = expandHome(input.dshHome || process.env.DSH_HOME || path.join(os.homedir(), '.dsh'));
  const sessionsRoot = path.join(dshHome, 'sessions');
  const found = locateSessionFile(sessionsRoot, input.sessionId, input.filePath);
  if (!found) {
    emit({ ok: false, error: 'remote session not found: ' + input.sessionId });
    process.exit(0);
  }
  const fileVersion = Math.trunc(found.stat.mtimeMs) + ':' + found.stat.size;
  if (input.previousFileVersion && input.previousFileVersion === fileVersion && input.afterSeq !== undefined) {
    emit({ ok: true, unchanged: true, fileVersion });
    process.exit(0);
  }
  const maxProjectedRead = Math.max(input.maxRawBytes, Number(input.maxProjectedFileBytes || (64 * 1024 * 1024)));
  if (found.stat.size > maxProjectedRead) {
    emit({ ok: false, error: 'remote session file exceeds read cap (' + found.stat.size + ' bytes)' });
    process.exit(0);
  }
  const raw = fs.readFileSync(found.path);
  const text = tryDecompress(raw, found.path);
  if (text === null) {
    if (found.stat.size > input.maxRawBytes) {
      emit({ ok: false, error: 'remote session file exceeds raw transfer cap (' + found.stat.size + ' bytes)' });
      process.exit(0);
    }
    emit({ ok: true, unchanged: false, mode: 'raw-zstd', fileVersion, rawBase64: raw.toString('base64') });
    process.exit(0);
  }

  const parsed = projectJsonl(text, input.maxToolChars, input.maxTextChars);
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

  emit({
    ok: true,
    unchanged: false,
    mode: 'remote-projected',
    fileVersion,
    cwd: parsed.cwd,
    title: parsed.title,
    model: parsed.model,
    provider: parsed.provider,
    running: parsed.running,
    items: sliced,
    earliestSeq: sliced.length > 0 ? sliced[0].seq : null,
    latestSeq,
    hasMoreBefore,
    totalItems: all.length,
  });
} catch (err) {
  emit({ ok: false, error: err && err.message ? err.message : String(err) });
}
`

export function buildSessionReadStdin(input: RemoteSessionReadInput): string {
  return `const __INPUT__ = ${JSON.stringify(input)};\n${SESSION_READ_BODY}`
}

export interface RemoteTurnCommandInput {
  cwd: string
  sessionId?: string
  dshBin?: string
  dshHome?: string
  permissionMode?: string
}

const REMOTE_TURN_SHELL_BODY = [
  REMOTE_PATH_SETUP,
  '_dsh_expand_home() {',
  '  case "$1" in',
  '    "~") printf "%s" "$HOME" ;;',
  '    "~/"*) printf "%s/%s" "$HOME" "${1#"~/"}" ;;',
  '    *) printf "%s" "$1" ;;',
  '  esac',
  '}',
  '_cwd=$(_dsh_expand_home "$1")',
  '_dsh_home=$(_dsh_expand_home "$2")',
  '_dsh_bin=$(_dsh_expand_home "$3")',
  'shift 3',
  'cd "$_cwd" || exit 1',
  'if [ -n "$_dsh_home" ]; then export DSH_HOME="$_dsh_home"; fi',
  'exec "$_dsh_bin" headless --json "$@" -',
].join('\n')

export function buildRemoteTurnCommand(input: RemoteTurnCommandInput): string {
  const cwd = validateRemotePath(input.cwd, 'cwd')
  const sessionId = input.sessionId !== undefined && input.sessionId !== ''
    ? validateSessionId(input.sessionId)
    : undefined
  const permissionMode = validatePermissionMode(input.permissionMode)
  const dshBin = input.dshBin !== undefined && input.dshBin.trim() !== ''
    ? validateRemotePath(input.dshBin, 'dshBin')
    : 'dsh'
  const dshHome = input.dshHome !== undefined && input.dshHome.trim() !== ''
    ? validateRemotePath(input.dshHome, 'dshHome')
    : ''

  const argv: string[] = [cwd, dshHome, dshBin]
  if (sessionId !== undefined) {
    argv.push('--session-id', sessionId)
  }
  if (permissionMode !== undefined) {
    argv.push('--permission-mode', permissionMode)
  }

  return `sh -c ${shellQuote(REMOTE_TURN_SHELL_BODY)} _ ${argv.map(shellQuote).join(' ')}`
}
