
export const METHOD_HELLO = 'hello'
export const CAP_TRANSPORT_P2P = 'transport.p2p.v1'
export const METHOD_TRANSPORT_ROUTES = 'transport.routes.v1'
export const METHOD_TRANSPORT_BOND = 'transport.bond.v1'
export const CAP_AUTO_DIRECT = 'transport.auto-direct.v1'
export const CAP_DIRECT_QUIC = 'transport.direct-quic.v1'
export const CAP_WEBRTC = 'transport.webrtc.v1'
export const METHOD_TRANSPORT_WEBRTC = 'transport.webrtc.v1'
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
export const METHOD_SESSION_DELETE = 'session.delete'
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
export const METHOD_APPROVAL_LIST = 'approval.list'
export const METHOD_PUSH_PREFS = 'push.prefs'
export const METHOD_HOST_READINESS = 'host.readiness'
export const METHOD_DEVICES_LIST = 'devices.list'
export const METHOD_DEVICES_REVOKE = 'devices.revoke'
export const METHOD_JOBS_OUTPUT = 'jobs.output'
export const METHOD_JOBS_KILL = 'jobs.kill'
export const METHOD_SCHEDULE_DELIVERY_LIMITS = 'schedule.deliveryLimits'
export const METHOD_SCHEDULE_CATALOG = 'schedule.catalog'
export const METHOD_SCHEDULE_CREATE = 'schedule.create'
export const METHOD_SCHEDULE_LIST = 'schedule.list'
export const METHOD_SCHEDULE_VIEW = 'schedule.view'
export const METHOD_SCHEDULE_HISTORY = 'schedule.history'
export const METHOD_SCHEDULE_RUN = 'schedule.run'
export const METHOD_SCHEDULE_DELETE_INACTIVE = 'schedule.deleteInactive'
export const METHOD_SCHEDULE_EDIT = 'schedule.edit'
export const METHOD_SESSION_QUEUE = 'session.queue'
export const METHOD_SESSION_QUEUE_UPDATE = 'session.queue.update'
export const METHOD_SESSION_QUEUE_RESUME = 'session.queue.resume'
export const METHOD_SEARCH_GLOBAL = 'search.global'
export const METHOD_SESSION_FILE_REFERENCES = 'session.fileReferences'
export const METHOD_SESSION_FILE_STAGE = 'session.fileStage'
export const METHOD_FILES_LIST = 'files.list'
export const METHOD_FILES_READ = 'files.read'
export const METHOD_FILES_STAT = 'files.stat'
export const METHOD_FILES_READ_BYTES = 'files.readBytes'
export const METHOD_FILES_WRITE_BYTES = 'files.writeBytes'
export const METHOD_FILES_SEARCH = 'files.search'
export const METHOD_DIAGNOSTICS_LINK = 'diagnostics.link'
export const METHOD_PLUGINS_LIST = 'plugins.list'
export const METHOD_TERMINAL_LIST = 'terminal.list'
export const METHOD_TERMINAL_SHELLS = 'terminal.shells'
export const METHOD_TERMINAL_CREATE = 'terminal.create'
export const METHOD_TERMINAL_ATTACH = 'terminal.attach'
export const METHOD_TERMINAL_INPUT = 'terminal.input'
export const METHOD_TERMINAL_DETACH = 'terminal.detach'
export const METHOD_TERMINAL_CLOSE = 'terminal.close'
export const METHOD_TERMINAL_RENAME = 'terminal.rename'
export const METHOD_TERMINAL_HAND_BACK = 'terminal.handBack'

export const TOPIC_SESSION_DELTA = 'session.delta'
export const TOPIC_APPROVAL_REQUEST = 'approval.request'
export const TOPIC_QUESTION_REQUEST = 'question.request'
export const TOPIC_JOBS_CHANGED = 'jobs.changed'
export const TOPIC_UI_REQUEST = 'ui.request'
export const TOPIC_SCHEDULE_CHANGED = 'schedule.changed'
export const TOPIC_TERMINAL_FRAME = 'terminal.frame'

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
export const CAP_SESSION_DELETE = 'session.delete.v1'

export const CAP_FRAME_DEFLATE = 'frame.deflate.v1'
export const CAP_FRAME_PACKET = 'frame.packet.v1'
export const CAP_RELAY_SCHEDULE = 'relay.schedule.v1'

