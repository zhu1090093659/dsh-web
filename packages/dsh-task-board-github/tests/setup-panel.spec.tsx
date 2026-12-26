// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { GitHubProxyStatus as GitHubProxySummary, GitHubSetupSummary } from '../src/core/setup.ts'
import type { GitHubRepoConfig } from '../src/core/types.ts'
import { GitHubSetupPanel } from '../src/client/SetupPanel.tsx'
import type { GitHubSetupApi } from '../src/client/setup-api.ts'
import { t, zh } from '../src/client/locales.ts'

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const roots: Root[] = []

beforeEach(() => { document.documentElement.lang = 'zh' })

afterEach(() => {
  for (const root of roots.splice(0)) {
    act(() => { root.unmount() })
  }
  document.body.replaceChildren()
})

function resolveProxy(mode: GitHubProxySummary['mode'], url: string): GitHubProxySummary {
  if (mode === 'direct') return { mode, url }
  if (mode === 'custom' && url !== '') {
    const dialed = /^[a-z][a-z0-9+.-]*:\/\//i.test(url) ? url : 'http://' + url
    return { mode, url, effective: dialed, source: 'custom' }
  }
  return { mode, url, effective: 'http://127.0.0.1:7890', source: 'system' }
}

function apiDouble(initial: GitHubRepoConfig[] = []) {
  const calls: string[] = []
  let repositories = [...initial]
  let credential: GitHubSetupSummary['credential'] = { configured: false, writable: true, envName: 'GITHUB_TOKEN' }
  let proxy: GitHubSetupSummary['proxy'] = { mode: 'auto', url: '' }
  const api: GitHubSetupApi = {
    status: async () => { calls.push('status'); return { credential, repositories: [...repositories], running: true, settingsWritable: true, proxy } },
    test: async () => {
      calls.push('test')
      return {
        ok: true,
        login: 'octocat',
        credential,
        checks: [{ owner: 'deepseek-ai', repository: 'dsh-web', ok: true, message: '3 open issues carry the "dsh" label' }],
      }
    },
    setCredential: async (token) => {
      calls.push('setCredential ' + token)
      credential = { configured: true, writable: true, envName: 'GITHUB_TOKEN', source: 'store' }
      return { credential, repositories: [...repositories], running: true, settingsWritable: true, proxy }
    },
    clearCredential: async () => {
      calls.push('clearCredential')
      credential = { configured: false, writable: true, envName: 'GITHUB_TOKEN' }
      return { credential, repositories: [...repositories], running: true, settingsWritable: true, proxy }
    },
    listRepositories: async () => [...repositories],
    writeRepositories: async (value) => {
      calls.push('writeRepositories')
      repositories = [...value]
      return repositories
    },
    setProxy: async (value) => {
      calls.push('setProxy ' + value.mode + ' ' + value.url)
      proxy = resolveProxy(value.mode, value.url)
      return { credential, repositories: [...repositories], running: true, settingsWritable: true, proxy }
    },
  }
  return { api, calls, list: () => repositories, proxy: () => proxy, setProxyState: (next: GitHubSetupSummary['proxy']) => { proxy = next } }
}

async function renderPanel(api: GitHubSetupApi): Promise<HTMLElement> {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  roots.push(root)
  await act(async () => { root.render(<GitHubSetupPanel t={t} api={api} />) })
  return container
}

