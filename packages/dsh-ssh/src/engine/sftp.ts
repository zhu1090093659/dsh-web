





import { existsSync, lstatSync, mkdirSync, readdirSync, statSync } from 'node:fs'
import { dirname, join, posix, relative, resolve as resolvePath } from 'node:path'
import { Client, type SFTPWrapper } from 'ssh2'
import type { RemoteDirEntry, TransferProgress } from '../protocol.ts'
import { DEFAULTS, withClient, type PoolEngine } from './connection-pool.ts'

const DIRECTORY_UPLOAD_CONCURRENCY = 4
const MAX_SFTP_CONCURRENCY = 256

function normalizeSftpConcurrency(value: number): number {
  if (!Number.isFinite(value)) return DEFAULTS.sftpConcurrency
  return Math.min(MAX_SFTP_CONCURRENCY, Math.max(1, Math.floor(value)))
}

export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return []
  const limit = Math.min(items.length, Number.isFinite(concurrency) ? Math.max(1, Math.floor(concurrency)) : 1)
  const results: R[] = []
  let cursor = 0
  let failed = false
  let firstError: unknown
  const runWorker = async (): Promise<void> => {
    while (!failed) {
      const index = cursor
      cursor += 1
      if (index >= items.length) return
      try {
        results[index] = await worker(items[index]!, index)
      } catch (error) {
        if (!failed) {
          failed = true
          firstError = error
        }
        return
      }
    }
  }
  await Promise.all(Array.from({ length: limit }, () => runWorker()))
  if (failed) throw firstError
  return results
}


export function walkLocalDir(root: string): string[] {
  const files: string[] = []
  const visit = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name)
      // lstat prevents symlink cycles and never uploads a link target's bytes.
      const stat = lstatSync(full)
      if (stat.isSymbolicLink()) continue
      if (stat.isDirectory()) visit(full)
      else if (stat.isFile()) files.push(relative(root, full).replaceAll('\\', '/'))
    }
  }
  visit(root)
  return files
}


export async function upload(
  engine: PoolEngine,
  alias: string,
  localPath: string,
  remotePath: string,
  recursive: boolean,
  onProgress?: (progress: TransferProgress) => void,
): Promise<{ bytes: number; files: number }> {
  // Require an absolute remote path so mkdir and transfer resolve the same location.
  if (!remotePath.startsWith('/')) {
    throw new Error('remotePath must be an absolute path (got \'' + remotePath + '\')')
  }
  const local = resolvePath(localPath)
  if (!existsSync(local)) throw new Error('local path not found: \'' + localPath + '\'')
  return withClient(engine, alias, (client) => withSftp(client, async (sftp) => {
    const stat = statSync(local)
    const ensuredDirs = new Map<string, Promise<void>>()
    let files: string[]
    if (stat.isDirectory()) {
      if (!recursive) throw new Error('\'' + localPath + '\' is a directory — enable recursive upload')
      files = walkLocalDir(local)
      await ensureRemoteDir(sftp, remotePath, ensuredDirs)
    } else {
      files = ['']
      await ensureRemoteDir(sftp, posix.dirname(remotePath), ensuredDirs)
    }
    const baseRemote = remotePath.replace(/\/$/, '')
    const concurrency = normalizeSftpConcurrency(engine.opts.sftpConcurrency)
    const sizes = await mapWithConcurrency(files, DIRECTORY_UPLOAD_CONCURRENCY, async (rel) => {
      const src = rel === '' ? local : join(local, rel)
      const remoteRel = rel.split(/[\\/]/).join('/')
      const dst = rel === '' ? remotePath : baseRemote + '/' + remoteRel
      if (rel !== '') await ensureRemoteDir(sftp, posix.dirname(dst), ensuredDirs)
      await fastPut(sftp, src, dst, concurrency, onProgress)
      return statSync(src).size
    })
    let bytes = 0
    for (const size of sizes) bytes += size
    return { bytes, files: files.length }
  }))
}


