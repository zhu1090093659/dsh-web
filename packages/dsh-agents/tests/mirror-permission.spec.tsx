// @vitest-environment jsdom
import { act } from 'react'
import { afterEach, describe, expect, it } from 'vitest'
import { createMirrorBridge, installNativeMirrorPromptBridge } from '../src/client/native-mirror.ts'
import { MirrorApprovalPanel, MirrorPermissionController, MirrorPendingPermission } from '../src/client/mirror-permission.tsx'
import type { NativeMirrorStatusView } from '../src/protocol.ts'
import { fakeTransport } from './agents-fixtures.ts'
import { click, flush, mount, unmountAll } from './render.tsx'

afterEach(() => { unmountAll() })

function statusWithPermission(permission?: NativeMirrorStatusView['permission']): NativeMirrorStatusView {
  return {
    localSessionId: 'mirror-1',
    title: 'Claude',
    profileName: 'Claude',
    status: permission === undefined ? 'running' : 'waiting-permission',
    running: true,
    ...(permission === undefined ? {} : { permission }),
  }
}

describe('native mirror client bridges', () => {
  it('operator prompts and cancels inside a mirror session are forwarded to native mirror routes while normal sessions stay untouched', async () => {
    // Given a remote.session namespace and a bridge knowing mirror-1
    const originalCalls: string[] = []
    const remoteSession = {
      async prompt(request: { sessionId: string; content?: unknown; requestId?: string; mode?: string }) {
        originalCalls.push('prompt:' + request.sessionId)
        return { ok: true as const, value: { via: 'original' } }
      },
      async cancel(request: { sessionId: string }) {
        originalCalls.push('cancel:' + request.sessionId)
        return { ok: true as const, value: { via: 'original' } }
      },
    }
    const bridge = createMirrorBridge(['mirror-1'])
    const transport = fakeTransport({})
    const ctx = {
      inject(_deps: readonly string[], callback: (inner: unknown) => unknown) {
        const cleanup = callback({ get: (name: string) => name === 'remote.session' ? remoteSession : undefined })
        return { dispose() { if (typeof cleanup === 'function') (cleanup as () => void)() } }
      },
    }
    const dispose = installNativeMirrorPromptBridge(ctx as never, bridge, transport)
    // When prompting/cancelling both a mirror session and a regular session
    const mirrorReply = await remoteSession.prompt({ sessionId: 'mirror-1', requestId: 'req-9', mode: 'queue', content: [{ type: 'text', text: '你好' }] } as never) as { value?: unknown }
    const normalReply = await remoteSession.prompt({ sessionId: 'normal-1', content: [{ type: 'text', text: '普通' }] } as never) as { value?: { via?: string } }
    const imageReply = await remoteSession.prompt({ sessionId: 'mirror-1', content: [{ type: 'image' }] } as never) as { ok: boolean }
    await remoteSession.cancel({ sessionId: 'mirror-1' })
    await remoteSession.cancel({ sessionId: 'normal-1' })
    // Then only mirror calls hit native mirror routes, attachments are refused cleanly, and dispose restores methods
    expect(mirrorReply.value).toEqual({ accepted: true })
    expect(transport.nativeMirrorPrompts).toEqual([{ localSessionId: 'mirror-1', text: '你好', requestId: 'req-9', mode: 'queue' }])
    expect(normalReply.value?.via).toBe('original')
    expect(imageReply.ok).toBe(false)
    expect(transport.nativeMirrorCancels).toEqual([{ localSessionId: 'mirror-1' }])
    expect(originalCalls).toEqual(['prompt:normal-1', 'cancel:normal-1'])
    dispose()
    await remoteSession.prompt({ sessionId: 'mirror-1', content: [{ type: 'text', text: '恢复后' }] })
    expect(originalCalls).toEqual(['prompt:normal-1', 'cancel:normal-1', 'prompt:mirror-1'])
  })

  it('operator viewing a mirror session publishes its pending permission to uiSession and withdraws it once answered', async () => {
    // Given a mirror bridge and a controller backed by a mutable permission view
    const bridge = createMirrorBridge(['mirror-1'])
    let view = statusWithPermission({
      requestId: 'perm-7',
      title: 'Run rm -rf node_modules?',
      summary: 'Bash command',
      options: [
        { optionId: 'once', name: 'Allow once', kind: 'allow_once' },
        { optionId: 'always', name: 'Allow always', kind: 'allow_always' },
        { optionId: 'no', name: 'Reject', kind: 'reject_once' },
      ],
    })
    const transport = fakeTransport({
      nativeMirrorStatus: async () => view,
      nativeMirrorPermission: async () => { view = statusWithPermission(undefined); return { ok: true as const } },
    })
    const published: MirrorPendingPermission[] = []
    const unpublished: string[] = []
    const controller = new MirrorPermissionController({
      transport,
      bridge,
      pollMs: 0,
      getPublisher: () => (interaction, _delegate) => {
        published.push(interaction)
        return () => { unpublished.push(interaction.key) }
      },
    })
    // When the mirror session is watched and its status polled
    const stop = controller.watch('mirror-1')
    await flush()
    await controller.pollOnce('mirror-1')
    expect(published).toHaveLength(1)
    const pending = published[0]!
    expect(pending.kind).toBe('harness-permission')
    expect(pending.sessionId).toBe('mirror-1')
    expect(pending.answerable).toBe(true)
    // When the operator answers allow-once, Then the host receives the answer and the interaction is withdrawn
    await pending.answer('once')
    expect(transport.nativeMirrorPermissions).toEqual([{ localSessionId: 'mirror-1', requestId: 'perm-7', optionId: 'once' }])
    expect(unpublished).toEqual([pending.key])
    stop()
    controller.dispose()
  })

  it('operator never polls permission state for ordinary non-mirror sessions', async () => {
    // Given a bridge without mirror ids
    const bridge = createMirrorBridge()
    const statusIds: string[] = []
    const transport = fakeTransport({
      nativeMirrorStatus: async (request) => { statusIds.push(request.localSessionId); return statusWithPermission() },
    })
    const controller = new MirrorPermissionController({ transport, bridge, pollMs: 0, getPublisher: () => undefined })
    // When a normal session starts and is watched
    controller.watch('normal-session')
    await controller.pollOnce('normal-session')
    // Then no status route was read and nothing was published
    expect(statusIds).toEqual([])
    controller.dispose()
  })

  it('user seeing a mirror permission card gets the native approval card factory with allow, reject and remember actions', async () => {
    // Given a pending mirror permission with once and always options
    const answered: string[] = []
    const pending = new MirrorPendingPermission({
      sessionId: 'mirror-1',
      profileName: 'Claude',
      permission: {
        requestId: 'p-1',
        title: 'Edit file?',
        summary: 'src/a.ts',
        options: [
          { optionId: 'o-once', name: '', kind: 'allow_once' },
          { optionId: 'o-always', name: '', kind: 'allow_always' },
          { optionId: 'o-reject', name: '', kind: 'reject_once' },
          { optionId: 'o-reject-always', name: '', kind: 'reject_always' },
        ],
      },
      answer: async (optionId) => { answered.push(optionId) },
    })
    const factoryCalls: Array<{ name: string; props: Record<string, unknown> }> = []
    mount(
      <MirrorApprovalPanel
        matched={pending}
        renderFactorySlot={(name, props) => { factoryCalls.push({ name, props }); return <div data-factory="approval" /> }}
      />,
    )
    // When the factory slot renders and its actions are invoked
    expect(factoryCalls[0]?.name).toBe('conversation.approval.card')
    const card = factoryCalls[0]!.props
    expect(card.title).toBe('Edit file?')
    expect(card.description).toBe('src/a.ts')
    await act(async () => { await (card.onAllow as () => Promise<void>)() })
    // Then allow once settled the card and no second answer is accepted
    expect(answered).toEqual(['o-once'])
    expect(pending.answerable).toBe(false)
  })

  it('user seeing a fallback permission card clicks option buttons to answer when the factory is unavailable', async () => {
    // Given a pending permission without renderFactorySlot
    const answered: string[] = []
    const pending = new MirrorPendingPermission({
      sessionId: 'mirror-1',
      profileName: 'agy',
      permission: {
        requestId: 'p-2',
        title: 'Run command',
        options: [
          { optionId: 'yes', name: '允许运行', kind: 'allow_once' },
          { optionId: 'no', name: '不允许', kind: 'reject_once' },
        ],
      },
      answer: async (optionId) => { answered.push(optionId) },
    })
    const view = mount(<MirrorApprovalPanel matched={pending} />)
    // When the user clicks the reject option button
    const buttons = [...view.container.querySelectorAll('button')]
    const rejectButton = buttons.find(button => button.textContent === '不允许') as HTMLButtonElement
    click(rejectButton)
    await flush()
    // Then only that option was answered
    expect(answered).toEqual(['no'])
  })
})
