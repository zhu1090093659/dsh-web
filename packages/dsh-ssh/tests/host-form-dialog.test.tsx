// @vitest-environment jsdom

import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { HostFormDialog } from '../src/client/panel/HostFormDialog.tsx'
import type { SshApi } from '../src/client/api.ts'
import type { HostPayload, SshPanelHostSummary } from '../src/protocol.ts'

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

function makeHost(alias: string, extra: Partial<SshPanelHostSummary> = {}): SshPanelHostSummary {
  return {
    alias,
    host: alias + '.example.com',
    port: 22,
    user: 'root',
    auth: 'key',
    keyReady: true,
    proxyJump: [],
    forwardAgent: false,
    tags: [],
    createdAt: 1,
    updatedAt: 1,
    ...extra,
  }
}

function makeApi(): SshApi {
  return {
    listHosts: vi.fn(async () => []),
    listKeys: vi.fn(async () => []),
    createHost: vi.fn(async (payload: HostPayload) => makeHost(payload.alias ?? 'new-host')),
    updateHost: vi.fn(async (alias: string) => makeHost(alias)),
  } as unknown as SshApi
}

const mountedRoots: { root: ReturnType<typeof createRoot> }[] = []

afterEach(() => {
  for (const { root } of mountedRoots.splice(0)) {
    act(() => { root.unmount() })
  }
  document.body.replaceChildren()
})

function inputOf(container: HTMLElement, text: string): HTMLInputElement {
  const labels = [...container.querySelectorAll('label')].filter(el => el.textContent?.startsWith(text))
  const label = labels.find(el => el.getAttribute('for') !== null) ?? labels[0]
  const input = label?.control ?? label?.querySelector('input')
  if (input == null) throw new Error('field not found: ' + text)
  return input as HTMLInputElement
}

function helpButtonOf(container: HTMLElement, ariaLabel: string): HTMLButtonElement {
  const button = [...container.querySelectorAll<HTMLButtonElement>('button[data-help-hint]')]
    .find(el => el.getAttribute('aria-label') === ariaLabel)
  if (button === undefined) throw new Error('help button not found: ' + ariaLabel)
  return button
}

async function pressEscape(): Promise<void> {
  await act(async () => {
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
  })
}

