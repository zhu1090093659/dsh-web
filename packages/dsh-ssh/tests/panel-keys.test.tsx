// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { KeysTab } from '../src/client/panel/KeysTab.tsx'
import type { SshApi } from '../src/client/api.ts'
import type { SshKeySummary } from '../src/protocol.ts'

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const roots: Root[] = []
afterEach(() => {
  for (const root of roots.splice(0)) act(() => { root.unmount() })
  document.body.replaceChildren()
  vi.restoreAllMocks()
})

const referenced: SshKeySummary = {
  id: 'key-work', name: 'Work key', source: 'path', path: '/keys/work', hasPrivateKey: false, hasPassphrase: true,
  exists: false, usedBy: ['web-01', 'db-01'], note: 'shared', createdAt: 1, updatedAt: 1,
}

function fakeApi(keys: SshKeySummary[] = [referenced]): SshApi {
  return {
    listKeys: vi.fn(async () => keys),
    createKey: vi.fn(async () => referenced),
    updateKey: vi.fn(async () => referenced),
    deleteKey: vi.fn(async () => undefined),
  } as unknown as SshApi
}

async function renderKeys(api: SshApi, confirmAction?: (message: string) => boolean): Promise<HTMLElement> {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  roots.push(root)
  await act(async () => { root.render(<KeysTab api={api} confirmAction={confirmAction} />) })
  return container
}

function button(container: HTMLElement, text: string): HTMLButtonElement {
  const found = [...container.querySelectorAll('button')].find(candidate => candidate.textContent === text)
  if (found === undefined) throw new Error('button not found: ' + text)
  return found as HTMLButtonElement
}

function field(container: HTMLElement, label: string): HTMLInputElement {
  const labels = [...container.querySelectorAll('label')].filter(candidate => candidate.textContent?.startsWith(label))
  const labelElement = labels.find(candidate => candidate.getAttribute('for') !== null) ?? labels[0]
  const input = labelElement?.control ?? labelElement?.querySelector('input')
  if (input == null) throw new Error('field not found: ' + label)
  return input as HTMLInputElement
}

function helpButton(container: HTMLElement, ariaLabel: string): HTMLButtonElement {
  const found = [...container.querySelectorAll<HTMLButtonElement>('button[data-help-hint]')]
    .find(candidate => candidate.getAttribute('aria-label') === ariaLabel)
  if (found === undefined) throw new Error('help button not found: ' + ariaLabel)
  return found
}

async function pressEscape(): Promise<void> {
  await act(async () => {
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
  })
}

