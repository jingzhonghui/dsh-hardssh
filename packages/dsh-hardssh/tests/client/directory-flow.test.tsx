/** @vitest-environment jsdom */

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DirectoryFlowOwnerProps } from '@deepseek-ai/dsh-client-ui-workspace/client'
import { DirectoryFlow, type DirectoryFlowInjected } from '../../src/client/directory-flow.tsx'
import type { SshWorkspaceRecord } from '../../src/protocol.ts'
import { setLanguage } from '../../src/client/text.ts'
import { en } from '../../src/client/locales.ts'

;(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

interface Deferred<T> {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (reason?: unknown) => void
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail })
  return { promise, resolve, reject }
}

function fileEntry(name: string, type: 'dir' | 'file' | 'other' = 'dir') {
  return { name, type, size: 0, mtimeMs: 0 }
}

function workspaceRecord(anchorPath: string): SshWorkspaceRecord {
  return { id: 'ws-1', title: 'test', alias: 'host', remoteRoot: '/srv/app', anchorPath } as unknown as SshWorkspaceRecord
}

function makeInjected(overrides: Partial<DirectoryFlowInjected> = {}): DirectoryFlowInjected {
  const unexpected = (): Promise<never> => Promise.reject(new Error('unexpected API call'))
  return {
    pickDirectory: vi.fn(unexpected),
    createSshWorkspace: vi.fn(unexpected),
    listHosts: vi.fn(async () => []),
    createHost: vi.fn(unexpected),
    listRemoteDir: vi.fn(unexpected),
    ensureConnected: vi.fn(async () => true),
    ...overrides,
  }
}

const mountedRoots: Root[] = []

beforeEach(() => {
  setLanguage(false)
  document.documentElement.lang = 'en'
})

afterEach(async () => {
  for (const root of mountedRoots.splice(0).reverse()) {
    await act(async () => { root.unmount() })
  }
  document.body.innerHTML = ''
})

interface MountOptions {
  open?: boolean
  busy?: boolean
  withOnError?: boolean
  injected?: Partial<DirectoryFlowInjected>
  /** Create and focus a trigger button before opening, to verify focus return. */
  focusTrigger?: boolean
}

