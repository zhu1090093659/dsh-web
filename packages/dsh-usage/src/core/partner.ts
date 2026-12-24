export interface UsagePartnerVisibility {
  show: boolean
  remainingMs: number
}

export function hiddenUsagePartner(): UsagePartnerVisibility {
  return { show: false, remainingMs: 0 }
}

function parseTimestamp(value: unknown): number | undefined {
  if (typeof value !== 'string') return undefined
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?(?:Z|([+-])(\d{2}):(\d{2}))$/.exec(value)
  if (match === null) return undefined
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const hour = Number(match[4])
  const minute = Number(match[5])
  const second = Number(match[6])
  const millisecond = Number((match[7] ?? '').padEnd(3, '0'))
  const offsetHour = Number(match[9] ?? '0')
  const offsetMinute = Number(match[10] ?? '0')
  if (hour > 23 || minute > 59 || second > 59 || offsetHour > 14 || offsetMinute > 59 || (offsetHour === 14 && offsetMinute !== 0)) return undefined
  const local = new Date(0)
  local.setUTCHours(hour, minute, second, millisecond)
  local.setUTCFullYear(year, month - 1, day)
  if (local.getUTCFullYear() !== year || local.getUTCMonth() !== month - 1 || local.getUTCDate() !== day || local.getUTCHours() !== hour) return undefined
  const offset = (offsetHour * 60 + offsetMinute) * (match[8] === '-' ? -1 : 1)
  const parsed = local.getTime() - offset * 60_000
  return Number.isFinite(parsed) ? parsed : undefined
}

export function resolveUsagePartnerVisibility(value: unknown, nowMs: number): UsagePartnerVisibility {
  if (typeof value !== 'object' || value === null || Array.isArray(value) || !Number.isFinite(nowMs)) return hiddenUsagePartner()
  const config = value as Record<string, unknown>
  const startsAt = parseTimestamp(config.startsAt)
  const endsAt = parseTimestamp(config.endsAt)
  if (config.version !== 1 || config.enabled !== true || startsAt === undefined || endsAt === undefined || startsAt >= endsAt) {
    return hiddenUsagePartner()
  }
  if (nowMs < startsAt || nowMs >= endsAt) return hiddenUsagePartner()
  return { show: true, remainingMs: endsAt - nowMs }
}
