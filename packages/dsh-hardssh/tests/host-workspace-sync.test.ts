/**
 * Regression: deleting a remote workspace through DSH's own sidebar removed
 * only the host registration, so the plugin ledger kept the binding and the
 * next startup reconciliation brought the deleted workspace back. The sync
 * mirrors the host registry's storage-domain deletion event into the ledger.
 */
import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { deletedHostWorkspaceId, watchHostWorkspaceDeletions } from '../src/runtime/host-workspace-sync.ts'

describe('deletedHostWorkspaceId', () => {
  it('extracts the key only from a workspace-registry row deletion', () => {
    expect(deletedHostWorkspaceId({ domain: 'workspace', table: 'workspaces', operation: 'deleted', key: 'host-ws-1' })).toBe('host-ws-1')
    // Updates (rename/attach), the registry-global order row, other domains,
    // empty keys and malformed payloads are not deletions.
    expect(deletedHostWorkspaceId({ domain: 'workspace', table: 'workspaces', operation: 'put', key: 'host-ws-1' })).toBeUndefined()
    expect(deletedHostWorkspaceId({ domain: 'workspace', table: '', operation: 'deleted', key: '' })).toBeUndefined()
    expect(deletedHostWorkspaceId({ domain: 'sessions', table: 'workspaces', operation: 'deleted', key: 'host-ws-1' })).toBeUndefined()
    expect(deletedHostWorkspaceId({ domain: 'workspace', table: 'other', operation: 'deleted', key: 'host-ws-1' })).toBeUndefined()
    expect(deletedHostWorkspaceId({ domain: 'workspace', table: 'workspaces', operation: 'deleted', key: '' })).toBeUndefined()
    expect(deletedHostWorkspaceId({ domain: 'workspace', table: 'workspaces', operation: 'deleted', key: 7 })).toBeUndefined()
    expect(deletedHostWorkspaceId(undefined)).toBeUndefined()
    expect(deletedHostWorkspaceId(null)).toBeUndefined()
  })
})

describe('watchHostWorkspaceDeletions', () => {
  it('mirrors a deletion emitted by a sibling domain context into the ledger sink', async () => {
    const root = new Context()
    const ctx = root.extend()
    const removeByShellWorkspaceId = vi.fn(async () => true)
    const dispose = watchHostWorkspaceDeletions(ctx, { removeByShellWorkspaceId })
    const domainCtx = root.extend()

    domainCtx.emit('domain/changed', { domain: 'workspace', table: 'workspaces', operation: 'deleted', key: 'host-ws-1' })
    await vi.waitFor(() => { expect(removeByShellWorkspaceId).toHaveBeenCalledTimes(1) })
    expect(removeByShellWorkspaceId).toHaveBeenCalledWith('host-ws-1')

    // Non-deletion workspace updates never touch the plugin ledger.
    domainCtx.emit('domain/changed', { domain: 'workspace', table: 'workspaces', operation: 'put', key: 'host-ws-2', value: {} })
    domainCtx.emit('domain/changed', { domain: 'workspace', table: '', operation: 'put', key: '', value: {} })
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(removeByShellWorkspaceId).toHaveBeenCalledTimes(1)

    // Disposal detaches the listener.
    dispose()
    domainCtx.emit('domain/changed', { domain: 'workspace', table: 'workspaces', operation: 'deleted', key: 'host-ws-3' })
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(removeByShellWorkspaceId).toHaveBeenCalledTimes(1)
  })

  it('logs a ledger failure instead of throwing from the event dispatch', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      const root = new Context()
      const ctx = root.extend()
      const removeByShellWorkspaceId = vi.fn(async () => { throw new Error('ledger busy') })
      const dispose = watchHostWorkspaceDeletions(ctx, { removeByShellWorkspaceId })
      root.extend().emit('domain/changed', { domain: 'workspace', table: 'workspaces', operation: 'deleted', key: 'host-ws-9' })
      await vi.waitFor(() => { expect(warn).toHaveBeenCalledTimes(1) })
      expect(String(warn.mock.calls[0]?.[0])).toContain('host-ws-9')
      expect(String(warn.mock.calls[0]?.[1])).toContain('ledger busy')
      dispose()
    } finally {
      warn.mockRestore()
    }
  })
})