export const CAP_APPROVALS_QUERY = 'approvals.query.v1'
export const CAP_PUSH_PREFS = 'push.prefs.v1'
export const CAP_PUSH_FCM = 'push.fcm.v1'
export const CAP_HOST_OPS = 'host.ops.v1'
export const CAP_JOBS_OUTPUT = 'jobs.output.v1'
export const CAP_JOBS_KILL = 'jobs.kill.v1'
export const CAP_SCHEDULE = 'schedule.v1'
export const CAP_QUEUE = 'queue.v1'
export const CAP_QUEUE_EDIT = 'queue.edit.v1'
export const CAP_SEARCH = 'search.v1'
export const CAP_SESSION_FILE_REFERENCES = 'session.file-references.v1'
export const CAP_PROMPT_FILE = 'prompt.file.v1'
export const CAP_FILES_READ = 'files.read.v1'
export const CAP_FILES_WRITE = 'files.write.v1'
export const CAP_DIAGNOSTICS = 'diagnostics.v1'
export const CAP_TERMINAL = 'terminal.v1'

export const UNPAIRED_METHODS: ReadonlySet<string> = new Set([
  METHOD_HELLO,
  METHOD_PAIR_BEGIN,
  METHOD_PAIR_FINISH,
])

export const KNOWN_METHODS: ReadonlySet<string> = new Set([
  METHOD_HELLO,
  METHOD_TRANSPORT_ROUTES,
  METHOD_TRANSPORT_BOND,
  METHOD_TRANSPORT_WEBRTC,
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
  METHOD_SESSION_DELETE,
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
  METHOD_APPROVAL_LIST,
  METHOD_PUSH_PREFS,
  METHOD_HOST_READINESS,
  METHOD_DEVICES_LIST,
  METHOD_DEVICES_REVOKE,
  METHOD_JOBS_OUTPUT,
  METHOD_JOBS_KILL,
  METHOD_SCHEDULE_DELIVERY_LIMITS,
  METHOD_SCHEDULE_CATALOG,
  METHOD_SCHEDULE_CREATE,
  METHOD_SCHEDULE_LIST,
  METHOD_SCHEDULE_VIEW,
  METHOD_SCHEDULE_HISTORY,
  METHOD_SCHEDULE_RUN,
  METHOD_SCHEDULE_DELETE_INACTIVE,
  METHOD_SCHEDULE_EDIT,
  METHOD_SESSION_QUEUE,
  METHOD_SESSION_QUEUE_UPDATE,
  METHOD_SESSION_QUEUE_RESUME,
  METHOD_SEARCH_GLOBAL,
  METHOD_SESSION_FILE_REFERENCES,
  METHOD_SESSION_FILE_STAGE,
  METHOD_FILES_LIST,
  METHOD_FILES_READ,
  METHOD_FILES_STAT,
  METHOD_FILES_READ_BYTES,
  METHOD_FILES_WRITE_BYTES,
  METHOD_FILES_SEARCH,
  METHOD_DIAGNOSTICS_LINK,
  METHOD_PLUGINS_LIST,
  METHOD_TERMINAL_LIST,
  METHOD_TERMINAL_SHELLS,
  METHOD_TERMINAL_CREATE,
  METHOD_TERMINAL_ATTACH,
  METHOD_TERMINAL_INPUT,
  METHOD_TERMINAL_DETACH,
  METHOD_TERMINAL_CLOSE,
  METHOD_TERMINAL_RENAME,
  METHOD_TERMINAL_HAND_BACK,
])

