/**
 * The directory-flow occupant replacing the native-only "Add workspace…"
 * interaction. The DSH owner opens this flow on the "Add workspace" trigger and
 * owns only the final adoption of the picked local anchor path.
 *
 * The occupant renders a centered, theme-following dialog with two columns:
 *
 *  - the left column selects the workspace kind (Local / SSH / WSL);
 *  - the right column shows the required information for that kind.
 *
 * Switching kinds never closes the dialog or discards the fields already
 * entered for another kind. Each kind finishes through the same owner outcome:
 * `onPicked(anchorPath)` on success, `onCancel()` on dismissal, or the owner's
 * `onError` for failures.
 *
 * Occupancy: the directory-flow holes are `kind: 'single'`, so registering
 * here replaces the native-only occupant. The native local path is restored
 * through `host.pickDirectory`. The three DSH Add-workspace directory-flow
 * holes are occupied (see client/index.ts). DSH 0.4.0's fourth hole,
 * `workspace.dialogs.directoryFlow`, is intentionally left to the native
 * folder picker because it appends a folder to the workspace being edited.
 *
 * @module dsh-hardssh/client/directory-flow
 */

import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactElement,
  type ReactNode,
} from 'react'
import { createPortal } from 'react-dom'
// Type-only: pulls the SlotMap augmentation (the directory-flow holes) from
// the ui-workspace package, plus the DirectoryFlowOwnerProps contract.
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client'
import type { DirectoryFlowOwnerProps } from '@deepseek-ai/dsh-client-ui-workspace/client'
import type { SshWorkspaceRecord } from '../protocol.ts'
import { tt } from './text.ts'
import css from './workspace.module.css'
import { CloudIcon, ComputerIcon, FolderIcon, TerminalIcon } from './icons.tsx'
import { checkLocalWorkspacePath } from './local-workspace-path.ts'

/** The injected face: host native picker + our workspace manager API. */
export interface DirectoryFlowInjected {
  /** Ask the local Host to open its native single-directory chooser. */
  pickDirectory: () => Promise<string | null>
  /** Create an SSH workspace (host API). */
  createSshWorkspace: (input: { title: string; alias: string; remoteRoot: string }) => Promise<SshWorkspaceRecord>
  /** List configured SSH hosts (host API). */
  listHosts: () => Promise<Array<{ alias: string; host: string; port: number; user: string }>>
  /** Create a new SSH host (dsh-ssh host store; auth is required). */
  createHost: (input: {
    alias: string
    host: string
    port?: number
    user: string
    auth: { kind: 'password'; password: string } | { kind: 'key'; keyPath: string; passphrase?: string }
  }) => Promise<{ alias: string; host: string; port: number; user: string }>
  /** Browse a remote directory (host API). */
  listRemoteDir: (alias: string, path?: string) => Promise<{ path: string; entries: Array<{ name: string; type: 'dir' | 'file' | 'other'; size: number; mtimeMs: number }> }>
  /** Interactive SSH connection gate: host-key TOFU + session-password
   *  dialogs. Resolves true when the alias is connected (or the user
   *  cancelled the prompts). Used to retry browsing. */
  ensureConnected: (alias: string) => Promise<boolean>
  /** Native WSL host API (optional for older hosts/tests). */
  listWslDistros?: () => Promise<{ supported: boolean; available: boolean; distros: string[]; error?: string }>
  createWslWorkspace?: (input: { title?: string; distro: string; remoteRoot: string; user?: string }) => Promise<SshWorkspaceRecord>
  listWslDir?: (distro: string, path?: string, user?: string) => Promise<{ path: string; entries: Array<{ name: string; type: 'dir' | 'file' | 'other'; size: number; mtimeMs: number }> }>
}

/** The three workspace kinds offered in the left column. */
type WorkspaceKind = 'local' | 'ssh' | 'wsl'
const KIND_ORDER: readonly WorkspaceKind[] = ['local', 'ssh', 'wsl']

/** Which asynchronous listing currently owns the dialog's busy state. */
type LoadTask = 'ssh-dir' | 'wsl-distros' | 'wsl-dir' | null

interface DirectoryEntry {
  name: string
  type: 'dir' | 'file' | 'other'
  size: number
  mtimeMs: number
}

interface DirectoryListProps {
  entries: DirectoryEntry[]
  loading: boolean
  loadingLabel: string
  emptyLabel: string
  ariaLabel: string
  disabled: boolean
  onOpen: (name: string) => void
}