async function mount(options: MountOptions = {}) {
  const injected = makeInjected(options.injected)
  const onPicked = vi.fn()
  const onCancel = vi.fn()
  const onError = vi.fn()
  let trigger: HTMLButtonElement | undefined
  if (options.focusTrigger === true) {
    trigger = document.createElement('button')
    trigger.type = 'button'
    trigger.textContent = 'open-add-workspace'
    document.body.appendChild(trigger)
    trigger.focus()
  }
  const props: DirectoryFlowOwnerProps & DirectoryFlowInjected = {
    open: options.open ?? true,
    busy: options.busy ?? false,
    onPicked,
    onCancel,
    ...(options.withOnError === false ? {} : { onError }),
    ...injected,
  }
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  mountedRoots.push(root)
  await act(async () => { root.render(<DirectoryFlow {...props} />) })

  const dialog = () => document.querySelector<HTMLElement>('[data-ssh-workspace-flow-dialog]')
  const modal = () => document.querySelector<HTMLElement>('[data-ssh-workspace-flow-dialog] [role="dialog"]')
  const tabs = () => [...document.querySelectorAll<HTMLButtonElement>('[data-ssh-workspace-flow-dialog] [role="tab"]')]
  const tabpanel = () => document.querySelector<HTMLElement>('[data-ssh-workspace-flow-dialog] [role="tabpanel"]')
  const buttons = () => [...document.querySelectorAll<HTMLButtonElement>('[data-ssh-workspace-flow-dialog] button')]
  const button = (label: string): HTMLButtonElement => {
    const found = buttons().find(candidate => (candidate.textContent ?? '').trim() === label)
    if (found === undefined) throw new Error(`button not found: ${label}`)
    return found
  }
  const buttonContaining = (text: string): HTMLButtonElement => {
    const found = buttons().find(candidate => (candidate.textContent ?? '').includes(text))
    if (found === undefined) throw new Error(`button not found containing: ${text}`)
    return found
  }
  const buttonByAria = (label: string): HTMLButtonElement => {
    const found = buttons().find(candidate => candidate.getAttribute('aria-label') === label)
    if (found === undefined) throw new Error(`button not found by aria-label: ${label}`)
    return found
  }
  const controlByLabel = <T extends HTMLInputElement | HTMLSelectElement>(label: string): T => {
    const labels = [...document.querySelectorAll<HTMLLabelElement>('[data-ssh-workspace-flow-dialog] label')]
    const hit = labels.find((candidate) => {
      const first = candidate.firstElementChild
      return first?.tagName === 'SPAN' && first.textContent?.trim() === label
    })
    if (hit === undefined) throw new Error(`control not found for label: ${label}`)
    const control = hit.querySelector<T>('input, select')
    if (control === null) throw new Error(`control missing inside label: ${label}`)
    return control
  }
  const click = async (element: HTMLElement): Promise<void> => {
    await act(async () => { element.click() })
  }
  return {
    root,
    props,
    injected,
    trigger,
    onPicked,
    onCancel,
    onError,
    dialog,
    modal,
    tabs,
    tabpanel,
    buttons,
    button,
    buttonContaining,
    buttonByAria,
    inputByLabel: (label: string) => controlByLabel<HTMLInputElement>(label),
    selectByLabel: (label: string) => controlByLabel<HTMLSelectElement>(label),
    kind: () => dialog()?.getAttribute('data-flow-kind'),
    render: async (overrides: Partial<DirectoryFlowOwnerProps>): Promise<void> => {
      Object.assign(props, overrides)
      await act(async () => { root.render(<DirectoryFlow {...props} />) })
    },
    click,
    clickTab: async (index: number): Promise<void> => {
      const target = tabs()[index]
      if (target === undefined) throw new Error(`tab ${index} not found`)
      await click(target)
    },
    setControl: async (element: HTMLInputElement | HTMLSelectElement, value: string): Promise<void> => {
      await act(async () => {
        const prototype = element instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype
        Object.getOwnPropertyDescriptor(prototype, 'value')?.set?.call(element, value)
        element.dispatchEvent(new Event(element instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }))
      })
    },
  }
}

async function flush(): Promise<void> {
  await act(async () => { await Promise.resolve() })
}

