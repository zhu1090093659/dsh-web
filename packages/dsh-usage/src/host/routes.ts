import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
import type { WebRoute } from '@deepseek-ai/dsh-host-webserver'
import { isUsageAllowed } from './access.ts'
import type { HostConnectionReader } from './connection-trust.ts'
import { writeJson } from './http.ts'
import { isLedgerDateKey } from '../core/ledger.ts'
import type { UsageDayResponse } from '../core/types.ts'
import type { UsageService } from './usage-service.ts'
import { fetchUsagePartnerVisibility } from './partner.ts'
import type { UsagePartnerVisibility } from '../core/partner.ts'
import { checkUsageUpdate } from './update.ts'
import type { UsageUpdateView } from '../core/update.ts'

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
  load: () => Promise<UsageUpdateView> = checkUsageUpdate,
): WebRoute {
  return {
    kind: 'exact',
    path: USAGE_API_PREFIX + '/update',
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
