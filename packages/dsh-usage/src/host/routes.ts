import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
import type { WebRoute } from '@deepseek-ai/dsh-host-webserver'
import { isUsageAllowed } from './access.ts'
import { isLoopbackRequest } from './loopback.ts'
import type { HostConnectionReader } from './connection-trust.ts'
import { writeJson } from './http.ts'
import { isLedgerDateKey } from '../core/ledger.ts'
import type { UsageDayResponse } from '../core/types.ts'
import type { UsageService } from './usage-service.ts'
import { fetchUsagePartnerVisibility } from './partner.ts'
import type { UsagePartnerVisibility } from '../core/partner.ts'
import type { UsageUpdateView } from '../core/update.ts'
import type { UsageUpdateNotesResult } from '../core/update-notes.ts'
import { isFamilyUpdatePackage, UsageUpdateCoordinator } from './update-service.ts'
import { createUsageReleaseNotesLoader } from './update-notes.ts'
import { UsageUpdateRunner } from './update-runner.ts'

export const USAGE_API_PREFIX = '/api/dsh-usage'

export function makeUsagePartnerRoute(
  ctx: Context,
  connection?: HostConnectionReader,
  load: () => Promise<UsagePartnerVisibility> = fetchUsagePartnerVisibility,
): WebRoute {
  return {
    kind: 'exact',
    path: USAGE_API_PREFIX + '/partner',
    auth: 'anonymous',
    handler: async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
      if (!isUsageAllowed(ctx, req, connection)) {
        writeJson(res, 403, { ok: false, error: 'forbidden: loopback-only' })
        return
      }
      writeJson(res, 200, await load(), { 'cache-control': 'no-store' })
    },
  }
}


export function makeUsageUpdateRoute(
  ctx: Context,
  connection?: HostConnectionReader,
  load?: () => Promise<UsageUpdateView>,
): WebRoute {
  const loadView = load ?? (() => defaultCoordinatorRef().getView())
  return {
    kind: 'exact',
    path: USAGE_API_PREFIX + '/update',
    auth: 'anonymous',
    handler: async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
      if (!isUsageAllowed(ctx, req, connection)) {
        writeJson(res, 403, { ok: false, error: 'forbidden: loopback-only' })
        return
      }
      if (req.method !== 'GET') {
        writeJson(res, 405, { ok: false, error: 'method not allowed' }, { 'cache-control': 'no-store', allow: 'GET' })
        return
      }
      writeJson(res, 200, await loadView(), { 'cache-control': 'no-store' })
    },
  }
}

export function makeUsageNotesRoute(
  ctx: Context,
  connection?: HostConnectionReader,
  loadNotes?: () => Promise<UsageUpdateNotesResult>,
): WebRoute {
  const load = loadNotes ?? defaultNotesLoad
  return {
    kind: 'exact',
    path: USAGE_API_PREFIX + '/update/notes',
    auth: 'anonymous',
    handler: async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
      if (!isUsageAllowed(ctx, req, connection)) {
        writeJson(res, 403, { ok: false, error: 'forbidden: loopback-only' })
        return
      }
      if (req.method !== 'GET') {
        writeJson(res, 405, { ok: false, error: 'method not allowed' }, { 'cache-control': 'no-store' })
        return
      }
      const result = await load()
      writeJson(res, result.ok ? 200 : 502, result, { 'cache-control': 'no-store' })
    },
  }
}

export function makeUsageApplyRoute(
  ctx: Context,
  connection?: HostConnectionReader,
  runner?: UsageUpdateRunner,
  resolveTarget?: () => Promise<{ target: string | null; targetVersion: string | null; registry?: string | null }>,
): WebRoute {
  const effectiveRunner = runner ?? (sharedApplyRunner ??= new UsageUpdateRunner())
  const effectiveResolve = resolveTarget ?? defaultApplyResolve
  return {
    kind: 'exact',
    path: USAGE_API_PREFIX + '/update/apply',
    auth: 'anonymous',
    handler: async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
      if (!isUsageAllowed(ctx, req, connection)) {
        writeJson(res, 403, { ok: false, error: 'forbidden: loopback-only' }, { 'cache-control': 'no-store' })
        return
      }
      if (req.method === 'GET') {
        const id = new URL(req.url ?? '/', 'http://127.0.0.1').searchParams.get('id') ?? undefined
        const result = await effectiveRunner.get(id, req)
        if (result.status !== 200) {
          writeJson(res, result.status, { ok: false, error: 'unknown update job' }, { 'cache-control': 'no-store' })
          return
        }
        writeJson(res, 200, { job: result.job ?? null }, { 'cache-control': 'no-store' })
        return
      }
      if (req.method === 'POST') {
        if (!isLoopbackRequest(req)) {
          writeJson(res, 403, { ok: false, error: 'forbidden: loopback-only' }, { 'cache-control': 'no-store' })
          return
        }
        const plan = await effectiveResolve()
        if (plan.target === null || !isFamilyUpdatePackage(plan.target)) {
          writeJson(res, 400, { ok: false, error: '当前安装不是可通过 npm registry 原地更新的目标' }, { 'cache-control': 'no-store' })
          return
        }
        if (plan.targetVersion === null) {
          writeJson(res, 409, { ok: false, error: '当前没有匹配本机 DSH 的可更新目标版本' }, { 'cache-control': 'no-store' })
          return
        }
        const started = await effectiveRunner.start(
          { target: plan.target, targetVersion: plan.targetVersion, ...(plan.registry !== undefined ? { registry: plan.registry } : {}) },
          req,
        )
        if (started.status !== 200 || started.job === undefined) {
          writeJson(res, started.status, { ok: false, error: started.error ?? 'update failed to start' }, { 'cache-control': 'no-store' })
          return
        }
        writeJson(res, 200, { job: started.job }, { 'cache-control': 'no-store' })
        return
      }
      writeJson(res, 405, { ok: false, error: 'method not allowed' }, { 'cache-control': 'no-store', allow: 'GET, POST' })
    },
  }
}