describe('DirectoryFlow two-column Add-workspace dialog', () => {
  it('renders a modal dialog with a type rail and restores focus when closed', async () => {
    const view = await mount({ focusTrigger: true })
    const dialog = view.dialog()
    const modal = view.modal()
    expect(dialog).not.toBeNull()
    expect(modal).not.toBeNull()
    expect(modal!.getAttribute('role')).toBe('dialog')
    expect(modal!.getAttribute('aria-modal')).toBe('true')
    const title = document.getElementById(modal!.getAttribute('aria-labelledby') ?? '')
    expect(title?.textContent).toBe(en['flow.title'])

    const tabs = view.tabs()
    expect(tabs).toHaveLength(3)
    expect(tabs.map(tab => tab.textContent)).toEqual([
      expect.stringContaining(en['flow.local']),
      expect.stringContaining(en['flow.ssh']),
      expect.stringContaining(en['flow.wsl']),
    ])
    expect(tabs.map(tab => tab.getAttribute('aria-selected'))).toEqual(['true', 'false', 'false'])
    expect(tabs.map(tab => tab.tabIndex)).toEqual([0, -1, -1])
    expect(view.tabpanel()?.getAttribute('aria-labelledby')).toBe(tabs[0]!.id)
    expect(view.button(en['flow.chooseFolder'])).toBeTruthy()
    // Keyboard focus enters the dialog on its selected type.
    expect(document.activeElement).toBe(tabs[0])

    await view.render({ open: false })
    expect(view.dialog()).toBeNull()
    expect(document.activeElement).toBe(view.trigger)
  })

  it('reopens on Local and moves focus there even when the previous opening ended on WSL', async () => {
    const view = await mount({
      focusTrigger: true,
      injected: {
        listWslDistros: vi.fn(async () => ({ supported: true, available: true, distros: ['Ubuntu-22.04'] })),
        listWslDir: vi.fn(async () => ({ path: '/home/jzh', entries: [fileEntry('project')] })),
        createWslWorkspace: vi.fn(async () => workspaceRecord('C:\\anchors\\linux')),
      },
    })
    await view.clickTab(2)
    await flush()
    expect(view.kind()).toBe('wsl')
    // A real pointer click focuses the tab; jsdom's programmatic click does not.
    view.tabs()[2]!.focus()
    expect(document.activeElement).toBe(view.tabs()[2])

    await view.render({ open: false })
    expect(document.activeElement).toBe(view.trigger)
    await view.render({ open: true })
    expect(view.kind()).toBe('local')
    expect(view.tabs()[0]!.getAttribute('aria-selected')).toBe('true')
    expect(document.activeElement).toBe(view.tabs()[0])
  })

  it('switches kinds in place, preserves each pane, and loads WSL lazily once', async () => {
    const host = { alias: 'prod', host: '10.0.0.2', port: 22, user: 'dev' }
    const listWslDistros = vi.fn(async () => ({ supported: true, available: true, distros: ['Ubuntu-22.04'] }))
    const listWslDir = vi.fn(async (_distro: string, path?: string) => ({
      path: path ?? '/home/jzh',
      entries: [fileEntry('project')],
    }))
    const view = await mount({
      injected: {
        listHosts: vi.fn(async () => [host]),
        listWslDistros,
        listWslDir,
        createWslWorkspace: vi.fn(async () => workspaceRecord('C:\\anchors\\linux')),
      },
    })
    await flush()
    await view.clickTab(1)
    expect(view.kind()).toBe('ssh')
    const select = view.selectByLabel(en['create.host'])
    expect([...select.options].map(option => option.value)).toContain('prod')
    await view.setControl(select, 'prod')
    const sshTitle = view.inputByLabel(en['create.titleLabel'])
    await view.setControl(sshTitle, 'my-ssh')
    expect(listWslDistros).not.toHaveBeenCalled()

    await view.clickTab(2)
    expect(view.kind()).toBe('wsl')
    expect(listWslDistros).toHaveBeenCalledTimes(1)
    expect(listWslDistros).toHaveBeenCalledWith()
    expect(listWslDir).toHaveBeenCalledWith('Ubuntu-22.04', undefined, undefined)
    expect(view.inputByLabel(en['wsl.path']).value).toBe('/home/jzh')
    expect(view.dialog()?.textContent).toContain('project')
    const wslTitle = view.inputByLabel(en['wsl.title'])
    await view.setControl(wslTitle, 'linux-notes')

    await view.clickTab(1)
    expect(view.inputByLabel(en['create.titleLabel']).value).toBe('my-ssh')
    expect(view.selectByLabel(en['create.host']).value).toBe('prod')

    await view.clickTab(2)
    expect(listWslDistros).toHaveBeenCalledTimes(1)
    expect(view.inputByLabel(en['wsl.path']).value).toBe('/home/jzh')
    expect(view.inputByLabel(en['wsl.title']).value).toBe('linux-notes')
    expect(view.dialog()?.textContent).toContain('project')
  })

  it('creates a WSL workspace from the fields on the right', async () => {
    const createWslWorkspace = vi.fn(async () => workspaceRecord('C:\\anchors\\linux'))
    const view = await mount({
      injected: {
        listWslDistros: vi.fn(async () => ({ supported: true, available: true, distros: ['Ubuntu-22.04'] })),
        listWslDir: vi.fn(async () => ({ path: '/home/jzh', entries: [fileEntry('project')] })),
        createWslWorkspace,
      },
    })
    await view.clickTab(2)
    expect(view.button(en['create.submit'])).toBeTruthy()
    await view.setControl(view.inputByLabel(en['wsl.user']), 'jzh')
    await view.setControl(view.inputByLabel(en['wsl.title']), 'Linux Project')
    await view.click(view.button(en['create.submit']))
    expect(createWslWorkspace).toHaveBeenCalledWith({
      title: 'Linux Project',
      distro: 'Ubuntu-22.04',
      remoteRoot: '/home/jzh',
      user: 'jzh',
    })
    expect(view.onPicked).toHaveBeenCalledWith('C:\\anchors\\linux')
  })

  it('browses subdirectories, goes up, and creates an SSH workspace in one pane', async () => {
    const host = { alias: 'prod', host: '10.0.0.2', port: 22, user: 'dev' }
    const listRemoteDir = vi.fn(async (_alias: string, path?: string) => {
      const current = path ?? '/srv/app'
      if (current === '/srv/app') return { path: current, entries: [fileEntry('docs'), fileEntry('README.md', 'file')] }
      if (current === '/srv/app/docs') return { path: current, entries: [fileEntry('guides')] }
      return { path: current, entries: [] }
    })
    const createSshWorkspace = vi.fn(async () => workspaceRecord('C:\\anchors\\ssh'))
    const view = await mount({
      injected: {
        listHosts: vi.fn(async () => [host]),
        listRemoteDir,
        createSshWorkspace,
      },
    })
    await flush()
    await view.clickTab(1)
    await view.setControl(view.selectByLabel(en['create.host']), 'prod')
    await view.click(view.button(en['create.browse']))
    expect(listRemoteDir).toHaveBeenCalledWith('prod', undefined)
    expect(view.inputByLabel(en['create.dir']).value).toBe('/srv/app')
    expect(view.dialog()?.textContent).toContain('docs')
    expect(view.dialog()?.textContent).not.toContain('README.md')

    await view.click(view.button('docs'))
    expect(listRemoteDir).toHaveBeenLastCalledWith('prod', '/srv/app/docs')
    expect(view.inputByLabel(en['create.dir']).value).toBe('/srv/app/docs')
    expect(view.dialog()?.textContent).toContain('guides')

    await view.click(view.button(en['create.up']))
    expect(listRemoteDir).toHaveBeenLastCalledWith('prod', '/srv/app')
    expect(view.inputByLabel(en['create.dir']).value).toBe('/srv/app')

    await view.setControl(view.inputByLabel(en['create.titleLabel']), '  My SSH  ')
    await view.click(view.button(en['create.submit']))
    expect(createSshWorkspace).toHaveBeenCalledWith({ title: 'My SSH', alias: 'prod', remoteRoot: '/srv/app' })
    expect(view.onPicked).toHaveBeenCalledWith('C:\\anchors\\ssh')
  })

  it('keeps the inline Add SSH server form in the right pane and selects the saved host', async () => {
    const created = { alias: 'newbox', host: '10.0.0.9', port: 22, user: 'ops' }
    const createHost = vi.fn(async () => created)
    const listHosts = vi.fn()
      .mockResolvedValueOnce([])
      .mockResolvedValue([created])
    const view = await mount({ injected: { createHost, listHosts } })
    await flush()
    await view.clickTab(1)
    expect(view.selectByLabel(en['create.host']).options).toHaveLength(1)
    await view.click(view.buttonContaining(en['host.add']))
    expect(view.dialog()?.textContent).toContain(en['host.addTitle'])
    await view.setControl(view.inputByLabel(en['dialog.alias']), 'newbox')
    await view.setControl(view.inputByLabel(en['dialog.host']), '10.0.0.9')
    await view.setControl(view.inputByLabel(en['dialog.user']), 'ops')
    await view.setControl(view.inputByLabel(en['dialog.password']), 's3cret')
    await view.click(view.button(en['host.save']))
    expect(createHost).toHaveBeenCalledWith({
      alias: 'newbox',
      host: '10.0.0.9',
      port: 22,
      user: 'ops',
      auth: { kind: 'password', password: 's3cret' },
    })
    expect(view.selectByLabel(en['create.host']).value).toBe('newbox')
    expect(view.dialog()?.textContent).not.toContain(en['host.addTitle'])
  })

  it('locks tabs and dismissal while remote data loads, then unlocks', async () => {
    const pending = deferred<{ supported: boolean; available: boolean; distros: string[] }>()
    const listWslDir = vi.fn(async () => ({ path: '/home/jzh', entries: [fileEntry('project')] }))
    const view = await mount({
      injected: {
        listWslDistros: vi.fn(() => pending.promise),
        listWslDir,
        createWslWorkspace: vi.fn(async () => workspaceRecord('C:\\anchors\\linux')),
      },
    })
    await view.clickTab(2)
    expect(view.kind()).toBe('wsl')
    expect(view.tabs().every(tab => tab.getAttribute('aria-disabled') === 'true')).toBe(true)
    // Even a programmatic click on aria-disabled tabs must not change kind.
    await view.click(view.tabs()[0]!)
    expect(view.kind()).toBe('wsl')
    expect(view.buttonByAria(en['flow.close']).disabled).toBe(true)
    expect(view.button(en['create.cancel']).disabled).toBe(true)
    expect(view.dialog()?.querySelector('[role="status"]')?.textContent).toContain(en['flow.loadingDistros'])

    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    })
    await view.click(view.dialog()!)
    expect(view.onCancel).not.toHaveBeenCalled()

    await act(async () => { pending.resolve({ supported: true, available: true, distros: ['Ubuntu-22.04'] }) })
    await flush()
    expect(view.inputByLabel(en['wsl.path']).value).toBe('/home/jzh')
    expect(view.tabs().every(tab => tab.getAttribute('aria-disabled') === null)).toBe(true)
    expect(view.buttonByAria(en['flow.close']).disabled).toBe(false)

    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    })
    expect(view.onCancel).toHaveBeenCalledTimes(1)
  })

  it('cancels on Escape and backdrop press only, and navigates kinds with arrow keys', async () => {
    const view = await mount()
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    })
    expect(view.onCancel).toHaveBeenCalledTimes(1)
    // A click inside the card bubbles to the overlay but must not dismiss it.
    await view.click(view.modal()!)
    expect(view.onCancel).toHaveBeenCalledTimes(1)
    await view.click(view.dialog()!)
    expect(view.onCancel).toHaveBeenCalledTimes(2)

    await act(async () => {
      view.tabs()[0]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }))
    })
    expect(view.kind()).toBe('ssh')
    expect(view.tabs()[1]!.getAttribute('aria-selected')).toBe('true')
    expect(document.activeElement).toBe(view.tabs()[1])
    await act(async () => {
      view.tabs()[1]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true }))
    })
    expect(view.kind()).toBe('local')
    expect(document.activeElement).toBe(view.tabs()[0])
  })

  it('keeps Tab and Shift+Tab inside the dialog', async () => {
    const view = await mount()
    const modal = view.modal()!
    const focusables = [...modal.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), select:not(:disabled)')]
      .filter(element => element.tabIndex >= 0)
    const first = focusables[0]!
    const last = focusables[focusables.length - 1]!
    expect(first.getAttribute('aria-label')).toBe(en['flow.close'])
    last.focus()
    const forward = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true })
    await act(async () => { last.dispatchEvent(forward) })
    expect(forward.defaultPrevented).toBe(true)
    expect(document.activeElement).toBe(first)
    const backward = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true, shiftKey: true })
    await act(async () => { first.dispatchEvent(backward) })
    expect(backward.defaultPrevented).toBe(true)
    expect(document.activeElement).toBe(last)
  })

  it('ignores a late host list from a previous opening', async () => {
    const first = deferred<Array<{ alias: string; host: string; port: number; user: string }>>()
    const second = deferred<Array<{ alias: string; host: string; port: number; user: string }>>()
    const listHosts = vi.fn()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise)
    const view = await mount({ injected: { listHosts } })
    await view.render({ open: false })
    await view.render({ open: true })
    await act(async () => { second.resolve([{ alias: 'newest', host: '10.0.0.2', port: 22, user: 'dev' }]) })
    await flush()
    await act(async () => { first.resolve([{ alias: 'stale', host: '10.0.0.9', port: 22, user: 'old' }]) })
    await flush()
    await view.clickTab(1)
    const aliases = [...view.selectByLabel(en['create.host']).options].map(option => option.value)
    expect(aliases).toContain('newest')
    expect(aliases).not.toContain('stale')
  })
})