export async function download(
  engine: PoolEngine,
  alias: string,
  remotePath: string,
  localPath: string,
  onProgress?: (progress: TransferProgress) => void,
  maxBytes?: number,
): Promise<{ bytes: number }> {
  return withClient(engine, alias, (client) => withSftp(client, async (sftp) => {
    const stat = await new Promise<{ isDirectory: () => boolean; size?: number }>((resolve, reject) => {
      sftp.stat(remotePath, (error, stats) => error !== undefined ? reject(error) : resolve(stats))
    })
    if (stat.isDirectory()) {
      throw new Error('\'' + remotePath + '\' is a directory — directory download is not supported yet (download individual files)')
    }
    if (maxBytes !== undefined && typeof stat.size === 'number' && stat.size > maxBytes) {
      const err = new Error(`remote file exceeds maximum download size (${stat.size} > ${maxBytes} bytes)`) as NodeJS.ErrnoException
      err.code = 'ERR_DOWNLOAD_TOO_LARGE'
      throw err
    }
    const local = resolvePath(localPath)
    if (!existsSync(dirname(local))) mkdirSync(dirname(local), { recursive: true })
    const fileSize = typeof stat.size === 'number' && Number.isFinite(stat.size) && stat.size >= 0 ? stat.size : undefined
    await fastGet(sftp, remotePath, local, engine.opts.sftpConcurrency, onProgress, fileSize)
    const bytes = statSync(local).size
    if (maxBytes !== undefined && bytes > maxBytes) {
      const err = new Error(`downloaded file exceeds maximum download size (${bytes} > ${maxBytes} bytes)`) as NodeJS.ErrnoException
      err.code = 'ERR_DOWNLOAD_TOO_LARGE'
      throw err
    }
    return { bytes }
  }))
}


export async function ls(engine: PoolEngine, alias: string, path: string): Promise<RemoteDirEntry[]> {
  return withClient(engine, alias, (client) => withSftp(client, async (sftp) => {
    return await new Promise((resolve, reject) => {
      sftp.readdir(path, (error, list) => {
        if (error !== undefined) {
          reject(error)
          return
        }
        const entries: RemoteDirEntry[] = list.map(item => ({
          name: item.filename,
          type: item.attrs.isDirectory() ? 'dir' : item.attrs.isFile() ? 'file' : 'other',
          size: item.attrs.size,
          mtimeMs: item.attrs.mtime * 1000,
          mode: item.attrs.mode,
        }))
        resolve(entries)
      })
    })
  }))
}

/** Release each SFTP channel exactly once so transfers cannot exhaust sshd's MaxSessions cap. */
async function withSftp<T>(client: Client, run: (sftp: SFTPWrapper) => Promise<T>): Promise<T> {
  const sftp = await sftpChannel(client)
  let ended = false
  const endOnce = (): void => {
    if (ended) return
    ended = true
    try { sftp.end() } catch { /* channel already closed */ }
  }
  // A peer may close the channel first; make the later finally cleanup a no-op.
  sftp.once('close', endOnce)
  try {
    return await run(sftp)
  } finally {
    endOnce()
  }
}

function sftpChannel(client: Client): Promise<SFTPWrapper> {
  return new Promise((resolve, reject) => {
    client.sftp((error, sftp) => error !== undefined ? reject(error) : resolve(sftp))
  })
}

function normalizeRemoteDir(remote: string): string {
  const cleaned = remote.replace(/\/+$/, '')
  return cleaned === '' ? '/' : cleaned
}

function recordEnsuredPrefixes(segments: string[], upToIndex: number, ensuredDirs?: Map<string, Promise<void>>): void {
  if (ensuredDirs === undefined) return
  for (let index = 0; index <= upToIndex; index += 1) {
    const dir = '/' + segments.slice(0, index + 1).join('/')
    if (!ensuredDirs.has(dir)) ensuredDirs.set(dir, Promise.resolve())
  }
}

function statRemote(sftp: SFTPWrapper, path: string): Promise<boolean> {
  return new Promise((resolve) => {
    sftp.stat(path, (error) => { resolve(error === undefined) })
  })
}

function mkdirRemote(sftp: SFTPWrapper, path: string): Promise<void> {
  return new Promise((resolve, reject) => {
    sftp.mkdir(path, (error) => {
      if (error !== undefined) reject(error)
      else resolve()
    })
  })
}

async function ensureOneDir(sftp: SFTPWrapper, current: string, skipInitialStat: boolean): Promise<void> {
  if (!skipInitialStat && await statRemote(sftp, current)) return
  try {
    await mkdirRemote(sftp, current)
  } catch (error) {
    if (!(await statRemote(sftp, current))) throw error
  }
}

function memoizedDir(ensuredDirs: Map<string, Promise<void>>, dir: string, create: () => Promise<void>): Promise<void> {
  const existing = ensuredDirs.get(dir)
  if (existing !== undefined) return existing
  const pending = create().catch((error: unknown) => {
    if (ensuredDirs.get(dir) === pending) ensuredDirs.delete(dir)
    throw error
  })
  ensuredDirs.set(dir, pending)
  return pending
}

