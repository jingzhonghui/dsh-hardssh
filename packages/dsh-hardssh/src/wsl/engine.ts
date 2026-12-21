/**
 * Native WSL engine: implements the same POSIX resource primitives the shared
 * filesystem, subprocess and search adapters use, but transports every
 * operation through `wsl.exe --exec` instead of SSH/SFTP.
 *
 * Each WslEngine is bound to one distribution + optional Linux user. Internal
 * file primitives use GNU/coreutils commands verified before release; user
 * commands are always executed by `/bin/sh -c <command>` inside the
 * distribution and never by a Windows shell.
 */
import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { PassThrough, type Readable, type Writable } from 'node:stream'
import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import type { Context } from '@deepseek-ai/cordis'
import { LocalSubprocessRuntime } from '@deepseek-ai/dsh-subprocess-local'
import type { SubprocessTerminalHandle } from '@deepseek-ai/dsh-subprocess'
import type { PosixRemoteEngine } from '../remote/posix-engine.ts'
import type { ExecResult, RemoteDirEntry } from '../ssh/protocol.ts'
import type { ExecSession, ShellSession } from '../ssh/engine.ts'
import type { RemoteCapabilities } from '../ssh/capabilities/service.ts'
import { capabilityProbeCommand, classifyCapabilities, unknownCapabilities } from '../ssh/capabilities/service.ts'
import { shellQuote } from '../shell.ts'
import { BoundedUtf8Output } from '../ssh/exec/output.ts'
import { defaultWslExe, killChild, runWsl, spawnWsl, stripWslDiagnostics, WslStderrFilter, type WslRunResult } from './transport.ts'
import { validateDistroName, validateWslUser } from './distro.ts'

/** Tunable limits for the WSL engine (tests inject small values). */
export interface WslEngineOptions {
  user?: string
  root?: string
  wslExe?: string
  defaultExecTimeoutMs?: number
  maxOutputBytes?: number
  /** Windows CreateProcess command-line budget; long scripts go through stdin. */
  maxInlineCommandChars?: number
  /** Test seam: context-less engines skip terminal allocation. */
  context?: Context
}

const DEFAULT_MAX_OUTPUT_BYTES = 4 * 1024 * 1024
const MAX_INLINE_COMMAND_CHARS = 28_000
const DEFAULT_READ_LIMIT = 64 * 1024 * 1024

/**
 * Enforce an exec budget inside WSL with coreutils `timeout`. Unlike the SSH
 * wrapper there is no Windows-side client timer to fire first, so the budget
 * is rounded up to whole seconds without extra slack. When `timeout` is
 * unavailable the command runs verbatim (preflight reports the degradation).
 */
function wrapWslBudget(command: string, budgetMs: number): string {
  const seconds = Math.max(1, Math.ceil(budgetMs / 1000))
  const quoted = shellQuote(command)
  const shell = '"${SHELL:-/bin/sh}"'
  return 'if command -v timeout >/dev/null 2>&1; then '
    + `if timeout -k 1 0 true >/dev/null 2>&1; then timeout -k 1 ${seconds} ${shell} -c ${quoted}; `
    + `else timeout -s KILL ${seconds} ${shell} -c ${quoted}; fi; `
    + `else ${command}; fi`
}

/** Linux chmod-style type bits derived from GNU find's `%y`. */
function typeBits(type: string): number {
  switch (type) {
    case 'd': return 0o040000
    case 'f': return 0o100000
    case 'l': return 0o120000
    case 'p': return 0o010000
    case 's': return 0o140000
    case 'b': return 0o060000
    case 'c': return 0o020000
    default: return 0
  }
}

function statType(mode: number): 'dir' | 'file' | 'other' {
  const kind = mode & 0o170000
  if (kind === 0o040000) return 'dir'
  if (kind === 0o100000) return 'file'
  return 'other'
}

function lstatType(mode: number): 'file' | 'directory' | 'symlink' | 'other' {
  const kind = mode & 0o170000
  if (kind === 0o120000) return 'symlink'
  if (kind === 0o040000) return 'directory'
  if (kind === 0o100000) return 'file'
  return 'other'
}

function missingMessage(stderr: string): boolean {
  return /no such file|not found|does not exist/i.test(stderr)
}

/** Normalize an error thrown by internal GNU tools for the shared mapError. */
function toolError(stderr: string, fallback: string): Error {
  const message = stripWslDiagnostics(stderr).replace(/\0/g, '').trim()
  return new Error(message !== '' ? message : fallback)
}

