/**
 * Model-facing prompt text; it is never rendered as user-facing locale copy.
 */
import type { TaskRecord } from '../core/task-record.ts'
import type { SshTarget } from '../core/target.ts'
import type { SshPendingInstruction } from './payload.ts'

export const SSH_TOOL_FAMILY = 'ssh_list, ssh_exec, ssh_upload and ssh_download'

export const SSH_DEGRADED_SUMMARY_MARKER = '[fresh run: this agent cannot resume, so the previous summary was carried in the prompt]'

function proxyPlacement(target: SshTarget): string {
  const workspace = target.workspace
  if (workspace.kind === 'in-place') {
    return `Remote directory: ${workspace.path}`
  }
  const source = workspace.source
  if (source.kind === 'url') {
    const base = source.base === undefined ? '' : ` (base branch ${source.base})`
    return `Repository: ${source.url}${base}. Create a per-run worktree of it on the host before you edit, and leave the result on the host.`
  }
  return `Repository: the workspace repository ${source.workspaceId}. It has to be sent to the host before the run, so ask the user to pin a repository URL instead when one is reachable there.`
}

/**
 * The proxy preamble precedes the card body so the local session knows the work is remote.
 */
export function proxyPreamble(task: TaskRecord, target: SshTarget): string {
  return [
    'Remote execution target (task board SSH provider, proxy mode).',
    `Host alias: ${target.host}`,
    proxyPlacement(target),
    `Run every command and every file operation for this card on that host through the ssh_* tools of the dsh-ssh plugin (${SSH_TOOL_FAMILY}); read the host list with ssh_list before you start if you are unsure of the alias. The paths above exist on the host, not on this machine, so do not do the work locally and do not assume a local path mirrors a remote one.`,
    `Card: ${task.title} (id ${task.id})`,
  ].join('\n')
}

/**
 * Starts read the card prompt, resumed runs read only the instruction, and degraded
 * runs read the previous summary before the instruction.
 */
export function runPrompt(
  task: TaskRecord,
  pending: SshPendingInstruction | undefined,
  previousSummary: string | undefined,
  resumed: boolean,
): string {
  if (pending === undefined) return task.prompt
  const heading = pending.kind === 'rework' ? 'Rework instructions for the previous run of this card.' : 'Follow-up for the previous run of this card.'
  if (resumed) return `${heading}\n\n${pending.text}`
  const previous = previousSummary === undefined || previousSummary === ''
    ? 'The previous run reported no summary.'
    : `The previous run reported:\n${previousSummary}`
  return [
    heading,
    'The agent cannot be resumed in its earlier session, so this is a fresh run that carries what the previous run reported.',
    previous,
    'Instruction:',
    pending.text,
  ].join('\n\n')
}