/** The folder browser shared by the SSH and WSL panes. */
function DirectoryList({
  entries,
  loading,
  loadingLabel,
  emptyLabel,
  ariaLabel,
  disabled,
  onOpen,
}: DirectoryListProps): ReactElement {
  const directories = entries.filter((entry) => entry.type === 'dir')
  return (
    <div className={css.dirList} role="group" aria-label={ariaLabel} aria-busy={loading}>
      {loading && (
        <div className={css.dirStatus} role="status">
          <span className={css.flowSpinner} aria-hidden="true" />
          <span>{loadingLabel}</span>
        </div>
      )}
      {!loading && directories.length === 0 && <div className={css.dirEmpty}>{emptyLabel}</div>}
      {!loading && directories.map((entry) => (
        <button
          key={entry.name}
          type="button"
          className={css.dirRow}
          disabled={disabled}
          title={entry.name}
          onClick={() => onOpen(entry.name)}
        >
          <FolderIcon size={15} className={css.dirIcon} />
          <span className={css.dirName}>{entry.name}</span>
        </button>
      ))}
    </div>
  )
}

/** Join a POSIX directory name below the current browser path. */
function childPath(root: string, name: string): string {
  return `${root.replace(/\/+$/, '')}/${name}`
}

/** Parent of a POSIX path; `/` stays `/`. */
function parentPath(path: string): string {
  return path.replace(/\/+$/, '').split('/').slice(0, -1).join('/') || '/'
}

/**
 * The flow occupant. `open` is owned by the host: every rising edge starts a
 * fresh interaction, and the occupant reports exactly one outcome per opening.
 */