/** Live streaming exec session backed by one wsl.exe child process. */
class WslExecSession implements ExecSession {
  readonly stdin: Writable
  readonly pidFile: string
  private readonly child: ChildProcessWithoutNullStreams
  private readonly stderrFilter: WslStderrFilter
  private dataHandler: ((data: Buffer) => void) | undefined
  private errHandler: ((data: Buffer) => void) | undefined
  private exitHandler: ((code: number | null, error?: string) => void) | undefined
  private readonly pendingData: Buffer[] = []
  private readonly pendingErr: Buffer[] = []
  private exitOutcome: { code: number | null; error?: string } | undefined
  private ended = false

  constructor(
    private readonly runtime: WslEngine,
    child: ChildProcessWithoutNullStreams,
    private readonly filesToClean: readonly string[],
    pidFile: string,
  ) {
    this.child = child
    this.stdin = child.stdin
    this.pidFile = pidFile
    this.stderrFilter = new WslStderrFilter(chunk => { this.pushErr(chunk) })
    child.stdout.on('data', (chunk: Buffer) => { this.pushData(chunk) })
    child.stderr.on('data', (chunk: Buffer) => { this.stderrFilter.push(chunk) })
    child.on('error', (error: Error) => { this.finish(null, error.message) })
    child.on('close', (code) => {
      this.stderrFilter.end()
      this.finish(code, undefined)
    })
  }

  private pushData(chunk: Buffer): void {
    if (this.dataHandler !== undefined) this.dataHandler(chunk)
    else this.pendingData.push(chunk)
  }

  private pushErr(chunk: Buffer): void {
    if (chunk.length === 0) return
    if (this.errHandler !== undefined) this.errHandler(chunk)
    else this.pendingErr.push(chunk)
  }

  private finish(code: number | null, error?: string): void {
    if (this.exitOutcome !== undefined) return
    this.exitOutcome = error === undefined ? { code } : { code, error }
    this.runtime.cleanupFiles(this.filesToClean)
    if (this.exitHandler !== undefined) this.exitHandler(this.exitOutcome.code, this.exitOutcome.error)
  }

  set onData(handler: ((data: Buffer) => void) | undefined) {
    this.dataHandler = handler
    if (handler !== undefined) {
      for (const chunk of this.pendingData.splice(0)) handler(chunk)
    }
  }

  get onData(): ((data: Buffer) => void) | undefined { return this.dataHandler }

  set onErrData(handler: ((data: Buffer) => void) | undefined) {
    this.errHandler = handler
    if (handler !== undefined) {
      for (const chunk of this.pendingErr.splice(0)) handler(chunk)
    }
  }

  get onErrData(): ((data: Buffer) => void) | undefined { return this.errHandler }

  set onExit(handler: ((code: number | null, error?: string) => void) | undefined) {
    this.exitHandler = handler
    if (handler !== undefined && this.exitOutcome !== undefined) handler(this.exitOutcome.code, this.exitOutcome.error)
  }

  get onExit(): ((code: number | null, error?: string) => void) | undefined { return this.exitHandler }

  send(data: string): void { this.stdin.write(data) }

  resize(_cols: number, _rows: number): void { /* no PTY on the exec channel */ }

  signal(name: string): void {
    if (this.ended) return
    void this.runtime.signalProcess(this.pidFile, name)
    if (name.toUpperCase() === 'KILL') {
      // Backstop for a wrapper that never managed to publish its PID.
      setTimeout(() => { if (!this.ended) killChild(this.child) }, 500).unref?.()
    }
  }

  close(): void {
    if (this.ended) return
    this.ended = true
    killChild(this.child)
  }

  pause(): void {
    this.child.stdout.pause()
    this.child.stderr.pause()
  }

  resume(): void {
    this.child.stdout.resume()
    this.child.stderr.resume()
  }

  end(data?: string): void {
    if (data === undefined) this.stdin.end()
    else this.stdin.end(data)
  }
}

/** Interactive shell over DSH's bundled ConPTY/node-pty stack. */
class WslShellSession implements ShellSession {
  onData?: (data: Buffer) => void
  onExit?: (code: number | null, error?: string) => void
  private readonly pending: Buffer[] = []
  private exitOutcome: { code: number | null; error?: string } | undefined

  constructor(private readonly terminal: SubprocessTerminalHandle) {
    terminal.output.on('data', (chunk: Buffer) => {
      if (this.onData !== undefined) this.onData(chunk)
      else this.pending.push(chunk)
    })
    terminal.done.then(
      (outcome) => { this.finish(outcome.exitCode ?? null) },
      (error: unknown) => { this.finish(null, error instanceof Error ? error.message : String(error)) },
    )
    Object.defineProperty(this, 'onData', {
      configurable: true,
      enumerable: true,
      get: () => this.dataTarget,
      set: (handler: ((data: Buffer) => void) | undefined) => {
        this.dataTarget = handler
        if (handler !== undefined) {
          for (const chunk of this.pending.splice(0)) handler(chunk)
        }
      },
    })
  }

