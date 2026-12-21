/**
 * Mirror deletions of DSH host workspaces back into the plugin ledger.
 *
 * The plugin registers every SSH/WSL workspace's local anchor in the DSH
 * `workspace` registry (`ctx.workspace.create`). The registry offers no
 * subscribe API, but its storage domain emits `domain/changed` after every
 * durable mutation (see `@deepseek-ai/dsh-workspace`'s own WorkspaceFeed).
 * When a row is deleted through DSH's native sidebar/Workspace controller, the
 * host record disappears — without this mirror the plugin ledger keeps the
 * binding, and the next startup reconciliation registers the deleted row
 * again, so it reappears after a restart.
 *
 * Only the host's own deletion event is acted on. A missing registration alone
 * is never treated as a deletion here: startup reconciliation still owns the
 * recovery of records whose host row was lost for another reason.
 *
 * @module dsh-hardssh/runtime/host-workspace-sync
 */

import { Context } from '@deepseek-ai/cordis'

declare module '@deepseek-ai/cordis' {
  interface Events {
    /** Posted after a storage-domain mutation commits (DSH 0.3.0 `domain/changed`). */
    'domain/changed'(change: unknown): void
  }
}

/** Minimal shape of DSH's `domain/changed` event that this sync consumes. */
export interface DomainChangeLike {
  domain?: unknown
  table?: unknown
  operation?: unknown
  key?: unknown
}

/**
 * Extract the deleted host-workspace id from one `domain/changed` payload, or
 * undefined when the event is not a workspace-registry row deletion.
 */
export function deletedHostWorkspaceId(change: unknown): string | undefined {
  if (typeof change !== 'object' || change === null) return undefined
  const value = change as DomainChangeLike
  if (value.domain !== 'workspace' || value.table !== 'workspaces' || value.operation !== 'deleted') return undefined
  return typeof value.key === 'string' && value.key !== '' ? value.key : undefined
}

/** The ledger operation this sync drives. */
export interface HostWorkspaceDeletionSink {
  /** Remove the plugin record(s) bound to one DSH host workspace id. */
  removeByShellWorkspaceId(shellWorkspaceId: string): Promise<boolean>
}

/**
 * Watch DSH storage-domain changes from the root context and mirror host
 * workspace deletions into the plugin ledger. Events are emitted on the
 * storage-domain plugin's context, so the listener must live on the root to
 * receive sibling emissions (the same pattern as settings drift watching).
 * @param ctx - the plugin context.
 * @param sink - durable ledger deletion operation.
 * @returns disposer that detaches the listener.
 */
export function watchHostWorkspaceDeletions(ctx: Context, sink: HostWorkspaceDeletionSink): () => void {
  const root = ctx[Context.root]
  const dispose = root.on('domain/changed', (change: unknown) => {
    const shellWorkspaceId = deletedHostWorkspaceId(change)
    if (shellWorkspaceId === undefined) return
    void sink.removeByShellWorkspaceId(shellWorkspaceId).catch((error: unknown) => {
      console.warn(
        `[dsh-hardssh] could not mirror deletion of host workspace '${shellWorkspaceId}' into the plugin ledger:`,
        error instanceof Error ? error.message : String(error),
      )
    })
  })
  return () => { dispose() }
}
