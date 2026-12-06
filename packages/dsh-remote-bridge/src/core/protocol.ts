
export const METHOD_HELLO = 'hello'
export const METHOD_SESSION_LIST = 'session.list'
export const METHOD_SESSION_TITLES = 'session.titles'
export const METHOD_SESSION_SNAPSHOT = 'session.snapshot'
export const METHOD_SESSION_HISTORY = 'session.history'
export const METHOD_SESSION_HISTORY_DEEP = 'session.history.deep'
export const METHOD_SESSION_PROMPT = 'session.prompt'
export const METHOD_SESSION_INTERRUPT = 'session.interrupt'
export const METHOD_SESSION_ATTACHMENT = 'session.attachment'
export const METHOD_SESSION_ATTACHMENT_PATH = 'session.attachment.path'
export const METHOD_SESSION_PERMISSIONS = 'session.permissions'
export const METHOD_SESSION_SET_PERMISSION = 'session.setPermission'
export const METHOD_SESSION_MODELS = 'session.models'
export const METHOD_SESSION_SET_MODEL = 'session.setModel'
export const METHOD_SESSION_SET_EFFORT = 'session.setEffort'
export const METHOD_SESSION_CREATE = 'session.create'
export const METHOD_SESSION_FORK = 'session.fork'
export const METHOD_SESSION_COMMANDS = 'session.commands'
export const METHOD_SESSION_COMMAND = 'session.command'
export const METHOD_SESSION_RENAME = 'session.rename'
export const METHOD_SESSION_PIN = 'session.pin'
export const METHOD_SESSION_UNPIN = 'session.unpin'
export const METHOD_SESSION_ARCHIVE = 'session.archive'
export const METHOD_SESSION_UNARCHIVE = 'session.unarchive'
export const METHOD_WORKSPACE_LIST = 'workspace.list'
export const METHOD_PRESETS_LIST = 'presets.list'
export const METHOD_PAIR_BEGIN = 'pair.begin'
export const METHOD_PAIR_FINISH = 'pair.finish'
export const METHOD_APPROVAL_RESOLVE = 'approval.resolve'
export const METHOD_QUESTION_ANSWER = 'question.answer'
export const METHOD_QUESTION_LIST = 'question.list'
export const METHOD_JOBS_LIST = 'jobs.list'
export const METHOD_SQUADS_STATE = 'squads.state'
export const METHOD_SQUADS_LIST = 'squads.list'
export const METHOD_SQUADS_RUNS = 'squads.runs'
export const METHOD_SQUADS_RUN_MEMBER = 'squads.runMember'
export const METHOD_SQUADS_RUN_SQUAD = 'squads.runSquad'
export const METHOD_PUSH_REGISTER = 'push.register'
export const METHOD_USAGE_SESSION = 'usage.session'
export const METHOD_USAGE_BALANCE = 'usage.balance'
export const METHOD_USAGE_STATS = 'usage.stats'
export const METHOD_UI_EVENT = 'ui.event'
export const METHOD_UI_LIST = 'ui.list'
export const METHOD_RELAY_GRANT = 'relay.grant'

export const TOPIC_SESSION_DELTA = 'session.delta'
export const TOPIC_APPROVAL_REQUEST = 'approval.request'
export const TOPIC_QUESTION_REQUEST = 'question.request'
export const TOPIC_JOBS_CHANGED = 'jobs.changed'
export const TOPIC_UI_REQUEST = 'ui.request'

export const CAP_SESSION_SNAPSHOT_TRIM = 'session.snapshot.trim.v1'

export const CAP_SESSION_SNAPSHOT_PAGE = 'session.snapshot.page.v1'

export const CAP_SESSION_SNAPSHOT_SINCE = 'session.snapshot.since.v1'

export const CAP_QUESTIONS = 'questions.v1'

export const CAP_QUESTION_LIST = 'questions.list.v1'

export const CAP_APPROVALS = 'approvals.v1'

export const CAP_SUBAGENT_THREAD = 'subagent.thread.v1'

export const CAP_JOBS = 'jobs.v1'

export const CAP_AGENTS = 'agents.v1'

export const CAP_SQUADS = 'squads.v1'

export const CAP_PUSH = 'push.v1'

export const CAP_USAGE = 'usage.v1'

export const CAP_USAGE_STATS = 'usage.stats.v1'

export const CAP_UI = 'ui.v1'

export const CAP_UI_LIST = 'ui.list.v1'
export const CAP_SESSION_ATTACHMENT_PATH = 'session.attachment.path.v1'

export const CAP_RELAY_TIER = 'relay.tier.v1'

export const CAP_DELTA = 'delta.v1'

export const CAP_ROSTER_OMITS_ARCHIVED = 'session.list.omit-archived.v1'

export const CAP_ROSTER_COMPACT = 'session.list.compact.v1'

export const CAP_SESSION_DEEP_HISTORY = 'session.deep-history.v1'

export const CAP_SESSION_FORK = 'session.fork.v1'

export const CAP_COMMANDS = 'commands.v1'

export const CAP_WORKSPACE = 'workspace.v1'

export const CAP_SESSION_ADMIN = 'session.admin.v1'

export const CAP_FRAME_DEFLATE = 'frame.deflate.v1'

export const UNPAIRED_METHODS: ReadonlySet<string> = new Set([
  METHOD_HELLO,
  METHOD_PAIR_BEGIN,
  METHOD_PAIR_FINISH,
])