  private dataTarget?: (data: Buffer) => void

  private finish(code: number | null, error?: string): void {
    if (this.exitOutcome !== undefined) return
    this.exitOutcome = error === undefined ? { code } : { code, error }
    this.onExit?.(code, error)
  }

  send(data: string): void { void this.terminal.write(data).catch(() => {}) }

  resize(cols: number, rows: number): void { void this.terminal.resize(cols, rows).catch(() => {}) }

  signal(_name: string): void {
    // ConPTY exposes Windows process termination only; whole-session cleanup
    // uses it as the TERM/KILL backstop.
    void this.terminal.terminate().catch(() => {})
  }

  close(): void { void this.terminal.terminate().catch(() => {}) }

  pause(): void { this.terminal.output.pause() }

  resume(): void { this.terminal.output.resume() }
}

/**
 * WSL-backed POSIX engine. One instance belongs to one workspace connection.
 */
export class WslEngine implements PosixRemoteEngine {
  readonly distro: string
  readonly user: string | undefined
  readonly root: string
  private readonly wslExe: string | undefined
  private readonly defaultExecTimeoutMs: number
  private readonly maxOutputBytes: number
  private readonly maxInlineCommandChars: number
  private readonly context: Context | undefined
  private cachedCapabilities: RemoteCapabilities | undefined
  private pendingCapabilities: Promise<RemoteCapabilities> | undefined
  private ptyRuntime: LocalSubprocessRuntime | undefined
  private loginShell: string | undefined
  private disposed = false

  constructor(distro: string, options: WslEngineOptions = {}) {
    this.distro = validateDistroName(distro)
    this.user = validateWslUser(options.user)
    this.root = options.root ?? '/'
    this.wslExe = options.wslExe
    this.defaultExecTimeoutMs = options.defaultExecTimeoutMs ?? 30_000
    this.maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES
    this.maxInlineCommandChars = options.maxInlineCommandChars ?? MAX_INLINE_COMMAND_CHARS
    this.context = options.context
  }

  /** Internal helper shared with the exec session. */
  get pidFilePlaceholder(): string { return '' }

  // ------------------------------------------------------------- transport

  private spawnOptions(argv: readonly string[], cwd = '/') {
    return {
      argv,
      cwd,
      ...(this.user === undefined ? {} : { user: this.user }),
      ...(this.wslExe === undefined ? {} : { wslExe: this.wslExe }),
    }
  }

  /** Run one fixed Linux argv (internal use only). */
  private async runArgv(
    argv: readonly string[],
    options: { input?: Buffer | string; signal?: AbortSignal; timeoutMs?: number; maxStdoutBytes?: number; cwd?: string } = {},
  ): Promise<WslRunResult> {
    return await runWsl(this.distro, {
      ...this.spawnOptions(argv, options.cwd ?? '/'),
      ...(options.input === undefined ? {} : { input: options.input }),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
      ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
      ...(options.maxStdoutBytes === undefined ? {} : { maxStdoutBytes: options.maxStdoutBytes }),
    })
  }

  /** Delete temporary Linux files best-effort. */
  cleanupFiles(paths: readonly string[]): void {
    if (paths.length === 0) return
    void this.runArgv(['/bin/rm', '-f', '--', ...paths], { timeoutMs: 5_000 }).catch(() => {})
  }

  private argvLength(chars: readonly string[]): number {
    return chars.reduce((total, value) => total + value.length + 3, 0)
  }

  /** Write a shell script through stdin so long commands never hit CreateProcess limits. */
  private async writeScriptFile(content: string, signal?: AbortSignal): Promise<string> {
    const path = `/tmp/dsh-wsl-${randomUUID()}.sh`
    const result = await this.runArgv(
      ['/bin/sh', '-c', 'umask 077 && /bin/cat > "$1"', 'sh', path],
      { input: content, timeoutMs: 15_000, ...(signal === undefined ? {} : { signal }) },
    )
    if (result.code !== 0) throw toolError(result.stderr.toString('utf8'), `failed to stage WSL script (exit ${String(result.code)})`)
    return path
  }

  /**
   * Execute a POSIX command string in the distribution. Long command lines are
   * staged via stdin; short ones go directly to `/bin/sh -c`.
   */
  private async shellArgv(command: string, signal?: AbortSignal): Promise<{ argv: string[]; tempScript?: string }> {
    const direct = ['/bin/sh', '-c', command]
    const fixed = this.user === undefined ? [] : ['--user', this.user]
    if (this.argvLength([...fixed, '--exec', ...direct, this.distro]) <= this.maxInlineCommandChars) return { argv: direct }
    const script = await this.writeScriptFile(command, signal)
    return { argv: ['/bin/sh', script], tempScript: script }
  }