function type(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
  act(() => {
    setter?.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

function button(container: HTMLElement, text: string): HTMLButtonElement {
  const found = Array.from(container.querySelectorAll('button')).find(candidate => candidate.textContent === text)
  if (found === undefined) throw new Error('button not found: ' + text)
  return found
}

function repositoriesToggle(container: HTMLElement): HTMLButtonElement {
  const found = container.querySelector('[data-dsh-part="github-repositories"] button[aria-expanded]')
  if (found === null) throw new Error('the repository disclosure did not render')
  return found as HTMLButtonElement
}

function repositoriesRegion(container: HTMLElement): HTMLElement | null {
  const id = repositoriesToggle(container).getAttribute('aria-controls')
  if (id === null) throw new Error('the toggle names no controlled region')
  return document.getElementById(id)
}

async function expandRepositories(container: HTMLElement): Promise<void> {
  await act(async () => { repositoriesToggle(container).click() })
}

function tokenInput(container: HTMLElement): HTMLInputElement {
  const input = container.querySelector('[data-dsh-part="github-token"]')
  if (input === null) throw new Error('the token input did not render')
  return input as HTMLInputElement
}

function proxyModeSelect(container: HTMLElement): HTMLSelectElement {
  const select = container.querySelector('[data-dsh-part="github-proxy-mode"]')
  if (select === null) throw new Error('the proxy mode select did not render')
  return select as HTMLSelectElement
}

function proxyUrlInput(container: HTMLElement): HTMLInputElement | null {
  const input = container.querySelector('[data-dsh-part="github-proxy-url"]')
  return input === null ? null : input as HTMLInputElement
}

function proxyEffectiveLine(container: HTMLElement): HTMLElement {
  const line = container.querySelector('[data-dsh-part="github-proxy-effective"]')
  if (line === null) throw new Error('the effective-proxy line did not render')
  return line as HTMLElement
}

function choose(select: HTMLSelectElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set
  setter?.call(select, value)
  select.dispatchEvent(new Event('change', { bubbles: true }))
}

describe('GitHub setup panel', () => {
  it('operator opening an unconfigured integration is told the credential is missing and gets the paste box', async () => {
    // Given a deployment with no credential and no repository
    const { api } = apiDouble()

    // When the panel renders
    const container = await renderPanel(api)

    // Then the credential line explains what is missing, the paste box and the
    const text = container.textContent ?? ''
    expect(text).toContain(zh['summary.title'])
    expect(text).toContain(zh['setup.credentialMissing'].replace('{name}', 'GITHUB_TOKEN'))
    expect(text).toContain(zh['setup.repositoriesEmpty'])
    expect(tokenInput(container).type).toBe('password')
    expect(tokenInput(container).placeholder).toBe(zh['setup.tokenPlaceholder'])
  })

  it('operator sees the repository list collapsed until the disclosure opens it, and can collapse it again', async () => {
    // Given a deployment already syncing two repositories, one of them with
    const { api } = apiDouble([
      { owner: 'deepseek-ai', repository: 'dsh-web', inclusionLabel: 'dsh', assignee: '@me' },
      { owner: 'other', repository: 'thing', includeUnassigned: true },
    ])

    // When the panel renders
    const container = await renderPanel(api)

    // Then the disclosure is collapsed, counts what is behind it, and neither a
    const toggle = repositoriesToggle(container)
    const heading = zh['setup.repositoriesCount'].replace('{count}', '2')
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expect(toggle.textContent).toBe(heading)
    expect(toggle.getAttribute('aria-label')).toBe(zh['setup.repositoriesExpand'] + ': ' + heading)
    expect(container.querySelector('[data-dsh-part="github-repository"]')).toBeNull()
    expect(container.querySelector('[data-dsh-part="github-repository-input"]')).toBeNull()

    await expandRepositories(container)

    const open = repositoriesToggle(container)
    expect(open.getAttribute('aria-expanded')).toBe('true')
    expect(open.textContent).toBe(heading)
    expect(open.getAttribute('aria-label')).toBe(zh['setup.repositoriesCollapse'] + ': ' + heading)
    if (repositoriesRegion(container) === null) throw new Error('the disclosed region did not render')
    const regionText = repositoriesRegion(container)?.textContent ?? ''
    expect(regionText).toContain('deepseek-ai/dsh-web')
    expect(regionText).toContain('dsh')
    expect(regionText).toContain(zh['setup.assigneeChip'].replace('{login}', '@me'))
    expect(regionText).toContain(zh['setup.unassignedChip'])
    expect(container.querySelectorAll('[data-dsh-part="github-repository"]')).toHaveLength(2)
    expect(container.querySelector('[data-dsh-part="github-repository-input"]')).toBeInstanceOf(HTMLInputElement)

    await expandRepositories(container)

    const collapsed = repositoriesToggle(container)
    expect(collapsed.getAttribute('aria-expanded')).toBe('false')
    expect(collapsed.getAttribute('aria-label')).toBe(zh['setup.repositoriesExpand'] + ': ' + heading)
    expect(repositoriesRegion(container)).toBeNull()
    expect(container.querySelector('[data-dsh-part="github-repository"]')).toBeNull()
    expect(container.querySelector('[data-dsh-part="github-repository-input"]')).toBeNull()
  })

  it('operator pasting a token stores it through the same-origin API and sees the credential configured', async () => {
    // Given a rendered panel with no credential
    const { api, calls } = apiDouble()
    const container = await renderPanel(api)

    // When the operator pastes a token and saves it
    type(tokenInput(container), 'ghp_pasted_token')
    await act(async () => { button(container, zh['setup.tokenSave']).click() })

    // Then the token reached the setup API once and the status now reads configured
    expect(calls).toContain('setCredential ghp_pasted_token')
    expect(container.textContent).toContain(zh['setup.credentialConfigured'].replace('{name}', 'GITHUB_TOKEN').replace('{source}', 'store'))
    expect(tokenInput(container).value).toBe('')
  })

  it('operator adding a repository writes the list and clears the input', async () => {
    // Given a rendered panel with no repository
    const { api, calls, list } = apiDouble()
    const container = await renderPanel(api)

    // When the operator opens the list, types a repository and adds it
    await expandRepositories(container)
    const input = container.querySelector('[data-dsh-part="github-repository-input"]') as HTMLInputElement
    type(input, 'https://github.com/deepseek-ai/dsh-web')
    await act(async () => { button(container, zh['setup.repositoryAdd']).click() })

    // Then the Host stored exactly that repository and the row is on screen
    expect(calls).toContain('writeRepositories')
    expect(list()).toEqual([{ owner: 'deepseek-ai', repository: 'dsh-web' }])
    expect(container.textContent).toContain('deepseek-ai/dsh-web')
    expect(input.value).toBe('')
  })

  it('operator can hand a new repository the assignee channel from the same row', async () => {
    // Given a rendered panel with no repository
    const { api, list } = apiDouble()
    const container = await renderPanel(api)

    // When the operator opens the list, then types a repository plus an assignee
    // When the operator opens the list, then types a repository plus an assignee
    await expandRepositories(container)
    const input = container.querySelector('[data-dsh-part="github-repository-input"]') as HTMLInputElement
    const assignee = container.querySelector('[data-dsh-part="github-repository-assignee-input"]') as HTMLInputElement
    type(input, 'deepseek-ai/dsh-web')
    type(assignee, '@me')
    await act(async () => { button(container, zh['setup.repositoryAdd']).click() })

    expect(list()).toEqual([{ owner: 'deepseek-ai', repository: 'dsh-web', assignee: '@me' }])
    expect(container.querySelector('[data-dsh-part="github-repository-assignee"]')?.textContent)
      .toBe(zh['setup.assigneeChip'].replace('{login}', '@me'))
  })

  it('operator reads a bare assignee login as a handle and removes a row by its icon action', async () => {
    // Given a repository whose assignee is stored without the @ prefix
    const { api } = apiDouble([{ owner: 'deepseek-ai', repository: 'dsh-web', assignee: 'octocat' }])
    const container = await renderPanel(api)

    // When the operator opens the list
    await expandRepositories(container)

    // Then the assignee chip reads as a handle, and the remove action is an
    expect(container.querySelector('[data-dsh-part="github-repository-assignee"]')?.textContent).toBe('@octocat')
    const remove = container.querySelector('[data-dsh-part="github-repository-remove"]') as HTMLButtonElement
    expect(remove.getAttribute('aria-label')).toBe(zh['setup.repositoryRemove'])
    expect(remove.textContent).toBe('')
  })

  it('operator adding the same repository twice is told instead of silently getting one row', async () => {
    // Given a configuration that already carries the repository
    const { api, calls } = apiDouble([{ owner: 'deepseek-ai', repository: 'dsh-web' }])
    const container = await renderPanel(api)

    // When the same repository is typed again
    await expandRepositories(container)
    const input = container.querySelector('[data-dsh-part="github-repository-input"]') as HTMLInputElement
    type(input, 'deepseek-ai/dsh-web')
    await act(async () => { button(container, zh['setup.repositoryAdd']).click() })

    // Then the refusal is shown and nothing was written
    expect(container.textContent).toContain('already configured')
    expect(calls.filter(call => call === 'writeRepositories')).toHaveLength(0)
  })

  it('operator removing a repository writes the remaining list', async () => {
    // Given two configured repositories
    const { api, calls, list } = apiDouble([{ owner: 'deepseek-ai', repository: 'dsh-web' }, { owner: 'other', repository: 'thing' }])
    const container = await renderPanel(api)

    // When the operator opens the list and removes one of them
    await expandRepositories(container)
    const rows = Array.from(container.querySelectorAll('[data-dsh-part="github-repository"]'))
    expect(rows).toHaveLength(2)
    const remove = rows[1]!.querySelector('[data-dsh-part="github-repository-remove"]') as HTMLButtonElement
    await act(async () => { remove.click() })

    // Then only the other repository is stored
    expect(calls).toContain('writeRepositories')
    expect(list()).toEqual([{ owner: 'deepseek-ai', repository: 'dsh-web' }])
  })

  it('operator collecting an unassigned backlog flips the channel on the row it clicked', async () => {
    // Given one configured repository that does not yet take unassigned issues
    const { api, list } = apiDouble([{ owner: 'deepseek-ai', repository: 'dsh-web' }])
    const container = await renderPanel(api)

    // When the operator opens the list and presses that row's take-unassigned button
    await expandRepositories(container)
    const toggle = container.querySelector('[data-dsh-part="github-repository-unassigned-toggle"]') as HTMLButtonElement
    expect(toggle.getAttribute('aria-pressed')).toBe('false')
    await act(async () => { toggle.click() })

    // Then the stored repository carries the flag and the row says so
    expect(list()).toEqual([{ owner: 'deepseek-ai', repository: 'dsh-web', includeUnassigned: true }])
    const after = container.querySelector('[data-dsh-part="github-repository-unassigned-toggle"]') as HTMLButtonElement
    expect(after.getAttribute('aria-pressed')).toBe('true')
    expect(container.querySelector('[data-dsh-part="github-repository-unassigned"]')?.textContent).toBe(zh['setup.unassignedChip'])
  })

  it('operator testing the connection sees the authenticated account and each repository check', async () => {
    // Given a configured repository
    const { api } = apiDouble([{ owner: 'deepseek-ai', repository: 'dsh-web' }])
    const container = await renderPanel(api)

    // When the operator runs the test
    await act(async () => { button(container, zh['setup.test']).click() })

    // Then the account and the per-repository outcome are on screen
    const text = container.textContent ?? ''
    expect(text).toContain(zh['setup.testLogin'].replace('{login}', 'octocat'))
    expect(text).toContain('deepseek-ai/dsh-web')
    expect(text).toContain('3 open issues')
  })

  it('operator on a page that cannot reach the host API is told so instead of seeing an empty form', async () => {
    // Given an API whose status read fails
    const failing: GitHubSetupApi = {
      ...apiDouble().api,
      status: async () => { throw new Error('Failed to fetch') },
    }

    // When the panel renders
    const container = await renderPanel(failing)

    // Then the failure is reported with its reason
    expect(container.textContent).toContain('Failed to fetch')
    expect(container.textContent).toContain(zh['summary.title'])
  })
})


describe('GitHub setup panel network proxy', () => {
  it('operator on auto is told which proxy the Host detected', async () => {
    // Given a deployment whose auto mode resolved the machine system proxy
    const double = apiDouble()
    double.setProxyState({ mode: 'auto', url: '', effective: 'http://127.0.0.1:7890', source: 'system' })

    // When the panel renders
    const container = await renderPanel(double.api)

    // Then the detected line names the proxy and where it came from, and the
    const line = proxyEffectiveLine(container).textContent ?? ''
    expect(line).toContain('http://127.0.0.1:7890')
    expect(line).toContain(zh['setup.proxySourceSystem'])
    expect(proxyModeSelect(container).value).toBe('auto')
    expect(proxyUrlInput(container)).toBeNull()
  })

  it('operator on auto with nothing detected is told the requests go direct', async () => {
    // Given a deployment where nothing resolved a proxy
    const { api } = apiDouble()

    // When the panel renders
    const container = await renderPanel(api)

    // Then the line says so instead of staying blank
    expect(proxyEffectiveLine(container).textContent).toBe(zh['setup.proxyDirect'])
  })

  it('operator switching the mode to custom gets the URL box and has the choice stored', async () => {
    // Given a panel on the default auto mode
    const double = apiDouble()
    const container = await renderPanel(double.api)
    expect(proxyUrlInput(container)).toBeNull()

    // When the operator chooses the custom mode
    await act(async () => { choose(proxyModeSelect(container), 'custom') })

    // Then the choice was written through the setup API, and the URL box the
    expect(double.calls).toContain('setProxy custom ')
    expect(proxyModeSelect(container).value).toBe('custom')
    const input = proxyUrlInput(container)
    if (input === null) throw new Error('the custom URL input did not render')
    expect(input.placeholder).toBe(zh['setup.proxyUrlPlaceholder'])
  })

  it('operator typing a custom URL has it stored on Enter, without waiting for a blur', async () => {
    // Given a panel already in the custom mode
    const double = apiDouble()
    double.setProxyState({ mode: 'custom', url: '' })
    const container = await renderPanel(double.api)

    // When the operator types an address and presses Enter
    const input = proxyUrlInput(container)
    if (input === null) throw new Error('the custom URL input did not render')
    type(input, '127.0.0.1:7890')
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    })

    // Then the Host stored it and the detected line reports the URL it resolves
    expect(double.calls).toContain('setProxy custom 127.0.0.1:7890')
    expect(proxyEffectiveLine(container).textContent ?? '').toContain('http://127.0.0.1:7890')
  })

  it('operator switching to direct is told no proxy is used at all', async () => {
    // Given a panel resolving a detected proxy
    const double = apiDouble()
    double.setProxyState({ mode: 'auto', url: '', effective: 'http://127.0.0.1:7890', source: 'system' })
    const container = await renderPanel(double.api)

    // When the operator chooses the direct mode
    await act(async () => { choose(proxyModeSelect(container), 'direct') })

    // Then the detected line switches to the direct wording and the URL box
    expect(proxyEffectiveLine(container).textContent).toBe(zh['setup.proxyDirectMode'])
    expect(proxyUrlInput(container)).toBeNull()
  })
})

describe('GitHub setup panel help hints', () => {
  function hintTrigger(container: HTMLElement, label: string): HTMLButtonElement {
    const found = Array.from(container.querySelectorAll<HTMLButtonElement>('button[data-help-hint]'))
      .find(candidate => candidate.getAttribute('aria-label') === label)
    if (found === undefined) throw new Error('help button not found: ' + label)
    return found
  }

  it('operator reading credential and proxy labels finds guidance in help tooltips while status stays inline', async () => {
    // Given a rendered setup panel with nothing proxied
    const { api } = apiDouble()
    const container = await renderPanel(api)

    // When the operator has not opened any help hint
    // Then neither explanation occupies body text and the detected proxy status stays inline
    expect(container.textContent).not.toContain(zh['setup.tokenHint'])
    expect(container.textContent).not.toContain(zh['setup.proxyHint'])
    expect(proxyEffectiveLine(container).textContent).toBe(zh['setup.proxyDirect'])
    expect(container.querySelector('[data-dsh-part="github-credential"]')?.textContent).toContain('GITHUB_TOKEN')

    // When the operator clicks the token label help button
    const tokenHelp = hintTrigger(container, '? ' + zh['setup.tokenLabel'])
    act(() => { tokenHelp.click() })

    // Then the token guidance opens in one portaled tooltip and closes on a second click
    expect(document.querySelectorAll('[role="tooltip"]')).toHaveLength(1)
    expect(document.querySelector('[role="tooltip"]')?.textContent).toBe(zh['setup.tokenHint'])
    expect(container.textContent).not.toContain(zh['setup.tokenHint'])
    act(() => { tokenHelp.click() })
    expect(document.querySelector('[role="tooltip"]')).toBeNull()

    // When the operator clicks the proxy title help button
    const proxyHelp = hintTrigger(container, '? ' + zh['setup.proxyTitle'])
    act(() => { proxyHelp.click() })

    // Then the proxy guidance opens in the tooltip and the token label still binds its input
    expect(document.querySelectorAll('[role="tooltip"]')).toHaveLength(1)
    expect(document.querySelector('[role="tooltip"]')?.textContent).toBe(zh['setup.proxyHint'])
    expect(tokenInput(container).getAttribute('aria-label')).toBe(zh['setup.tokenLabel'])
  })

  it('operator opening repository guidance does not toggle the repository disclosure', async () => {
    // Given a rendered setup panel whose repository list is collapsed
    const { api } = apiDouble([{ owner: 'deepseek-ai', repository: 'dsh-web', inclusionLabel: 'dsh' }])
    const container = await renderPanel(api)
    expect(repositoriesToggle(container).getAttribute('aria-expanded')).toBe('false')
    expect(container.textContent).not.toContain(zh['setup.repositoriesHint'])

    // When the operator clicks the help button beside the repository disclosure
    const help = hintTrigger(container, '? ' + zh['setup.repositoryLabel'])
    act(() => { help.click() })

    // Then the hint opens in a tooltip outside the toggle and the list stays collapsed
    expect(help.closest('button')?.getAttribute('aria-expanded') ?? null).toBeNull()
    expect(document.querySelectorAll('[role="tooltip"]')).toHaveLength(1)
    expect(document.querySelector('[role="tooltip"]')?.textContent).toBe(zh['setup.repositoriesHint'])
    expect(repositoriesToggle(container).getAttribute('aria-expanded')).toBe('false')
    expect(repositoriesRegion(container)).toBeNull()

    // When the operator dismisses the hint and expands the repository list
    act(() => { help.click() })
    await expandRepositories(container)

    // Then the list opens with its repository row and the hint still stays out of body text
    expect(repositoriesToggle(container).getAttribute('aria-expanded')).toBe('true')
    expect(repositoriesRegion(container)?.textContent).toContain('deepseek-ai/dsh-web')
    expect(container.textContent).not.toContain(zh['setup.repositoriesHint'])
  })
})