// Methods behind a capability gate: clients that never declared the capability get unknown-method and read no host state.
export const METHOD_CAPABILITY: ReadonlyMap<string, string> = new Map([
  [METHOD_TRANSPORT_ROUTES, METHOD_TRANSPORT_ROUTES],
  [METHOD_TRANSPORT_BOND, METHOD_TRANSPORT_BOND],
  [METHOD_TRANSPORT_WEBRTC, CAP_WEBRTC],
  [METHOD_APPROVAL_LIST, CAP_APPROVALS_QUERY],
  [METHOD_PUSH_PREFS, CAP_PUSH_PREFS],
  [METHOD_HOST_READINESS, CAP_HOST_OPS],
  [METHOD_DEVICES_LIST, CAP_HOST_OPS],
  [METHOD_DEVICES_REVOKE, CAP_HOST_OPS],
  [METHOD_JOBS_OUTPUT, CAP_JOBS_OUTPUT],
  [METHOD_JOBS_KILL, CAP_JOBS_KILL],
  [METHOD_SCHEDULE_DELIVERY_LIMITS, CAP_SCHEDULE],
  [METHOD_SCHEDULE_CATALOG, CAP_SCHEDULE],
  [METHOD_SCHEDULE_CREATE, CAP_SCHEDULE],
  [METHOD_SCHEDULE_LIST, CAP_SCHEDULE],
  [METHOD_SCHEDULE_VIEW, CAP_SCHEDULE],
  [METHOD_SCHEDULE_HISTORY, CAP_SCHEDULE],
  [METHOD_SCHEDULE_RUN, CAP_SCHEDULE],
  [METHOD_SCHEDULE_DELETE_INACTIVE, CAP_SCHEDULE],
  [METHOD_SCHEDULE_EDIT, CAP_SCHEDULE],
  [METHOD_SESSION_QUEUE, CAP_QUEUE],
  [METHOD_SESSION_QUEUE_UPDATE, CAP_QUEUE_EDIT],
  [METHOD_SESSION_QUEUE_RESUME, CAP_QUEUE_EDIT],
  [METHOD_SEARCH_GLOBAL, CAP_SEARCH],
  [METHOD_SESSION_FILE_REFERENCES, CAP_SESSION_FILE_REFERENCES],
  [METHOD_SESSION_FILE_STAGE, CAP_PROMPT_FILE],
  [METHOD_FILES_LIST, CAP_FILES_READ],
  [METHOD_FILES_READ, CAP_FILES_READ],
  [METHOD_FILES_STAT, CAP_FILES_READ],
  [METHOD_FILES_READ_BYTES, CAP_FILES_READ],
  [METHOD_FILES_WRITE_BYTES, CAP_FILES_WRITE],
  [METHOD_FILES_SEARCH, CAP_FILES_READ],
  [METHOD_SESSION_DELETE, CAP_SESSION_DELETE],
  [METHOD_DIAGNOSTICS_LINK, CAP_DIAGNOSTICS],
  [METHOD_PLUGINS_LIST, CAP_DIAGNOSTICS],
  [METHOD_TERMINAL_LIST, CAP_TERMINAL],
  [METHOD_TERMINAL_SHELLS, CAP_TERMINAL],
  [METHOD_TERMINAL_CREATE, CAP_TERMINAL],
  [METHOD_TERMINAL_ATTACH, CAP_TERMINAL],
  [METHOD_TERMINAL_INPUT, CAP_TERMINAL],
  [METHOD_TERMINAL_DETACH, CAP_TERMINAL],
  [METHOD_TERMINAL_CLOSE, CAP_TERMINAL],
  [METHOD_TERMINAL_RENAME, CAP_TERMINAL],
  [METHOD_TERMINAL_HAND_BACK, CAP_TERMINAL],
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
export const CODE_APPROVAL_LIST_UNAVAILABLE = 'approval-list-unavailable'
export const CODE_HOST_OPS_UNAVAILABLE = 'host-ops-unavailable'
export const CODE_SCHEDULE_UNAVAILABLE = 'schedule-unavailable'
export const CODE_QUEUE_UNAVAILABLE = 'queue-unavailable'
export const CODE_SEARCH_UNAVAILABLE = 'search-unavailable'
export const CODE_FILE_REFERENCES_UNAVAILABLE = 'file-references-unavailable'
export const CODE_FILE_STAGE_UNAVAILABLE = 'file-stage-unavailable'
export const CODE_FILES_UNAVAILABLE = 'files-unavailable'
export const CODE_SESSION_DELETE_UNAVAILABLE = 'session-delete-unavailable'
export const CODE_PLUGINS_UNAVAILABLE = 'plugins-unavailable'

export const PROTO = 1
export const MINOR = 24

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
  CAP_SESSION_DELETE,
  CAP_SQUADS,
  CAP_PUSH,
  CAP_USAGE,
  CAP_USAGE_STATS,
  CAP_UI,
  CAP_UI_LIST,
  CAP_SESSION_ATTACHMENT_PATH,
  CAP_APPROVALS_QUERY,
  CAP_PUSH_PREFS,
  CAP_PUSH_FCM,
  CAP_HOST_OPS,
  CAP_JOBS_OUTPUT,
  CAP_JOBS_KILL,
  CAP_SCHEDULE,
  CAP_QUEUE,
  CAP_QUEUE_EDIT,
  CAP_SEARCH,
  CAP_SESSION_FILE_REFERENCES,
  CAP_PROMPT_FILE,
  CAP_FILES_READ,
  CAP_FILES_WRITE,
  CAP_DIAGNOSTICS,
  CAP_TERMINAL,
]
export const SERVER_ID = 'dsh-remote-bridge'

export const WS_PATH = '/ios/v1'
export const PAIR_TOKEN_PATH = '/remote-bridge/pair/token'
