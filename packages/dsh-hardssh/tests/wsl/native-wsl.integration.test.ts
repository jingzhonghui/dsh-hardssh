/**
 * Real Windows + WSL integration coverage. Disabled unless explicitly opted in
 * (CI does not have WSL):
 *   DSH_WSL_INTEGRATION=1 [DSH_WSL_TEST_DISTRO=Ubuntu-22.04] pnpm exec vitest run tests/wsl/native-wsl.integration.test.ts
 */
import { randomUUID } from 'node:crypto'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { FileSystem } from '@deepseek-ai/dsh-fs'
import { WslEngine } from '../../src/wsl/engine.ts'
import { listRunningWslDistros, listWslDistros } from '../../src/wsl/distro.ts'
import { WslWorkspaceConnection } from '../../src/providers/wsl/provider.ts'
import { SwitchFileSystem, type WorkspaceWorld } from '../../src/switch/switch-fs.ts'

const enabled = process.platform === 'win32' && process.env.DSH_WSL_INTEGRATION === '1'
const distro = process.env.DSH_WSL_TEST_DISTRO ?? 'Ubuntu-22.04'

describe.skipIf(!enabled)('native WSL integration (Ubuntu + GNU userland)', () => {
  it('runs workspace fs, search, subprocess and PTY through wsl.exe without sshd', async () => {
    const listing = await listWslDistros()
    expect(listing.distros.some(entry => entry.name === distro)).toBe(true)
    const ctx = new Context()
    const root = `/tmp/dsh-wsl-it-${randomUUID().slice(0, 8)}`
    const engine = new WslEngine(distro, { root, context: ctx })
    const connection = new WslWorkspaceConnection('it', engine, distro, root, ctx)
    try {
      await engine.mkdir('', root)
      const fs = connection.get('workspace.fs') as any
      await fs.writeText(await fs.resolve('note.txt'), 'alpha\r\nbeta\r\n')
      expect(await fs.readText(await fs.resolve('note.txt'))).toBe('alpha\r\nbeta\r\n')
      const info = await fs.stat(await fs.resolve('note.txt'))
      const patched = await fs.patchText(await fs.resolve('note.txt'), [{ lineNumber: 2, oldLines: ['beta'], newLines: ['BETA'], isEndOfFile: false }], { version: info.version })
      expect(patched.after).toBe('alpha\nBETA\n')
      await fs.writeText(await fs.resolve('dir/nested.txt'), 'nested\n')
      const search = connection.get('workspace.search') as any
      expect((await search.glob('**/*.txt')).hits.map((hit: any) => hit.rel)).toContain('dir/nested.txt')
      expect((await search.grep('nested', { syntax: 'fixed' })).hits[0].match).toContain('/dir/nested.txt:1:nested')
      await engine.exec('', `ln -s /etc ${root}/escape`)
      await expect(fs.resolve('escape/passwd')).rejects.toThrow(/outside/)
      expect(await engine.capabilities('')).toMatchObject({ platform: 'posix', find: { vendor: 'gnu', printf: true, mmin: true }, grep: { vendor: 'gnu', nullFile: true, excludeDir: true } })

      const proc = connection.get('workspace.process') as any
      const handle = proc.spawn({
        argv: ['/bin/sh', '-c', 'echo OUT; echo ERR >&2; printf "ENV=%s\\n" "$DSH_WSL_IT"; read line; echo "IN=$line"; exit 4'],
        cwd: root,
        stdio: { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' },
        graceMs: 2_000,
        env: { DSH_WSL_IT: 'native' },
      })
      let out = ''
      let err = ''
      handle.stdout.on('data', (chunk: Buffer) => { out += chunk.toString() })
      handle.stderr.on('data', (chunk: Buffer) => { err += chunk.toString() })
      handle.stdin.end('hello\n')
      expect(await handle.done).toEqual({ exitCode: 4, signal: null })
      expect(out).toBe('OUT\nENV=native\nIN=hello\n')
      expect(err).toBe('ERR\n')
      const rgBridge = proc.spawn({
        argv: ['C:\\client\\rg.exe', '--no-config', '--json', '--regexp', 'nested', '--', root],
        cwd: root,
        stdio: { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' },
        graceMs: 2_000,
      })
      let rgOut = ''
      rgBridge.stdout.on('data', (chunk: Buffer) => { rgOut += chunk.toString() })
      expect((await rgBridge.done).exitCode).toBe(0)
      expect(rgOut).toContain('"type":"match"')

      // Timeout must reap the Linux process group, not just the Windows relay.
      const timed = await engine.exec('', 'sleep 17.731', { timeoutMs: 800 })
      expect(timed).toMatchObject({ success: false, timedOut: true })
      const leftovers = await engine.exec('', "ps -eo args | grep '[s]leep 17.731' || true")
      expect(leftovers.stdout.trim()).toBe('')

      const term = await proc.spawnTerminal({ argv: ['/bin/bash', '-i'], cwd: root, env: {}, rows: 24, cols: 80, terminalType: 'xterm-256color', graceMs: 3_000 })
      let pty = ''
      term.output.on('data', (chunk: Buffer) => { pty += chunk.toString() })
      await new Promise(resolve => setTimeout(resolve, 700))
      await term.write('printf "PTY-%s\\n" OK; tty; exit\r')
      expect((await term.done).exitCode).toBe(0)
      expect(pty).toContain('PTY-OK')
      expect(pty).toContain('/dev/pts/')
    } finally {
      await engine.rm('', root, true).catch(() => {})
      await connection.close()
    }
  }, 90_000)

  it('canonicalizes the session cwd to the Windows anchor while file operations reach WSL (DSH workspace attach)', async () => {
    const ctx = new Context()
    const root = `/tmp/dsh-wsl-anchor-${randomUUID().slice(0, 8)}`
    const anchor = mkdtempSync(join(tmpdir(), 'dsh-wsl-anchor-'))
    const engine = new WslEngine(distro, { root, context: ctx })
    const connection = new WslWorkspaceConnection('it-anchor', engine, distro, root, ctx)
    try {
      await engine.mkdir('', root)
      // The badge feed (`--list --running --quiet`) reports a distribution once
      // it is alive, without starting one itself.
      const live = await listRunningWslDistros()
      expect(live.ok).toBe(true)
      expect(live.distros.map(entry => entry.name)).toContain(distro)
      const remoteFs = connection.get('workspace.fs') as FileSystem
      const world: WorkspaceWorld = {
        backend: remoteFs,
        namespace: `wfs://it-anchor/`,
        anchorPath: anchor,
        remoteRoot: root,
      }
      const local = {
        resolve: async () => { throw new Error('anchor must route to WSL, not the local filesystem') },
        processPath: () => { throw new Error('anchor must not be canonicalized by the local backend') },
      } as unknown as FileSystem
      const facade = new SwitchFileSystem(ctx, {
        local,
        worldForAnchorPath: path => (path === anchor ? world : undefined),
        worldFor: cwd => (cwd === anchor ? world : { backend: local, namespace: '' }),
        worldForNamespace: namespace => (namespace === world.namespace ? world : undefined),
      })

      // Mirrors DSH SessionCommandController.canonical(workspace.path).
      const canonicalCwd = facade.processPath(await facade.resolve(anchor))
      expect(canonicalCwd).toBe(anchor)
      // Mirrors WorkspaceEntity.attachSession(): Node realpath on the Host must
      // resolve the recorded header cwd to the registered workspace path.
      expect(realpathSync(canonicalCwd)).toBe(realpathSync(anchor))

      // The very same root target still lists the real WSL workspace contents.
      await remoteFs.writeText(await remoteFs.resolve('from-windows.txt'), 'ok\n')
      const entries = await facade.listDir(await facade.resolve(anchor))
      expect(entries.some(entry => entry.name === 'from-windows.txt')).toBe(true)
      // A child target keeps its genuine Linux process path.
      const child = await facade.resolve('from-windows.txt', { cwd: anchor })
      expect(facade.processPath(child)).toBe(`${root}/from-windows.txt`)
    } finally {
      await engine.rm('', root, true).catch(() => {})
      await connection.close()
      rmSync(anchor, { recursive: true, force: true })
    }
  }, 90_000)
})
