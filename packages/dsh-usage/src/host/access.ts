// Loopback or a live paired-device cookie may read usage data; every other request keeps its 403.
import type { IncomingMessage } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
import { connectionAdmits, type HostConnectionReader } from './connection-trust.ts'
import { isPairedOrLoopbackAllowed } from './pair-access.ts'


export function isUsageAllowed(ctx: Context, request: IncomingMessage, connection?: HostConnectionReader): boolean {
  if (request.headers['sec-fetch-site'] === 'cross-site') return false
  return connectionAdmits(connection?.(), request) || isPairedOrLoopbackAllowed(ctx, request)
}
