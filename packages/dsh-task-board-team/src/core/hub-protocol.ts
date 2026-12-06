/** Wire vocabulary for team-hub protocol v1; the hub owns collaboration state and this Host owns execution. */

export const HUB_PROTOCOL_VERSION = '1.0.0'

export const HUB_PROTOCOL_HEADER = 'X-Team-Hub-Protocol-Version'

export const HUB_API_PREFIX = '/api/v1'

export const HEARTBEAT_INTERVAL_MS = 15_000

export const LEASE_DURATION_MS = 60_000

export const LEASE_RENEW_INTERVAL_MS = 20_000

export const QUESTION_TTL_MS = 86_400_000

export const EXECUTION_SUMMARY_LIMIT = 4_000

export const COMMENT_LIMIT_BYTES = 32_768

export const SWEEP_INTERVAL_MS = 5_000

export const RECONNECT_BASE_MS = 1_000

export const RECONNECT_MAX_MS = 30_000

export const HOST_CLIENT_VERSION = '0.4.12'

export type HubIssueStatus =
  | 'todo'
  | 'assigned'
  | 'waiting_host'
  | 'running'
  | 'in_review'
  | 'done'
  | 'canceled'
  | 'failed'

/** Registration requires a non-empty preset_id; members without one are omitted. */
export interface HubAgentDefinition {
  name: string
  preset_id: string
  model?: string
  reasoning_effort?: string
}

export interface HubAgentRecord {
  id: string
  name: string
}

export interface HubIssue {
  id: string
  issue_number: number
  title: string
  description: string
  status: HubIssueStatus
  assignee_type?: 'member' | 'agent'
  assignee_member_id?: string
  assignee_agent_id?: string
  reviewer_member_id?: string
  executing_host_id?: string
  lease_expires_at?: number
  execution_attempt_id?: string | null
  execution_summary?: string
  /** Non-empty instructions mean the next claim must rework the existing mirror card. */
  rework_instructions?: string | null
  failure_error?: string | null
  updated_at?: number
}

export interface HubClaim {
  lease_token: string
  lease_expires_at: number
  execution_attempt_id: string
}

export interface HubQuestionOption {
  label: string
  description?: string
}

/** options_json and answer_json are D1 storage forms; wire values are already parsed. */
export interface HubQuestion {
  id: string
  issue_id: string
  text: string
  options: readonly HubQuestionOption[] | null
  multi_select: boolean
  status: 'pending' | 'answered' | 'dismissed' | 'expired'
  answer: HubQuestionAnswer | null
  answered_at: number | null
}

export interface HubComment {
  id: string
  issue_id: string
  author_type: 'human' | 'agent'
  author_member_id?: string
  author_agent_id?: string
  content: string
  created_at: number
}

/** payload_json is a D1 storage form; wire payloads are objects. */
export interface HubActivity {
  id: string
  issue_id: string
  actor_type: 'member' | 'agent' | 'host' | 'system'
  actor_id: string | null
  activity_type: string
  payload: Record<string, unknown>
  created_at: number
}

export interface HubQuestionAnswer {
  selected: readonly string[]
  custom?: string
}

export type HubClientFrame =
  | { t: 'ping'; ts: number }
  | { t: 'resume'; since_seq: number }

export type HubServerFrame =
  | { t: 'pong'; ts: number }
  | { t: 'event'; seq: number; event: string; payload: Record<string, unknown>; ts: number }
  | { t: 'resync_required'; reason: string; latest_seq: number }

/** Ignore frames whose shape this protocol revision does not recognize. */
export function readServerFrame(raw: unknown): HubServerFrame | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined
  const frame = raw as Record<string, unknown>
  switch (frame.t) {
    case 'pong':
      return { t: 'pong', ts: typeof frame.ts === 'number' ? frame.ts : 0 }
    case 'event': {
      if (typeof frame.seq !== 'number' || typeof frame.event !== 'string') return undefined
      const payload = typeof frame.payload === 'object' && frame.payload !== null
        ? frame.payload as Record<string, unknown>
        : {}
      return { t: 'event', seq: frame.seq, event: frame.event, payload, ts: typeof frame.ts === 'number' ? frame.ts : 0 }
    }
    case 'resync_required':
      return {
        t: 'resync_required',
        reason: typeof frame.reason === 'string' ? frame.reason : '',
        latest_seq: typeof frame.latest_seq === 'number' ? frame.latest_seq : 0,
      }
    default:
      return undefined
  }
}