async function type(input: HTMLInputElement, value: string): Promise<void> {
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set?.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

describe('SSH managed keys tab (#2069)', () => {
  it('user sees path existence and the hosts referencing each key', async () => {
    // Given a managed key referenced by two hosts whose file is missing
    const api = fakeApi()
    // When the keys tab renders
    const container = await renderKeys(api)
    // Then the security-relevant metadata is visible without a passphrase value
    expect(container.textContent).toContain('Work key')
    expect(container.textContent).toContain('/keys/work')
    expect(container.textContent).toContain('文件不存在')
    expect(container.textContent).toContain('2 台：web-01, db-01')
    expect(container.textContent).not.toContain('secret')
  })

  it('user creates a managed path and optional passphrase through the dialog', async () => {
    // Given an empty managed-key list and the add dialog
    const api = fakeApi([])
    const container = await renderKeys(api)
    await act(async () => { button(container, '新增密钥').click() })
    await type(field(container, '名称'), 'Deploy key')
    await type(field(container, '私钥路径'), '/keys/deploy')
    await type(field(container, '密钥口令'), 'new-secret')
    // When the user saves
    await act(async () => { button(container, '保存').click() })
    // Then the API receives only the intended managed record fields
    expect(vi.mocked(api.createKey).mock.calls[0]![0]).toEqual({
      name: 'Deploy key', source: 'path', path: '/keys/deploy', note: '', passphrase: 'new-secret',
    })
  })

  it('user imports a private-key body without sending a path', async () => {
    // Given the add dialog switched to importing a private-key body
    const api = fakeApi([])
    const container = await renderKeys(api)
    await act(async () => { button(container, '新增密钥').click() })
    await type(field(container, '名称'), 'Imported key')
    const importLabel = [...container.querySelectorAll('label')].find(candidate => candidate.textContent === '导入私钥正文')
    const importInput = importLabel?.querySelector<HTMLInputElement>('input')
    if (importInput === undefined || importInput === null) throw new Error('import source radio not found')
    await act(async () => { importInput.click() })
    const textarea = container.querySelector('textarea') as HTMLTextAreaElement
    await act(async () => {
      Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')?.set?.call(textarea, '-----BEGIN OPENSSH PRIVATE KEY-----\nfixture\n-----END OPENSSH PRIVATE KEY-----')
      textarea.dispatchEvent(new Event('input', { bubbles: true }))
    })

    // When the user saves
    await act(async () => { button(container, '保存').click() })

    // Then the body is submitted and no path is invented
    expect(vi.mocked(api.createKey).mock.calls[0]![0]).toMatchObject({
      name: 'Imported key', source: 'inline', privateKey: expect.stringContaining('BEGIN OPENSSH PRIVATE KEY'),
    })
    expect(vi.mocked(api.createKey).mock.calls[0]![0]).not.toHaveProperty('path')
  })

  it('user editing a referenced key sees its host aliases before any write', async () => {
    // Given a referenced key and an operator who cancels the first warning
    const api = fakeApi()
    const confirm = vi.fn((_message: string) => false).mockReturnValueOnce(false).mockReturnValueOnce(true)
    const container = await renderKeys(api, confirm)
    await act(async () => { button(container, '编辑').click() })
    // When save is attempted, cancelled, and then confirmed
    // When save is attempted, cancelled, and then confirmed
    await act(async () => { button(container, '保存').click() })
    expect(vi.mocked(api.updateKey)).not.toHaveBeenCalled()
    await act(async () => { button(container, '保存').click() })
    expect(confirm.mock.calls[0]![0]).toContain('web-01, db-01')
    expect(vi.mocked(api.updateKey)).toHaveBeenCalledOnce()
  })

  it('user deleting a referenced key is told that hosts and key files stay intact', async () => {
    // Given a referenced managed key
    const api = fakeApi()
    const confirm = vi.fn((_message: string) => false)
    const container = await renderKeys(api, confirm)
    // When the user opens the delete confirmation and cancels
    await act(async () => { button(container, '删除').click() })
    // Then it names the hosts and no deletion request is sent
    expect(confirm.mock.calls[0]![0]).toContain('web-01, db-01')
    expect(confirm.mock.calls[0]![0]).toContain('保留')
    expect(vi.mocked(api.deleteKey)).not.toHaveBeenCalled()
  })

  it('user opens key field hints from help buttons while empty state and errors stay inline', async () => {
    // Given an empty managed-key list so the empty-state guidance renders
    const api = fakeApi([])
    const container = await renderKeys(api)

    // Then the empty-state guidance stays visible inline
    expect(container.textContent).toContain('尚未登记密钥')

    // When the add dialog opens before any help tooltip is clicked
    await act(async () => { button(container, '新增密钥').click() })

    // Then path and passphrase explanations do not occupy inline form text
    expect(container.textContent).not.toContain('只检查文件元数据，不读取私钥内容')
    expect(container.textContent).not.toContain('可选口令，使用系统钥匙串主密钥加密保存')

    // When the user clicks the key path help button
    const pathHelp = helpButton(container, '? 私钥路径')
    await act(async () => { pathHelp.click() })

    // Then the path hint opens in a body tooltip and the label still targets the path input
    expect(pathHelp.closest('label')).toBeNull()
    expect(document.querySelector('[role="tooltip"]')?.textContent).toContain('只检查文件元数据，不读取私钥内容')
    const pathLabel = [...container.querySelectorAll('label')].find(el => el.textContent === '私钥路径') as HTMLLabelElement
    expect(pathLabel.htmlFor).toBe(field(container, '私钥路径').id)
    await pressEscape()
    expect(document.querySelectorAll('[role="tooltip"]')).toHaveLength(0)

    // When the user opens the passphrase help tooltip
    await act(async () => { helpButton(container, '? 密钥口令').click() })

    // Then the passphrase encryption hint appears in the tooltip
    expect(document.querySelector('[role="tooltip"]')?.textContent).toContain('可选口令，使用系统钥匙串主密钥加密保存')
    await pressEscape()

    // When the user submits an invalid empty form
    await act(async () => { button(container, '保存').click() })

    // Then the validation error stays inline in the dialog
    expect(container.textContent).toContain('请填写密钥名称与本机私钥路径。')
    expect(container.querySelectorAll('[role="dialog"]')).toHaveLength(1)
  })

  it('user sees the private-key hint switch between stored and new keys inside the tooltip', async () => {
    // Given a stored inline private key that reports hasPrivateKey
    const stored: SshKeySummary = {
      id: 'key-inline', name: 'Inline key', source: 'inline', hasPrivateKey: true, hasPassphrase: false,
      exists: true, usedBy: [], createdAt: 1, updatedAt: 1,
    }
    const container = await renderKeys(fakeApi([stored]))

    // When the user opens edit on the stored inline key and clicks its help button
    await act(async () => { button(container, '编辑').click() })
    const editDialog = container.querySelector('[role="dialog"]') as HTMLElement
    expect(editDialog.textContent).not.toContain('已保存的私钥不会回显')
    await act(async () => { helpButton(editDialog, '? 私钥正文').click() })
    const storedTooltip = document.querySelector('[role="tooltip"]')?.textContent ?? ''
    await pressEscape()

    // Then the tooltip explains the stored key is never echoed and blank preserves it
    expect(storedTooltip).toContain('已保存的私钥不会回显；留空保留，粘贴新内容则替换')

    // When the user closes the edit dialog, opens create, switches to import body, and opens its help tooltip
    await act(async () => { button(container, '取消').click() })
    await act(async () => { button(container, '新增密钥').click() })
    const createDialog = container.querySelector('[role="dialog"]') as HTMLElement
    const importLabel = [...createDialog.querySelectorAll('label')].find(el => el.textContent === '导入私钥正文')
    const importInput = importLabel?.querySelector<HTMLInputElement>('input')
    if (importInput == null) throw new Error('import source radio not found')
    await act(async () => { importInput.click() })
    expect(createDialog.textContent).not.toContain('正文只用于本次提交')
    await act(async () => { helpButton(createDialog, '? 私钥正文').click() })
    const createTooltip = document.querySelector('[role="tooltip"]')?.textContent ?? ''

    // Then a brand-new import shows the one-time submission explanation instead
    expect(createTooltip).toContain('粘贴 PEM / OpenSSH 私钥，或选择文件；正文只用于本次提交')
    expect(createTooltip).not.toContain('已保存的私钥不会回显')
  })
})