export function DirectoryFlow(props: DirectoryFlowOwnerProps & DirectoryFlowInjected): ReactElement | null {
  const { open, busy, onPicked, onCancel, onError } = props
  const outcome = useRef(props)
  outcome.current = props
  const baseId = useId()
  const titleId = `${baseId}-title`
  const panelId = `${baseId}-panel`
  const modalRef = useRef<HTMLDivElement | null>(null)
  const previousFocusRef = useRef<HTMLElement | null>(null)

  // Left-column selection and per-pane presentation state.
  const [kind, setKind] = useState<WorkspaceKind>('local')
  const [localPicking, setLocalPicking] = useState(false)
  const [loadingTask, setLoadingTask] = useState<LoadTask>(null)
  const [error, setError] = useState<string | null>(null)

  // SSH form state.
  const [host, setHost] = useState('')
  const [dirPath, setDirPath] = useState('')
  const [title, setTitle] = useState('')
  const [hosts, setHosts] = useState<Array<{ alias: string; host: string; port: number; user: string }>>([])
  const [dirEntries, setDirEntries] = useState<DirectoryEntry[]>([])
  const [sshListed, setSshListed] = useState(false)
  const [addingHost, setAddingHost] = useState(false)
  const [newHost, setNewHost] = useState({ alias: '', host: '', port: '22', user: '', password: '' })
  const [savingHost, setSavingHost] = useState(false)

  // Native WSL state: loaded lazily on the first visit to the WSL pane.
  const [wslDistros, setWslDistros] = useState<string[]>([])
  const [wslDistro, setWslDistro] = useState('')
  const [wslUser, setWslUser] = useState('')
  const [wslPath, setWslPath] = useState('')
  const [wslTitle, setWslTitle] = useState('')
  const [wslEntries, setWslEntries] = useState<DirectoryEntry[]>([])
  const [wslListed, setWslListed] = useState(false)
  const wslLoadedRef = useRef(false)

  // Submission / creation state.
  const [creating, setCreating] = useState(false)

  const openRef = useRef(open)
  openRef.current = open
  const localPickRequestSequence = useRef(0)
  const hostsRequestSequence = useRef(0)
  const directoryRequestSequence = useRef(0)
  const wslDistrosSequence = useRef(0)
  const wslBrowseSequence = useRef(0)
  const createWorkspaceRequestSequence = useRef(0)
  const createHostRequestSequence = useRef(0)

  const loading = loadingTask !== null
  /** While locked, no field, tab, footer action, Escape or backdrop may act. */
  const flowLocked = busy || localPicking || loading || creating || savingHost
  const lockedRef = useRef(flowLocked)
  lockedRef.current = flowLocked

  // Every rising `open` edge starts from a clean local pane. Cleanup invalidates
  // outstanding work, so a late response can never leak into the next opening.
  useLayoutEffect(() => {
    if (!open) return
    previousFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    setKind('local')
    setLocalPicking(false)
    setLoadingTask(null)
    setError(null)
    setHost('')
    setDirPath('')
    setTitle('')
    setDirEntries([])
    setSshListed(false)
    setAddingHost(false)
    setNewHost({ alias: '', host: '', port: '22', user: '', password: '' })
    setSavingHost(false)
    setWslDistros([])
    setWslDistro('')
    setWslUser('')
    setWslPath('')
    setWslTitle('')
    setWslEntries([])
    setWslListed(false)
    wslLoadedRef.current = false
    setCreating(false)
    // The first tab is always Local in a fresh opening. Focus it in the same
    // commit as the reset instead of relying on a later effect: the old kind
    // is still in the DOM at this point, and focusing it would leave keyboard
    // navigation on a stale, unselected tab after reopening.
    modalRef.current?.querySelector<HTMLElement>('[role="tab"]')?.focus()

    // Lazy-load the host list for the SSH pane. A synchronous throw here must
    // not break the dialog: the pane simply renders its empty-host state.
    const request = ++hostsRequestSequence.current
    try {
      void props.listHosts().then(
        (list) => {
          if (request === hostsRequestSequence.current && openRef.current) setHosts(list)
        },
        () => {
          if (request === hostsRequestSequence.current && openRef.current) setHosts([])
        },
      )
    } catch {
      if (request === hostsRequestSequence.current && openRef.current) setHosts([])
    }
    return () => {
      localPickRequestSequence.current += 1
      hostsRequestSequence.current += 1
      directoryRequestSequence.current += 1
      wslDistrosSequence.current += 1
      wslBrowseSequence.current += 1
      createWorkspaceRequestSequence.current += 1
      createHostRequestSequence.current += 1
      // Return keyboard focus to the trigger that opened the flow.
      previousFocusRef.current?.focus?.()
      previousFocusRef.current = null
    }
    // Only the open edge restarts the flow; props changes mid-flight are read
    // through `outcome`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open])

  // Keyboard contract: Escape cancels an unlocked dialog, Tab stays inside it.
  // While locked (especially during the host's interactive SSH prompts), keys
  // are left untouched so those prompts keep working.
  useEffect(() => {
    if (!open) return
    const onKeyDown = (event: KeyboardEvent): void => {
      if (lockedRef.current) return
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        outcome.current.onCancel()
        return
      }
      if (event.key !== 'Tab') return
      const root = modalRef.current
      if (root === null) return
      const focusables = Array.from(root.querySelectorAll<HTMLElement>(
        'button:not(:disabled), input:not(:disabled), select:not(:disabled), [href], [tabindex]:not([tabindex="-1"])',
      )).filter((element) => element.tabIndex >= 0 && element.getAttribute('aria-hidden') !== 'true')
      if (focusables.length === 0) {
        event.preventDefault()
        return
      }
      const first = focusables[0]!
      const last = focusables[focusables.length - 1]!
      const active = document.activeElement
      if (event.shiftKey) {
        if (active === first || !(active instanceof Node && root.contains(active))) {
          event.preventDefault()
          last.focus()
        }
      } else if (active === last || !(active instanceof Node && root.contains(active))) {
        event.preventDefault()
        first.focus()
      }
    }
    document.addEventListener('keydown', onKeyDown, true)
    return () => { document.removeEventListener('keydown', onKeyDown, true) }
  }, [open])

  /** Surface a failure where the operator can see it. */
  const reportFailure = (reason: unknown): void => {
    const message = reason instanceof Error ? reason.message : String(reason)
    const onErrorProp = outcome.current.onError
    if (typeof onErrorProp === 'function') {
      onErrorProp(message)
      return
    }
    setError(message)
  }

  /**
   * Local kind: drive the kernel's native chooser once from the right-pane
   * action. The dialog stays open as a waiting surface until the picker answers.
   */
  const pickLocal = (): void => {
    if (lockedRef.current) return
    const request = ++localPickRequestSequence.current
    setLocalPicking(true)
    setError(null)
    Promise.resolve()
      .then(() => props.pickDirectory())
      .then(
        (path) => {
          if (request !== localPickRequestSequence.current || !openRef.current) return
          if (path === null || path === undefined) {
            setLocalPicking(false)
            outcome.current.onCancel()
            return
          }
          // The kernel's session creation runs mkdir(cwd, { recursive: true })
          // and treats EPERM as fatal, so a drive/share ROOT would become a
          // workspace whose "＋" can never open a session. Refuse it here with
          // the reason spelled out instead of storing a broken workspace.
          const checked = checkLocalWorkspacePath(path)
          if (!checked.ok) {
            setLocalPicking(false)
            reportFailure(new Error(tt(
              checked.problem === 'filesystem-root' ? 'flow.rootPath'
                : checked.problem === 'not-absolute' ? 'flow.relativePath'
                  : 'flow.emptyPath',
            )))
            return
          }
          // Success: stay locked while the owner adopts the path; the owner
          // closes this flow once adoption settles.
          outcome.current.onPicked(checked.path)
        },
        (reason: unknown) => {
          if (request !== localPickRequestSequence.current || !openRef.current) return
          setLocalPicking(false)
          reportFailure(reason)
        },
      )
  }

  /** List one Linux directory through the native WSL engine. */
  const browseWsl = async (distro: string, path: string): Promise<void> => {
    const listWslDir = props.listWslDir
    if (listWslDir === undefined) {
      setError(tt('wsl.unsupported'))
      return
    }
    const request = ++wslBrowseSequence.current
    setLoadingTask('wsl-dir')
    setError(null)
    setWslListed(false)
    setWslEntries([])
    try {
      const listed = await listWslDir(
        distro,
        path === '' ? undefined : path,
        wslUser.trim() === '' ? undefined : wslUser.trim(),
      )
      if (request !== wslBrowseSequence.current || !openRef.current) return
      setWslPath(listed.path)
      setWslEntries(listed.entries)
      setWslListed(true)
    } catch (reason: unknown) {
      if (request === wslBrowseSequence.current && openRef.current) {
        setError(reason instanceof Error ? reason.message : String(reason))
      }
    } finally {
      if (request === wslBrowseSequence.current && openRef.current) setLoadingTask(null)
    }
  }

  /** First visit to the WSL pane: enumerate distributions, then browse home. */
  const loadWslDistros = async (): Promise<void> => {
    const listWslDistros = props.listWslDistros
    if (listWslDistros === undefined || props.createWslWorkspace === undefined) {
      setError(tt('wsl.unsupported'))
      return
    }
    const request = ++wslDistrosSequence.current
    setLoadingTask('wsl-distros')
    setError(null)
    setWslDistros([])
    setWslEntries([])
    setWslListed(false)
    try {
      const listing = await listWslDistros()
      if (request !== wslDistrosSequence.current || !openRef.current) return
      if (!listing.supported || !listing.available) {
        setError(listing.error ?? tt('wsl.unsupported'))
        return
      }
      if (listing.distros.length === 0) {
        setError(tt('wsl.noDistro'))
        return
      }
      wslLoadedRef.current = true
      setWslDistros(listing.distros)
      const first = listing.distros[0]!
      setWslDistro(first)
      await browseWsl(first, '')
    } catch (reason: unknown) {
      if (request === wslDistrosSequence.current && openRef.current) {
        setError(reason instanceof Error ? reason.message : String(reason))
      }
    } finally {
      if (request === wslDistrosSequence.current && openRef.current) setLoadingTask(null)
    }
  }

  /** Switch the left-column kind. Fields already entered elsewhere are kept. */
  const selectKind = (next: WorkspaceKind): void => {
    if (next === kind || lockedRef.current) return
    setKind(next)
    setError(null)
    if (next !== 'wsl') return
    if (props.listWslDistros === undefined || props.createWslWorkspace === undefined) {
      setError(tt('wsl.unsupported'))
      return
    }
    if (!wslLoadedRef.current) void loadWslDistros()
  }

  /** Arrow / Home / End navigation for the vertical tab list. */
  const onTabKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>, index: number): void => {
    if (lockedRef.current) return
    let nextIndex: number | null = null
    switch (event.key) {
      case 'ArrowDown':
      case 'ArrowRight':
        nextIndex = (index + 1) % KIND_ORDER.length
        break
      case 'ArrowUp':
      case 'ArrowLeft':
        nextIndex = (index + KIND_ORDER.length - 1) % KIND_ORDER.length
        break
      case 'Home':
        nextIndex = 0
        break
      case 'End':
        nextIndex = KIND_ORDER.length - 1
        break
      default:
        return
    }
    event.preventDefault()
    const next = KIND_ORDER[nextIndex]!
    selectKind(next)
    document.getElementById(`${baseId}-tab-${next}`)?.focus()
  }

  /**
   * Browse an SSH directory. Connection prompts (host key / session password)
   * run through the host gate first and are retried here transparently.
   */
  const browse = async (alias: string, path?: string): Promise<void> => {
    if (alias === '') {
      setError(tt('create.needHost'))
      return
    }
    const request = ++directoryRequestSequence.current
    setLoadingTask('ssh-dir')
    setError(null)
    setSshListed(false)
    setDirEntries([])
    try {
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          const result = await props.listRemoteDir(alias, path)
          if (request !== directoryRequestSequence.current || !openRef.current) return
          setDirPath(result.path)
          setDirEntries(result.entries)
          setSshListed(true)
          return
        } catch (e: unknown) {
          if (request !== directoryRequestSequence.current || !openRef.current) return
          const code = (e as { code?: string })?.code
          const interactive = code === 'NEEDS_PASSWORD' || code === 'HOST_KEY_UNKNOWN' || code === 'HOST_KEY_MISMATCH'
          if (!interactive) {
            setError(e instanceof Error ? e.message : String(e))
            return
          }
          const connected = await props.ensureConnected(alias)
          if (request !== directoryRequestSequence.current || !openRef.current) return
          if (!connected) return // user cancelled the host prompt
        }
      }
      if (request === directoryRequestSequence.current && openRef.current) setError(tt('create.needConnect'))
    } finally {
      if (request === directoryRequestSequence.current && openRef.current) setLoadingTask(null)
    }
  }

  /** Create the SSH workspace; on success hand the local anchor to the owner. */
  const createSsh = async (): Promise<void> => {
    if (host === '' || dirPath.trim() === '' || title.trim() === '') {
      setError(host === '' ? tt('create.needHost') : dirPath.trim() === '' ? tt('create.needDir') : tt('create.needTitle'))
      return
    }
    const request = ++createWorkspaceRequestSequence.current
    setCreating(true)
    setError(null)
    try {
      const record = await props.createSshWorkspace({ title: title.trim(), alias: host, remoteRoot: dirPath.trim() })
      if (request !== createWorkspaceRequestSequence.current || !openRef.current) return
      outcome.current.onPicked(record.anchorPath)
    } catch (e: unknown) {
      if (request === createWorkspaceRequestSequence.current && openRef.current) {
        setError(e instanceof Error ? e.message : String(e))
      }
    } finally {
      if (request === createWorkspaceRequestSequence.current && openRef.current) setCreating(false)
    }
  }

  /** Create the native WSL workspace and adopt its managed local anchor. */
  const createWsl = async (): Promise<void> => {
    if (props.createWslWorkspace === undefined) {
      setError(tt('wsl.unsupported'))
      return
    }
    if (wslDistro === '') {
      setError(tt('wsl.needDistro'))
      return
    }
    const root = wslPath.trim()
    if (root === '' || !root.startsWith('/') || root.includes('\\')) {
      setError(tt('wsl.needPath'))
      return
    }
    const request = ++createWorkspaceRequestSequence.current
    setCreating(true)
    setError(null)
    try {
      const record = await props.createWslWorkspace({
        ...(wslTitle.trim() === '' ? {} : { title: wslTitle.trim() }),
        distro: wslDistro,
        remoteRoot: root,
        ...(wslUser.trim() === '' ? {} : { user: wslUser.trim() }),
      })
      if (request !== createWorkspaceRequestSequence.current || !openRef.current) return
      outcome.current.onPicked(record.anchorPath)
    } catch (reason: unknown) {
      if (request === createWorkspaceRequestSequence.current && openRef.current) {
        setError(reason instanceof Error ? reason.message : String(reason))
      }
    } finally {
      if (request === createWorkspaceRequestSequence.current && openRef.current) setCreating(false)
    }
  }

  /**
   * Save a newly-added SSH host, refresh the list, select it, and return to the
   * SSH form. The password is optional at creation; credentials are requested
   * when browsing or connecting starts.
   */
  const saveHost = async (): Promise<void> => {
    if (newHost.alias.trim() === '' || newHost.host.trim() === '' || newHost.user.trim() === '') {
      setError(tt('host.needFields'))
      return
    }
    const request = ++createHostRequestSequence.current
    setSavingHost(true)
    setError(null)
    try {
      const created = await props.createHost({
        alias: newHost.alias.trim(),
        host: newHost.host.trim(),
        port: Number.parseInt(newHost.port, 10) || 22,
        user: newHost.user.trim(),
        auth: { kind: 'password', password: newHost.password },
      })
      if (request !== createHostRequestSequence.current || !openRef.current) return
      const hostsRequest = ++hostsRequestSequence.current
      const list = await props.listHosts()
      if (
        request !== createHostRequestSequence.current
        || hostsRequest !== hostsRequestSequence.current
        || !openRef.current
      ) return
      setHosts(list)
      setHost(created.alias)
      setAddingHost(false)
      setNewHost({ alias: '', host: '', port: '22', user: '', password: '' })
      setDirPath('')
      setDirEntries([])
      setSshListed(false)
    } catch (e: unknown) {
      if (request === createHostRequestSequence.current && openRef.current) {
        setError(e instanceof Error ? e.message : String(e))
      }
    } finally {
      if (request === createHostRequestSequence.current && openRef.current) setSavingHost(false)
    }
  }

  if (!open) return null

  const hasWslBridge = props.listWslDistros !== undefined && props.createWslWorkspace !== undefined
  const sshDirectories = dirEntries.filter((entry) => entry.type === 'dir')
  const wslDirectories = wslEntries.filter((entry) => entry.type === 'dir')
  const options: Array<{ kind: WorkspaceKind; label: string; description: string; icon: ReactNode }> = [
    { kind: 'local', label: tt('flow.local'), description: tt('flow.localDesc'), icon: <ComputerIcon size={16} /> },
    { kind: 'ssh', label: tt('flow.ssh'), description: tt('flow.sshDesc'), icon: <CloudIcon size={16} /> },
    { kind: 'wsl', label: tt('flow.wsl'), description: tt('flow.wslDesc'), icon: <TerminalIcon size={16} /> },
  ]
  const alert: ReactNode = error === null ? null : <div className={css.flowAlert} role="alert">{error}</div>
  const closeDialog = (): void => {
    if (!lockedRef.current) outcome.current.onCancel()
  }
  const paneIntro = (icon: ReactNode, heading: string, help: string): ReactElement => (
    <div className={css.flowPaneIntro}>
      <span className={css.flowPaneBadge} aria-hidden="true">{icon}</span>
      <div className={css.flowPaneCopy}>
        <h3 className={css.flowPaneTitle}>{heading}</h3>
        <p className={css.flowPaneHelp}>{help}</p>
      </div>
    </div>
  )

  return createPortal(
    <div
      className={css.flowOverlay}
      data-ssh-workspace-flow-dialog=""
      data-flow-kind={kind}
      onClick={(event) => {
        if (event.target === event.currentTarget) closeDialog()
      }}
    >
      <div
        ref={modalRef}
        className={css.flowModal}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
      >
        <div className={css.flowHeader}>
          <h2 id={titleId} className={css.flowTitle}>{tt('flow.title')}</h2>
          <button
            type="button"
            className={css.flowClose}
            aria-label={tt('flow.close')}
            title={tt('flow.close')}
            disabled={flowLocked}
            onClick={closeDialog}
          >
            &times;
          </button>
        </div>

        <div className={css.flowBody}>
          <div
            className={css.flowTypes}
            role="tablist"
            aria-label={tt('flow.typesLabel')}
            aria-orientation="vertical"
          >
            {options.map((option, index) => {
              const selected = option.kind === kind
              return (
                <button
                  key={option.kind}
                  id={`${baseId}-tab-${option.kind}`}
                  type="button"
                  role="tab"
                  className={css.flowType}
                  aria-selected={selected}
                  aria-controls={panelId}
                  tabIndex={selected ? 0 : -1}
                  aria-disabled={flowLocked || undefined}
                  onClick={() => selectKind(option.kind)}
                  onKeyDown={(event) => onTabKeyDown(event, index)}
                >
                  <span className={css.flowTypeIcon} aria-hidden="true">{option.icon}</span>
                  <span className={css.flowTypeText}>
                    <span className={css.flowTypeLabel}>{option.label}</span>
                    <span className={css.flowTypeDesc}>{option.description}</span>
                  </span>
                </button>
              )
            })}
          </div>

          <div
            id={panelId}
            className={css.flowPane}
            role="tabpanel"
            aria-labelledby={`${baseId}-tab-${kind}`}
          >
          {kind === 'local' && (
            <>
              <div className={css.flowPaneScroll}>
                {paneIntro(<ComputerIcon size={18} />, tt('flow.local'), tt('flow.localHelp'))}
                {alert}
                <div className={css.flowLocalCard}>
                  <p className={css.flowLocalText}>{tt('flow.localHint')}</p>
                  <button
                    type="button"
                    className={`${css.button} ${css.buttonPrimary} ${css.flowPrimaryAction}`}
                    disabled={flowLocked}
                    onClick={pickLocal}
                  >
                    <FolderIcon size={15} />
                    <span>{tt('flow.chooseFolder')}</span>
                  </button>
                  {localPicking && (
                    <div className={css.flowLocalStatus} role="status">
                      <span className={css.flowSpinner} aria-hidden="true" />
                      <span>{tt('flow.picking')}</span>
                    </div>
                  )}
                </div>
              </div>
              <div className={css.flowFooter}>
                <button type="button" className={css.button} disabled={flowLocked} onClick={closeDialog}>
                  {tt('create.cancel')}
                </button>
              </div>
            </>
          )}

          {kind === 'ssh' && (
            <>
              <div className={css.flowPaneScroll}>
                {paneIntro(<CloudIcon size={18} />, tt('flow.ssh'), tt('flow.sshHelp'))}
                {alert}
                {addingHost ? (
                  <>
                    <h4 className={css.flowSectionTitle}>{tt('host.addTitle')}</h4>
                    <p className={css.flowSectionHelp}>{tt('host.addHelp')}</p>
                    <div className={`${css.flowForm} ${css.flowFieldGrid}`}>
                      <label className={css.field}>
                        <span>{tt('dialog.alias')}</span>
                        <input
                          value={newHost.alias}
                          onChange={(e) => setNewHost((p) => ({ ...p, alias: e.target.value }))}
                          placeholder="my-server"
                          spellCheck={false}
                          disabled={savingHost}
                        />
                      </label>
                      <label className={css.field}>
                        <span>{tt('dialog.host')}</span>
                        <input
                          value={newHost.host}
                          onChange={(e) => setNewHost((p) => ({ ...p, host: e.target.value }))}
                          placeholder="1.2.3.4"
                          spellCheck={false}
                          disabled={savingHost}
                        />
                      </label>
                      <label className={css.field}>
                        <span>{tt('dialog.port')}</span>
                        <input
                          value={newHost.port}
                          onChange={(e) => setNewHost((p) => ({ ...p, port: e.target.value }))}
                          inputMode="numeric"
                          spellCheck={false}
                          disabled={savingHost}
                        />
                      </label>
                      <label className={css.field}>
                        <span>{tt('dialog.user')}</span>
                        <input
                          value={newHost.user}
                          onChange={(e) => setNewHost((p) => ({ ...p, user: e.target.value }))}
                          placeholder="root"
                          spellCheck={false}
                          disabled={savingHost}
                        />
                      </label>
                      <label className={`${css.field} ${css.flowFieldWide}`}>
                        <span>{tt('dialog.password')}</span>
                        <input
                          type="password"
                          value={newHost.password}
                          onChange={(e) => setNewHost((p) => ({ ...p, password: e.target.value }))}
                          spellCheck={false}
                          disabled={savingHost}
                        />
                        <small className={css.fieldHint}>{tt('dialog.passwordHint')}</small>
                      </label>
                    </div>
                  </>
                ) : (
                  <div className={css.flowForm}>
                    <label className={css.field}>
                      <span>{tt('create.host')}</span>
                      <select
                        value={host}
                        disabled={flowLocked}
                        onChange={(event) => {
                          setHost(event.target.value)
                          setDirPath('')
                          setDirEntries([])
                          setSshListed(false)
                          setError(null)
                        }}
                      >
                        <option value="">
                          {hosts.length === 0 ? tt('create.hostEmpty') : tt('create.hostPlaceholder')}
                        </option>
                        {hosts.map((item) => (
                          <option key={item.alias} value={item.alias}>{item.alias} ({item.user}@{item.host}:{item.port})</option>
                        ))}
                      </select>
                    </label>
                    <button
                      type="button"
                      className={css.flowAddHost}
                      disabled={flowLocked}
                      onClick={() => { setError(null); setAddingHost(true) }}
                    >
                      <span aria-hidden="true">+</span>
                      <span>{tt('host.add')}</span>
                    </button>
                    <label className={css.field}>
                      <span>{tt('create.dir')}</span>
                      <input
                        value={dirPath}
                        disabled={flowLocked}
                        onChange={(event) => {
                          setDirPath(event.target.value)
                          setDirEntries([])
                          setSshListed(false)
                        }}
                        placeholder={tt('create.dirPlaceholder')}
                        spellCheck={false}
                      />
                    </label>
                    <div className={css.flowPathActions}>
                      <button
                        type="button"
                        className={css.button}
                        disabled={flowLocked}
                        onClick={() => void browse(host)}
                      >
                        {loadingTask === 'ssh-dir' ? tt('flow.loadingDir') : tt('create.browse')}
                      </button>
                      <button
                        type="button"
                        className={css.button}
                        disabled={flowLocked || !sshListed || dirPath === '/'}
                        onClick={() => void browse(host, parentPath(dirPath))}
                      >
                        {tt('create.up')}
                      </button>
                    </div>
                    {(sshListed || loadingTask === 'ssh-dir') && (
                      <DirectoryList
                        entries={sshDirectories}
                        loading={loadingTask === 'ssh-dir'}
                        loadingLabel={tt('flow.loadingDir')}
                        emptyLabel={tt('flow.emptyDir')}
                        ariaLabel={tt('create.dir')}
                        disabled={flowLocked}
                        onOpen={(name) => void browse(host, childPath(dirPath, name))}
                      />
                    )}
                    <label className={css.field}>
                      <span>{tt('create.titleLabel')}</span>
                      <input
                        value={title}
                        disabled={flowLocked}
                        onChange={(event) => setTitle(event.target.value)}
                        placeholder={tt('create.titlePlaceholder')}
                        spellCheck={false}
                      />
                    </label>
                  </div>
                )}
              </div>
              <div className={css.flowFooter}>
                {addingHost ? (
                  <>
                    <button
                      type="button"
                      className={css.button}
                      disabled={savingHost}
                      onClick={() => { setAddingHost(false); setError(null) }}
                    >
                      {tt('create.cancel')}
                    </button>
                    <button
                      type="button"
                      className={`${css.button} ${css.buttonPrimary}`}
                      disabled={flowLocked}
                      onClick={() => void saveHost()}
                    >
                      {savingHost ? tt('host.saving') : tt('host.save')}
                    </button>
                  </>
                ) : (
                  <>
                    <button type="button" className={css.button} disabled={flowLocked} onClick={closeDialog}>
                      {tt('create.cancel')}
                    </button>
                    <button
                      type="button"
                      className={`${css.button} ${css.buttonPrimary}`}
                      disabled={flowLocked}
                      onClick={() => void createSsh()}
                    >
                      {creating ? tt('create.connecting') : tt('create.submit')}
                    </button>
                  </>
                )}
              </div>
            </>
          )}

          {kind === 'wsl' && (
            <>
              <div className={css.flowPaneScroll}>
                {paneIntro(<TerminalIcon size={18} />, tt('flow.wsl'), tt('flow.wslHelp'))}
                {alert}
                {!hasWslBridge || (loadingTask === 'wsl-distros' && wslDistros.length === 0) ? (
                  hasWslBridge ? (
                    <div className={css.flowLoadingState} role="status">
                      <span className={css.flowSpinner} aria-hidden="true" />
                      <span>{tt('flow.loadingDistros')}</span>
                    </div>
                  ) : null
                ) : (
                  <div className={css.flowForm}>
                    <div className={css.flowFieldGrid}>
                      <label className={css.field}>
                        <span>{tt('wsl.distro')}</span>
                        <select
                          value={wslDistro}
                          disabled={flowLocked || wslDistros.length === 0}
                          onChange={(event) => {
                            const next = event.target.value
                            setWslDistro(next)
                            setWslPath('')
                            setWslEntries([])
                            setWslListed(false)
                            setError(null)
                            void browseWsl(next, '')
                          }}
                        >
                          {wslDistros.map((name) => <option key={name} value={name}>{name}</option>)}
                        </select>
                      </label>
                      <label className={css.field}>
                        <span>{tt('wsl.user')}</span>
                        <input
                          value={wslUser}
                          disabled={flowLocked}
                          onChange={(event) => setWslUser(event.target.value)}
                          placeholder={tt('wsl.userPlaceholder')}
                          spellCheck={false}
                        />
                      </label>
                    </div>
                    <label className={css.field}>
                      <span>{tt('wsl.path')}</span>
                      <input
                        value={wslPath}
                        disabled={flowLocked}
                        onChange={(event) => {
                          setWslPath(event.target.value)
                          setWslEntries([])
                          setWslListed(false)
                        }}
                        placeholder={tt('wsl.pathPlaceholder')}
                        spellCheck={false}
                      />
                    </label>
                    <div className={css.flowPathActions}>
                      <button
                        type="button"
                        className={css.button}
                        disabled={flowLocked || wslDistro === ''}
                        onClick={() => void browseWsl(wslDistro, '')}
                      >
                        {tt('wsl.home')}
                      </button>
                      <button
                        type="button"
                        className={css.button}
                        disabled={flowLocked || !wslListed || wslDistro === '' || wslPath === '/'}
                        onClick={() => void browseWsl(wslDistro, parentPath(wslPath))}
                      >
                        {tt('create.up')}
                      </button>
                      <button
                        type="button"
                        className={css.button}
                        disabled={flowLocked || wslDistro === ''}
                        onClick={() => void browseWsl(wslDistro, wslPath)}
                      >
                        {loadingTask === 'wsl-dir' ? tt('flow.loadingDir') : tt('create.browse')}
                      </button>
                    </div>
                    {(wslListed || loadingTask === 'wsl-dir') && (
                      <DirectoryList
                        entries={wslDirectories}
                        loading={loadingTask === 'wsl-dir'}
                        loadingLabel={tt('flow.loadingDir')}
                        emptyLabel={tt('flow.emptyDir')}
                        ariaLabel={tt('wsl.path')}
                        disabled={flowLocked}
                        onOpen={(name) => void browseWsl(wslDistro, childPath(wslPath, name))}
                      />
                    )}
                    <label className={css.field}>
                      <span>{tt('wsl.title')}</span>
                      <input
                        value={wslTitle}
                        disabled={flowLocked}
                        onChange={(event) => setWslTitle(event.target.value)}
                        placeholder={tt('wsl.titlePlaceholder')}
                        spellCheck={false}
                      />
                    </label>
                  </div>
                )}
              </div>
              <div className={css.flowFooter}>
                <button type="button" className={css.button} disabled={flowLocked} onClick={closeDialog}>
                  {tt('create.cancel')}
                </button>
                <button
                  type="button"
                  className={`${css.button} ${css.buttonPrimary}`}
                  disabled={flowLocked || wslDistro === ''}
                  onClick={() => void createWsl()}
                >
                  {creating ? tt('create.connecting') : tt('create.submit')}
                </button>
              </div>
            </>
          )}
          </div>
        </div>
      </div>
    </div>,
    document.body,
  )
}
