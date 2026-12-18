import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { describe, expect, it } from 'vitest'
import { forAll, type Prng } from '../../../shared/testing/pbt.ts'
import { buildGitHubTools } from '../src/host/tools.ts'
import { createProxyFetch } from '../src/host/proxy.ts'
import { GitHubSyncService } from '../src/host/service.ts'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { FakeBoard } from './support/fake-board.ts'

const PROXY_RESPONSE_LIMIT = 16 * 1024 * 1024

function githubIntegration(owner: string, repository: string, issueNumber: number): Record<string, unknown> {
  return {
    github: {
      provider: 'github',
      owner,
      repository,
      issueNumber,
      issueUrl: `https://github.com/${owner}/${repository}/issues/${String(issueNumber)}`,
      remoteLabels: ['dsh'],
      remoteState: 'open',
    },
  }
}

function findTool(tools: ToolDefinition[], name: string): ToolDefinition {
  const tool = tools.find(candidate => candidate.name === name)
  if (tool === undefined) throw new Error(`tool ${name} is not registered`)
  return tool
}

async function listen(handler: http.RequestListener): Promise<{ url: string; close(): Promise<void> }> {
  const server = http.createServer(handler)
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
  const address = server.address() as AddressInfo
  return {
    url: 'http://127.0.0.1:' + String(address.port),
    async close() {
      server.closeAllConnections()
      await new Promise<void>((resolve) => { server.close(() => { resolve() }) })
    },
  }
}

describe('dsh-task-board-github proxy bound and PR number validation properties', () => {
  it('operator reading a proxied response past 16 MiB gets an explicit limit error', async () => {
    // Given arbitrary response sizes just past the 16 MiB proxy bound
    const sizeArb = {
      generate(rng: Prng) {
        return { extra: rng.int(1, 4096), fill: rng.pick([0x61, 0x62, 0x7a]) }
      },
    }
    const cases: Array<{ extra: number; fill: number }> = []
    const report = forAll(sizeArb, (value) => { cases.push(value) }, { seed: 0x917101, runs: 4, maxShrinks: 1 })
    expect(report.passed).toBe(4)

    // When each oversized body is streamed through the proxy transport
    for (const entry of cases) {
      const total = PROXY_RESPONSE_LIMIT + entry.extra
      const server = await listen((req, res) => {
        req.on('error', () => {})
        res.on('error', () => {})
        res.writeHead(200, { 'content-type': 'application/octet-stream' })
        res.end(Buffer.alloc(total, entry.fill))
      })
      try {
        const outcome = await createProxyFetch(server.url)('http://origin.invalid/blob').then(
          () => 'answered',
          (error: unknown) => error,
        )
        // Then the transport refuses with the explicit byte-limit error
        expect(outcome).toBeInstanceOf(Error)
        expect((outcome as Error).message).toContain(`proxy response exceeded ${String(PROXY_RESPONSE_LIMIT)} byte limit`)
      } finally {
        await server.close()
      }
    }
  })

  it('operator linking a pull request with 0, a negative or a fractional number gets invalid-pr-number', async () => {
    // Given a card linked to a GitHub issue and arbitrary non-positive-integer pull request numbers
    const board = new FakeBoard()
    board.seed({ id: 'task-40', title: 'dsh issue 40', integrations: githubIntegration('deepseek-ai', 'dsh', 40) })
    const service = new GitHubSyncService({ host: faceOf(board), repositories: [] })
    const linkTool = findTool(buildGitHubTools(service), 'task_board_github_link_pr')
    const invalidArb = {
      generate(rng: Prng) {
        const kind = rng.int(0, 3)
        if (kind === 0) return 0
        if (kind === 1) return -rng.int(1, 10_000)
        if (kind === 2) return rng.int(-1000, 1000) + rng.pick([0.1, 0.5, 0.9])
        return rng.pick([-0.1, -0.5, 0.25, 1.25])
      },
    }
    const values: number[] = []
    const report = forAll(invalidArb, (value) => { values.push(value) }, { seed: 0x917102, runs: 150 })
    expect(report.passed).toBe(150)

    // When the model links a pull request with each invalid number
    for (const value of values) {
      const outcome = await linkTool.execute({ taskId: 'task-40', pullRequestNumber: value }, {} as never) as Record<string, unknown>
      // Then the tool refuses the number before touching the provider
      expect(outcome.ok).toBe(false)
      expect(outcome.code).toBe('invalid-pr-number')
      expect(outcome.message).toBe('pullRequestNumber must be a positive integer')
    }
  })
})

function faceOf(board: FakeBoard) {
  let face: import('../src/core/contract.ts').TaskBoardExtensionHost | undefined
  const stub = { id: 'github', apiVersion: 1, start: (host: import('../src/core/contract.ts').TaskBoardExtensionHost) => { face = host } }
  board.admit(stub)
  if (face === undefined) throw new Error('the fake board did not start the provider')
  return face
}
