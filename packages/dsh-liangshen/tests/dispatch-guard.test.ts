import { describe, expect, it } from 'vitest'

import {
  DEFAULT_COORDINATOR_TOOLS,
  DEFAULT_PLAN_READONLY_TOOLS,
  DEFAULT_SHELL_TOOLS,
  apply,
  dispatchDenialReason,
  hasRunningChildSubagent,
  inject,
  installDispatchGuard,
  isDelegatedCaller,
  isPureSleepCommand,
  name,
  planModeEffectiveActive,
} from '../presets/liangshen/dispatch-guard.mjs'

const DELEGATED_ASK = 'DELEGATED_CALLER: "ask_user_question" is a dispatch-level tool and a delegated subagent must not call it directly. '
  + 'Report back to the dispatcher instead: include status: "hand_back" or status: "blocked" '
  + 'and the unresolved question or decision in your report, and let the dispatcher act on it.'

const ACTIVE_CHILD_SLEEP = 'ACTIVE_CHILD_SLEEP_FORBIDDEN: a child subagent is still running, so sleeping to wait for it is not allowed. '
  + 'End your turn now and let the built-in subagent completion notification wake you.'

function delegatedAgent(id = 'child-1', sessionId = 's-child-1') {
  return { id, session: { header: { id: sessionId, origin: 'subagent' } } }
}

function rootAgent(id = 'root-1', sessionId = 's-root-1') {
  return { id, session: { header: { id: sessionId, origin: 'user' } } }
}

function hostWith(services: Record<string, unknown>) {
  return { get: (serviceName: string) => services[serviceName] }
}

function shellArgs(command: string, background = false) {
  return background ? { command, run_in_background: true } : { command }
}

function planModeService(state: Record<string, unknown>) {
  return { get: () => state }
}

function planCtx(state: Record<string, unknown> | undefined, extra: Record<string, unknown> = {}) {
  return {
    get: (serviceName: string) => serviceName === 'planMode'
      ? (state === undefined ? undefined : planModeService(state))
      : extra[serviceName],
  }
}

