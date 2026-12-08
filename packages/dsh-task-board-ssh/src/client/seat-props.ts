/**
 * The board owns these seat prop shapes; this package restates them beside the
 * consumers because it cannot import board values.
 */
import type { TaskBoardExtensionDispatch, TaskBoardExtensionPayload } from '../core/contract.ts'
import type { TaskRecord } from '../core/task-record.ts'

export interface SshDetailSectionProps {
  task: TaskRecord
  /**
   * The board's same-origin action channel is the section's only outbound path.
   */
  dispatch: TaskBoardExtensionDispatch
}

export interface SshSettingsSectionProps {
  dispatch: TaskBoardExtensionDispatch
}

export interface SshCardDecorationProps {
  task: TaskRecord
}

export interface SshComposeDraftOptions {
  summary?: string
  /**
   * A non-empty blocker prevents dialog submission and local execution.
   */
  error?: string
}

export interface SshComposeSectionProps {
  /**
   * The latest contribution wins; undefined leaves the new card untargeted for its
   * detail seat to configure later.
   */
  contribute(extensionId: string, payload: TaskBoardExtensionPayload | undefined, options?: SshComposeDraftOptions): void
  initialIntegrations?: Readonly<Record<string, unknown>>
  submitAttempt?: number
}