export const KNOWN_METHODS: ReadonlySet<string> = new Set([
  METHOD_HELLO,
  METHOD_SESSION_LIST,
  METHOD_SESSION_TITLES,
  METHOD_SESSION_SNAPSHOT,
  METHOD_SESSION_HISTORY,
  METHOD_SESSION_HISTORY_DEEP,
  METHOD_SESSION_PROMPT,
  METHOD_SESSION_INTERRUPT,
  METHOD_SESSION_ATTACHMENT,
  METHOD_SESSION_ATTACHMENT_PATH,
  METHOD_SESSION_PERMISSIONS,
  METHOD_SESSION_SET_PERMISSION,
  METHOD_SESSION_MODELS,
  METHOD_SESSION_SET_MODEL,
  METHOD_SESSION_SET_EFFORT,
  METHOD_PAIR_BEGIN,
  METHOD_PAIR_FINISH,
  METHOD_APPROVAL_RESOLVE,
  METHOD_QUESTION_ANSWER,
  METHOD_QUESTION_LIST,
  METHOD_JOBS_LIST,
  METHOD_PRESETS_LIST,
  METHOD_SESSION_CREATE,
  METHOD_SESSION_FORK,
  METHOD_SESSION_COMMANDS,
  METHOD_SESSION_COMMAND,
  METHOD_SESSION_RENAME,
  METHOD_SESSION_PIN,
  METHOD_SESSION_UNPIN,
  METHOD_SESSION_ARCHIVE,
  METHOD_SESSION_UNARCHIVE,
  METHOD_WORKSPACE_LIST,
  METHOD_SQUADS_STATE,
  METHOD_SQUADS_LIST,
  METHOD_SQUADS_RUNS,
  METHOD_SQUADS_RUN_MEMBER,
  METHOD_SQUADS_RUN_SQUAD,
  METHOD_PUSH_REGISTER,
  METHOD_USAGE_SESSION,
  METHOD_USAGE_BALANCE,
  METHOD_USAGE_STATS,
  METHOD_UI_EVENT,
  METHOD_UI_LIST,
  METHOD_RELAY_GRANT,
])

export const CODE_UNPAIRED = 'unpaired'
export const CODE_UNKNOWN_METHOD = 'unknown-method'
export const CODE_INVALID_ARGS = 'invalid-args'
export const CODE_UNKNOWN_SESSION = 'unknown-session'
export const CODE_PROTO_UNSUPPORTED = 'proto-unsupported'
export const CODE_TOKEN_INVALID = 'token-invalid'
export const CODE_NONCE_INVALID = 'nonce-invalid'
export const CODE_SIGNATURE_INVALID = 'signature-invalid'
export const CODE_APPROVAL_UNKNOWN = 'approval-unknown'
export const CODE_QUESTION_UNKNOWN = 'question-unknown'
export const CODE_QUESTION_LIST_UNAVAILABLE = 'question-list-unavailable'
export const CODE_UI_UNKNOWN = 'ui-unknown'
export const CODE_UI_SETTLED = 'ui-settled'
export const CODE_UI_LIST_UNAVAILABLE = 'ui-list-unavailable'
export const CODE_SESSION_NOT_FOLLOWABLE = 'session-not-followable'
export const CODE_PATH_NOT_IN_SESSION = 'path-not-in-session'
export const CODE_ATTACHMENT_NOT_FOUND = 'not-found'
export const CODE_NOT_AN_IMAGE = 'not-an-image'
export const CODE_SNAPSHOT_UNAVAILABLE = 'snapshot-unavailable'
export const CODE_JOBS_UNAVAILABLE = 'jobs-unavailable'
export const CODE_COMMANDS_UNAVAILABLE = 'commands-unavailable'
export const CODE_SQUADS_UNAVAILABLE = 'squads-unavailable'
export const CODE_SQUADS_RUN_UNAVAILABLE = 'squads-run-unavailable'
export const CODE_SNAPSHOT_TOO_LARGE = 'snapshot-too-large'
export const CODE_INTERNAL = 'internal'

export const PROTO = 1
export const MINOR = 22

// Keep built-in capabilities first, append extension capabilities at hello time, and never bump the protocol minor for extension names. Declaration-only capabilities stay out because they add no handshake surface.
export const SERVED_CAPABILITIES: readonly string[] = [
  CAP_SESSION_SNAPSHOT_TRIM,
  CAP_SESSION_SNAPSHOT_PAGE,
  CAP_QUESTIONS,
  CAP_QUESTION_LIST,
  CAP_SUBAGENT_THREAD,
  CAP_JOBS,
  CAP_AGENTS,
  CAP_DELTA,
  CAP_ROSTER_OMITS_ARCHIVED,
  CAP_SESSION_DEEP_HISTORY,
  CAP_FRAME_DEFLATE,
  CAP_ROSTER_COMPACT,
  CAP_SESSION_SNAPSHOT_SINCE,
  CAP_SESSION_FORK,
  CAP_COMMANDS,
  CAP_WORKSPACE,
  CAP_SESSION_ADMIN,
  CAP_SQUADS,
  CAP_PUSH,
  CAP_USAGE,
  CAP_USAGE_STATS,
  CAP_UI,
  CAP_UI_LIST,
  CAP_SESSION_ATTACHMENT_PATH,
]
export const SERVER_ID = 'dsh-remote-bridge'

export const WS_PATH = '/ios/v1'
export const PAIR_TOKEN_PATH = '/remote-bridge/pair/token'
