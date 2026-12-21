/**
 * Transport contract the SSH and WSL engines both provide to the shared
 * POSIX-facing resource adapters (filesystem, subprocess, search, environment).
 *
 * The SSH engine satisfies this structurally; WSL implements the same
 * primitives with `wsl.exe` instead of SFTP/SSH channels. Keeping the contract
 * narrow lets the proven file editing/patching/search semantics run unchanged
 * without faking an SSH session.
 */
import type { Readable } from 'node:stream'
import type { ExecResult, RemoteDirEntry, SshCommandPolicy } from '../ssh/protocol.ts'
import type { ExecSession, ShellSession } from '../ssh/engine.ts'
import type { RemoteCapabilities } from '../ssh/capabilities/service.ts'

/** A minimal engine surface used by the provider-neutral POSIX adapters. */
export interface PosixRemoteEngine {
  exec(alias: string, command: string, timeoutMs?: number): Promise<ExecResult>
  exec(alias: string, command: string, options: { timeoutMs?: number; signal?: AbortSignal }): Promise<ExecResult>
  openExec(alias: string, command: string): Promise<ExecSession>
  openShell(alias: string, size: { cols: number; rows: number }): Promise<ShellSession>
  redact(text: string): string
  capabilities(alias: string, signal?: AbortSignal): Promise<RemoteCapabilities>
  stat(alias: string, remotePath: string, signal?: AbortSignal): Promise<{ type: 'dir' | 'file' | 'other'; size: number; mtimeMs: number; mode: number }>
  lstat(alias: string, remotePath: string, signal?: AbortSignal): Promise<{ type: 'file' | 'directory' | 'symlink' | 'other'; size: number; mtimeMs: number; mode: number } | undefined>
  ls(alias: string, path: string, signal?: AbortSignal): Promise<RemoteDirEntry[]>
  realpaths(alias: string, remotePaths: readonly string[], signal?: AbortSignal): Promise<string[]>
  canonicalRemotePath(alias: string, remotePath: string, options?: { allowMissingLeaf?: boolean; signal?: AbortSignal }): Promise<string>
  readStream(alias: string, remotePath: string, signal?: AbortSignal, range?: { offset: number; length: number }): Promise<Readable>
  readFile(alias: string, remotePath: string, maxBytes?: number, signal?: AbortSignal): Promise<{ content: Buffer; mtime: number; size: number }>
  writeFile(alias: string, remotePath: string, content: Buffer, expectedMtime?: number, signal?: AbortSignal): Promise<{ mtime: number }>
  mkdir(alias: string, remotePath: string, signal?: AbortSignal): Promise<void>
  rm(alias: string, remotePath: string, recursive?: boolean, signal?: AbortSignal): Promise<void>
  rename(alias: string, fromPath: string, toPath: string, signal?: AbortSignal): Promise<void>
  find?(alias: string): { commandPolicy?: SshCommandPolicy } | undefined
  /** Optional transport-specific cleanup of the probed login environment. */
  scrubEnvironment?(environment: Map<string, string>): void
}