describe('DirectoryFlow local pane robustness', () => {
  it('shows a visible waiting state while the native picker is open, then hands over the path', async () => {
    const pending = deferred<string | null>()
    const view = await mount({ injected: { pickDirectory: vi.fn(() => pending.promise) } })
    await view.click(view.button(en['flow.chooseFolder']))
    const status = view.dialog()?.querySelector('[role="status"]')
    expect(status?.textContent).toContain(en['flow.picking'])
    expect(view.button(en['flow.chooseFolder']).disabled).toBe(true)
    expect(view.tabs().every(tab => tab.getAttribute('aria-disabled') === 'true')).toBe(true)
    await act(async () => { pending.resolve('/tmp/picked') })
    await flush()
    expect(view.onPicked).toHaveBeenCalledTimes(1)
    expect(view.onPicked).toHaveBeenCalledWith('/tmp/picked')
    expect(view.onCancel).not.toHaveBeenCalled()
  })

  it('surfaces a synchronous picker failure instead of swallowing it', async () => {
    const throwing = ((): Promise<string> => {
      throw new TypeError('ctx.workspaces.pickDirectory is not a function')
    }) as DirectoryFlowInjected['pickDirectory']
    const view = await mount({ injected: { pickDirectory: vi.fn(throwing) } })
    await view.click(view.button(en['flow.chooseFolder']))
    expect(view.onError).toHaveBeenCalledTimes(1)
    expect(String(view.onError.mock.calls[0]?.[0])).toContain('pickDirectory is not a function')
    // The local pane is usable again rather than stuck in the waiting state.
    expect(view.dialog()?.querySelector('[role="status"]')).toBeNull()
    expect(view.button(en['flow.chooseFolder']).disabled).toBe(false)
    expect(view.tabs().every(tab => tab.getAttribute('aria-disabled') === null)).toBe(true)
  })

  it('keeps the message inside the dialog when the owner provides no onError', async () => {
    const throwing = ((): Promise<string> => {
      throw new Error('no picker service')
    }) as DirectoryFlowInjected['pickDirectory']
    const view = await mount({ injected: { pickDirectory: vi.fn(throwing) }, withOnError: false })
    await view.click(view.button(en['flow.chooseFolder']))
    expect(view.dialog()?.querySelector('[role="alert"]')?.textContent).toContain('no picker service')
    expect(view.button(en['flow.chooseFolder']).disabled).toBe(false)
  })

  it('refuses a filesystem root before the host stores an unopenable workspace', async () => {
    const view = await mount({ injected: { pickDirectory: vi.fn(async () => 'C:\\') } })
    await view.click(view.button(en['flow.chooseFolder']))
    expect(view.onPicked).not.toHaveBeenCalled()
    expect(view.onError).toHaveBeenCalledTimes(1)
    expect(String(view.onError.mock.calls[0]?.[0])).toMatch(/root/i)
    expect(view.dialog()).not.toBeNull()
  })

  it('trims a trailing separator before handing the path to the owner', async () => {
    const view = await mount({ injected: { pickDirectory: vi.fn(async () => 'C:\\projects\\') } })
    await view.click(view.button(en['flow.chooseFolder']))
    expect(view.onPicked).toHaveBeenCalledWith('C:\\projects')
  })

  it('treats a null result as a cancel, not as a pick', async () => {
    const view = await mount({ injected: { pickDirectory: vi.fn(async () => null) } })
    await view.click(view.button(en['flow.chooseFolder']))
    expect(view.onCancel).toHaveBeenCalledTimes(1)
    expect(view.onPicked).not.toHaveBeenCalled()
    expect(view.button(en['flow.chooseFolder']).disabled).toBe(false)
  })
})
