/**
 * HTTP and WebSocket routes for multi-device remote project aggregation and
 * high-efficiency incremental session content streaming.
 */

import { randomBytes } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { WebSocket, WebSocketServer } from 'ws'
import type { WebRoute, WebUpgradeRoute } from '@deepseek-ai/dsh-host-webserver'
import { asJsonObject, readJsonBody, writeJson } from '../http.ts'
import {
  REMOTE_PROMPT_IMAGE_MAX_BYTES,
  REMOTE_PROMPT_IMAGE_MAX_COUNT,
  SSH_API,
  type RemoteDeviceConfigPatch,
  type RemotePromptImageMediaType,
  type RemoteProjectsClientFrame,
  type RemoteProjectsServerFrame,
  type RemoteSessionActionKind,
} from '../protocol.ts'
import { RemoteActionError, RemoteImageError, RemotePromptImageError, sanitizePromptImageName, type RemoteProjectsManager } from './manager.ts'
import type { RemoteSessionMirror } from './mirror.ts'
import type { RemoteHarnessBridge } from './harness.ts'

export interface RemoteProjectsRoutesDeps {
  manager: RemoteProjectsManager
  allowed: (req: IncomingMessage) => boolean
  mirror?: RemoteSessionMirror
  harness?: RemoteHarnessBridge
}

function queryParam(url: URL, name: string): string | undefined {
  const value = url.searchParams.get(name)
  return value === null || value === '' ? undefined : value
}

function queryInt(url: URL, name: string): number | undefined {
  const raw = queryParam(url, name)
  if (raw === undefined) return undefined
  const parsed = Number.parseInt(raw, 10)
  return Number.isFinite(parsed) ? parsed : undefined
}

function queryAliasCwd(req: IncomingMessage, res: ServerResponse): { url: URL; alias: string; cwd: string } | undefined {
  const url = new URL(req.url ?? '/', 'http://localhost')
  const alias = queryParam(url, 'alias')
  const cwd = queryParam(url, 'cwd')
  if (alias === undefined || cwd === undefined) {
    writeJson(res, 400, { error: 'alias and cwd query parameters are required' })
    return undefined
  }
  return { url, alias, cwd }
}

function errorMessageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

const PROMPT_IMAGE_TYPES = new Set<RemotePromptImageMediaType>([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
])

const SESSION_ACTION_KINDS = new Set<RemoteSessionActionKind>([
  'pin',
  'unpin',
  'rename',
  'archive',
  'unarchive',
  'mark-read',
  'mark-unread',
  'mark-acknowledge',
  'fork',
])

function normalizePromptImageType(raw: string | undefined): RemotePromptImageMediaType | undefined {
  const lower = (raw ?? '').split(';')[0]!.trim().toLowerCase()
  if (lower === 'image/jpg') return 'image/jpeg'
  return PROMPT_IMAGE_TYPES.has(lower as RemotePromptImageMediaType)
    ? (lower as RemotePromptImageMediaType)
    : undefined
}

function readPromptImageName(header: string | string[] | undefined): string | undefined {
  const raw = Array.isArray(header) ? header[0] : header
  if (typeof raw !== 'string' || raw === '') return undefined
  let decoded = raw
  try { decoded = decodeURIComponent(raw) } catch { /* keep raw header */ }
  const clean = sanitizePromptImageName(decoded)
  return clean === '' ? undefined : clean
}

function readBoundedBody(req: IncomingMessage, maxBytes: number): Promise<Buffer | 'too-large'> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    let tooLarge = false
    let settled = false
    const finish = (value: Buffer | 'too-large'): void => {
      if (settled) return
      settled = true
      resolve(value)
    }
    const fail = (error: Error): void => {
      if (settled) return
      settled = true
      reject(error)
    }
    req.on('data', (chunk: Buffer) => {
      if (tooLarge) return
      size += chunk.length
      if (size > maxBytes) {
        tooLarge = true
        chunks.length = 0
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => finish(tooLarge ? 'too-large' : Buffer.concat(chunks, size)))
    req.on('error', fail)
    req.on('aborted', () => fail(new Error('request aborted')))
  })
}

async function refreshRouteReading(manager: RemoteProjectsManager, aliases: readonly string[]): Promise<void> {
  await Promise.all(aliases.map(async (alias) => {
    try { await manager.refreshRemoteReading(alias) } catch { /* reading reminders are optional */ }
  }))
}

function safeSend(ws: WebSocket, frame: RemoteProjectsServerFrame): void {
  if (ws.readyState !== ws.OPEN) return
  try {
    ws.send(JSON.stringify(frame))
  } catch {
    // Socket closed mid-write.
  }
}

