import type { TaskRecord } from '../../core/task-record.ts'
import { readTaskGitHubMetadata } from '../../core/types.ts'

export function isGitHubTaskVisible(task: TaskRecord): boolean {
  return readTaskGitHubMetadata(task)?.deactivated !== true
}
