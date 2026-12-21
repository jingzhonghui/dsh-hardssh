/** WSL distribution discovery on the Windows host. */
import { spawn } from 'node:child_process'
import { defaultWslExe, wslHostEnv } from './transport.ts'

/** One installed WSL distribution. */
export interface WslDistroInfo {
  name: string
  isDefault: boolean
}

/** Decode `wsl.exe` management output (UTF-8 with WSL_UTF8=1, UTF-16LE fallback). */
function decodeManagementOutput(buffer: Buffer): string {
  const sample = buffer.subarray(0, Math.min(buffer.length, 64))
  let zeros = 0
  for (const byte of sample) if (byte === 0) zeros += 1
  const text = zeros > sample.length / 4 ? buffer.toString('utf16le') : buffer.toString('utf8')
  return text.replace(/^\uFEFF/, '').replace(/\0/g, '')
}

/** Parse `wsl.exe --list --quiet` output into distro names. */
export function parseDistroList(text: string): WslDistroInfo[] {
  const distros: WslDistroInfo[] = []
  const seen = new Set<string>()
  for (const rawLine of text.replace(/\0/g, '').split(/\r?\n/)) {
    const line = rawLine.trim()
    if (line === '') continue
    const isDefault = line.startsWith('*')
    const name = (isDefault ? line.slice(1) : line).trim()
    if (name === '' || seen.has(name)) continue
    seen.add(name)
    distros.push({ name, isDefault })
  }
  return distros
}

/** Result of asking the Windows host for installed distributions. */
export interface WslDistroListing {
  ok: boolean
  distros: WslDistroInfo[]
  error?: string
}

/**
 * Enumerate installed distributions without starting one. Discovery is
 * read-only and cached by callers only briefly; errors return a typed result
 * so the UI can report "WSL is not installed" instead of failing plugin load.
 */
function listWslDistrosWithArgs(args: readonly string[], options: { wslExe?: string; timeoutMs?: number } = {}): Promise<WslDistroListing> {
  return new Promise((resolve) => {
    let stdout = ''
    let stderr = ''
    let settled = false
    let child: ReturnType<typeof spawn>
    const finish = (value: WslDistroListing): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(value)
    }
    try {
      child = spawn(options.wslExe ?? defaultWslExe(), [...args], {
        env: wslHostEnv(),
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      })
    } catch (error: unknown) {
      resolve({ ok: false, distros: [], error: `failed to launch wsl.exe: ${error instanceof Error ? error.message : String(error)}` })
      return
    }
    const timer = setTimeout(() => {
      try { child.kill() } catch { /* already gone */ }
      finish({ ok: false, distros: [], error: 'wsl.exe --list timed out' })
    }, options.timeoutMs ?? 15_000)
    timer.unref?.()
    child.stdout?.on('data', (chunk: Buffer) => { stdout += chunk.toString('latin1') })
    child.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString('latin1') })
    child.on('error', (error: NodeJS.ErrnoException) => {
      finish({
        ok: false,
        distros: [],
        error: error.code === 'ENOENT'
          ? 'Windows Subsystem for Linux is unavailable: wsl.exe was not found'
          : `failed to launch wsl.exe: ${error.message}`,
      })
    })
    child.on('close', (code) => {
      if (settled) return
      const decodedOut = decodeManagementOutput(Buffer.from(stdout, 'latin1'))
      const decodedErr = decodeManagementOutput(Buffer.from(stderr, 'latin1'))
      const distros = parseDistroList(decodedOut)
      if (code === 0 || distros.length > 0) {
        finish({ ok: true, distros })
        return
      }
      const detail = decodedErr.trim() || decodedOut.trim() || `exit code ${String(code)}`
      finish({ ok: false, distros: [], error: detail })
    })
  })
}

/** Enumerate installed distributions without starting one. */
export function listWslDistros(options: { wslExe?: string; timeoutMs?: number } = {}): Promise<WslDistroListing> {
  return listWslDistrosWithArgs(['--list', '--quiet'], options)
}

/**
 * Enumerate only the distributions that are currently running (`--running`).
 * Used by the workspace badge to tint a WSL row when its distribution is live;
 * this is a read-only management query (does not start or wake a distribution).
 */
export function listRunningWslDistros(options: { wslExe?: string; timeoutMs?: number } = {}): Promise<WslDistroListing> {
  return listWslDistrosWithArgs(['--list', '--running', '--quiet'], options)
}

/** Validate the user-provided distribution identifier before passing it as argv. */
export function validateDistroName(name: unknown): string {
  if (typeof name !== 'string') throw new Error('WSL distribution name must be a string')
  const trimmed = name.trim()
  if (trimmed === '') throw new Error('WSL distribution name must be non-empty')
  if (trimmed.length > 128 || /[\0\r\n]/.test(trimmed) || trimmed.startsWith('-')) {
    throw new Error(`invalid WSL distribution name: ${JSON.stringify(name)}`)
  }
  return trimmed
}

/** Normalize an optional Linux user name. */
export function validateWslUser(user: unknown): string | undefined {
  if (user === undefined || user === null || user === '') return undefined
  if (typeof user !== 'string') throw new Error('WSL user must be a string')
  const trimmed = user.trim()
  if (trimmed === '') return undefined
  if (trimmed.length > 128 || /[\0\r\n:]/.test(trimmed) || trimmed.startsWith('-')) {
    throw new Error(`invalid WSL user name: ${JSON.stringify(user)}`)
  }
  return trimmed
}