  async signalProcess(pidFile: string, name: string): Promise<void> {
    if (!/^(TERM|KILL|INT|HUP|QUIT|USR1|USR2)$/i.test(name)) return
    const script = 'p=$(/bin/cat -- "$1" 2>/dev/null) || exit 0; /bin/kill -s "$2" -- "-$p" 2>/dev/null || /bin/kill -s "$2" -- "$p" 2>/dev/null || true'
    try {
      await this.runArgv(['/bin/sh', '-c', script, 'sh', pidFile, name.toUpperCase()], { timeoutMs: 5_000 })
    } catch { /* best-effort signal delivery */ }
  }

  // ----------------------------------------------------------- environment

  /** Keep only native Linux PATH entries; never inherit Windows interop paths. */
  scrubEnvironment(environment: Map<string, string>): void {
    const raw = environment.get('PATH') ?? ''
    const native = raw.split(':').filter(entry =>
      entry.startsWith('/')
      && !entry.startsWith('/mnt/')
      && !/^\/[a-z]\//i.test(entry)
      && !entry.startsWith('/init'),
    )
    const defaults = ['/usr/local/sbin', '/usr/local/bin', '/usr/sbin', '/usr/bin', '/sbin', '/bin']
    const unique = [...new Set([...native, ...defaults])]
    environment.set('PATH', unique.join(':'))
    for (const name of ['WSLENV', 'WSL_INTEROP', 'WSL_DISTRO_NAME', 'WSLENV_EMPTY']) environment.delete(name)
  }

  // ------------------------------------------------------------- exec API

  /**
   * Execute one command and collect bounded stdout/stderr. A Linux non-zero
   * exit is a normal result; wsl.exe-level startup failures reject.
   */
  exec(alias: string, command: string, timeoutMs?: number): Promise<ExecResult>
  exec(alias: string, command: string, options: { timeoutMs?: number; signal?: AbortSignal }): Promise<ExecResult>
  async exec(alias: string, command: string, optionsOrTimeout?: number | { timeoutMs?: number; signal?: AbortSignal }): Promise<ExecResult> {
    void alias
    const options = typeof optionsOrTimeout === 'number' ? { timeoutMs: optionsOrTimeout } : optionsOrTimeout ?? {}
    const signal = options.signal
    if (signal?.aborted === true) throw signal.reason instanceof Error ? signal.reason : new Error('WSL exec aborted')
    const started = Date.now()
    const budget = options.timeoutMs !== undefined && options.timeoutMs > 0
      ? options.timeoutMs
      : this.defaultExecTimeoutMs
    // No client-side timer: wsl.exe is only the Windows relay. Killing it can
    // leave the Linux group (coreutils timeout + command) reparented and alive.
    // The server-budget wrapper enforces the deadline inside WSL and signals
    // the command's own process group; an external AbortSignal uses the same
    // PID-record channel as openExec.
    const wrapped = wrapWslBudget(command, budget)
    const staged = await this.shellArgv(wrapped, signal)
    let result: { stdout: Buffer; stderr: Buffer; code: number | null; timedOut: boolean }
    if (signal === undefined) {
      const raw = await this.runArgv(staged.argv, {})
      const timedOut = raw.code === 124 && budget > 0
      result = { stdout: raw.stdout, stderr: raw.stderr, code: raw.code, timedOut }
    } else {
      result = await this.runAbortable(staged.argv, signal, staged.tempScript)
    }
    if (staged.tempScript !== undefined) this.cleanupFiles([staged.tempScript])
    const timedOut = result.timedOut
    const stdout = new BoundedUtf8Output(this.maxOutputBytes)
    stdout.append(result.stdout)
    const stderr = new BoundedUtf8Output(this.maxOutputBytes)
    stderr.append(result.stderr)
    const exitCode = result.code
    return {
      success: exitCode === 0 && !timedOut,
      exitCode,
      timedOut,
      stdout: stdout.finish(),
      stderr: stderr.finish(),
      durationMs: Date.now() - started,
      ...(timedOut ? { error: `command timed out after ${budget} ms` } : {}),
    }
  }