describe('liangshen-dispatch-guard', () => {
  it('operator sees the row register under its loader name and declare only the registry', () => {
    // Given the preset row, When the plugin loads, Then it carries the name the
    // Given the preset row, When the plugin loads, Then it carries the name the
    // Given the preset row, When the plugin loads, Then it carries the name the
    expect(name).toBe('liangshen-dispatch-guard')
    expect(inject).toEqual(['tools'])
    expect(DEFAULT_COORDINATOR_TOOLS).toEqual([
      'ask_user_question',
      'enter_plan_mode',
      'leave_plan_mode',
      'exit_plan_mode',
      'create_goal',
      'update_goal',
      'present',
    ])
    expect(DEFAULT_SHELL_TOOLS).toEqual(['bash', 'pwsh', 'win_bash'])
    expect(Object.isFrozen(DEFAULT_COORDINATOR_TOOLS)).toBe(true)
    expect(Object.isFrozen(DEFAULT_SHELL_TOOLS)).toBe(true)
  })

  it('operator judges a caller delegated from its durable lineage alone', () => {
    // Given a caller whose session header records the delegation, When the
    // Given a caller whose session header records the delegation, When the
    // identity is judged, Then no service has to answer at all.
    expect(isDelegatedCaller(delegatedAgent(), undefined)).toBe(true)
    expect(isDelegatedCaller(delegatedAgent(), hostWith({}))).toBe(true)
    const child = delegatedAgent()
    const agents = { get: () => child, roots: () => [child] }
    expect(isDelegatedCaller(child, hostWith({ agents }))).toBe(true)
  })

  it('operator judges a caller delegated from the live root set when it has no lineage', () => {
    // Given a root-looking session that is absent from the live root set, When
    // Given a root-looking session that is absent from the live root set, When
    // the identity is judged, Then the host's own liveness check settles it.
    const child = rootAgent()
    const parents = [rootAgent('root-9', 's-root-9')]
    const agents = { get: (id: string) => (id === child.id ? child : undefined), roots: () => parents }
    expect(isDelegatedCaller(child, hostWith({ agents }))).toBe(true)
    const root = parents[0]
    const rooted = { get: (id: string) => (id === root.id ? root : undefined), roots: () => parents }
    expect(isDelegatedCaller(root, hostWith({ agents: rooted }))).toBe(false)
    const rc2Agents = { get: (id: string) => (id === child.id ? child : id === root.id ? root : undefined) }
    const rc2Subagents = { rootOf: (candidate: unknown) => (candidate === child ? root : candidate) }
    expect(isDelegatedCaller(child, hostWith({ agents: rc2Agents, subagents: rc2Subagents }))).toBe(true)
    expect(isDelegatedCaller(root, hostWith({ agents: rc2Agents, subagents: rc2Subagents }))).toBe(false)
  })

  it('operator does not judge a stale caller a child', () => {
    // Given an agent object that the registry no longer holds under that id,
    // When the identity is judged, Then nothing is decided: a replaced caller is
    // When the identity is judged, Then nothing is decided: a replaced caller is
    const stale = rootAgent()
    const replacement = rootAgent()
    const agents = { get: () => replacement, roots: () => [replacement] }
    expect(isDelegatedCaller(stale, hostWith({ agents }))).toBe(false)
  })

  it('operator gets a false answer from every unreadable identity fact', () => {
    // Given a host that cannot answer, When the identity is judged, Then the
    // Given a host that cannot answer, When the identity is judged, Then the
    // Given a host that cannot answer, When the identity is judged, Then the
    expect(isDelegatedCaller(rootAgent(), undefined)).toBe(false)
    expect(isDelegatedCaller(rootAgent(), {})).toBe(false)
    expect(isDelegatedCaller(rootAgent(), hostWith({}))).toBe(false)
    expect(isDelegatedCaller(rootAgent(), hostWith({ agents: { get: () => undefined } }))).toBe(false)
    expect(isDelegatedCaller(rootAgent(), hostWith({ agents: { roots: () => { throw new Error('x') } } }))).toBe(false)
    expect(isDelegatedCaller(rootAgent(), {
      get: () => { throw new Error('cannot get property "agents" without inject') },
    })).toBe(false)
    expect(isDelegatedCaller(undefined, undefined)).toBe(false)
  })

  it('operator recognises every shipped wait form as a pure sleep', () => {
    // Given statements that only wait, When each is classified, Then all of them
    // Given statements that only wait, When each is classified, Then all of them
    // Given statements that only wait, When each is classified, Then all of them
    for (const command of [
      'sleep 5',
      'sleep 1s',
      'SLEEP 2',
      'Start-Sleep -Seconds 2',
      'Start-Sleep -Milliseconds 500',
      'Start-Sleep 3',
      'timeout /t 10 /nobreak',
      'timeout 10',
      'timeout.exe /t 5',
      'ping -n 4 127.0.0.1',
      'ping -n 10 localhost',
      'sleep 1; sleep 2',
      'sleep 1 && ping -n 2 127.0.0.1',
      'sleep 2\necho waiting',
      '# wait for the child\nsleep 3',
      ': ; sleep 1',
    ]) {
      expect(isPureSleepCommand(command), command).toBe(true)
    }
  })

  it('operator lets every command that does real work through', () => {
    // Given a command with one statement that works, When it is classified, Then
    // Given a command with one statement that works, When it is classified, Then
    // Given a command with one statement that works, When it is classified, Then
    for (const command of [
      'sleep 1 && npm test',
      'timeout 10 && pnpm build',
      'git status',
      'echo hi',
      '# comment',
      'sleep 1 | cat',
      '',
      '   ',
    ]) {
      expect(isPureSleepCommand(command), command).toBe(false)
    }
    expect(isPureSleepCommand(undefined)).toBe(false)
    expect(isPureSleepCommand(12)).toBe(false)
  })

  it('operator detects a running child through the subagents listing', () => {
    // Given a subagents service that answers for the caller, When the listing
    // Given a subagents service that answers for the caller, When the listing
    // carries a running child, Then the caller is reported as still busy.
    const child = rootAgent()
    const byScope = { list: (agent: unknown, scope?: string) => (scope === 'children' ? [{ id: 'c', status: 'running' }] : []) }
    expect(hasRunningChildSubagent(child, hostWith({ subagents: byScope }))).toBe(true)
    const byAgent = { list: (_agent: unknown) => [{ id: 'c', status: 'inactive' }] }
    expect(hasRunningChildSubagent(child, hostWith({ subagents: byAgent }))).toBe(false)
    const running = { list: () => [{ id: 'c', status: 'running' }] }
    expect(hasRunningChildSubagent(child, hostWith({ subagents: running }))).toBe(true)
    const wrapped = { list: () => ({ children: [{ id: 'c', status: 'running' }] }) }
    expect(hasRunningChildSubagent(child, hostWith({ subagents: wrapped }))).toBe(true)
    const entries = { list: () => ({ entries: [{ id: 'c', status: 'running' }] }) }
    expect(hasRunningChildSubagent(child, hostWith({ subagents: entries }))).toBe(true)
  })

  it('operator detects a running child through the agents listing parent link', () => {
    // Given a live agent table, When one running entry names the caller as its
    // Given a live agent table, When one running entry names the caller as its
    // parent, Then the caller is still busy. Both the agent id and the session
    const child = rootAgent('root-1', 's-root-1')
    const byAgentId = { list: () => [{ id: 'c', status: 'running', parent: 'root-1' }] }
    expect(hasRunningChildSubagent(child, hostWith({ agents: byAgentId }))).toBe(true)
    const bySessionId = { list: () => [{ id: 'c', status: 'running', parent: 's-root-1' }] }
    expect(hasRunningChildSubagent(child, hostWith({ agents: bySessionId }))).toBe(true)
    const foreign = { list: () => [{ id: 'c', status: 'running', parent: 'root-9' }] }
    expect(hasRunningChildSubagent(child, hostWith({ agents: foreign }))).toBe(false)
    const idle = { list: () => [{ id: 'c', status: 'inactive', parent: 'root-1' }] }
    expect(hasRunningChildSubagent(child, hostWith({ agents: idle }))).toBe(false)
    const byHeaderParentSession = {
      list: () => [{ id: 'c', running: true, session: { header: { id: 's-c', parentSession: 's-root-1' } } }],
    }
    expect(hasRunningChildSubagent(child, hostWith({ agents: byHeaderParentSession }))).toBe(true)
  })

  it('operator honours a directly injected running-child callback', () => {
    // Given a host that injects the answer itself, When the callback is a
    // Given a host that injects the answer itself, When the callback is a
    // function, Then it decides instead of the host probes.
    const child = rootAgent()
    expect(hasRunningChildSubagent(child, { hasRunningChildren: () => true })).toBe(true)
    expect(hasRunningChildSubagent(child, { hasRunningChildren: () => false })).toBe(false)
    const listing = { subagents: { list: () => [{ id: 'c', status: 'running' }] } }
    expect(hasRunningChildSubagent(child, { ...listing, hasRunningChildren: () => false })).toBe(false)
    expect(hasRunningChildSubagent(child, { hasRunningChildren: () => { throw new Error('x') } })).toBe(false)
  })

  it('operator gets a false answer from every unreadable running-child fact', () => {
    // Given a host that cannot answer, When the running-child test runs, Then
    // Given a host that cannot answer, When the running-child test runs, Then
    // Given a host that cannot answer, When the running-child test runs, Then
    const child = rootAgent()
    expect(hasRunningChildSubagent(child, undefined)).toBe(false)
    expect(hasRunningChildSubagent(child, hostWith({}))).toBe(false)
    expect(hasRunningChildSubagent(child, hostWith({
      subagents: { list: () => { throw new Error('x') } },
      agents: { list: () => { throw new Error('y') } },
    }))).toBe(false)
    expect(hasRunningChildSubagent(undefined, undefined)).toBe(false)
  })

  it('operator cannot let a delegated child drive the decision tools', () => {
    // Given a delegated caller, When it calls each decision tool the preset
    // Given a delegated caller, When it calls each decision tool the preset
    // actually mounts, Then every call is refused with the hand-back contract.
    const child = delegatedAgent()
    for (const toolName of ['ask_user_question', 'create_goal', 'update_goal', 'exit_plan_mode', 'present']) {
      const denial = dispatchDenialReason({ agent: child, toolName, args: {}, ctx: hostWith({}) })
      expect(denial).toContain(`DELEGATED_CALLER: "${toolName}"`)
      expect(denial).toContain('status: "hand_back"')
    }
    expect(dispatchDenialReason({ agent: child, toolName: 'ask_user_question', args: {}, ctx: hostWith({}) }))
      .toBe(DELEGATED_ASK)
  })

  it('operator lets a coordinator call and an ordinary tool through', () => {
    // Given a root caller, When it calls a decision tool, Then nothing is
    // Given a root caller, When it calls a decision tool, Then nothing is
    // Given a root caller, When it calls a decision tool, Then nothing is
    const root = rootAgent()
    const parents = [root]
    const agents = { get: (id: string) => (id === root.id ? root : undefined), roots: () => parents }
    expect(dispatchDenialReason({ agent: root, toolName: 'ask_user_question', args: {}, ctx: hostWith({ agents }) }))
      .toBeUndefined()
    expect(dispatchDenialReason({ agent: delegatedAgent(), toolName: 'read', args: {}, ctx: hostWith({}) }))
      .toBeUndefined()
    expect(dispatchDenialReason({ agent: delegatedAgent(), toolName: 'run_code', args: {}, ctx: hostWith({}) }))
      .toBeUndefined()
  })

  it('operator cannot sleep while a child is still running', () => {
    // Given a caller with a running child, When it sleeps in the foreground,
    // Given a caller with a running child, When it sleeps in the foreground,
    // Then the call is refused and told to end its turn instead.
    const root = rootAgent()
    const denial = dispatchDenialReason({
      agent: root,
      toolName: 'bash',
      args: shellArgs('sleep 30'),
      ctx: hostWith({}),
      hasRunningChildren: () => true,
    })
    expect(denial).toBe(ACTIVE_CHILD_SLEEP)
    for (const toolName of ['bash', 'pwsh', 'win_bash']) {
      expect(dispatchDenialReason({
        agent: root, toolName, args: shellArgs('Start-Sleep -Seconds 5'), ctx: hostWith({}),
        hasRunningChildren: () => true,
      })).toBe(ACTIVE_CHILD_SLEEP)
    }
  })

  it('operator may sleep when no child is running or the wait is backgrounded', () => {
    // Given no running child, When the caller sleeps, Then the command is an
    // Given no running child, When the caller sleeps, Then the command is an
    // Given no running child, When the caller sleeps, Then the command is an
    const root = rootAgent()
    expect(dispatchDenialReason({
      agent: root, toolName: 'bash', args: shellArgs('sleep 5'), ctx: hostWith({}),
      hasRunningChildren: () => false,
    })).toBeUndefined()
    expect(dispatchDenialReason({
      agent: root, toolName: 'bash', args: shellArgs('sleep 5', true), ctx: hostWith({}),
      hasRunningChildren: () => true,
    })).toBeUndefined()
    expect(dispatchDenialReason({
      agent: root, toolName: 'bash', args: shellArgs('sleep 1 && npm test'), ctx: hostWith({}),
      hasRunningChildren: () => true,
    })).toBeUndefined()
    expect(dispatchDenialReason({
      agent: root, toolName: 'bash', args: {}, ctx: hostWith({}), hasRunningChildren: () => true,
    })).toBeUndefined()
  })

  it('operator gets the running-child answer from the host when none is injected', () => {
    // Given a subagents listing that answers, When a pure sleep is dispatched,
    // Given a subagents listing that answers, When a pure sleep is dispatched,
    // Then the host probe decides and the denial still lands.
    const root = rootAgent()
    const subagents = { list: () => [{ id: 'c', status: 'running' }] }
    expect(dispatchDenialReason({
      agent: root, toolName: 'bash', args: shellArgs('sleep 5'), ctx: hostWith({ subagents }),
    })).toBe(ACTIVE_CHILD_SLEEP)
    expect(dispatchDenialReason({
      agent: root, toolName: 'bash', args: shellArgs('sleep 5'), ctx: hostWith({ subagents: { list: () => { throw new Error('x') } } }),
    })).toBeUndefined()
    expect(dispatchDenialReason({
      agent: root, toolName: 'bash', args: shellArgs('sleep 5'), ctx: hostWith({}),
      hasRunningChildren: () => { throw new Error('x') },
    })).toBeUndefined()
  })

  it('operator can retune both policed lists from the row configuration', () => {
    // Given a configured coordinator list, When a tool outside it is called by a
    // Given a configured coordinator list, When a tool outside it is called by a
    // delegated child, Then the call passes; the shipped list is not consulted.
    const child = delegatedAgent()
    expect(dispatchDenialReason({
      agent: child, toolName: 'ask_user_question', args: {}, ctx: hostWith({}), coordinatorTools: ['present'],
    })).toBeUndefined()
    const root = rootAgent()
    expect(dispatchDenialReason({
      agent: root, toolName: 'bash', args: shellArgs('sleep 5'), ctx: hostWith({}),
      shellTools: ['pwsh'], hasRunningChildren: () => true,
    })).toBeUndefined()
    expect(dispatchDenialReason({
      agent: root, toolName: 'pwsh', args: shellArgs('sleep 5'), ctx: hostWith({}),
      shellTools: ['pwsh'], hasRunningChildren: () => true,
    })).toBe(ACTIVE_CHILD_SLEEP)
  })

  it('operator gets the guard registered on the registry seam alone', () => {
    // Given a registry that exposes the guard seam, When the row mounts, Then one
    // Given a registry that exposes the guard seam, When the row mounts, Then one
    // Given a registry that exposes the guard seam, When the row mounts, Then one
    const registered: ((execution: unknown) => string | undefined)[] = []
    let disposed = 0
    const tools = {
      guard: (fn: (execution: unknown) => string | undefined) => {
        registered.push(fn)
        return () => { disposed += 1 }
      },
    }
    const ctx = {
      tools,
      effect: (fn: () => () => void) => { fn() },
    }
    apply(ctx, {})
    expect(registered).toHaveLength(1)
    const child = delegatedAgent()
    expect(registered[0]({ name: 'read', arguments: {}, agent: child })).toBeUndefined()
    expect(registered[0]({ name: 'ask_user_question', arguments: {}, agent: child })).toBe(DELEGATED_ASK)
    const dispose = installDispatchGuard(ctx, {})
    expect(typeof dispose).toBe('function')
    dispose?.()
    expect(disposed).toBe(1)
  })

  it('operator gets no guard from a scope without the seam, and a clean dispose', () => {
    // Given a host with no `tools.guard`, When the row mounts, Then it installs
    // Given a host with no `tools.guard`, When the row mounts, Then it installs
    // Given a host with no `tools.guard`, When the row mounts, Then it installs
    expect(installDispatchGuard({}, {})).toBeUndefined()
    expect(installDispatchGuard({ tools: {} }, {})).toBeUndefined()
    let effects = 0
    const bare = {
      effect: (fn: () => unknown) => { effects += 1; expect(typeof fn()).toBe('function') },
    }
    apply(bare, {})
    expect(effects).toBe(1)
  })

  it('operator publishes a frozen plan read-only allowlist without mutation or dispatch tools', () => {
    // Given the exported plan allowlist, When its entries are inspected, Then read and review
    // names are present while write, shell, worktree, terminal, and delegation names are absent.
    // Given the list, When checked, Then frozen and minimal.
    expect(Object.isFrozen(DEFAULT_PLAN_READONLY_TOOLS)).toBe(true)
    for (const allowed of [
      'run_code', 'read', 'grep', 'glob', 'ask_user_question', 'exit_plan_mode',
      'cache_warmup_result', 'fact_register', 'dispatch_ledger',
    ]) {
      expect(DEFAULT_PLAN_READONLY_TOOLS).toContain(allowed)
    }
    for (const refused of [
      'write', 'edit', 'apply_patch', 'str_replace_editor', 'bash', 'pwsh', 'win_bash',
      'enter_worktree', 'exit_worktree', 'terminal_open', 'subagent', 'subagent_fork',
      'agents_delegate', 'team_task_create', 'team_task_update', 'tool_activate', 'todo_write',
    ]) {
      expect(DEFAULT_PLAN_READONLY_TOOLS).not.toContain(refused)
    }
    expect(inject).toEqual(['tools'])
  })

  it('operator refuses every built-in mutation, shell, worktree, terminal, delegation and team path in plan mode', () => {
    // Given plan mode active for a root caller, When it calls built-in write, shell, worktree,
    // terminal, delegation, team, or external mutation tools, Then each is refused with
    // PLAN_APPROVAL_REQUIRED and never executes.
    const root = rootAgent()
    const ctx = planCtx({ active: true })
    const refusedTools = [
      'write', 'edit', 'apply_patch', 'bash', 'pwsh', 'win_bash',
      'enter_worktree', 'exit_worktree',
      'terminal_open', 'terminal_send', 'terminal_signal', 'terminal_close',
      'subagent', 'subagent_fork', 'subagent_claude', 'subagent_codex', 'subagent_claude_code',
      'subagent_agy', 'subagent_kimi_code', 'agents_delegate', 'spawn_teammate',
      'send_message', 'interrupt_agent', 'team_task_create', 'team_task_update', 'team_comment',
      'task_board_create', 'task_board_run', 'task_board_update', 'task_board_ssh_exec',
      'squad_member_add', 'squads_run_member', 'squads_run_all', 'ssh_cluster',
      'browser_click', 'browser_type', 'mcp__github__create_issue', 'ui_present',
      'todo_write', 'create_goal', 'update_goal', 'tool_activate', 'session_send_message',
      'schedule_create', 'schedule_edit', 'load_workspace_dependencies', 'job_kill',
      'document_render', 'document_convert', 'document_recalculate', 'workflow', 'ralph', 'present',
    ]
    for (const toolName of refusedTools) {
      const args = toolName === 'bash' || toolName === 'pwsh' || toolName === 'win_bash' ? { command: 'pnpm build' } : {}
      const denial = dispatchDenialReason({ agent: root, toolName, args, ctx })
      expect(denial, toolName).toContain(`PLAN_APPROVAL_REQUIRED: "${toolName}"`)
    }
  })

  it('operator admits read-only retrieval, clarification, plan review, and the run_code shell in plan mode', () => {
    // Given plan mode active for a root caller, When it calls read-only retrieval, official
    // clarification, plan review, or the outer run_code program entry, Then none is refused.
    const root = rootAgent()
    const ctx = planCtx({ active: true })
    const allowedTools = [
      'run_code', 'read', 'read_image', 'grep', 'glob', 'web_search', 'web_fetch', 'skill',
      'session_search', 'session_event_search', 'session_trace', 'session_event_trace',
      'session_event_read', 'list_agents', 'ask_user_question', 'exit_plan_mode',
    ]
    for (const toolName of allowedTools) {
      expect(dispatchDenialReason({ agent: root, toolName, args: {}, ctx }), toolName).toBeUndefined()
    }
  })

  it('operator admits cache_warmup_result, fact_register and dispatch_ledger in active and pending plan states without unlocking execution tools', () => {
    // Given plan mode active or pending true, When dispatchDenialReason is called for
    // cache_warmup_result, fact_register (including revoke) and every dispatch_ledger action
    // beside write, bash and subagent, Then only the three allowlisted names pass.
    const root = rootAgent()
    for (const state of [{ active: true }, { active: false, pending: true }]) {
      const ctx = planCtx(state)
      const allowedCalls = [
        { toolName: 'cache_warmup_result', args: { action: 'page', refId: 'ref://s/1', offset: 0 } },
        { toolName: 'cache_warmup_result', args: { action: 'release', refId: 'ref://s/1' } },
        { toolName: 'fact_register', args: { fact: 'settled decision', tag: 'plan' } },
        { toolName: 'fact_register', args: { revoke: 'plan' } },
        { toolName: 'dispatch_ledger', args: { action: 'self' } },
        { toolName: 'dispatch_ledger', args: { action: 'ledger' } },
        { toolName: 'dispatch_ledger', args: { action: 'guide', topic: 'review' } },
      ]
      for (const { toolName, args } of allowedCalls) {
        expect(dispatchDenialReason({ agent: root, toolName, args, ctx }), `${toolName} in ${JSON.stringify(state)}`).toBeUndefined()
      }
      for (const toolName of ['write', 'bash', 'subagent']) {
        const denial = dispatchDenialReason({ agent: root, toolName, args: {}, ctx })
        expect(denial, `${toolName} in ${JSON.stringify(state)}`).toContain('PLAN_APPROVAL_REQUIRED')
      }
    }
  })

  it('operator guards run_code inner dispatches by their own tool names', () => {
    // Given a model step inside plan mode, When a PTC program outer call runs beside nested
    // sub-dispatches carrying execution.parent, Then the outer run_code passes while nested
    // bash, write, and subagent calls are refused and nested read calls pass.
    const root = rootAgent()
    const ctx = planCtx({ active: true })
    const parent = { token: 'outer-token', host: undefined }
    expect(dispatchDenialReason({
      agent: root, toolName: 'run_code', args: { code: 'await tools.bash({})' }, ctx,
    })).toBeUndefined()
    for (const toolName of ['bash', 'write', 'edit', 'apply_patch', 'subagent', 'agents_delegate', 'terminal_open']) {
      const denial = dispatchDenialReason({
        agent: root, toolName, args: {}, ctx, parent,
      })
      expect(denial, toolName).toContain('PLAN_APPROVAL_REQUIRED')
    }
    for (const toolName of ['read', 'grep', 'glob']) {
      expect(dispatchDenialReason({
        agent: root, toolName, args: {}, ctx, parent,
      }), toolName).toBeUndefined()
    }
  })

  it('operator admits str_replace_editor only for the exact view command in plan mode', () => {
    // Given plan mode active, When str_replace_editor is called with view or with create,
    // str_replace, insert, casing variants, or missing command, Then only exact view passes.
    const root = rootAgent()
    const ctx = planCtx({ active: true })
    expect(dispatchDenialReason({ agent: root, toolName: 'str_replace_editor', args: { command: 'view', path: 'README.md' }, ctx })).toBeUndefined()
    expect(dispatchDenialReason({ agent: root, toolName: 'str_replace_editor', args: { command: 'view', path: 'src', view_range: [1, 5] }, ctx })).toBeUndefined()
    for (const args of [
      { command: 'create', path: 'a.txt', file_text: 'x' },
      { command: 'str_replace', path: 'a.txt', old_str: 'a', new_str: 'b' },
      { command: 'insert', path: 'a.txt', insert_line: 1, new_str: 'x' },
      { command: 'VIEW', path: 'a.txt' },
      { path: 'a.txt' },
      {},
      undefined,
    ]) {
      expect(dispatchDenialReason({ agent: root, toolName: 'str_replace_editor', args, ctx })).toContain('PLAN_APPROVAL_REQUIRED')
    }
  })

  it('operator computes effective plan state as pending over active', () => {
    // Given planMode.get returning active/pending combinations, When planModeEffectiveActive
    // and dispatchDenialReason read them, Then pending wins whenever present and inactive
    // logged state with no pending unlocks.
    const root = rootAgent()
    expect(planModeEffectiveActive(root, planCtx({ active: false, pending: true }))).toBe(true)
    expect(planModeEffectiveActive(root, planCtx({ active: true, pending: false }))).toBe(false)
    expect(planModeEffectiveActive(root, planCtx({ active: true }))).toBe(true)
    expect(planModeEffectiveActive(root, planCtx({ active: false }))).toBe(false)

    const entering = planCtx({ active: false, pending: true })
    expect(dispatchDenialReason({ agent: root, toolName: 'bash', args: shellArgs('ls'), ctx: entering })).toContain('PLAN_APPROVAL_REQUIRED')
    expect(dispatchDenialReason({ agent: root, toolName: 'read', args: {}, ctx: entering })).toBeUndefined()

    const exiting = planCtx({ active: true, pending: false })
    for (const toolName of ['write', 'bash', 'subagent', 'enter_worktree', 'terminal_open']) {
      expect(dispatchDenialReason({ agent: root, toolName, args: {}, ctx: exiting }), toolName).toBeUndefined()
    }
    const inactive = planCtx({ active: false, pending: undefined })
    expect(dispatchDenialReason({ agent: root, toolName: 'apply_patch', args: {}, ctx: inactive })).toBeUndefined()
  })

  it('operator unlocks after an approved exit and re-locks only on a fresh plan selection', () => {
    // Given a stateful fake planMode controller like the official one, When plan starts active,
    // then exit approval records pending false, then the next step commits active false,
    // then /plan off and /plan queue intents, Then the guard follows each observable transition.
    const root = rootAgent()
    let active = true
    let pending: boolean | undefined
    const service = { get: () => (pending === undefined ? { active } : { active, pending }) }
    const ctx = { get: (name: string) => (name === 'planMode' ? service : undefined) }
    expect(dispatchDenialReason({ agent: root, toolName: 'write', args: {}, ctx })).toContain('PLAN_APPROVAL_REQUIRED')

    // Official exit_plan_mode writes pending active:false only on approved:true.
    pending = false
    expect(dispatchDenialReason({ agent: root, toolName: 'write', args: {}, ctx })).toBeUndefined()

    // Next accepted in-turn pre-step commits the logged plan/mode event.
    active = false
    pending = undefined
    expect(dispatchDenialReason({ agent: root, toolName: 'edit', args: {}, ctx })).toBeUndefined()

    // User enters plan mode during an open turn: pending true engages before commit.
    pending = true
    expect(dispatchDenialReason({ agent: root, toolName: 'subagent', args: {}, ctx })).toContain('PLAN_APPROVAL_REQUIRED')

    // A rejected review leaves active and pending untouched, so gate stays engaged.
    expect(dispatchDenialReason({ agent: root, toolName: 'apply_patch', args: {}, ctx })).toContain('PLAN_APPROVAL_REQUIRED')

    // User switches /plan off: pending false unlocks immediately.
    active = true
    pending = false
    expect(dispatchDenialReason({ agent: root, toolName: 'bash', args: { command: 'pnpm test' }, ctx })).toBeUndefined()
  })

  it('operator prefers agent.ctx planMode and falls back to ctx.get when absent', () => {
    // Given planMode reachable from agent.ctx, only from ctx.get, or from neither, When the
    // guard resolves plan state, Then agent.ctx wins, missing agent.ctx falls back to ctx.get,
    // and throwing or malformed readers fail open without throwing.
    const base = rootAgent()
    const withAgentCtx = { ...base, ctx: hostWith({ planMode: planModeService({ active: true }) }) }
    expect(dispatchDenialReason({
      agent: withAgentCtx, toolName: 'write', args: {}, ctx: planCtx({ active: false }),
    })).toContain('PLAN_APPROVAL_REQUIRED')

    const directPropAgent = { ...base, ctx: { planMode: planModeService({ active: true }) } }
    expect(dispatchDenialReason({
      agent: directPropAgent, toolName: 'edit', args: {}, ctx: hostWith({}),
    })).toContain('PLAN_APPROVAL_REQUIRED')

    const emptyAgentCtx = { ...base, ctx: hostWith({ planMode: undefined }) }
    expect(dispatchDenialReason({
      agent: emptyAgentCtx, toolName: 'write', args: {}, ctx: planCtx({ active: true }),
    })).toContain('PLAN_APPROVAL_REQUIRED')

    expect(dispatchDenialReason({
      agent: base, toolName: 'write', args: {}, ctx: planCtx({ active: true }),
    })).toContain('PLAN_APPROVAL_REQUIRED')

    const throwingCtx = { get: () => { throw new Error('cannot get property without inject') } }
    expect(planModeEffectiveActive(withAgentCtx, throwingCtx)).toBe(true)
    expect(dispatchDenialReason({ agent: base, toolName: 'write', args: {}, ctx: throwingCtx })).toBeUndefined()
    expect(dispatchDenialReason({ agent: base, toolName: 'bash', args: {}, ctx: {} })).toBeUndefined()
    expect(dispatchDenialReason({ agent: base, toolName: 'write', args: {}, ctx: undefined })).toBeUndefined()

    const brokenService = { get: () => { throw new Error('PLAN_STATE_UNAVAILABLE') } }
    expect(dispatchDenialReason({
      agent: base, toolName: 'write', args: {}, ctx: hostWith({ planMode: brokenService }),
    })).toBeUndefined()
    expect(planModeEffectiveActive(base, planCtx({}))).toBeUndefined()
    expect(dispatchDenialReason({
      agent: base, toolName: 'write', args: {}, ctx: planCtx({}),
    })).toBeUndefined()
  })

  it('operator reads the preset isolated planMode controller for pending intents', () => {
    // Given Host root planMode on agent.ctx/ctx and preset planMode inside its isolated realm,
    // When the preset controller holds a pending exit or pending entry intent, Then the guard
    // honors that pending intent instead of the Host controller missing intent.
    const base = rootAgent()
    const hostPlan = planModeService({ active: true })
    const presetPlan = planModeService({ active: true, pending: false })
    const agent = { ...base, ctx: hostWith({ planMode: hostPlan }) }
    const ctx = hostWith({
      planMode: hostPlan,
      agentPresets: {
        serviceFor: (_a: unknown, name: string) => (name === 'planMode' ? presetPlan : undefined),
      },
    })
    expect(planModeEffectiveActive(agent, ctx)).toBe(false)
    expect(dispatchDenialReason({ agent, toolName: 'write', args: {}, ctx })).toBeUndefined()

    const enteringPreset = planModeService({ active: false, pending: true })
    const hostIdle = planModeService({ active: false })
    const enteringAgent = { ...base, ctx: hostWith({ planMode: hostIdle }) }
    const enteringCtx = hostWith({
      planMode: hostIdle,
      agentPresets: { serviceFor: () => enteringPreset },
    })
    expect(dispatchDenialReason({ agent: enteringAgent, toolName: 'bash', args: shellArgs('ls'), ctx: enteringCtx })).toContain('PLAN_APPROVAL_REQUIRED')

    const brokenPresets = hostWith({
      planMode: hostPlan,
      agentPresets: { serviceFor: () => { throw new Error('disposed scope') } },
    })
    expect(planModeEffectiveActive(base, brokenPresets)).toBe(true)
  })

  it('operator lets preset effective state win over opposite Host pending or active values within each source', () => {
    // Given Host and preset controllers holding opposite pending or active values,
    // When planModeEffectiveActive and dispatchDenialReason run, Then the preset
    // source pending ?? active decides first without cross-source pending scanning.
    const base = rootAgent()

    // Case 1: preset pending:false beats Host stale pending:true -> false (unlocked).
    const c1Host = planModeService({ active: false, pending: true })
    const c1Preset = planModeService({ active: true, pending: false })
    const c1Agent = { ...base, ctx: hostWith({ planMode: c1Host }) }
    const c1Ctx = hostWith({ planMode: c1Host, agentPresets: { serviceFor: () => c1Preset } })
    expect(planModeEffectiveActive(c1Agent, c1Ctx)).toBe(false)
    for (const toolName of ['write', 'bash', 'subagent']) {
      expect(dispatchDenialReason({ agent: c1Agent, toolName, args: {}, ctx: c1Ctx }), toolName).toBeUndefined()
    }

    // Case 2: preset pending:true beats Host stale pending:false -> true (locked).
    const c2Host = planModeService({ active: true, pending: false })
    const c2Preset = planModeService({ active: false, pending: true })
    const c2Agent = { ...base, ctx: hostWith({ planMode: c2Host }) }
    const c2Ctx = hostWith({ planMode: c2Host, agentPresets: { serviceFor: () => c2Preset } })
    expect(planModeEffectiveActive(c2Agent, c2Ctx)).toBe(true)
    for (const toolName of ['write', 'bash', 'subagent']) {
      expect(dispatchDenialReason({ agent: c2Agent, toolName, args: {}, ctx: c2Ctx }) ?? '').toContain('PLAN_APPROVAL_REQUIRED')
    }

    // Case 3: preset active:false with no pending beats Host active:true -> false.
    const c3Preset = planModeService({ active: false })
    const c3Host = planModeService({ active: true })
    const c3Agent = { ...base, ctx: hostWith({ planMode: c3Host }) }
    const c3Ctx = hostWith({ planMode: c3Host, agentPresets: { serviceFor: () => c3Preset } })
    expect(planModeEffectiveActive(c3Agent, c3Ctx)).toBe(false)
    expect(dispatchDenialReason({ agent: c3Agent, toolName: 'write', args: {}, ctx: c3Ctx })).toBeUndefined()

    // Case 4 (no cross-source pending-before-active): preset active:true with no pending
    // beats Host pending:false on active:false; preset active:false beats Host pending:true.
    const pActiveTrue = planModeService({ active: true })
    const hPendingFalse = planModeService({ active: false, pending: false })
    const a4 = { ...base, ctx: hostWith({ planMode: hPendingFalse }) }
    expect(planModeEffectiveActive(a4, hostWith({ planMode: hPendingFalse, agentPresets: { serviceFor: () => pActiveTrue } }))).toBe(true)
    const pActiveFalse = planModeService({ active: false })
    const hPendingTrue = planModeService({ active: true, pending: true })
    const a5 = { ...base, ctx: hostWith({ planMode: hPendingTrue }) }
    expect(planModeEffectiveActive(a5, hostWith({ planMode: hPendingTrue, agentPresets: { serviceFor: () => pActiveFalse } }))).toBe(false)
  })

  it('operator falls back per source from serviceFor through agent.ctx to ctx.get and fails open when all unreadable', () => {
    // Given preset source missing, throwing, or returning non-boolean state, When the
    // resolver walks sources in order, Then it uses the first source yielding a valid
    // boolean and fails open only when every source is unreadable.
    const base = rootAgent()
    const agentPlan = planModeService({ active: true, pending: false })
    const rowPlan = planModeService({ active: false, pending: true })
    const agent = { ...base, ctx: hostWith({ planMode: agentPlan }) }

    // serviceFor absent: agent.ctx state computes pending:false ?? active -> false.
    const noServiceForCtx = hostWith({ planMode: rowPlan, agentPresets: {} })
    expect(planModeEffectiveActive(agent, noServiceForCtx)).toBe(false)

    // serviceFor returns undefined: same per-source fallback to agent.ctx.
    const undefinedServiceFor = hostWith({ planMode: rowPlan, agentPresets: { serviceFor: () => undefined } })
    expect(planModeEffectiveActive(agent, undefinedServiceFor)).toBe(false)

    // serviceFor throws and agent.ctx get also throws -> falls back to row ctx.get pending:true.
    const brokenAgent = {
      ...base,
      ctx: { get: () => { throw new Error('agent ctx unreadable') } },
    }
    const fallbackRowCtx = hostWith({
      planMode: rowPlan,
      agentPresets: { serviceFor: () => { throw new Error('no preset scope') } },
    })
    expect(planModeEffectiveActive(brokenAgent, fallbackRowCtx)).toBe(true)

    // serviceFor get throws and its state non-boolean -> next source decides.
    const throwingPresetSvc = { get: () => { throw new Error('PLAN_STATE_UNAVAILABLE') } }
    const nonBooleanPresetSvc = { get: () => ({ pending: 'yes', active: 'on' }) }
    for (const presetSvc of [throwingPresetSvc, nonBooleanPresetSvc]) {
      expect(planModeEffectiveActive(agent, hostWith({
        planMode: rowPlan,
        agentPresets: { serviceFor: () => presetSvc },
      }))).toBe(false)
    }

    // All sources missing or unreadable -> undefined and fail-open on write/bash/subagent.
    const allBrokenCtx = hostWith({
      planMode: { get: () => ({}) },
      agentPresets: { serviceFor: () => ({ get: () => { throw new Error('x') } }) },
    })
    const allBrokenAgent = { ...base, ctx: { get: () => { throw new Error('y') } } }
    expect(planModeEffectiveActive(allBrokenAgent, allBrokenCtx)).toBeUndefined()
    for (const toolName of ['write', 'bash', 'subagent']) {
      expect(dispatchDenialReason({ agent: allBrokenAgent, toolName, args: {}, ctx: allBrokenCtx })).toBeUndefined()
    }
  })

  it('operator keeps DELEGATED_CALLER and ACTIVE_CHILD_SLEEP_FORBIDDEN semantics around the plan gate', () => {
    // Given a delegated child and a parent with running children, When plan mode is off or on,
    // Then coordinator-only tools still answer DELEGATED_CALLER first, plan-inactive waits
    // still answer ACTIVE_CHILD_SLEEP_FORBIDDEN, and plan mode refuses child execution tools.
    const child = delegatedAgent()
    const activePlan = planCtx({ active: true })
    for (const toolName of ['ask_user_question', 'exit_plan_mode']) {
      const denial = dispatchDenialReason({ agent: child, toolName, args: {}, ctx: activePlan })
      expect(denial, toolName).toContain('DELEGATED_CALLER')
      expect(denial, toolName).not.toContain('PLAN_APPROVAL_REQUIRED')
    }
    expect(dispatchDenialReason({
      agent: child, toolName: 'subagent', args: {}, ctx: activePlan,
    })).toContain('PLAN_APPROVAL_REQUIRED')

    const root = rootAgent()
    expect(dispatchDenialReason({
      agent: root, toolName: 'bash', args: shellArgs('sleep 20'), ctx: hostWith({}), hasRunningChildren: () => true,
    })).toBe(ACTIVE_CHILD_SLEEP)
    expect(dispatchDenialReason({
      agent: root, toolName: 'bash', args: shellArgs('sleep 20'), ctx: activePlan, hasRunningChildren: () => true,
    })).toContain('PLAN_APPROVAL_REQUIRED')
  })

  it('operator registers one monotonic guard without restrict and evaluates plan state per call', () => {
    // Given a tools registry exposing both guard and restrict, When apply mounts the row and
    // plan state flips from active to pending false to inactive, Then only guard is used,
    // restrict is never touched, and each invocation reads fresh plan state.
    const registered: ((execution: unknown) => string | undefined)[] = []
    let restrictCalls = 0
    const tools = {
      guard: (fn: (execution: unknown) => string | undefined) => {
        registered.push(fn)
        return () => undefined
      },
      restrict: () => {
        restrictCalls += 1
        return () => undefined
      },
    }
    let state: Record<string, unknown> = { active: true }
    const ctx = {
      ...planCtx({}),
      tools,
      effect: (fn: () => () => void) => { fn() },
      get: (name: string) => (name === 'planMode' ? planModeService(state) : undefined),
    }
    apply(ctx, {})
    expect(registered).toHaveLength(1)
    expect(restrictCalls).toBe(0)
    const guard = registered[0]
    const root = rootAgent()
    expect(guard({ name: 'write', arguments: {}, agent: root })).toContain('PLAN_APPROVAL_REQUIRED')
    expect(guard({ name: 'read', arguments: {}, agent: root })).toBeUndefined()

    state = { active: true, pending: false }
    expect(guard({ name: 'write', arguments: {}, agent: root })).toBeUndefined()
    state = { active: false, pending: true }
    expect(guard({ name: 'subagent', arguments: {}, agent: root })).toContain('PLAN_APPROVAL_REQUIRED')
    state = { active: false }
    expect(guard({ name: 'apply_patch', arguments: {}, agent: root })).toBeUndefined()
    expect(restrictCalls).toBe(0)
  })

  it('operator honors custom planReadonlyTools config while keeping str_replace_editor view-only', () => {
    // Given a row configured with a narrower allowlist, When tools are dispatched in plan mode,
    // Then the configured list replaces the default list and non-view editor commands stay refused.
    const root = rootAgent()
    const ctx = planCtx({ active: true })
    const custom = { planReadonlyTools: ['read'] }
    expect(dispatchDenialReason({ agent: root, toolName: 'read', args: {}, ctx, ...custom })).toBeUndefined()
    expect(dispatchDenialReason({ agent: root, toolName: 'grep', args: {}, ctx, ...custom })).toContain('PLAN_APPROVAL_REQUIRED')
    expect(dispatchDenialReason({ agent: root, toolName: 'str_replace_editor', args: { command: 'view' }, ctx, ...custom })).toBeUndefined()
    expect(dispatchDenialReason({ agent: root, toolName: 'str_replace_editor', args: { command: 'create' }, ctx, ...custom })).toContain('PLAN_APPROVAL_REQUIRED')

    const registered: ((execution: unknown) => string | undefined)[] = []
    const rowCtx = {
      ...ctx,
      tools: { guard: (fn: (execution: unknown) => string | undefined) => { registered.push(fn); return () => undefined } },
    }
    installDispatchGuard(rowCtx, { planReadonlyTools: ['grep'] })
    expect(registered[0]({ name: 'grep', arguments: {}, agent: root })).toBeUndefined()
    expect(registered[0]({ name: 'read', arguments: {}, agent: root })).toContain('PLAN_APPROVAL_REQUIRED')
  })

  it('operator allows write, bash and subagent in plan mode when planApprovalEnabled is false', () => {
    // Given plan mode active or pending true with planApprovalEnabled false, When
    // write, bash (non-sleep) and subagent are evaluated, Then all are allowed.
    const root = rootAgent()
    for (const state of [{ active: true }, { active: true, pending: true }, { active: false, pending: true }]) {
      const ctx = planCtx(state)
      for (const [toolName, args] of [
        ['write', {}],
        ['bash', shellArgs('pnpm build')],
        ['pwsh', shellArgs('dotnet build')],
        ['subagent', {}],
        ['edit', {}],
        ['apply_patch', {}],
        ['str_replace_editor', { command: 'create', path: 'a.txt', file_text: 'x' }],
        ['enter_worktree', {}],
        ['terminal_open', {}],
      ] as const) {
        expect(dispatchDenialReason({
          agent: root, toolName, args, ctx, planApprovalEnabled: false,
        }), toolName).toBeUndefined()
      }
    }
  })

  it('operator keeps DELEGATED_CALLER and ACTIVE_CHILD_SLEEP_FORBIDDEN when planApprovalEnabled is false', () => {
    // Given plan mode active with planApprovalEnabled false, When a delegated child
    // calls coordinator tools or a parent with a running child runs pure sleep, Then
    // delegation and sleep denials still fire while non-sleep shell commands pass.
    const root = rootAgent()
    const child = delegatedAgent()
    for (const ctx of [planCtx({ active: true }), planCtx({ active: false })]) {
      for (const toolName of ['ask_user_question', 'exit_plan_mode', 'create_goal', 'update_goal', 'present']) {
        const denial = dispatchDenialReason({
          agent: child, toolName, args: {}, ctx, planApprovalEnabled: false,
        })
        expect(denial, toolName).toContain('DELEGATED_CALLER')
        expect(denial, toolName).not.toContain('PLAN_APPROVAL_REQUIRED')
      }
    }

    const activePlan = planCtx({ active: true })
    expect(dispatchDenialReason({
      agent: root,
      toolName: 'bash',
      args: shellArgs('sleep 20'),
      ctx: activePlan,
      hasRunningChildren: () => true,
      planApprovalEnabled: false,
    })).toBe(ACTIVE_CHILD_SLEEP)

    const subagentsCtx = hostWith({ subagents: { list: () => [{ id: 'kid-1', status: 'running' }] } })
    const subagentsPlanCtx = { ...activePlan, get: (name: string) => name === 'planMode' ? planModeService({ active: true }) : subagentsCtx.get(name) }
    expect(dispatchDenialReason({
      agent: root,
      toolName: 'bash',
      args: shellArgs('sleep 20'),
      ctx: subagentsPlanCtx,
      planApprovalEnabled: false,
    })).toBe(ACTIVE_CHILD_SLEEP)

    expect(dispatchDenialReason({
      agent: root,
      toolName: 'bash',
      args: shellArgs('sleep 20', true),
      ctx: activePlan,
      hasRunningChildren: () => true,
      planApprovalEnabled: false,
    })).toBeUndefined()
  })

  it('operator keeps plan gate and denial order unchanged when planApprovalEnabled is true or omitted', () => {
    // Given planApprovalEnabled true or omitted, When execution tools or pure sleep
    // run in active plan mode, Then plan gate denies exactly as before.
    const root = rootAgent()
    const ctx = planCtx({ active: true })
    for (const planApprovalEnabled of [true, undefined]) {
      for (const toolName of ['write', 'bash', 'subagent']) {
        const args = toolName === 'bash' ? shellArgs('pnpm build') : {}
        expect(dispatchDenialReason({
          agent: root, toolName, args, ctx, planApprovalEnabled,
        }) ?? '').toContain('PLAN_APPROVAL_REQUIRED')
      }
      expect(dispatchDenialReason({
        agent: root,
        toolName: 'bash',
        args: shellArgs('sleep 20'),
        ctx,
        hasRunningChildren: () => true,
        planApprovalEnabled,
      }) ?? '').toContain('PLAN_APPROVAL_REQUIRED')
    }
  })

  it('operator threads planApprovalEnabled through installDispatchGuard and apply without disabling the row', () => {
    // Given a row mounting apply with planApprovalEnabled false or default, When the
    // registered guard runs, Then false disables only the plan gate and enabled:false
    // still disables the whole row.
    const root = rootAgent()
    const child = delegatedAgent()
    const mountGuard = (config: Record<string, unknown>) => {
      const registered: ((execution: unknown) => string | undefined)[] = []
      const rowCtx = {
        get: (name: string) => name === 'planMode' ? planModeService({ active: true }) : undefined,
        tools: { guard: (fn: (execution: unknown) => string | undefined) => { registered.push(fn); return () => undefined } },
        effect: (fn: () => () => void) => { fn() },
        hasRunningChildren: () => true,
      }
      apply(rowCtx, config)
      return registered
    }

    const relaxed = mountGuard({ planApprovalEnabled: false })
    expect(relaxed).toHaveLength(1)
    const guard = relaxed[0]!
    expect(guard({ name: 'write', arguments: {}, agent: root })).toBeUndefined()
    expect(guard({ name: 'bash', arguments: { command: 'pnpm test' }, agent: root })).toBeUndefined()
    expect(guard({ name: 'subagent', arguments: {}, agent: root })).toBeUndefined()
    expect(guard({ name: 'ask_user_question', arguments: {}, agent: child }) ?? '').toContain('DELEGATED_CALLER')
    expect(guard({ name: 'bash', arguments: { command: 'sleep 20' }, agent: root })).toBe(ACTIVE_CHILD_SLEEP)

    const enabled = mountGuard({ planApprovalEnabled: true })
    expect(enabled[0]!({ name: 'write', arguments: {}, agent: root }) ?? '').toContain('PLAN_APPROVAL_REQUIRED')

    const offSwitch = mountGuard({ enabled: false, planApprovalEnabled: false })
    expect(offSwitch).toHaveLength(0)
  })
})
