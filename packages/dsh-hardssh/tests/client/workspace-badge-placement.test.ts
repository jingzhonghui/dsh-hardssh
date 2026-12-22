// @vitest-environment jsdom
/**
 * The SSH badge must stay visible for a LONG workspace name.
 *
 * dsh 0.2.1 renders a workspace row as
 * `projectRow > [slot, slot, projectText > title, rowActions]`. The badge used to
 * be appended INSIDE the `title` text span, so a long name pushed it past the
 * row's edge and the sidebar's overflow clipped it away — which looked like
 * "this workspace has no SSH badge". It now sits as a flex sibling right after
 * `projectText`, so the title truncates instead of the badge vanishing.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { mountWorkspaceBadges } from '../../src/client/workspace-badges.ts'

const disposers: Array<() => void> = []

afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose()
  document.body.innerHTML = ''
})

function row(title: string): { row: HTMLElement; titleEl: HTMLElement; projectText: HTMLElement } {
  const project = document.createElement('div')
  project.className = 'wnFoaW_projectRow'
  const folder = document.createElement('span')
  folder.className = 'wnFoaW_slot wnFoaW_folder'
  const projectText = document.createElement('span')
  projectText.className = 'wnFoaW_projectText'
  const titleEl = document.createElement('span')
  titleEl.className = 'wnFoaW_title'
  titleEl.textContent = title
  projectText.appendChild(titleEl)
  const actions = document.createElement('span')
  actions.className = 'wnFoaW_rowActions'
  project.append(folder, projectText, actions)
  document.body.appendChild(project)
  return { row: project, titleEl, projectText }
}

describe('workspace badge placement', () => {
  it('mounts the badge as a sibling after projectText, never inside the title text', () => {
    const long = 'zebrafish_westlake_new'
    const { row: project, titleEl, projectText } = row(long)
    disposers.push(mountWorkspaceBadges([{ id: 'w1', title: long, alias: 'loop_new', remoteRoot: '/data/model', anchorPath: 'C:\\anchor' }]))

    const badge = project.querySelector<HTMLElement>('[data-ssh-badge]')
    expect(badge).not.toBeNull()
    // Sibling right after the title block — a flex item of the row, not part of
    // the truncatable text.
    expect(badge!.previousElementSibling).toBe(projectText)
    expect(titleEl.contains(badge)).toBe(false)
    // The title text stays exactly the workspace name (no badge label mixed in).
    expect(titleEl.textContent).toBe(long)
  })

  it('heals a badge an older build left inside the title span', () => {
    const title = 'short'
    const { row: project, titleEl, projectText } = row(title)
    // Old layout: badge (with its label text) inside the title span.
    const stale = document.createElement('span')
    stale.dataset.sshBadge = 'connected'
    stale.textContent = '/data/model（loop_new）'
    titleEl.appendChild(stale)

    disposers.push(mountWorkspaceBadges([{ id: 'w2', title, alias: 'loop_new', remoteRoot: '/data/model', anchorPath: 'C:\\anchor' }]))

    const badges = project.querySelectorAll<HTMLElement>('[data-ssh-badge]')
    expect(badges).toHaveLength(1)
    expect(titleEl.contains(badges[0]!)).toBe(false)
    expect(badges[0]!.previousElementSibling).toBe(projectText)
    expect(titleEl.textContent).toBe(title)
  })
})
  it('keeps the badge after a native rename (matched by data-row-key)', () => {
    // The shell renamed the workspace; the row title no longer matches our record,
    // but the row key still carries the shell workspace id.
    const { row: project, projectText } = row('renamed-natively')
    project.setAttribute('data-row-key', 'workspace:w1')
    disposers.push(mountWorkspaceBadges(
      [{ id: 'r1', title: 'zebrafish_westlake_new', alias: 'loop_new', remoteRoot: '/data/model', anchorPath: 'C:\\anchor' }],
      undefined,
      undefined,
      new Map([['w1', { alias: 'loop_new', remoteRoot: '/data/model' }]]),
    ))

    const badge = project.querySelector<HTMLElement>('[data-ssh-badge]')
    expect(badge).not.toBeNull()
    expect(badge!.previousElementSibling).toBe(projectText)
  })
describe('workspace badge with duplicate titles', () => {
  it('gives each same-named row its own badge (matched by id)', () => {
    const first = row('same-name')
    const second = row('same-name')
    first.row.setAttribute('data-row-key', 'workspace:w1')
    second.row.setAttribute('data-row-key', 'workspace:w2')
    const records = [
      { id: 'r1', title: 'same-name', alias: 'host-a', remoteRoot: '/a', anchorPath: 'C:\\a' },
      { id: 'r2', title: 'same-name', alias: 'host-b', remoteRoot: '/b', anchorPath: 'C:\\b' },
    ]
    const byWorkspaceId = new Map([
      ['w1', { alias: 'host-a', remoteRoot: '/a' }],
      ['w2', { alias: 'host-b', remoteRoot: '/b' }],
    ])
    disposers.push(mountWorkspaceBadges(records, undefined, undefined, byWorkspaceId))

    const badgeOf = (project: HTMLElement): string =>
      project.querySelector<HTMLElement>('[data-ssh-badge]')?.title ?? ''
    expect(badgeOf(first.row)).toContain('/a')
    expect(badgeOf(first.row)).toContain('host-a')
    expect(badgeOf(second.row)).toContain('/b')
    expect(badgeOf(second.row)).toContain('host-b')
  })

  it('shows NO badge for an ambiguous title when no id mapping is available', () => {
    const ambiguous = row('same-name')
    const records = [
      { id: 'r1', title: 'same-name', alias: 'host-a', remoteRoot: '/a', anchorPath: 'C:\\a' },
      { id: 'r2', title: 'same-name', alias: 'host-b', remoteRoot: '/b', anchorPath: 'C:\\b' },
    ]
    disposers.push(mountWorkspaceBadges(records))
    // Wrong badge would be worse than none: the title alone cannot tell which
    // workspace this row is.
    expect(ambiguous.row.querySelector('[data-ssh-badge]')).toBeNull()
  })
})

describe('remote workspace and same-named native local workspace', () => {
  it('badges only the remote row when the native local row shares its title', () => {
    // Regression: the ledger contains only the remote record, so its title is
    // "unique" among plugin records. The local workspace is not in that ledger
    // at all. Falling back to the title for a row that carries a known shell id
    // that maps to no record therefore put the remote badge on the local row.
    const remote = row('GhostStack')
    const local = row('GhostStack')
    remote.row.setAttribute('data-row-key', 'workspace:remote-shell-id')
    local.row.setAttribute('data-row-key', 'workspace:local-shell-id')
    const records = [
      { id: 'r1', title: 'GhostStack', alias: 'work-73', remoteRoot: '/srv/GhostStack', anchorPath: 'C:\\anchors\\r1' },
    ]
    const byWorkspaceId = new Map([
      ['remote-shell-id', { alias: 'work-73', remoteRoot: '/srv/GhostStack' }],
    ])
    disposers.push(mountWorkspaceBadges(records, undefined, undefined, byWorkspaceId))

    const remoteBadge = remote.row.querySelector<HTMLElement>('[data-ssh-badge]')
    expect(remoteBadge).not.toBeNull()
    expect(remoteBadge!.title).toContain('/srv/GhostStack')
    expect(remoteBadge!.title).toContain('work-73')
    expect(local.row.querySelector('[data-ssh-badge]')).toBeNull()
  })

  it('does not fall back to the title for any row whose shell id has no remote record', () => {
    const local = row('GhostStack')
    local.row.setAttribute('data-row-key', 'workspace:local-shell-id')
    const records = [
      { id: 'r1', title: 'GhostStack', alias: 'work-73', remoteRoot: '/srv/GhostStack', anchorPath: 'C:\\anchors\\r1' },
    ]
    // No id mapping at all: the row is identified as not-ours by its row key,
    // so a unique title must not turn it remote.
    disposers.push(mountWorkspaceBadges(records))

    expect(local.row.querySelector('[data-ssh-badge]')).toBeNull()
  })

  it('removes a stale sibling badge from a native local row', () => {
    const local = row('GhostStack')
    local.row.setAttribute('data-row-key', 'workspace:local-shell-id')
    // An older build wrongly injected the remote badge next to projectText.
    const stale = document.createElement('span')
    stale.dataset.sshBadge = 'disconnected'
    stale.textContent = 'work-73'
    local.projectText.after(stale)
    const records = [
      { id: 'r1', title: 'GhostStack', alias: 'work-73', remoteRoot: '/srv/GhostStack', anchorPath: 'C:\\anchors\\r1' },
    ]
    const byWorkspaceId = new Map([
      ['remote-shell-id', { alias: 'work-73', remoteRoot: '/srv/GhostStack' }],
    ])
    disposers.push(mountWorkspaceBadges(records, undefined, undefined, byWorkspaceId))

    expect(local.row.querySelector('[data-ssh-badge]')).toBeNull()
    expect(local.titleEl.textContent).toBe('GhostStack')
  })

  it('shows neither a badge nor a remote guess when two keyless legacy rows share a title', () => {
    const first = row('GhostStack')
    const second = row('GhostStack')
    const records = [
      { id: 'r1', title: 'GhostStack', alias: 'work-73', remoteRoot: '/srv/GhostStack', anchorPath: 'C:\\anchors\\r1' },
    ]
    disposers.push(mountWorkspaceBadges(records))

    // Without row ids the two rows are indistinguishable: marking both remote
    // is the reported bug, so the legacy fallback must stay silent.
    expect(first.row.querySelector('[data-ssh-badge]')).toBeNull()
    expect(second.row.querySelector('[data-ssh-badge]')).toBeNull()
  })
})