  /**
   * Run a staged command with external cancellation while keeping the Linux
   * process group addressable. The abort sends KILL to the recorded group;
   * the relay process is never used as the sole cancellation lever.
   */
  private async runAbortable(argv: readonly string[], signal: AbortSignal, tempScript?: string): Promise<{ stdout: Buffer; stderr: Buffer; code: number | null; timedOut: boolean }> {
    if (signal.aborted) {
      return { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), code: null, timedOut: false }
    }
    const pidFile = `/tmp/dsh-wsl-${randomUUID()}.pid`
    const wrapper = 'umask 077; printf "%s\\n" "$$" > "$1" || exit 125; shift; exec "$@"'
    const child = spawnWsl(this.distro, this.spawnOptions(['/bin/sh', '-c', wrapper, 'sh', pidFile, ...argv], '/'))
    const errChunks: Buffer[] = []
    const outChunks: Buffer[] = []
    const onAbort = (): void => {
      void this.signalProcess(pidFile, 'KILL')
      // The Linux KILL ends the relay naturally; this is only a late backstop.
      setTimeout(() => { if (child.exitCode === null && child.signalCode === null) killChild(child) }, 2_000).unref?.()
    }
    signal.addEventListener('abort', onAbort, { once: true })
    child.stdout.on('data', (chunk: Buffer) => { outChunks.push(chunk) })
    const stderrFilter = new WslStderrFilter(chunk => { errChunks.push(chunk) })
    child.stderr.on('data', (chunk: Buffer) => { stderrFilter.push(chunk) })
    const raw = await new Promise<{ code: number | null; error?: string }>((resolve) => {
      let settled = false
      const finish = (value: { code: number | null; error?: string }): void => {
        if (settled) return
        settled = true
        signal.removeEventListener('abort', onAbort)
        stderrFilter.end()
        resolve(value)
      }
      child.on('error', (error: Error) => finish({ code: null, error: error.message }))
      child.on('close', (code) => finish({ code }))
      child.stdin.end()
    })
    this.cleanupFiles([pidFile, ...(tempScript === undefined ? [] : [tempScript])])
    if (raw.error !== undefined) throw new Error(`failed to run WSL command: ${raw.error}`)
    if (signal.aborted) {
      await new Promise(resolve => setTimeout(resolve, 150))
    }
    return { stdout: Buffer.concat(outChunks), stderr: Buffer.concat(errChunks), code: signal.aborted ? null : raw.code, timedOut: false }
  }

  /**
   * Start one streaming command. The outer sh records its PID (which is also
   * the process-group id in the WSL session) so TERM/KILL can target the whole
   * Linux group instead of only the Windows relay process.
   */
  async openExec(alias: string, command: string): Promise<ExecSession> {
    void alias
    const staged = await this.shellArgv(command)
    const wrapper = 'umask 077; printf "%s\\n" "$$" > "$1" || exit 125; shift; exec "$@"'
    const pidFile = `/tmp/dsh-wsl-${randomUUID()}.pid`
    const argv = ['/bin/sh', '-c', wrapper, 'sh', pidFile, ...staged.argv]
    const child = spawnWsl(this.distro, this.spawnOptions(argv, '/'))
    const clean = [pidFile, ...(staged.tempScript === undefined ? [] : [staged.tempScript])]
    return new WslExecSession(this, child, clean, pidFile)
  }

  /**
   * Allocate an interactive Linux shell through DSH's bundled ConPTY stack.
   * The Windows top-level process is wsl.exe; its Linux child receives the
   * terminal and delivers PTY I/O and resizing inside the distribution.
   */
  async openShell(alias: string, size: { cols: number; rows: number }): Promise<ShellSession> {
    void alias
    if (this.context === undefined) throw new Error('WSL terminal allocation requires a Cordis context')
    if (this.disposed) throw new Error('WSL engine is disposed')
    void this.defaultExecTimeoutMs
    if (this.loginShell === undefined) {
      const probe = await this.exec('', 'getent passwd "$(id -un)" 2>/dev/null | cut -d: -f7', 5_000).catch(() => undefined)
      const candidate = probe?.stdout.split('\n')[0]?.trim() ?? ''
      this.loginShell = candidate.startsWith('/') ? candidate : '/bin/bash'
    }
    this.ptyRuntime ??= new LocalSubprocessRuntime(this.context.isolate('subprocess-wsl-pty') as Context)
    const argv = [
      this.wslExe ?? defaultWslExe(),
      '--distribution', this.distro,
      ...(this.user === undefined ? [] : ['--user', this.user]),
      '--cd', this.root,
      '--exec', this.loginShell, '-l',
    ]
    const terminal = await this.ptyRuntime.spawnTerminal({
      argv,
      cwd: homedir(),
      env: { WSL_UTF8: '1', WSLENV: '', TERM: 'xterm-256color' },
      rows: size.rows,
      cols: size.cols,
      terminalType: 'xterm-256color',
      graceMs: 5_000,
    })
    return new WslShellSession(terminal)
  }

  // ------------------------------------------------------------- file API

  async stat(alias: string, remotePath: string, signal?: AbortSignal): Promise<{ type: 'dir' | 'file' | 'other'; size: number; mtimeMs: number; mode: number }> {
    void alias
    const result = await this.runArgv(['/usr/bin/stat', '-L', '-c', '%f\t%s\t%Y', '--', remotePath], { ...(signal === undefined ? {} : { signal }) })
    if (result.code !== 0) throw toolError(result.stderr.toString('utf8'), `stat failed with exit code ${String(result.code)}`)
    const [modeHex, sizeText, mtimeText] = result.stdout.toString('utf8').split('\t')
    const mode = Number.parseInt(modeHex ?? '', 16)
    const size = Number.parseInt(sizeText ?? '', 10)
    const mtimeSeconds = Number.parseInt(mtimeText ?? '', 10)
    if (!Number.isFinite(mode) || !Number.isFinite(size) || !Number.isFinite(mtimeSeconds)) {
      throw new Error(`stat returned an invalid report for '${remotePath}'`)
    }
    return { type: statType(mode), size, mtimeMs: mtimeSeconds * 1000, mode }
  }

  async lstat(alias: string, remotePath: string, signal?: AbortSignal): Promise<{ type: 'file' | 'directory' | 'symlink' | 'other'; size: number; mtimeMs: number; mode: number } | undefined> {
    void alias
    const result = await this.runArgv(['/usr/bin/stat', '-c', '%f\t%s\t%Y', '--', remotePath], { ...(signal === undefined ? {} : { signal }) })
    if (result.code !== 0) {
      const message = stripWslDiagnostics(result.stderr.toString('utf8')).replace(/\0/g, '').trim()
      if (missingMessage(message)) return undefined
      throw new Error(message !== '' ? message : `lstat failed with exit code ${String(result.code)}`)
    }
    const [modeHex, sizeText, mtimeText] = result.stdout.toString('utf8').split('\t')
    const mode = Number.parseInt(modeHex ?? '', 16)
    const size = Number.parseInt(sizeText ?? '', 10)
    const mtimeSeconds = Number.parseInt(mtimeText ?? '', 10)
    if (!Number.isFinite(mode) || !Number.isFinite(size) || !Number.isFinite(mtimeSeconds)) {
      throw new Error(`lstat returned an invalid report for '${remotePath}'`)
    }
    return { type: lstatType(mode), size, mtimeMs: mtimeSeconds * 1000, mode }
  }

  async ls(alias: string, path: string, signal?: AbortSignal): Promise<RemoteDirEntry[]> {
    void alias
    const format = '%y\\0%m\\0%s\\0%T@\\0%f\\0'
    const result = await this.runArgv(['/usr/bin/find', path, '-mindepth', '1', '-maxdepth', '1', '-printf', format], {
      ...(signal === undefined ? {} : { signal }),
      maxStdoutBytes: 64 * 1024 * 1024,
    })
    if (result.code !== 0) throw toolError(result.stderr.toString('utf8'), `ls failed with exit code ${String(result.code)}`)
    const fields = result.stdout.toString('utf8').split('\0')
    const entries: RemoteDirEntry[] = []
    const links: RemoteDirEntry[] = []
    for (let index = 0; index + 4 < fields.length; index += 5) {
      const type = fields[index] ?? ''
      const perms = Number.parseInt(fields[index + 1] ?? '', 8)
      const size = Number.parseInt(fields[index + 2] ?? '', 10)
      const mtimeMs = Math.round(Number.parseFloat(fields[index + 3] ?? '0') * 1000)
      const name = fields[index + 4] ?? ''
      if (name === '') continue
      const mode = (Number.isFinite(perms) ? perms : 0) | typeBits(type)
      const kind: RemoteDirEntry['type'] = type === 'd' ? 'dir' : type === 'f' ? 'file' : 'other'
      const entry: RemoteDirEntry = {
        name,
        type: kind,
        size: Number.isFinite(size) ? size : 0,
        mtimeMs: Number.isFinite(mtimeMs) ? mtimeMs : 0,
        mode,
      }
      entries.push(entry)
      if (type === 'l') links.push(entry)
    }
    // Mirror SFTP readdir classification: symlinks are typed by their target,
    // while their own lstat size/mode/mtime remain the entry metadata.
    await Promise.all(links.map(async (entry) => {
      try {
        const target = await this.stat(alias, `${path.replace(/\/+$/, '')}/${entry.name}`, signal)
        entry.type = target.type
      } catch {
        entry.type = 'other'
      }
    }))
    return entries
  }

  async realpaths(alias: string, remotePaths: readonly string[], signal?: AbortSignal): Promise<string[]> {
    void alias
    if (remotePaths.length === 0) return []
    const result = await this.runArgv(['/usr/bin/xargs', '-0', '-r', '/usr/bin/realpath', '-z', '--'], {
      input: Buffer.from(remotePaths.join('\0') + '\0', 'utf8'),
      ...(signal === undefined ? {} : { signal }),
    })
    if (result.code !== 0) throw toolError(result.stderr.toString('utf8'), `realpath failed with exit code ${String(result.code)}`)
    const resolved = result.stdout.toString('utf8').split('\0')
    if (resolved[resolved.length - 1] === '') resolved.pop()
    if (resolved.length !== remotePaths.length) {
      throw new Error(`realpath returned ${resolved.length} paths for ${remotePaths.length} inputs`)
    }
    return resolved
  }

  async canonicalRemotePath(alias: string, remotePath: string, options: { allowMissingLeaf?: boolean; signal?: AbortSignal } = {}): Promise<string> {
    void alias
    const args = ['/usr/bin/realpath', options.allowMissingLeaf === true ? '-m' : '-e', '-z', '--', remotePath]
    const result = await this.runArgv(args, { ...(options.signal === undefined ? {} : { signal: options.signal }) })
    if (result.code !== 0) throw toolError(result.stderr.toString('utf8'), `realpath failed with exit code ${String(result.code)}`)
    const value = result.stdout.toString('utf8').replace(/\0+$/, '')
    if (!value.startsWith('/')) throw new Error(`realpath returned an invalid path for '${remotePath}'`)
    return value
  }

  async readStream(alias: string, remotePath: string, signal?: AbortSignal, range?: { offset: number; length: number }): Promise<Readable> {
    void alias
    if (range !== undefined) {
      if (!Number.isSafeInteger(range.offset) || range.offset < 0 || !Number.isSafeInteger(range.length) || range.length <= 0) {
        throw new Error('invalid WSL read range')
      }
    }
    const script = range === undefined
      ? 'exec /bin/cat -- "$1"'
      : `exec /usr/bin/tail -c +${range.offset + 1} -- "$1" | /usr/bin/head -c ${range.length}`
    const argv = ['/bin/sh', '-c', script, 'sh', remotePath]
    const child = spawnWsl(this.distro, this.spawnOptions(argv, '/'))
    const output = new PassThrough()
    const errChunks: Buffer[] = []
    const errFilter = new WslStderrFilter(chunk => { errChunks.push(chunk) })
    let closed = false
    const onAbort = (): void => { if (!closed) { killChild(child); output.destroy(new Error('WSL read aborted')) } }
    signal?.addEventListener('abort', onAbort, { once: true })
    if (signal?.aborted === true) onAbort()
    child.stdout.on('data', (chunk: Buffer) => {
      if (!output.write(chunk)) child.stdout.pause()
    })
    output.on('drain', () => { child.stdout.resume() })
    child.stderr.on('data', (chunk: Buffer) => { errFilter.push(chunk) })
    child.on('error', (error: Error) => { closed = true; signal?.removeEventListener('abort', onAbort); output.destroy(error) })
    child.on('close', (code) => {
      closed = true
      signal?.removeEventListener('abort', onAbort)
      errFilter.end()
      if (code === 0) { output.end(); return }
      const detail = stripWslDiagnostics(Buffer.concat(errChunks).toString('utf8')).trim()
      output.destroy(new Error(detail !== '' ? detail : `WSL read failed with exit code ${String(code)}`))
    })
    output.on('close', () => {
      signal?.removeEventListener('abort', onAbort)
      if (!closed) { closed = true; killChild(child) }
    })
    return output
  }

  async readFile(alias: string, remotePath: string, maxBytes?: number, signal?: AbortSignal): Promise<{ content: Buffer; mtime: number; size: number }> {
    const info = await this.stat(alias, remotePath, signal)
    if (info.type === 'dir') throw new Error(`'${remotePath}' is a directory`)
    const limit = maxBytes ?? DEFAULT_READ_LIMIT
    if (!Number.isSafeInteger(limit) || limit <= 0) throw new Error('readFile maxBytes must be a positive safe integer')
    if (info.size > limit) throw new Error(`remote file exceeds the ${limit}-byte read limit: ${remotePath}`)
    const result = await this.runArgv(['/bin/cat', '--', remotePath], {
      maxStdoutBytes: limit + 1024,
      ...(signal === undefined ? {} : { signal }),
    })
    if (result.code !== 0) throw toolError(result.stderr.toString('utf8'), `failed to read '${remotePath}'`)
    if (result.stdout.length > limit) throw new Error(`remote file exceeded the ${limit}-byte read limit while streaming: ${remotePath}`)
    return { content: result.stdout, mtime: info.mtimeMs, size: info.size }
  }

  async writeFile(alias: string, remotePath: string, content: Buffer, expectedMtime?: number, signal?: AbortSignal): Promise<{ mtime: number }> {
    if (expectedMtime !== undefined) {
      const current = await this.stat(alias, remotePath, signal)
      if (current.mtimeMs !== expectedMtime) {
        throw new Error(`mtime conflict: remote mtime ${current.mtimeMs} != expected ${expectedMtime}`)
      }
    }
    const script = 'umask 077 && /bin/mkdir -p -- "$(/usr/bin/dirname -- "$1")" && /bin/cat > "$1"'
    const result = await this.runArgv(['/bin/sh', '-c', script, 'sh', remotePath], {
      input: content,
      ...(signal === undefined ? {} : { signal }),
    })
    if (result.code !== 0) throw toolError(result.stderr.toString('utf8'), `failed to write '${remotePath}'`)
    const after = await this.stat(alias, remotePath, signal)
    void alias
    return { mtime: after.mtimeMs }
  }

  async mkdir(alias: string, remotePath: string, signal?: AbortSignal): Promise<void> {
    void alias
    const result = await this.runArgv(['/bin/mkdir', '-p', '--', remotePath], { ...(signal === undefined ? {} : { signal }) })
    if (result.code !== 0) throw toolError(result.stderr.toString('utf8'), `mkdir failed with exit code ${String(result.code)}`)
  }

  async rm(alias: string, remotePath: string, recursive = false, signal?: AbortSignal): Promise<void> {
    const candidatePath = remotePath.replace(/\/+$/, '')
    if (remotePath === '' || candidatePath === '' || candidatePath === '/') {
      throw new Error(`refusing to delete root path '${remotePath}'`)
    }
    const leaf = await this.lstat(alias, candidatePath, signal)
    if (leaf === undefined) throw new Error(`rm: cannot remove '${remotePath}': No such file or directory`)
    if (leaf.type !== 'directory') {
      // Unlink by canonical path; a leaf symlink is removed, never followed
      // into its target's contents.
      if (leaf.type === 'symlink') {
        const result = await this.runArgv(['/bin/rm', '-f', '--', candidatePath], { ...(signal === undefined ? {} : { signal }) })
        if (result.code !== 0) throw toolError(result.stderr.toString('utf8'), `failed to remove '${remotePath}'`)
        return
      }
      const canonical = await this.canonicalRemotePath(alias, candidatePath, { ...(signal === undefined ? {} : { signal }) })
      const result = await this.runArgv(['/bin/rm', '-f', '--', canonical], { ...(signal === undefined ? {} : { signal }) })
      if (result.code !== 0) throw toolError(result.stderr.toString('utf8'), `failed to remove '${remotePath}'`)
      return
    }
    if (!recursive) throw new Error(`'${remotePath}' is a directory —pass recursive: true`)
    const canonical = await this.canonicalRemotePath(alias, candidatePath, { ...(signal === undefined ? {} : { signal }) })
    const normalized = canonical.replace(/\/+$/, '') || '/'
    if (normalized === '/') throw new Error(`refusing to delete root-equivalent path '${remotePath}'`)
    const result = await this.runArgv(['/bin/rm', '-rf', '--', normalized], { ...(signal === undefined ? {} : { signal }) })
    if (result.code !== 0) throw toolError(result.stderr.toString('utf8'), `failed to remove '${remotePath}'`)
  }

  async rename(alias: string, fromPath: string, toPath: string, signal?: AbortSignal): Promise<void> {
    void alias
    const result = await this.runArgv(['/bin/mv', '-f', '--', fromPath, toPath], { ...(signal === undefined ? {} : { signal }) })
    if (result.code !== 0) throw toolError(result.stderr.toString('utf8'), `rename failed with exit code ${String(result.code)}`)
  }

  // ----------------------------------------------------------- capabilities

  /**
   * Probe the distribution's real userland once. A failed or empty probe
   * returns unknown capabilities without caching so a transient failure never
   * pins the workspace to the slow path.
   */
  capabilities(alias: string, signal?: AbortSignal): Promise<RemoteCapabilities> {
    void alias
    if (this.cachedCapabilities !== undefined) return Promise.resolve(this.cachedCapabilities)
    if (this.pendingCapabilities !== undefined) return this.pendingCapabilities
    const pending = (async (): Promise<RemoteCapabilities> => {
      try {
        const result = await this.exec('', capabilityProbeCommand(), { timeoutMs: 5_000, ...(signal === undefined ? {} : { signal }) })
        if (result.timedOut || result.exitCode === null || result.stdout.trim() === '') return unknownCapabilities()
        const capabilities = classifyCapabilities(result.stdout)
        if (capabilities.platform === 'unknown' && capabilities.find.vendor === false && capabilities.grep.vendor === false) {
          return unknownCapabilities()
        }
        this.cachedCapabilities = capabilities
        return capabilities
      } catch {
        return unknownCapabilities()
      } finally {
        this.pendingCapabilities = undefined
      }
    })()
    this.pendingCapabilities = pending
    return pending
  }

  redact(text: string): string { return text }

  find(): undefined { return undefined }

  /** Stop the shared PTY helper and release its terminal handles. */
  dispose(): void {
    this.disposed = true
    this.cachedCapabilities = undefined
    this.pendingCapabilities = undefined
    this.ptyRuntime = undefined
  }
}
