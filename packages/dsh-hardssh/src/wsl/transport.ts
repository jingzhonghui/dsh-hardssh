/**
 * Low-level Windows -> WSL transport.
 *
 * Every operation starts `wsl.exe` directly with an argv array (never through
 * a Windows shell). stdout is treated as a pure binary channel: WSL host
 * diagnostics live on stderr, except for a few failed-startup cases where
 * `wsl.exe` writes to stdout and returns a Windows (unsigned) exit code; those
 * are rejected as host failures before Linux data is interpreted.
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { StringDecoder } from 'node:string_decoder'

/** Windows environment variable names `wsl.exe` itself needs. */
const HOST_ENV_KEYS = new Set([
  'systemroot', 'windir', 'systemdrive', 'comspec', 'pathext', 'path', 'temp', 'tmp',
  'userprofile', 'appdata', 'localappdata', 'programdata', 'programfiles', 'programfiles(x86)',
  'public', 'homedrive', 'homepath', 'number_of_processors', 'processor_architecture', 'os',
])

/** A minimal, credential-free Windows environment for launching wsl.exe. */
export function wslHostEnv(extra?: Record<string, string>): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [name, value] of Object.entries(process.env)) {
    if (value !== undefined && HOST_ENV_KEYS.has(name.toLowerCase())) env[name] = value
  }
  // Keep our own contract variables out of WSLENV; Linux-side variables are
  // built explicitly by the caller.
  env.WSL_UTF8 = '1'
  env.WSLENV = ''
  for (const [name, value] of Object.entries(extra ?? {})) env[name] = value
  return env
}

/** Absolute wsl.exe when present, otherwise the bare name for PATH lookup. */
export function defaultWslExe(): string {
  const systemRoot = process.env.SystemRoot ?? process.env.WINDIR
  if (systemRoot !== undefined) {
    const candidate = join(systemRoot, 'System32', 'wsl.exe')
    if (existsSync(candidate)) return candidate
  }
  return 'wsl.exe'
}

/** True for a line emitted by wsl.exe about itself rather than by the command. */
function isWslDiagnosticLine(line: string): boolean {
  return /^(?:wsl:|<3>WSL\b|WSL\s*:)/i.test(line)
}

/**
 * Drop the leading `wsl.exe` diagnostic banner (for example the localized
 * localhost-proxy warning emitted before every command on some hosts).
 * Only the leading contiguous diagnostic lines are removed; later command
 * output is untouched.
 */
export function stripWslDiagnostics(text: string): string {
  let rest = text
  while (rest !== '') {
    const newline = rest.indexOf('\n')
    const line = newline < 0 ? rest : rest.slice(0, newline + 1)
    if (!isWslDiagnosticLine(line)) break
    rest = rest.slice(line.length)
  }
  return rest
}

/**
 * Streaming stderr cleaner. It holds only the first prospective diagnostic
 * line(s) and releases everything else immediately, preserving byte order and
 * UTF-8 text.
 */
export class WslStderrFilter {
  private readonly decoder = new StringDecoder('utf8')
  private pending = ''
  private atStart = true

  constructor(private readonly emit: (chunk: Buffer) => void) {}

  /** Feed one raw stderr chunk from wsl.exe. */
  push(chunk: Buffer): void {
    if (!this.atStart) {
      this.emit(Buffer.from(chunk))
      return
    }
    this.pending += this.decoder.write(chunk)
    this.drain(false)
  }

  /** Flush at process close. */
  end(): void {
    if (!this.atStart) return
    this.pending += this.decoder.end()
    this.drain(true)
    this.atStart = false
  }

  private drain(final: boolean): void {
    while (this.atStart) {
      const newline = this.pending.indexOf('\n')
      if (newline >= 0) {
        const line = this.pending.slice(0, newline + 1)
        if (isWslDiagnosticLine(line)) {
          this.pending = this.pending.slice(line.length)
          continue
        }
        // First real command output: release it and everything after.
        this.atStart = false
        if (this.pending !== '') {
          this.emit(Buffer.from(this.pending, 'utf8'))
          this.pending = ''
        }
        return
      }
      // No newline yet. Wait only while the partial line could still become a
      // WSL diagnostic; release ordinary first output without latency.
      const head = this.pending.toLowerCase()
      const maybeDiagnostic = head === ''
        || ['wsl:', '<3>wsl'].some(marker => marker.startsWith(head) || head.startsWith(marker))
      if (maybeDiagnostic && !final) return
      if (final && isWslDiagnosticLine(this.pending)) {
        this.pending = ''
        this.atStart = false
        return
      }
      this.atStart = false
      if (this.pending !== '') {
        this.emit(Buffer.from(this.pending, 'utf8'))
        this.pending = ''
      }
      return
    }
  }
}

/** wsl.exe reached the host but the request never became a Linux command. */
export class WslHostError extends Error {
  constructor(message: string, readonly exitCode: number | null) {
    super(message)
    this.name = 'WslHostError'
  }
}

/** Timeout/abort outcome collected by runWsl. */
export interface WslRunOptions {
  input?: Buffer | string
  timeoutMs?: number
  signal?: AbortSignal
  /** Hard cap on collected stdout bytes; exceeding it kills the command. */
  maxStdoutBytes?: number
  /** Working directory inside the distribution. */
  cwd?: string
  /** Run as this WSL user when provided. */
  user?: string
  /** Override the wsl.exe executable (tests inject a fake). */
  wslExe?: string
  /** Extra host environment (internal use/tests only). */
  hostEnv?: Record<string, string>
  /** Raw Linux argv executed through --exec. */
  argv: readonly string[]
}

