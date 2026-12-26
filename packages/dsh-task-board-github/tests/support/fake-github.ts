import type { GitHubCheckRunPayload, GitHubIssuePayload, GitHubPullRequestPayload } from '../../src/core/types.ts'

export function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } })
}

export function nameOf(labels: GitHubIssuePayload['labels']): string[] {
  return labels.map(label => (typeof label === 'string' ? label : label.name))
}

export function issueFixture(number: number, labels: string[], body = '', assignees: string[] = []): GitHubIssuePayload {
  return {
    number,
    title: `Issue ${String(number)}`,
    body,
    state: 'open',
    html_url: `https://github.com/deepseek-ai/dsh/issues/${String(number)}`,
    labels,
    assignees: assignees.map(login => ({ login })),
    updated_at: '2026-09-02T10:00:00Z',
  }
}

export class FakeGitHubBackend {
  issues: GitHubIssuePayload[] = []
  pulls: GitHubPullRequestPayload[] = []
  branches: string[] = []
  login = 'tester'
  networkFailure = false
  requests = 0
  userReads = 0
  comments: Array<{ issueNumber: number, body: string }> = []
  checkRuns: Record<string, GitHubCheckRunPayload[]> = {}
  commitStatuses: Record<string, { state: string, total_count?: number }> = {}

  fetch: typeof fetch = async (input, init) => {
    this.requests += 1
    if (this.networkFailure) throw new Error('Network error: ETIMEDOUT')
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url)
    const method = init?.method ?? 'GET'
    const pathname = url.pathname

    if (pathname === '/user' && method === 'GET') {
      this.userReads += 1
      return json({ login: this.login })
    }
    if (pathname.includes('/issues') && method === 'GET' && !pathname.match(/\/issues\/\d+$/)) {
      return json(this.issues)
    }
    const issueMatch = pathname.match(/\/issues\/(\d+)$/)
    if (issueMatch && method === 'GET') {
      const found = this.issues.find(candidate => candidate.number === Number(issueMatch[1]))
      return found === undefined ? new Response('Not found', { status: 404 }) : json(found)
    }
    if (issueMatch && method === 'PATCH') {
      const found = this.issues.find(candidate => candidate.number === Number(issueMatch[1]))
      if (found === undefined) return new Response('Not found', { status: 404 })
      const body = JSON.parse(String(init?.body)) as { state?: 'open' | 'closed' }
      if (body.state !== undefined) found.state = body.state
      return json(found)
    }
    const labelsMatch = pathname.match(/\/issues\/(\d+)\/labels$/)
    if (labelsMatch && method === 'POST') {
      const found = this.issues.find(candidate => candidate.number === Number(labelsMatch[1]))
      if (found === undefined) return new Response('Not found', { status: 404 })
      const body = JSON.parse(String(init?.body)) as { labels: string[] }
      const existing = nameOf(found.labels)
      for (const label of body.labels) if (!existing.includes(label)) existing.push(label)
      found.labels = existing
      return json(existing)
    }
    const delLabelMatch = pathname.match(/\/issues\/(\d+)\/labels\/(.+)$/)
    if (delLabelMatch && method === 'DELETE') {
      const found = this.issues.find(candidate => candidate.number === Number(delLabelMatch[1]))
      if (found !== undefined) {
        const target = decodeURIComponent(delLabelMatch[2]!)
        found.labels = nameOf(found.labels).filter(label => label !== target)
      }
      return new Response(null, { status: 204 })
    }
    const branchMatch = pathname.match(/\/branches\/(.+)$/)
    if (branchMatch && method === 'GET') {
      const branchName = decodeURIComponent(branchMatch[1]!)
      return this.branches.includes(branchName)
        ? json({ name: branchName, commit: { sha: 'abc1234' } })
        : new Response('Branch not found', { status: 404 })
    }
    const commentMatch = pathname.match(/\/issues\/(\d+)\/comments$/)
    if (commentMatch && method === 'POST') {
      const body = JSON.parse(String(init?.body)) as { body: string }
      this.comments.push({ issueNumber: Number(commentMatch[1]), body: body.body })
      return json({ id: this.comments.length, html_url: `https://github.com/deepseek-ai/dsh/issues/${String(commentMatch[1])}#issuecomment-${String(this.comments.length)}`, body: body.body }, 201)
    }
    if (pathname.includes('/pulls') && method === 'POST') {
      const body = JSON.parse(String(init?.body)) as { draft?: boolean, head: string, base: string }
      const number = this.pulls.length + 1
      const pull: GitHubPullRequestPayload = {
        number,
        html_url: `https://github.com/deepseek-ai/dsh/pull/${String(number)}`,
        state: 'open',
        draft: body.draft ?? false,
        head: { ref: body.head },
        base: { ref: body.base },
      }
      this.pulls.push(pull)
      return json(pull, 201)
    }
    const pullMatch = pathname.match(/\/pulls\/(\d+)$/)
    if (pullMatch && method === 'GET') {
      const found = this.pulls.find(candidate => candidate.number === Number(pullMatch[1]))
      return found === undefined ? new Response('Not found', { status: 404 }) : json(found)
    }
    const checkRunsMatch = pathname.match(/\/commits\/([^/]+)\/check-runs$/)
    if (checkRunsMatch && method === 'GET') {
      const ref = decodeURIComponent(checkRunsMatch[1]!)
      const runs = this.checkRuns[ref] ?? []
      return json({ total_count: runs.length, check_runs: runs })
    }
    const statusMatch = pathname.match(/\/commits\/([^/]+)\/status$/)
    if (statusMatch && method === 'GET') {
      const ref = decodeURIComponent(statusMatch[1]!)
      const status = this.commitStatuses[ref] ?? { state: 'pending', total_count: 0 }
      return json({ ...status, statuses: [] })
    }
    return new Response('Unhandled endpoint', { status: 500 })
  }

  labelsOf(issueNumber: number): string[] {
    return nameOf(this.issues.find(candidate => candidate.number === issueNumber)?.labels ?? [])
  }

  stateOf(issueNumber: number): string {
    return this.issues.find(candidate => candidate.number === issueNumber)?.state ?? 'unknown'
  }
}
