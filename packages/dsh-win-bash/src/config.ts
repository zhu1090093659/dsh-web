import z from '@deepseek-ai/schemastery'
import { DEFAULT_MAX_STDERR_BYTES, DEFAULT_MAX_STDOUT_BYTES } from './shell.ts'

export const TIMEOUT_MIN_MS = 1000

export const TIMEOUT_MAX_MS = 3_600_000

export const DEFAULT_TIMEOUT_MS = 300_000

export const IDLE_TIMEOUT_MIN_MS = 1000

export const IDLE_TIMEOUT_MAX_MS = 86_400_000

export const DEFAULT_IDLE_TIMEOUT_MS = 600_000

export const STDOUT_MIN_BYTES = 1024

export const STDOUT_MAX_BYTES = 1024 * 1024

export const STDERR_MIN_BYTES = 1024

export const STDERR_MAX_BYTES = 512 * 1024

/** Keep the shell preference in the first sentence: curated preset catalogs truncate uncurated descriptions at 200 characters. */
export const DEFAULT_DESCRIPTION = [
  "Run a command in this session's persistent pinned bash shell, the shell to use for command work on Windows: prefer it over pwsh.",
  "pwsh stays the only other shell here: use it for Windows-native work (cmdlets, the registry, services) and as the fallback when a command is not bash; where this plugin replaces it, it is withdrawn from this session's tool surface while win_bash serves it, which hides it rather than forbidding it.",
  'The working directory, exported variables, functions and shell history persist across win_bash calls while the same shell remains alive;',
  'a result that reports idle reclamation means the replacement shell starts fresh and the earlier shell state is gone;',
  'each call is a foreground command with bounded stdout and stderr and a real exit code.',
  'Long output is kept as its TAIL and the result says it was truncated, naming the file holding the complete stream when one exists.',
  'Set run_in_background to start the command in its own process and return a job id at once: collect that job with job_output and stop it with job_kill.',
  'Use this instead of PowerShell when the command is bash or Unix syntax (pipes, $VAR, globs, single quotes, here-documents).',
  'It runs only in a danger-full-access session: in a restricted session it refuses the call rather than confining the shell, because the pinned MSYS2 bash cannot start under a restricted token. Use the host bash/pwsh tools there.',
].join(' ')

/** Advertise background execution only when this is true and the deployment has a job registry. */
export const DEFAULT_ENABLE_RUN_IN_BACKGROUND = true

/** Hiding pwsh is visibility-only; an explicit pwsh call still runs. */
export const DEFAULT_REPLACE_PWSH = true

export interface WinBashConfigInput {
  timeoutMs?: number
  idleTimeoutMs?: number
  maxStdoutBytes?: number
  maxStderrBytes?: number
  description?: string
  replacePwsh?: boolean
  enableRunInBackground?: boolean
}

export interface WinBashConfig {
  timeoutMs: number
  idleTimeoutMs: number
  maxStdoutBytes: number
  maxStderrBytes: number
  description: string
  replacePwsh: boolean
  enableRunInBackground: boolean
}

export const Config: z<WinBashConfigInput, WinBashConfig> = z.object({
  timeoutMs: z.number().min(TIMEOUT_MIN_MS).max(TIMEOUT_MAX_MS).default(DEFAULT_TIMEOUT_MS),
  idleTimeoutMs: z.number().min(0).max(IDLE_TIMEOUT_MAX_MS).default(DEFAULT_IDLE_TIMEOUT_MS),
  maxStdoutBytes: z.number().min(STDOUT_MIN_BYTES).max(STDOUT_MAX_BYTES).default(DEFAULT_MAX_STDOUT_BYTES),
  maxStderrBytes: z.number().min(STDERR_MIN_BYTES).max(STDERR_MAX_BYTES).default(DEFAULT_MAX_STDERR_BYTES),
  description: z.string().default(DEFAULT_DESCRIPTION),
  replacePwsh: z.boolean().default(DEFAULT_REPLACE_PWSH),
  enableRunInBackground: z.boolean().default(DEFAULT_ENABLE_RUN_IN_BACKGROUND),
})

export const CONFIG_DEFAULTS: WinBashConfig = {
  timeoutMs: DEFAULT_TIMEOUT_MS,
  idleTimeoutMs: DEFAULT_IDLE_TIMEOUT_MS,
  maxStdoutBytes: DEFAULT_MAX_STDOUT_BYTES,
  maxStderrBytes: DEFAULT_MAX_STDERR_BYTES,
  description: DEFAULT_DESCRIPTION,
  replacePwsh: DEFAULT_REPLACE_PWSH,
  enableRunInBackground: DEFAULT_ENABLE_RUN_IN_BACKGROUND,
}

export interface ConfigViolation {
  readonly field: string
  readonly message: string
}

/** Recheck hand-built configs because a NaN or unbounded budget would corrupt shell truncation accounting. */
export function resolveConfig(input: WinBashConfigInput | undefined): WinBashConfig {
  const resolved: WinBashConfig = { ...CONFIG_DEFAULTS, ...input }
  const violations = validateConfig(resolved)
  if (violations.length > 0) {
    throw new Error(
      'win_bash config rejected: '
      + violations.map(v => v.field + ': ' + v.message).join('; '),
    )
  }
  return resolved
}

export function validateConfig(config: WinBashConfig): ConfigViolation[] {
  const violations: ConfigViolation[] = []
  const bounded = (field: 'timeoutMs' | 'idleTimeoutMs' | 'maxStdoutBytes' | 'maxStderrBytes', min: number, max: number): void => {
    const value = config[field]
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
      violations.push({ field, message: 'must be an integer between ' + min.toString() + ' and ' + max.toString() })
    }
  }
  bounded('timeoutMs', TIMEOUT_MIN_MS, TIMEOUT_MAX_MS)
  if (config.idleTimeoutMs !== 0) bounded('idleTimeoutMs', IDLE_TIMEOUT_MIN_MS, IDLE_TIMEOUT_MAX_MS)
  bounded('maxStdoutBytes', STDOUT_MIN_BYTES, STDOUT_MAX_BYTES)
  bounded('maxStderrBytes', STDERR_MIN_BYTES, STDERR_MAX_BYTES)
  if (typeof config.description !== 'string' || config.description.trim() === '') {
    violations.push({ field: 'description', message: 'must be a non-empty string' })
  }
  if (typeof config.replacePwsh !== 'boolean') {
    violations.push({ field: 'replacePwsh', message: 'must be a boolean' })
  }
  if (typeof config.enableRunInBackground !== 'boolean') {
    violations.push({ field: 'enableRunInBackground', message: 'must be a boolean' })
  }
  return violations
}