/** Create a remote directory chain with a stat fast path and an in-flight promise cache. */
export function ensureRemoteDir(sftp: SFTPWrapper, remote: string, ensuredDirs?: Map<string, Promise<void>>): Promise<void> {
  const normalized = normalizeRemoteDir(remote)
  if (normalized === '/') return Promise.resolve()
  if (ensuredDirs !== undefined) {
    return memoizedDir(ensuredDirs, normalized, () => ensureCachedDir(sftp, normalized, ensuredDirs))
  }
  return ensureUncachedDir(sftp, normalized)
}

async function ensureCachedDir(sftp: SFTPWrapper, normalized: string, ensuredDirs: Map<string, Promise<void>>): Promise<void> {
  const segments = normalized.slice(1).split('/').filter(segment => segment !== '')
  if (segments.length === 0) return

  // One stat avoids sequential round trips when a multi-segment directory already exists.
  if (segments.length > 1 && await statRemote(sftp, normalized)) {
    recordEnsuredPrefixes(segments, segments.length - 1, ensuredDirs)
    return
  }
  if (segments.length > 1) {
    await ensureRemoteDir(sftp, '/' + segments.slice(0, -1).join('/'), ensuredDirs)
    await ensureOneDir(sftp, normalized, true)
    return
  }
  await ensureOneDir(sftp, normalized, false)
}

async function ensureUncachedDir(sftp: SFTPWrapper, normalized: string): Promise<void> {
  const segments = normalized.slice(1).split('/').filter(segment => segment !== '')
  if (segments.length === 0) return
  if (segments.length > 1 && await statRemote(sftp, normalized)) return
  for (let index = 0; index < segments.length; index += 1) {
    const current = '/' + segments.slice(0, index + 1).join('/')
    const skipInitialStat = segments.length > 1 && index === segments.length - 1
    await ensureOneDir(sftp, current, skipInitialStat)
  }
}


export function fastTransfer(sftp: SFTPWrapper, kind: 'put' | 'get', src: string, dst: string, concurrency: number, onProgress?: (progress: TransferProgress) => void, fileSize?: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const safeConcurrency = normalizeSftpConcurrency(concurrency)
    // Name the transfer destination on upload and source on download; take final size from the local side.
    const file = kind === 'put' ? dst : src
    const finalSize = (): number => statSync(kind === 'put' ? src : dst).size
    let last = 0
    let lastEmit = 0
    const started = Date.now()
    let prevEmit = started
    if (kind === 'put') {
      onProgress?.({ phase: 'transferring', file, transferred: 0, total: statSync(src).size, percent: 0 })
    }
    const step = (transferred: number, _chunk: number, total: number): void => {
      const now = Date.now()
      // Throttle high-speed progress callbacks to roughly ten UI frames per second.
      if (now - lastEmit < 100 && transferred < total) return
      lastEmit = now
      const windowSec = (now - prevEmit) / 1000
      onProgress?.({
        phase: 'transferring',
        file,
        transferred,
        total,
        percent: total > 0 ? Math.round((transferred / total) * 1000) / 10 : 0,
        speedBps: windowSec > 0 ? Math.round((transferred - last) / windowSec) : undefined,
      })
      prevEmit = now
      last = transferred
    }
    const done = (error: unknown): void => {
      if (error !== undefined && error !== null) {
        onProgress?.({ phase: 'error', file, transferred: 0, total: 0, percent: 0, error: String(error) })
        reject(error)
      } else {
        const size = finalSize()
        onProgress?.({ phase: 'done', file, transferred: size, total: size, percent: 100 })
        resolve()
      }
    }
    if (kind === 'put') sftp.fastPut(src, dst, { concurrency: safeConcurrency, step }, done)
    else sftp.fastGet(src, dst, fileSize !== undefined ? { concurrency: safeConcurrency, step, fileSize } : { concurrency: safeConcurrency, step }, done)
  })
}

function fastPut(sftp: SFTPWrapper, src: string, dst: string, concurrency: number, onProgress?: (progress: TransferProgress) => void): Promise<void> {
  return fastTransfer(sftp, 'put', src, dst, concurrency, onProgress)
}

function fastGet(sftp: SFTPWrapper, src: string, dst: string, concurrency: number, onProgress?: (progress: TransferProgress) => void, fileSize?: number): Promise<void> {
  return fastTransfer(sftp, 'get', src, dst, concurrency, onProgress, fileSize)
}