/** Result of one collected wsl.exe invocation. */
export interface WslRunResult {
  code: number | null
  signal: NodeJS.Signals | null
  stdout: Buffer
  stderr: Buffer
  timedOut: boolean
  aborted: boolean
}

/** Marker for abort/timeout errors thrown by streaming helpers. */
export function killChild(child: ChildProcessWithoutNullStreams): void {
  try {
    if (child.exitCode === null && child.signalCode === null) child.kill()
  } catch { /* already gone */ }
  try { child.stdin?.destroy() } catch { /* already closed */ }
}

/** Spawn wsl.exe for one distribution (all callers should use this helper). */
export function spawnWsl(distro: string, options: WslRunOptions): ChildProcessWithoutNullStreams {
  const args: string[] = []
  if (options.user !== undefined && options.user !== '') args.push('--user', options.user)
  if (options.cwd !== undefined && options.cwd !== '') args.push('--cd', options.cwd)
  args.push('--exec', ...options.argv)
  return spawn(options.wslExe ?? defaultWslExe(), ['--distribution', distro, ...args], {
    env: wslHostEnv(options.hostEnv),
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  })
}

/** Human-readable diagnostic text from a failed raw host invocation. */
function hostFailureText(stdout: Buffer, stderr: Buffer): string {
  const out = stripWslDiagnostics(stdout.toString('utf8')).replace(/\0/g, '').trim()
  const err = stripWslDiagnostics(stderr.toString('utf8')).replace(/\0/g, '').trim()
  return out !== '' ? out : err !== '' ? err : 'wsl.exe failed without a diagnostic'
}

/**
 * Run one Linux argv through wsl.exe and collect its output.
 *
 * A Windows exit code outside the Unix 0..255 range means wsl.exe itself
 * failed (for example the distribution disappeared); that rejects with
 * WslHostError instead of masquerading as a Linux exit status.
 */
export function runWsl(distro: string, options: WslRunOptions): Promise<WslRunResult> {
  return new Promise<WslRunResult>((resolve, reject) => {
    let child: ChildProcessWithoutNullStreams
    try {
      child = spawnWsl(distro, options)
    } catch (error: unknown) {
      reject(error)
      return
    }
    const maxStdout = options.maxStdoutBytes ?? 64 * 1024 * 1024
    const outChunks: Buffer[] = []
    const errChunks: Buffer[] = []
    let outBytes = 0
    let timedOut = false
    let aborted = false
    let overflow = false
    let settled = false
    let timer: NodeJS.Timeout | undefined
    const stderrFilter = new WslStderrFilter(chunk => errChunks.push(chunk))
    const abort = (): void => {
      if (settled) return
      aborted = true
      killChild(child)
    }
    const cleanup = (): void => {
      if (timer !== undefined) clearTimeout(timer)
      options.signal?.removeEventListener('abort', abort)
    }
    child.stdout.on('data', (chunk: Buffer) => {
      outBytes += chunk.length
      if (outBytes > maxStdout) {
        overflow = true
        killChild(child)
        return
      }
      outChunks.push(chunk)
    })
    child.stderr.on('data', (chunk: Buffer) => { stderrFilter.push(chunk) })
    child.on('error', (error: NodeJS.ErrnoException) => {
      if (settled) return
      settled = true
      cleanup()
      stderrFilter.end()
      reject(new WslHostError(
        error.code === 'ENOENT'
          ? 'Windows Subsystem for Linux is unavailable: wsl.exe was not found'
          : `failed to launch wsl.exe: ${error.message}`,
        null,
      ))
    })
    child.on('close', (code, signal) => {
      if (settled) return
      settled = true
      cleanup()
      stderrFilter.end()
      const stdout = Buffer.concat(outChunks)
      const stderr = Buffer.concat(errChunks)
      if (overflow && !timedOut && !aborted) {
        reject(new Error(`wsl.exe output exceeded the ${maxStdout}-byte collection limit`))
        return
      }
      if (!timedOut && !aborted && code !== null && (code > 255 || code < 0)) {
        reject(new WslHostError(hostFailureText(stdout, stderr), code))
        return
      }
      resolve({ code, signal, stdout, stderr, timedOut, aborted })
    })
    if (options.timeoutMs !== undefined && options.timeoutMs > 0) {
      timer = setTimeout(() => {
        if (settled) return
        timedOut = true
        killChild(child)
      }, options.timeoutMs)
      timer.unref?.()
    }
    if (options.signal !== undefined) {
      if (options.signal.aborted) {
        abort()
      } else {
        options.signal.addEventListener('abort', abort, { once: true })
      }
    }
    try {
      if (options.input !== undefined) child.stdin.end(options.input)
      else child.stdin.end()
    } catch { /* child failed to start; its error/close settles the promise */ }
  })
}

/**
 * Text-oriented convenience wrapper. Non-zero Linux exits are ordinary
 * results; only wsl.exe-level failures reject.
 */
export async function runWslText(distro: string, options: WslRunOptions): Promise<{
  code: number | null
  stdout: string
  stderr: string
  timedOut: boolean
  aborted: boolean
}> {
  const result = await runWsl(distro, options)
  return {
    code: result.code,
    stdout: result.stdout.toString('utf8'),
    stderr: result.stderr.toString('utf8'),
    timedOut: result.timedOut,
    aborted: result.aborted,
  }
}