export function makeRemoteProjectsRoutes(deps: RemoteProjectsRoutesDeps): {
  routes: WebRoute[]
  upgrade: WebUpgradeRoute
  closeAllClients: () => void
} {
  const { manager, allowed, mirror, harness } = deps
  const mirrorMeta = (): {
    mirrors: string[]
    mirrorTargets: ReturnType<RemoteSessionMirror['targets']>
    mirrorParents: Record<string, string>
    mirrorModes: Record<string, string>
  } => ({
    mirrors: mirror?.sessionIds() ?? [],
    mirrorTargets: mirror?.targets() ?? [],
    mirrorParents: typeof mirror?.parentMap === 'function' ? mirror.parentMap() : {},
    mirrorModes: typeof mirror?.modeMap === 'function' ? mirror.modeMap() : {},
  })

  const guard = (req: IncomingMessage, res: ServerResponse, method: string): boolean => {
    if (!allowed(req)) {
      writeJson(res, 403, { error: 'forbidden: loopback-only' })
      return false
    }
    if (req.method !== method) {
      writeJson(res, 405, { error: `method not allowed: ${req.method}` })
      return false
    }
    return true
  }

  const routes: WebRoute[] = [
    {
      kind: 'exact',
      path: SSH_API.projects,
      handler: (req, res) => {
        if (!guard(req, res, 'GET')) return
        writeJson(res, 200, {
          devices: manager.listDevices(),
          config: manager.getConfig(),
          ...mirrorMeta(),
        })
      },
    },
    {
      kind: 'exact',
      path: SSH_API.projectsMirror,
      handler: async (req, res) => {
        if (req.method === 'GET') {
          if (!guard(req, res, 'GET')) return
          writeJson(res, 200, mirrorMeta())
          return
        }
        if (!allowed(req)) {
          writeJson(res, 403, { error: 'forbidden: loopback-only' })
          return
        }
        if (req.method !== 'POST') {
          writeJson(res, 405, { error: `method not allowed: ${req.method}` })
          return
        }
        if (mirror === undefined) {
          writeJson(res, 503, { error: 'remote session mirror is unavailable' })
          return
        }
        const body = (await readJsonBody(req)) as Record<string, unknown> | null
        if (body === null) {
          writeJson(res, 400, { error: 'invalid JSON body' })
          return
        }
        const alias = typeof body.alias === 'string' ? body.alias : ''
        const sessionId = typeof body.sessionId === 'string' ? body.sessionId : ''
        if (alias.trim() === '' || sessionId.trim() === '') {
          writeJson(res, 400, { error: 'alias and sessionId are required' })
          return
        }
        try {
          writeJson(res, 200, { ...(await mirror.openMirror(alias, sessionId)), ...mirrorMeta() })
        } catch (error) {
          writeJson(res, 400, { error: errorMessageOf(error) })
        }
      },
    },
    {
      kind: 'exact',
      path: SSH_API.projectsMirrorNew,
      handler: async (req, res) => {
        if (!allowed(req)) {
          writeJson(res, 403, { error: 'forbidden: loopback-only' })
          return
        }
        if (req.method !== 'POST') {
          writeJson(res, 405, { error: `method not allowed: ${req.method}` })
          return
        }
        if (mirror === undefined) {
          writeJson(res, 503, { error: 'remote session mirror is unavailable' })
          return
        }
        const body = (await readJsonBody(req)) as Record<string, unknown> | null
        if (body === null) {
          writeJson(res, 400, { error: 'invalid JSON body' })
          return
        }
        const alias = typeof body.alias === 'string' ? body.alias : ''
        const cwd = typeof body.cwd === 'string' ? body.cwd : ''
        if (alias.trim() === '' || cwd.trim() === '') {
          writeJson(res, 400, { error: 'alias and cwd are required' })
          return
        }
        try {
          writeJson(res, 200, await mirror.createMirror({
            alias,
            cwd,
            ...(typeof body.agentPreset === 'string' ? { agentPreset: body.agentPreset } : {}),
            ...(typeof body.provider === 'string' ? { provider: body.provider } : {}),
            ...(typeof body.model === 'string' ? { model: body.model } : {}),
            ...(typeof body.reasoningEffort === 'string' ? { reasoningEffort: body.reasoningEffort } : {}),
            ...(typeof body.permissionMode === 'string' ? { permissionMode: body.permissionMode } : {}),
          }).then(created => ({ ...created, ...mirrorMeta() })))
        } catch (error) {
          writeJson(res, 400, { error: errorMessageOf(error) })
        }
      },
    },

    {
      kind: 'exact',
      path: SSH_API.projectsMirrorPrompt,
      handler: async (req, res) => {
        if (!allowed(req)) {
          writeJson(res, 403, { error: 'forbidden: loopback-only' })
          return
        }
        if (req.method !== 'POST') {
          writeJson(res, 405, { error: `method not allowed: ${req.method}` })
          return
        }
        if (mirror === undefined) {
          writeJson(res, 503, { error: 'remote session mirror is unavailable' })
          return
        }
        const body = (await readJsonBody(req)) as Record<string, unknown> | null
        if (body === null || typeof body.localSessionId !== 'string' || body.localSessionId.trim() === '') {
          writeJson(res, 400, { error: 'localSessionId is required' })
          return
        }
        try {
          writeJson(res, 200, await mirror.promptMirror(body.localSessionId, body))
        } catch (error) {
          writeJson(res, 400, { error: errorMessageOf(error) })
        }
      },
    },
    {
      kind: 'exact',
      path: SSH_API.projectsMirrorCancel,
      handler: async (req, res) => {
        if (!allowed(req)) {
          writeJson(res, 403, { error: 'forbidden: loopback-only' })
          return
        }
        if (req.method !== 'POST') {
          writeJson(res, 405, { error: `method not allowed: ${req.method}` })
          return
        }
        if (mirror === undefined) {
          writeJson(res, 503, { error: 'remote session mirror is unavailable' })
          return
        }
        const body = (await readJsonBody(req)) as Record<string, unknown> | null
        if (body === null || typeof body.localSessionId !== 'string' || body.localSessionId.trim() === '') {
          writeJson(res, 400, { error: 'localSessionId is required' })
          return
        }
        try {
          writeJson(res, 200, await mirror.cancelMirror(body.localSessionId))
        } catch (error) {
          writeJson(res, 400, { error: errorMessageOf(error) })
        }
      },
    },
    {
      kind: 'exact',
      path: SSH_API.projectsMirrorModel,
      handler: async (req, res) => {
        if (!allowed(req)) {
          writeJson(res, 403, { error: 'forbidden: loopback-only' })
          return
        }
        if (req.method !== 'POST') {
          writeJson(res, 405, { error: `method not allowed: ${req.method}` })
          return
        }
        if (mirror === undefined) {
          writeJson(res, 503, { error: 'remote session mirror is unavailable' })
          return
        }
        const body = (await readJsonBody(req)) as Record<string, unknown> | null
        if (
          body === null
          || typeof body.localSessionId !== 'string' || body.localSessionId.trim() === ''
          || typeof body.provider !== 'string' || body.provider.trim() === ''
          || typeof body.model !== 'string' || body.model.trim() === ''
        ) {
          writeJson(res, 400, { error: 'localSessionId, provider and model are required' })
          return
        }
        try {
          writeJson(res, 200, await mirror.selectModelMirror(body.localSessionId, {
            provider: body.provider,
            model: body.model,
            ...(typeof body.reasoningEffort === 'string' ? { reasoningEffort: body.reasoningEffort } : {}),
          }))
        } catch (error) {
          const code = error !== null && typeof error === 'object' && typeof (error as { code?: unknown }).code === 'string'
            ? (error as { code: string }).code
            : undefined
          writeJson(res, 400, { error: errorMessageOf(error), ...(code !== undefined ? { code } : {}) })
        }
      },
    },

    {
      kind: 'exact',
      path: SSH_API.projectsSessionAction,
      handler: async (req, res) => {
        if (!allowed(req)) {
          writeJson(res, 403, { error: 'forbidden: loopback-only' })
          return
        }
        if (req.method !== 'POST') {
          writeJson(res, 405, { error: 'method not allowed: ' + req.method })
          return
        }
        const body = asJsonObject(await readJsonBody(req))
        if (
          body === undefined
          || typeof body.alias !== 'string' || body.alias.trim() === ''
          || typeof body.sessionId !== 'string' || body.sessionId.trim() === ''
          || typeof body.action !== 'string'
          || !SESSION_ACTION_KINDS.has(body.action as RemoteSessionActionKind)
        ) {
          writeJson(res, 400, { error: 'alias, sessionId and a valid action are required', code: 'gateway/bad-request' })
          return
        }
        const action = body.action as RemoteSessionActionKind
        const alias = body.alias.trim()
        try {
          const { result, device } = await manager.mutateRemoteSession({
            alias,
            sessionId: body.sessionId,
            action,
            ...(typeof body.title === 'string' ? { title: body.title } : {}),
            ...(typeof body.stopActivity === 'boolean' ? { stopActivity: body.stopActivity } : {}),
            ...(typeof body.throughTurn === 'number' ? { throughTurn: body.throughTurn } : {}),
            ...(typeof body.allowMigration === 'boolean' ? { allowMigration: body.allowMigration } : {}),
          })
          let nextResult = result
          if (mirror !== undefined && action === 'rename') {
            const localId = mirror.localIdForRemote(alias, result.sessionId)
            if (localId !== undefined) {
              try {
                const localSeq = await mirror.syncLocalMirror(localId)
                if (localSeq !== undefined) {
                  nextResult = { ...nextResult, localMirrorId: localId, localSeq }
                }
              } catch { /* local mirror catches up on its next poll */ }
            }
          } else if (mirror !== undefined && action === 'fork' && body.mirrorChild === true) {
            try {
              const opened = await mirror.openMirror(alias, result.sessionId)
              nextResult = { ...nextResult, localMirrorId: opened.sessionId }
            } catch { /* fork already exists on remote; local mirror can attach when opened */ }
          }
          writeJson(res, 200, {
            device,
            result: nextResult,
            ...mirrorMeta(),
          })
        } catch (error) {
          const code = error instanceof RemoteActionError ? error.code : undefined
          const details = error instanceof RemoteActionError ? error.details : undefined
          const status = code === 'workspace/session-active' ? 409 : 400
          writeJson(res, status, {
            error: errorMessageOf(error),
            ...(code !== undefined ? { code } : {}),
            ...(details !== undefined ? { details } : {}),
          })
        }
      },
    },

    {
      kind: 'exact',
      path: SSH_API.projectsConfig,
      handler: async (req, res) => {
        if (!allowed(req)) {
          writeJson(res, 403, { error: 'forbidden: loopback-only' })
          return
        }
        const method = req.method ?? 'GET'
        if (method === 'GET') {
          writeJson(res, 200, { config: manager.getConfig() })
          return
        }
        if (method !== 'PATCH' && method !== 'POST') {
          writeJson(res, 405, { error: `method not allowed: ${method}` })
          return
        }
        const body = (await readJsonBody(req)) as Record<string, unknown> | null
        if (body === null) {
          writeJson(res, 400, { error: 'invalid JSON body' })
          return
        }
        try {
          const action = typeof body.action === 'string' ? body.action : undefined
          if (action === 'add-pinned') {
            const alias = typeof body.alias === 'string' ? body.alias : ''
            const path = typeof body.path === 'string' ? body.path : ''
            const title = typeof body.title === 'string' ? body.title : undefined
            const device = manager.addPinnedProject(alias, path, title)
            writeJson(res, 200, { device, devices: manager.listDevices(), config: manager.getConfig() })
            return
          }
          if (action === 'remove-pinned') {
            const alias = typeof body.alias === 'string' ? body.alias : ''
            const path = typeof body.path === 'string' ? body.path : ''
            const device = manager.removePinnedProject(alias, path)
            writeJson(res, 200, { device, devices: manager.listDevices(), config: manager.getConfig() })
            return
          }
          const device = manager.patchDeviceConfig(body as unknown as RemoteDeviceConfigPatch)
          writeJson(res, 200, { device, devices: manager.listDevices(), config: manager.getConfig() })
        } catch (error) {
          writeJson(res, 400, { error: errorMessageOf(error) })
        }
      },
    },

    {
      kind: 'exact',
      path: SSH_API.projectsSync,
      handler: async (req, res) => {
        if (!guard(req, res, 'POST')) return
        const body = (await readJsonBody(req)) as Record<string, unknown> | null
        const force = body?.force === true
        const alias = typeof body?.alias === 'string' && body.alias.trim() !== ''
          ? body.alias.trim()
          : undefined
        const aliases = Array.isArray(body?.aliases)
          ? body.aliases.filter((v): v is string => typeof v === 'string' && v.trim() !== '')
          : undefined
        const abort = new AbortController()
        const abortOnClose = (): void => {
          if (!res.writableEnded) abort.abort()
        }
        res.on('close', abortOnClose)
        try {
          if (alias !== undefined) {
            await manager.syncDevice(alias, { force, signal: abort.signal })
            await refreshRouteReading(manager, [alias])
            writeJson(res, 200, { device: manager.listDevices().find(d => d.alias === alias), devices: manager.listDevices(), ...mirrorMeta() })
            return
          }
          await manager.syncAll({ aliases, force, signal: abort.signal })
          await refreshRouteReading(manager, aliases ?? manager.listDevices().filter(d => d.enabled).map(d => d.alias))
          writeJson(res, 200, { devices: manager.listDevices(), ...mirrorMeta() })
        } catch (error) {
          if (abort.signal.aborted) return
          writeJson(res, 400, { error: errorMessageOf(error) })
        } finally {
          res.off('close', abortOnClose)
        }
      },
    },

    {
      kind: 'exact',
      path: SSH_API.projectsSessionMeta,
      handler: async (req, res) => {
        if (!guard(req, res, 'POST')) return
        const body = asJsonObject(await readJsonBody(req))
        if (body === undefined) {
          writeJson(res, 400, { error: 'invalid JSON body' })
          return
        }
        const rawAlias = body.alias
        if (rawAlias !== undefined && rawAlias !== null && typeof rawAlias !== 'string') {
          writeJson(res, 400, { error: 'invalid alias' })
          return
        }
        const rawPaths = body.paths
        if (!Array.isArray(rawPaths)) {
          writeJson(res, 400, { error: 'paths must be an array' })
          return
        }
        const alias = typeof rawAlias === 'string' && rawAlias.trim() !== '' ? rawAlias.trim() : undefined
        try {
          const meta = await manager.sessionMeta({ alias, paths: rawPaths })
          writeJson(res, 200, meta)
        } catch (error) {
          writeJson(res, 400, { error: errorMessageOf(error) })
        }
      },
    },

    {
      kind: 'exact',
      path: SSH_API.projectsSkills,
      handler: async (req, res) => {
        if (!guard(req, res, 'GET')) return
        const params = queryAliasCwd(req, res)
        if (params === undefined) return
        const { alias, cwd } = params
        try {
          const skills = await manager.listProjectSkills({ alias, cwd })
          writeJson(res, 200, { skills })
        } catch (error) {
          writeJson(res, 400, { error: errorMessageOf(error) })
        }
      },
    },

    {
      kind: 'exact',
      path: SSH_API.projectsPromptImage,
      handler: async (req, res) => {
        if (req.method === 'DELETE') {
          if (!guard(req, res, 'DELETE')) return
          const id = queryParam(new URL(req.url ?? '/', 'http://localhost'), 'id')
          if (id === undefined) {
            writeJson(res, 400, { error: 'id is required' })
            return
          }
          manager.discardPromptImage(id)
          writeJson(res, 200, { ok: true })
          return
        }
        if (!guard(req, res, 'POST')) return
        const mediaType = normalizePromptImageType(
          typeof req.headers['content-type'] === 'string' ? req.headers['content-type'] : undefined,
        )
        if (mediaType === undefined) {
          writeJson(res, 415, { error: 'unsupported image media type' })
          return
        }
        const declared = Number(req.headers['content-length'])
        if (Number.isFinite(declared) && declared > REMOTE_PROMPT_IMAGE_MAX_BYTES) {
          writeJson(res, 413, { error: 'image exceeds size limit' })
          req.resume()
          return
        }
        const name = readPromptImageName(req.headers['x-image-name'])
        try {
          const body = await readBoundedBody(req, REMOTE_PROMPT_IMAGE_MAX_BYTES)
          if (body === 'too-large') {
            writeJson(res, 413, { error: 'image exceeds size limit' })
            return
          }
          const image = manager.storePromptImage({
            mediaType,
            data: body,
            ...(name !== undefined ? { name } : {}),
          })
          writeJson(res, 201, { image })
        } catch (error) {
          if (error instanceof RemotePromptImageError) {
            writeJson(res, error.status, { error: error.message })
            return
          }
          writeJson(res, 400, { error: errorMessageOf(error) })
        }
      },
    },

    {
      kind: 'exact',
      path: SSH_API.projectsSession,
      handler: async (req, res) => {
        if (!guard(req, res, 'GET')) return
        const url = new URL(req.url ?? '/', 'http://localhost')
        const alias = queryParam(url, 'alias')
        const sessionId = queryParam(url, 'sessionId')
        if (alias === undefined || sessionId === undefined) {
          writeJson(res, 400, { error: 'alias and sessionId query parameters are required' })
          return
        }
        try {
          const page = await manager.readSession({
            alias,
            sessionId,
            limit: queryInt(url, 'limit'),
            beforeSeq: queryInt(url, 'beforeSeq'),
            afterSeq: queryInt(url, 'afterSeq'),
            previousFileVersion: queryParam(url, 'fileVersion'),
          })
          writeJson(res, 200, { page })
        } catch (error) {
          writeJson(res, 400, { error: errorMessageOf(error) })
        }
      },
    },
    {
      kind: 'exact',
      path: SSH_API.projectsFiles,
      handler: async (req, res) => {
        if (!guard(req, res, 'GET')) return
        const params = queryAliasCwd(req, res)
        if (params === undefined) return
        const { url, alias, cwd } = params
        try {
          const files = await manager.listProjectFiles({
            alias,
            cwd,
            query: queryParam(url, 'q'),
            limit: queryInt(url, 'limit'),
          })
          writeJson(res, 200, { files })
        } catch (error) {
          writeJson(res, 400, { error: errorMessageOf(error) })
        }
      },
    },
    {
      kind: 'exact',
      path: SSH_API.projectsFileContent,
      handler: async (req, res) => {
        if (!allowed(req)) {
          writeJson(res, 403, { error: 'forbidden: loopback-only' })
          return
        }
        const method = req.method ?? 'GET'
        try {
          if (method === 'GET') {
            const url = new URL(req.url ?? '/', 'http://localhost')
            const alias = queryParam(url, 'alias')
            const cwd = queryParam(url, 'cwd')
            const path = queryParam(url, 'path')
            if (alias === undefined || cwd === undefined || path === undefined) {
              writeJson(res, 400, { error: 'alias, cwd, and path are required' })
              return
            }
            const file = await manager.readProjectFile({ alias, cwd, path })
            writeJson(res, 200, { file })
            return
          }
          if (method === 'POST') {
            const body = asJsonObject(await readJsonBody(req, { maxBytes: 1_500_000 }))
            if (body === undefined
              || typeof body.alias !== 'string'
              || typeof body.cwd !== 'string'
              || typeof body.path !== 'string'
              || typeof body.content !== 'string') {
              writeJson(res, 400, { error: 'alias, cwd, path, and content are required' })
              return
            }
            const result = await manager.writeProjectFile({
              alias: body.alias,
              cwd: body.cwd,
              path: body.path,
              content: body.content,
            })
            writeJson(res, 200, { result })
            return
          }
          writeJson(res, 405, { error: `method not allowed: ${method}` })
        } catch (error) {
          writeJson(res, 400, { error: errorMessageOf(error) })
        }
      },
    },
    {
      kind: 'exact',
      path: SSH_API.projectsGit,
      handler: async (req, res) => {
        if (!guard(req, res, 'GET')) return
        const params = queryAliasCwd(req, res)
        if (params === undefined) return
        const { url, alias, cwd } = params
        try {
          const git = await manager.readProjectGit({
            alias,
            cwd,
            ...(queryParam(url, 'path') !== undefined ? { path: queryParam(url, 'path') } : {}),
          })
          writeJson(res, 200, { git })
        } catch (error) {
          writeJson(res, 400, { error: errorMessageOf(error) })
        }
      },
    },
    {
      kind: 'exact',
      path: SSH_API.projectsSide,
      handler: async (req, res) => {
        if (!allowed(req)) {
          writeJson(res, 403, { error: 'forbidden: loopback-only' })
          return
        }
        if ((req.method ?? '') !== 'POST') {
          writeJson(res, 405, { error: 'method not allowed' })
          return
        }
        try {
          const body = asJsonObject(await readJsonBody(req))
          if (body === undefined || typeof body.alias !== 'string' || typeof body.sessionId !== 'string') {
            writeJson(res, 400, { error: 'alias and sessionId are required' })
            return
          }
          const sessionId = await manager.forkRemoteSideSession(body.alias, body.sessionId)
          writeJson(res, 200, { sessionId })
        } catch (error) {
          writeJson(res, 400, { error: errorMessageOf(error) })
        }
      },
    },
    {
      kind: 'exact',
      path: SSH_API.projectsImage,
      handler: async (req, res) => {
        if (!guard(req, res, 'GET')) return
        const url = new URL(req.url ?? '/', 'http://localhost')
        const alias = queryParam(url, 'alias')
        const source = queryParam(url, 'source')
        if (alias === undefined || (source !== 'attachment' && source !== 'inline' && source !== 'path')) {
          writeJson(res, 400, { error: 'alias and valid source (attachment|inline|path) are required' })
          return
        }
        try {
          const payload = await manager.readSessionImage({
            alias,
            source,
            attachmentId: queryParam(url, 'attachmentId'),
            sessionId: queryParam(url, 'sessionId'),
            seq: queryInt(url, 'seq'),
            partIndex: queryInt(url, 'partIndex'),
            path: queryParam(url, 'path'),
            cwd: queryParam(url, 'cwd'),
          })
          res.writeHead(200, {
            'content-type': payload.mediaType,
            'content-length': String(payload.data.byteLength),
            'cache-control': payload.immutable ? 'private, max-age=3600, immutable' : 'private, max-age=60',
            'x-content-type-options': 'nosniff',
            'content-security-policy': "default-src 'none'; sandbox",
            'referrer-policy': 'no-referrer',
          })
          res.end(payload.data)
        } catch (error) {
          const status = error instanceof RemoteImageError ? error.status : 500
          writeJson(res, status, { error: errorMessageOf(error) })
        }
      },
    },
    {
      kind: 'exact',
      path: SSH_API.projectsHarnessCatalog,
      handler: (req, res) => {
        if (!guard(req, res, 'GET')) return
        if (harness === undefined) {
          writeJson(res, 200, { available: false, adapters: [], profiles: [] })
          return
        }
        const result = harness.catalog()
        writeJson(res, result.status, result.body)
      },
    },
    {
      kind: 'exact',
      path: SSH_API.projectsHarnessOptions,
      handler: async (req, res) => {
        if (!guard(req, res, 'POST')) return
        if (harness === undefined) {
          writeJson(res, 503, { error: 'remote harness bridge is unavailable', code: 'harness-adapter-unavailable' })
          return
        }
        const body = await readJsonBody(req, { objectOnly: true })
        if (body === null) {
          writeJson(res, 400, { error: 'invalid JSON body', code: 'invalid-request' })
          return
        }
        const result = await harness.options(body)
        writeJson(res, result.status, result.body)
      },
    },
    {
      kind: 'exact',
      path: SSH_API.projectsHarnessLaunch,
      handler: async (req, res) => {
        if (!guard(req, res, 'POST')) return
        if (harness === undefined) {
          writeJson(res, 503, { error: 'remote harness bridge is unavailable', code: 'harness-adapter-unavailable' })
          return
        }
        const body = await readJsonBody(req, { objectOnly: true })
        if (body === null) {
          writeJson(res, 400, { error: 'invalid JSON body', code: 'invalid-request' })
          return
        }
        const result = await harness.launch(body)
        writeJson(res, result.status, result.body)
      },
    },
  ]

  const wss = new WebSocketServer({ noServer: true, maxPayload: 256 * 1024 })
  const upgrade: WebUpgradeRoute = {
    path: SSH_API.projectsStream,
    handler: (req, socket, head) => {
      if (!allowed(req)) {
        socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
        socket.destroy()
        return
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        const connId = randomBytes(6).toString('hex')
        const ownedWatches = new Set<string>()
        let closed = false

        const send = (frame: RemoteProjectsServerFrame): void => {
          if (frame.type === 'turn_started' && (closed || ws.readyState !== WebSocket.OPEN)) return
          safeSend(ws, frame)
        }

        const cleanup = (): void => {
          closed = true
          for (const key of ownedWatches) manager.stopWatch(key)
          ownedWatches.clear()
        }

        ws.on('close', cleanup)
        ws.on('error', cleanup)

        ws.on('message', (raw) => {
          let frame: RemoteProjectsClientFrame
          try {
            frame = JSON.parse(String(raw)) as RemoteProjectsClientFrame
          } catch {
            safeSend(ws, { type: 'error', error: 'invalid JSON frame' })
            return
          }
          if (typeof frame !== 'object' || frame === null || typeof frame.type !== 'string') {
            safeSend(ws, { type: 'error', error: 'malformed frame' })
            return
          }

          if (frame.type === 'ping') {
            safeSend(ws, { type: 'pong' })
            return
          }

          if (frame.type === 'subscribe') {
            if (typeof frame.alias !== 'string' || typeof frame.sessionId !== 'string') {
              safeSend(ws, { type: 'error', error: 'subscribe requires alias and sessionId' })
              return
            }
            if (closed || ws.readyState !== WebSocket.OPEN) return
            const watchKey = `${connId}:${frame.alias}:${frame.sessionId}`
            ownedWatches.add(watchKey)
            void manager.startWatch(
              watchKey,
              {
                alias: frame.alias,
                sessionId: frame.sessionId,
                afterSeq: frame.afterSeq,
                fileVersion: frame.fileVersion,
                limit: frame.limit,
              },
              send,
            ).then(() => {
              if (closed || ws.readyState !== WebSocket.OPEN) {
                manager.stopWatch(watchKey)
                ownedWatches.delete(watchKey)
              }
            }).catch((error) => {
              safeSend(ws, {
                type: 'error',
                error: errorMessageOf(error),
              })
            })
            return
          }

          if (frame.type === 'unsubscribe') {
            if (typeof frame.alias !== 'string' || typeof frame.sessionId !== 'string') {
              safeSend(ws, { type: 'error', error: 'unsubscribe requires alias and sessionId' })
              return
            }
            const watchKey = `${connId}:${frame.alias}:${frame.sessionId}`
            manager.stopWatch(watchKey)
            ownedWatches.delete(watchKey)
            return
          }

          if (frame.type === 'send') {
            const rawFrame = frame as unknown as Record<string, unknown>
            const requestId = typeof rawFrame.requestId === 'string' ? rawFrame.requestId.trim() : ''
            const alias = typeof rawFrame.alias === 'string' ? rawFrame.alias.trim() : ''
            const cwd = typeof rawFrame.cwd === 'string' ? rawFrame.cwd.trim() : ''
            const prompt = typeof rawFrame.prompt === 'string' ? rawFrame.prompt.trim() : ''
            const rawImages = rawFrame.images
            let imageIds: string[] = []
            let imagesValid = true
            if (rawImages !== undefined) {
              if (
                !Array.isArray(rawImages)
                || rawImages.length > REMOTE_PROMPT_IMAGE_MAX_COUNT
                || rawImages.some(id => typeof id !== 'string' || id.trim() === '')
              ) {
                imagesValid = false
              } else {
                imageIds = rawImages.map(id => (id as string).trim())
              }
            }
            const sessionId = rawFrame.sessionId
            const permissionMode = rawFrame.permissionMode
            const provider = rawFrame.provider
            const model = rawFrame.model
            const reasoningEffort = rawFrame.reasoningEffort
            const agentPreset = rawFrame.agentPreset
            const mode = rawFrame.mode
            const stream = rawFrame.stream
            if (
              requestId === ''
              || alias === ''
              || cwd === ''
              || (prompt === '' && imageIds.length === 0)
              || !imagesValid
              || (sessionId !== undefined && typeof sessionId !== 'string')
              || (permissionMode !== undefined && typeof permissionMode !== 'string')
              || (provider !== undefined && typeof provider !== 'string')
              || (model !== undefined && typeof model !== 'string')
              || (reasoningEffort !== undefined && typeof reasoningEffort !== 'string')
              || (agentPreset !== undefined && typeof agentPreset !== 'string')
              || (mode !== undefined && mode !== 'queue' && mode !== 'steer')
              || (stream !== undefined && typeof stream !== 'boolean')
            ) {
              safeSend(ws, {
                type: 'error',
                ...(requestId !== '' ? { requestId } : {}),
                error: 'send requires requestId, alias, cwd, and prompt text or valid prompt images',
              })
              return
            }
            if (closed || ws.readyState !== WebSocket.OPEN) return
            void manager.runRemoteTurn(
              {
                requestId,
                alias,
                cwd,
                sessionId,
                prompt,
                ...(imageIds.length > 0 ? { images: imageIds } : {}),
                permissionMode,
                provider,
                model,
                reasoningEffort,
                ...(agentPreset !== undefined ? { agentPreset } : {}),
                ...(mode === 'steer' ? { mode: 'steer' as const } : mode === 'queue' ? { mode: 'queue' as const } : {}),
                ...(typeof stream === 'boolean' ? { stream } : {}),
              },
              send,
            ).catch((error) => {
              safeSend(ws, {
                type: 'error',
                requestId,
                error: errorMessageOf(error),
              })
            })
            return
          }

          if (frame.type === 'cancel') {
            if (typeof frame.runId === 'string' && frame.runId !== '') {
              const cancelledLocal = manager.cancelTurn(frame.runId)
              if (
                !cancelledLocal
                && typeof frame.alias === 'string' && frame.alias !== ''
                && typeof frame.sessionId === 'string' && frame.sessionId !== ''
              ) {
                void manager.cancelDetachedSession(frame.alias, frame.sessionId).catch(() => undefined)
              }
            }
            return
          }

          if (frame.type === 'cancel-session') {
            if (typeof frame.alias !== 'string' || typeof frame.sessionId !== 'string') {
              safeSend(ws, { type: 'error', error: 'cancel-session requires alias and sessionId' })
              return
            }
            void (async () => {
              const stoppedDetached = await manager.cancelDetachedSession(frame.alias, frame.sessionId).catch(() => false)
              try {
                await manager.cancelRemoteSession(frame.alias, frame.sessionId)
              } catch (error) {
                if (!stoppedDetached) throw error
              }
            })().catch((error) => {
              safeSend(ws, { type: 'error', error: errorMessageOf(error) })
            })
          }
        })
      })
    },
  }

  const closeAllClients = (): void => {
    for (const client of wss.clients) {
      try {
        client.close(1001, 'dsh-ssh disabled')
      } catch {
        // socket already closing or terminated
      }
    }
  }

  return {
    routes: routes.map((route): WebRoute => ({ ...route, auth: 'anonymous' })),
    upgrade: { ...upgrade, auth: 'anonymous' },
    closeAllClients,
  }
}