let sharedCoordinator: UsageUpdateCoordinator | undefined
let sharedApplyRunner: UsageUpdateRunner | undefined
const defaultNotesFetcher = createUsageReleaseNotesLoader()

function defaultCoordinatorRef(): UsageUpdateCoordinator {
  if (sharedCoordinator === undefined) sharedCoordinator = new UsageUpdateCoordinator()
  return sharedCoordinator
}

function defaultApplyResolve(): Promise<{ target: string | null; targetVersion: string | null; registry?: string | null }> {
  return defaultCoordinatorRef().resolveApplyTarget()
}

async function defaultNotesLoad(): Promise<UsageUpdateNotesResult> {
  const view = await defaultCoordinatorRef().getView()
  return defaultNotesFetcher(view.current, view.latest)
}

export function makeUsageOverviewRoute(ctx: Context, service: UsageService, connection?: HostConnectionReader): WebRoute {
  return {
    kind: 'exact',
    path: USAGE_API_PREFIX + '/overview',
    // Self-fenced: the Host must not pre-reject loopback or paired remote requests.
    auth: 'anonymous',
    handler: async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
      if (!isUsageAllowed(ctx, req, connection)) {
        writeJson(res, 403, { ok: false, error: 'forbidden: loopback-only' })
        return
      }
      const params = new URL(req.url ?? '/', 'http://127.0.0.1').searchParams
      const fromParam = params.get('from')
      const toParam = params.get('to')
      if (fromParam === null && toParam === null) {
        writeJson(res, 200, service.overview(), { 'cache-control': 'no-store' })
        return
      }
      if (fromParam !== null && toParam !== null && isLedgerDateKey(fromParam) && isLedgerDateKey(toParam) && fromParam <= toParam) {
        writeJson(res, 200, service.overview({ from: fromParam, to: toParam }), { 'cache-control': 'no-store' })
        return
      }
      writeJson(res, 400, { ok: false, error: 'from and to must be YYYY-MM-DD dates with from <= to' }, { 'cache-control': 'no-store' })
    },
  }
}


export function makeUsageDayRoute(ctx: Context, service: UsageService, connection?: HostConnectionReader): WebRoute {
  return {
    kind: 'exact',
    path: USAGE_API_PREFIX + '/day',
    auth: 'anonymous',
    handler: (req: IncomingMessage, res: ServerResponse): void => {
      if (!isUsageAllowed(ctx, req, connection)) {
        writeJson(res, 403, { ok: false, error: 'forbidden: loopback-only' })
        return
      }
      const date = new URL(req.url ?? '/', 'http://127.0.0.1').searchParams.get('date') ?? ''
      if (!isLedgerDateKey(date)) {
        writeJson(res, 400, { ok: false, error: 'date must be YYYY-MM-DD' })
        return
      }
      writeJson(res, 200, { ok: true, day: service.day(date) } satisfies UsageDayResponse, { 'cache-control': 'no-store' })
    },
  }
}


export function makeUsageRefreshRoute(ctx: Context, service: UsageService, connection?: HostConnectionReader): WebRoute {
  return {
    kind: 'exact',
    path: USAGE_API_PREFIX + '/refresh',
    auth: 'anonymous',
    handler: async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
      if (!isUsageAllowed(ctx, req, connection)) {
        writeJson(res, 403, { ok: false, error: 'forbidden: loopback-only' })
        return
      }
      if (req.method !== 'POST') {
        writeJson(res, 405, { ok: false, error: 'method not allowed' })
        return
      }
      try {
        await service.refresh()
      } catch (error) {
        writeJson(res, 500, { ok: false, error: error instanceof Error ? error.message : 'refresh failed' })
        return
      }
      writeJson(res, 200, service.overview(), { 'cache-control': 'no-store' })
    },
  }
}
