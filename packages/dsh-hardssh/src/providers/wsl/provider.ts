/**
 * Native WSL workspace provider. A record binds one WSL distribution (and
 * optional Linux user) plus a POSIX root; file/process/search capabilities are
 * the same DSH-facing adapters used by SSH workspaces, backed by WslEngine.
 *
 * `validate` and `open` are deliberately static: the ledger router awaits
 * them for every stored record at startup, so they never start a distribution.
 * The first real filesystem/process call invokes wsl.exe lazily.
 */
import { posix } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { WORKSPACE_PROVIDER_API_VERSION } from '../../base/model.ts'
import type {
  WorkspaceCapabilityMap,
  WorkspaceConnection,
  WorkspaceOpenContext,
  WorkspaceProvider,
  WorkspaceProviderManifest,
  WorkspaceRecord,
} from '../../base/model.ts'
import type { PosixRemoteEngine } from '../../remote/posix-engine.ts'
import type { WorkspaceState } from '../../protocol.ts'
import { SshFileSystem } from '../../remote/remote-fs.ts'
import { SshSubprocessRuntime } from '../../remote/remote-subprocess.ts'
import { SshWorkspaceSearch } from '../ssh/provider.ts'
import { WslEngine } from '../../wsl/engine.ts'
import { validateDistroName, validateWslUser } from '../../wsl/distro.ts'

/** Manifest advertised to the generic workspace registry. */
export const wslProviderManifest: WorkspaceProviderManifest = {
  id: 'wsl',
  version: '0.1.0',
  apiVersion: WORKSPACE_PROVIDER_API_VERSION,
  displayName: 'WSL workspace',
  capabilities: ['workspace.fs', 'workspace.process', 'workspace.search'],
}

/** Static facts extracted from one WSL workspace record. */
export interface WslWorkspaceBinding {
  distro: string
  user?: string
  root: string
}

/** Validate a generic record as a WSL binding without touching wsl.exe. */
export function parseWslBinding(record: WorkspaceRecord): WslWorkspaceBinding {
  if (record.provider.id !== 'wsl') throw new Error('not a WSL workspace record')
  const rawDistro = record.provider.connectionRef?.id ?? record.provider.connectionRef?.alias
  if (rawDistro === undefined || rawDistro === '') {
    throw new Error('WSL workspace record is missing provider.connectionRef.id (distribution name)')
  }
  const distro = validateDistroName(rawDistro)
  if (record.location.kind !== undefined && record.location.kind !== 'posix') {
    throw new Error(`WSL workspace location kind must be 'posix' (got '${record.location.kind}')`)
  }
  const rawRoot = record.location.root
  if (typeof rawRoot !== 'string' || rawRoot.trim() === '' || rawRoot.includes('\0') || rawRoot.includes('\\')) {
    throw new Error(`WSL workspace root must be an absolute POSIX path (got ${JSON.stringify(rawRoot)})`)
  }
  if (!posix.isAbsolute(rawRoot.trim())) {
    throw new Error(`WSL workspace root must be an absolute POSIX path (got '${rawRoot}')`)
  }
  const normalized = posix.normalize(rawRoot.trim())
  const root = normalized === '/' ? '/' : normalized.replace(/\/+$/, '')
  const rawOptions = record.location.options
  const user = validateWslUser(rawOptions !== null && typeof rawOptions === 'object' ? rawOptions.user : undefined)
  return { distro, ...(user === undefined ? {} : { user }), root }
}

/** Injectable engine construction for provider unit tests. */
export interface WslEngineFactoryInput extends WslWorkspaceBinding {
  context: Context
  workspaceId: string
}
export type WslEngineFactory = (input: WslEngineFactoryInput) => PosixRemoteEngine & { dispose?: () => void }

/** Options for mounting the WSL provider. */
export interface WslProviderOptions {
  wslExe?: string
  engineFactory?: WslEngineFactory
}

/** One open WSL workspace connection with lazily cached capabilities. */
export class WslWorkspaceConnection implements WorkspaceConnection {
  readonly providerId = 'wsl'
  private state: 'connecting' | 'ready' | 'degraded' | 'closed' = 'ready'
  private fsInstance: unknown
  private processInstance: unknown
  private searchInstance: SshWorkspaceSearch | undefined
  private readonly stateOf: () => WorkspaceState

  constructor(
    readonly workspaceId: string,
    private readonly engine: PosixRemoteEngine & { dispose?: () => void },
    private readonly distro: string,
    private readonly remoteRoot: string,
    private readonly cordisContext: Context,
  ) {
    this.stateOf = () => ({ mode: 'remote', alias: this.distro, remoteRoot: this.remoteRoot })
  }

  get<K extends keyof WorkspaceCapabilityMap>(capability: K): WorkspaceCapabilityMap[K] | undefined {
    if (this.state === 'closed') return undefined
    switch (capability) {
      case 'workspace.fs': return this.fs() as WorkspaceCapabilityMap[K]
      case 'workspace.process': return this.process() as WorkspaceCapabilityMap[K]
      case 'workspace.search': return this.search() as WorkspaceCapabilityMap[K]
      default: return undefined
    }
  }

  private fs(): unknown {
    if (this.fsInstance === undefined) {
      this.fsInstance = new SshFileSystem(this.cordisContext.isolate('fs'), this.engine, this.stateOf, this.remoteRoot)
    }
    return this.fsInstance
  }

  private process(): unknown {
    if (this.processInstance === undefined) {
      this.processInstance = new SshSubprocessRuntime(this.cordisContext.isolate('subprocess'), this.engine, this.stateOf)
    }
    return this.processInstance
  }

  private search(): SshWorkspaceSearch {
    if (this.searchInstance === undefined) {
      this.searchInstance = new SshWorkspaceSearch(this.engine, this.distro, this.remoteRoot)
    }
    return this.searchInstance
  }

  status(): 'connecting' | 'ready' | 'degraded' | 'closed' {
    return this.state
  }

  async close(): Promise<void> {
    if (this.state === 'closed') return
    this.state = 'closed'
    const proc = this.processInstance
    if (proc instanceof SshSubprocessRuntime) await proc.close()
    this.engine.dispose?.()
    this.fsInstance = undefined
    this.processInstance = undefined
    this.searchInstance = undefined
  }
}

/** Build the native WSL provider registered on Windows hosts. */
export function createWslWorkspaceProvider(context: Context, options: WslProviderOptions = {}): WorkspaceProvider {
  return {
    manifest: wslProviderManifest,
    validate(record: WorkspaceRecord): void {
      parseWslBinding(record)
    },
    async open(record: WorkspaceRecord, _openContext?: WorkspaceOpenContext): Promise<WorkspaceConnection> {
      const binding = parseWslBinding(record)
      const engine = options.engineFactory !== undefined
        ? options.engineFactory({ ...binding, context, workspaceId: record.id })
        : new WslEngine(binding.distro, {
            ...(binding.user === undefined ? {} : { user: binding.user }),
            root: binding.root,
            context,
            ...(options.wslExe === undefined ? {} : { wslExe: options.wslExe }),
          })
      return new WslWorkspaceConnection(record.id, engine, binding.distro, binding.root, context)
    },
  }
}
