/** Keep GitHub metadata opaque to the board; only the group id and label cross the contract. */
import type { TaskBoardSourceGroup } from '../../core/contract.ts'
import type { TaskRecord } from '../../core/task-record.ts'
import { readTaskGitHubMetadata } from '../../core/types.ts'

export function gitHubSourceGroup(task: TaskRecord): TaskBoardSourceGroup | undefined {
  const metadata = readTaskGitHubMetadata(task)
  if (metadata === undefined) return undefined
  const owner = metadata.owner.trim()
  const repository = metadata.repository.trim()
  if (owner === '' || repository === '') return undefined
  return {
    id: `github:${owner.toLowerCase()}/${repository.toLowerCase()}`,
    label: `${owner}/${repository}`,
  }
}