async function typeInto(input: HTMLInputElement, value: string): Promise<void> {
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set
    setter?.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

async function chooseAuth(container: HTMLElement, label: string): Promise<void> {
  const radio = [...container.querySelectorAll('label')]
    .filter(el => el.textContent?.trim() === label)
    .map(el => el.querySelector('input[type="radio"]') as HTMLInputElement | null)
    .find((input): input is HTMLInputElement => input !== null)
  if (radio === undefined) throw new Error('radio not found: ' + label)
  await act(async () => { radio.click() })
}

const saveButtonOf = (container: HTMLElement): HTMLButtonElement =>
  [...container.querySelectorAll('button')].find(button => button.textContent === '保存') as HTMLButtonElement

async function renderEdit(host: SshPanelHostSummary, api: SshApi, onClose: () => void = () => undefined): Promise<HTMLElement> {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  mountedRoots.push({ root })
  await act(async () => {
    root.render(<HostFormDialog api={api} editing={host} onClose={onClose} onSaved={() => undefined} />)
  })
  return container
}

describe('HostFormDialog editing auth (#1910)', () => {
  it('user switches a key host to SSH Agent with an empty path and the agent auth is submitted', async () => {
    // Given a stored key-auth host opened in the edit dialog
    const api = makeApi()
    const container = await renderEdit(makeHost('build-1'), api)

    // When the user picks SSH Agent and saves without filling the agent path
    await chooseAuth(container, 'SSH Agent')
    await typeInto(inputOf(container, 'Agent 路径'), '')
    await act(async () => { saveButtonOf(container).click() })

    // Then the PATCH still carries an auth block, so the store switches the
    const updateHost = vi.mocked(api.updateHost)
    expect(updateHost.mock.calls.length).toBe(1)
    const payload = updateHost.mock.calls[0]![1]
    expect(payload.auth).toEqual({ kind: 'agent', agentPath: undefined })
    expect('auth' in payload).toBe(true)
  })

  it('user switches a password host to SSH Agent with a path and the path is submitted', async () => {
    // Given a stored password-auth host
    const api = makeApi()
    const container = await renderEdit(makeHost('db-1', { auth: 'password' }), api)

    // When the user picks SSH Agent, types an endpoint, and saves
    await chooseAuth(container, 'SSH Agent')
    await typeInto(inputOf(container, 'Agent 路径'), '/tmp/agent.sock')
    await act(async () => { saveButtonOf(container).click() })

    // Then the endpoint travels with the auth block
    expect(vi.mocked(api.updateHost).mock.calls[0]![1].auth).toEqual({ kind: 'agent', agentPath: '/tmp/agent.sock' })
  })

  it('user leaving the password field empty keeps the stored credential by omitting auth', async () => {
    // Given a stored password-auth host whose secret is never echoed back
    const api = makeApi()
    const container = await renderEdit(makeHost('pw-1', { auth: 'password' }), api)

    // When the user saves without typing a new password
    await act(async () => { saveButtonOf(container).click() })

    // Then the auth block stays omitted, which is how the store preserves it
    expect(vi.mocked(api.updateHost).mock.calls[0]![1].auth).toBeUndefined()
  })

  it('user leaving the key path empty keeps the stored credential by omitting auth', async () => {
    // Given a stored key-auth host
    const api = makeApi()
    const container = await renderEdit(makeHost('key-1'), api)

    // When the user saves without retyping the key path
    await act(async () => { saveButtonOf(container).click() })

    // Then the auth block stays omitted
    expect(vi.mocked(api.updateHost).mock.calls[0]![1].auth).toBeUndefined()
  })

  it('user editing a matching hand-written path gets the managed key selected automatically', async () => {
    // Given a legacy host path equal to a managed key path
    const api = makeApi()
    vi.mocked(api.listKeys).mockResolvedValue([{
      id: 'key-work', name: 'Work key', source: 'path', path: '/keys/work', hasPrivateKey: false, hasPassphrase: true,
      exists: true, usedBy: ['managed-1'], createdAt: 1, updatedAt: 1,
    }])
    const container = await renderEdit(makeHost('managed-1', { keyPath: '/keys/work' }), api)
    // When the managed list loads and the user saves
    const select = container.querySelector('select[aria-label="受管密钥"]') as HTMLSelectElement
    expect(select.value).toBe('key-work')
    await act(async () => { saveButtonOf(container).click() })
    // Then the visual match does not silently replace a legacy host's stored passphrase
    const payload = vi.mocked(api.updateHost).mock.calls[0]![1]
    expect(payload.managedKeyId).toBeUndefined()
    expect(payload.auth).toEqual({ kind: 'key', keyPath: '/keys/work', passphrase: undefined })
  })

  it('user explicitly selecting a managed key sends its transient id and path', async () => {
    // Given a custom-path host and an available managed key
    const api = makeApi()
    vi.mocked(api.listKeys).mockResolvedValue([{
      id: 'key-work', name: 'Work key', source: 'path', path: '/keys/work', hasPrivateKey: false, hasPassphrase: true,
      exists: true, usedBy: [], createdAt: 1, updatedAt: 1,
    }])
    const container = await renderEdit(makeHost('select-1', { keyPath: '/custom/id_rsa' }), api)
    const select = container.querySelector('select[aria-label="受管密钥"]') as HTMLSelectElement
    // When the user actively chooses the managed key and saves
    await act(async () => {
      Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value')?.set?.call(select, 'key-work')
      select.dispatchEvent(new Event('change', { bubbles: true }))
    })
    await act(async () => { saveButtonOf(container).click() })
    // Then the Host resolves the selected credentials without returning the managed passphrase
    const payload = vi.mocked(api.updateHost).mock.calls[0]![1]
    expect(payload.managedKeyId).toBe('key-work')
    expect(payload.auth).toEqual({ kind: 'key', keyPath: '/keys/work', passphrase: undefined })
  })

  it('user editing an unmatched hand-written path keeps it as a custom path', async () => {
    // Given a stored custom path not present in the managed list
    const api = makeApi()
    vi.mocked(api.listKeys).mockResolvedValue([{
      id: 'key-other', name: 'Other', source: 'path', path: '/keys/other', hasPrivateKey: false, hasPassphrase: false,
      exists: false, usedBy: [], createdAt: 1, updatedAt: 1,
    }])
    const container = await renderEdit(makeHost('custom-1', { keyPath: '/custom/id_rsa' }), api)
    // When the list loads and the user saves without changing the selection
    const select = container.querySelector('select[aria-label="受管密钥"]') as HTMLSelectElement
    expect(select.value).toBe('')
    expect(inputOf(container, '私钥路径').value).toBe('/custom/id_rsa')
    await act(async () => { saveButtonOf(container).click() })
    // Then the original path is preserved and no managed id is invented
    const payload = vi.mocked(api.updateHost).mock.calls[0]![1]
    expect(payload.managedKeyId).toBeUndefined()
    expect(payload.auth).toEqual({ kind: 'key', keyPath: '/custom/id_rsa', passphrase: undefined })
  })

  it('user hint no longer claims an empty agent path keeps the previous auth kind', async () => {
    // Given the edit dialog of any host
    const api = makeApi()
    const container = await renderEdit(makeHost('hint-1'), api)

    // When the dialog renders before the auth help tooltip is opened
    const inlineText = container.textContent ?? ''

    // Then the credential-keeping explanation is not part of the inline form text
    expect(inlineText).not.toContain('Agent 路径留空是合法的自动检测')
    expect(inlineText).not.toContain('密钥/密码/Agent 留空')

    // When the user opens the auth label help tooltip
    await act(async () => { helpButtonOf(container, '? 认证方式').click() })
    const tooltipText = document.querySelector('[role="tooltip"]')?.textContent ?? ''

    // Then the copy says an empty agent path is auto-detect, not "keep the previous auth kind"
    expect(tooltipText).toContain('Agent 路径留空是合法的自动检测')
    expect(tooltipText).not.toContain('密钥/密码/Agent 留空')
  })

  it('user clearing description, environment, and location on an edited host submits empty strings so PATCH clears them', async () => {
    // Given an existing host with non-empty description, environment, and location
    const api = makeApi()
    const container = await renderEdit(makeHost('clear-1', {
      description: 'old desc',
      environment: 'staging',
      location: 'dc-1',
    }), api)

    // When the user clears those three fields and saves
    await typeInto(inputOf(container, '备注'), '   ')
    await typeInto(inputOf(container, '环境'), '')
    await typeInto(inputOf(container, '位置'), ' ')
    await act(async () => { saveButtonOf(container).click() })

    // Then the PATCH payload submits explicit empty strings rather than undefined
    const payload = vi.mocked(api.updateHost).mock.calls[0]![1]
    expect(payload.description).toBe('')
    expect(payload.environment).toBe('')
    expect(payload.location).toBe('')
  })

  it('user opens long field hints from label-adjacent help buttons without focusing or changing inputs', async () => {
    // Given the edit dialog of a host with an onClose spy
    const api = makeApi()
    const onClose = vi.fn()
    const container = await renderEdit(makeHost('build-1'), api, onClose)

    // When the dialog renders before any tooltip is opened
    const aliasHelp = helpButtonOf(container, '? 别名')
    const aliasLabel = [...container.querySelectorAll('label')].find(el => el.textContent === '别名') as HTMLLabelElement
    const aliasInput = inputOf(container, '别名')

    // Then help triggers stay outside labels and other buttons while labels still target inputs
    expect(aliasHelp.closest('label')).toBeNull()
    expect(aliasHelp.parentElement?.closest('button')).toBeNull()
    expect(aliasLabel.htmlFor).toBe(aliasInput.id)
    expect(aliasLabel.control).toBe(aliasInput)
    expect(container.textContent).not.toContain('小写字母、数字与单连字符')
    expect(container.textContent).not.toContain('逗号分隔的本地主机别名')
    expect(container.textContent).not.toContain('与跳板机别名互斥')

    // When the user clicks the alias help button
    await act(async () => { aliasHelp.click() })

    // Then only the alias tooltip opens and the input is neither focused nor modified
    expect(document.querySelectorAll('[role="tooltip"]')).toHaveLength(1)
    expect(document.querySelector('[role="tooltip"]')?.textContent).toContain('小写字母、数字与单连字符')
    expect(document.activeElement === aliasInput).toBe(false)

    // When the user presses Escape with the alias tooltip open
    await pressEscape()

    // Then only the tooltip closes and the host dialog stays mounted
    expect(document.querySelectorAll('[role="tooltip"]')).toHaveLength(0)
    expect(onClose).not.toHaveBeenCalled()
    expect(container.querySelectorAll('[role="dialog"]')).toHaveLength(1)

    // When the user opens the jump host help and then the ProxyCommand help
    await act(async () => { helpButtonOf(container, '? 跳板机别名').click() })
    const jumpTooltip = document.querySelector('[role="tooltip"]')?.textContent ?? ''
    await pressEscape()
    await act(async () => { helpButtonOf(container, '? ProxyCommand').click() })
    const proxyCommandTooltip = document.querySelector('[role="tooltip"]')?.textContent ?? ''

    // Then each tooltip carries its own field explanation
    expect(jumpTooltip).toContain('逗号分隔的本地主机别名')
    expect(jumpTooltip).toContain('按顺序连接')
    expect(proxyCommandTooltip).toContain('与跳板机别名互斥')
    expect(document.querySelectorAll('[role="tooltip"]')).toHaveLength(1)
  })

  it('user finds password, agent path, format examples and forwarding notes in tooltips instead of inline', async () => {
    // Given the edit dialog of a password-auth host
    const api = makeApi()
    const container = await renderEdit(makeHost('pw-hint', { auth: 'password' }), api)

    // When the password help button is opened
    await act(async () => { helpButtonOf(container, '? 密码').click() })
    const passwordTooltip = document.querySelector('[role="tooltip"]')?.textContent ?? ''

    // Then the keychain encryption explanation lives in the tooltip, not inline
    expect(passwordTooltip).toContain('使用系统钥匙串中的主密钥加密后保存，配置文件只存密文')
    expect(container.textContent).not.toContain('使用系统钥匙串中的主密钥加密后保存')
    await pressEscape()

    // When the user switches to SSH Agent and opens its path help button
    await chooseAuth(container, 'SSH Agent')
    expect(container.textContent).not.toContain('留空自动检测（SSH_AUTH_SOCK')
    await act(async () => { helpButtonOf(container, '? Agent 路径').click() })
    const agentTooltip = document.querySelector('[role="tooltip"]')?.textContent ?? ''
    await pressEscape()

    // Then the auto-detect details are in the tooltip
    expect(agentTooltip).toContain('留空自动检测（SSH_AUTH_SOCK')
    expect(agentTooltip).toContain('命名管道')

    // When the user switches back to key auth to inspect format examples and forwarding notes
    await chooseAuth(container, '密钥')

    // Then short examples and forwarding notes live behind their label help buttons
    expect(container.textContent).not.toContain('如 ~/.ssh/id_ed25519')
    expect(container.textContent).not.toContain('逗号分隔')
    expect(container.textContent).not.toContain('如 development / production')
    expect(container.textContent).not.toContain('远端可用本机私钥签名。仅对可信主机开启')
    const examples: Array<[string, string]> = [
      ['? 私钥路径', '如 ~/.ssh/id_ed25519'],
      ['? 标签', '逗号分隔'],
      ['? 环境', '如 development / production'],
      ['? 启用 Agent 转发', '远端可用本机私钥签名。仅对可信主机开启'],
    ]
    for (const [label, expected] of examples) {
      await act(async () => { helpButtonOf(container, label).click() })
      expect(document.body.querySelector('[role="tooltip"]')?.textContent).toContain(expected)
      await pressEscape()
    }
  })

  it('user sees managed and custom key hints switch inside one tooltip', async () => {
    // Given a host with a custom key path and one managed key in the list
    const api = makeApi()
    vi.mocked(api.listKeys).mockResolvedValue([{
      id: 'key-work', name: 'Work key', source: 'path', path: '/keys/work', hasPrivateKey: false, hasPassphrase: true,
      exists: true, usedBy: [], createdAt: 1, updatedAt: 1,
    }])
    const container = await renderEdit(makeHost('custom-hint', { keyPath: '/custom/id_rsa' }), api)
    const select = container.querySelector('select[aria-label="受管密钥"]') as HTMLSelectElement

    // When the custom key tooltip is opened before any managed key is chosen
    expect(container.textContent).not.toContain('手动填写路径；编辑时口令留空保留原值')
    expect(container.textContent).not.toContain('不会向浏览器回读任何密钥材料')
    await act(async () => { helpButtonOf(container, '? 受管密钥').click() })
    const customTooltip = document.querySelector('[role="tooltip"]')?.textContent ?? ''
    await pressEscape()

    // Then it shows the custom-path explanation
    expect(customTooltip).toContain('手动填写路径；编辑时口令留空保留原值')

    // When the user selects a managed key and reopens the same help button
    await act(async () => {
      Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value')?.set?.call(select, 'key-work')
      select.dispatchEvent(new Event('change', { bubbles: true }))
    })
    await act(async () => { helpButtonOf(container, '? 受管密钥').click() })
    const managedTooltip = document.querySelector('[role="tooltip"]')?.textContent ?? ''

    // Then the tooltip content switches to the managed-key resolution explanation
    expect(managedTooltip).toContain('不会向浏览器回读任何密钥材料')
    expect(managedTooltip).not.toContain('手动填写路径；编辑时口令留空保留原值')
  })

  it('user sees a managed key list load failure inline as an error rather than inside a tooltip', async () => {
    // Given a host dialog whose managed key list request fails
    const api = makeApi()
    vi.mocked(api.listKeys).mockRejectedValue(new Error('keyring offline'))
    const container = await renderEdit(makeHost('key-err'), api)

    // When the rejected list request settles
    await act(async () => { await Promise.resolve() })

    // Then the key list failure stays inline with error styling and outside tooltips
    expect(container.textContent).toContain('受管密钥列表读取失败')
    expect(container.textContent).toContain('keyring offline')
    const errorNode = [...container.querySelectorAll('span')].find(el => el.className.includes('formError'))
    expect(errorNode?.textContent ?? '').toContain('受管密钥列表读取失败')
    expect(document.querySelectorAll('[role="tooltip"]')).toHaveLength(0)
  })
})

describe('HostFormDialog remaining field hints', () => {
  it('user opens key path, agent forward, environment and tag hints from help buttons outside labels', async () => {
    // Given a key-auth host edit dialog
    const container = await renderEdit(makeHost('hint-host'), makeApi())
    const cases = [
      ['? 私钥路径', '如 ~/.ssh/id_ed25519'],
      ['? 启用 Agent 转发', '把本机 SSH Agent 转发到该主机（等价 ssh -A）：远端可用本机私钥签名。仅对可信主机开启。'],
      ['? 环境', '如 development / production'],
      ['? 标签', '逗号分隔'],
    ] as const

    for (const [label, hint] of cases) {
      // Then each hint is absent from inline text and its trigger is not nested in a label
      expect(container.textContent).not.toContain(hint)
      const btn = helpButtonOf(container, label)
      expect(btn.closest('label')).toBeNull()

      // When opening its help bubble
      await act(async () => { btn.click() })
      // Then the bubble carries the original hint text
      expect(document.body.querySelector('[role="tooltip"]')?.textContent).toBe(hint)
      await pressEscape()
    }

    // And the labelled inputs still resolve through htmlFor
    expect(inputOf(container, '私钥路径').tagName).toBe('INPUT')
    expect(inputOf(container, '环境').tagName).toBe('INPUT')
    expect(inputOf(container, '标签').tagName).toBe('INPUT')
  })
})
