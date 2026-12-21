import { describe, expect, it } from 'vitest'
import { parseDistroList, validateDistroName, validateWslUser } from '../../src/wsl/distro.ts'
import { stripWslDiagnostics, WslStderrFilter } from '../../src/wsl/transport.ts'
import { parseWslBinding, wslProviderManifest } from '../../src/providers/wsl/provider.ts'
import type { WorkspaceRecord } from '../../src/base/model.ts'

describe('WSL discovery and transport hygiene', () => {
  it('parses quiet distro listing with default marker, NUL padding and CRLF', () => {
    expect(parseDistroList('* Ubuntu-22.04\r\nDebian\0\r\nUbuntu-22.04\r\n\r\n')).toEqual([
      { name: 'Ubuntu-22.04', isDefault: true },
      { name: 'Debian', isDefault: false },
    ])
  })

  it('validates distribution and user identifiers before argv use', () => {
    expect(validateDistroName(' Ubuntu-22.04 ')).toBe('Ubuntu-22.04')
    expect(() => validateDistroName('-rf')).toThrow()
    expect(() => validateDistroName('bad\nname')).toThrow()
    expect(validateWslUser('')).toBeUndefined()
    expect(validateWslUser(' alice ')).toBe('alice')
    expect(() => validateWslUser('a:b')).toThrow()
  })

  it('strips only the leading wsl.exe diagnostic banner', () => {
    const raw = 'wsl: proxy warning\r\nwsl: second line\nerr-ok\nwsl: user output\n'
    expect(stripWslDiagnostics(raw)).toBe('err-ok\nwsl: user output\n')
  })

  it('cleans streamed stderr without dropping ordinary first output', () => {
    const chunks: Buffer[] = []
    const filter = new WslStderrFilter(chunk => chunks.push(chunk))
    const banner = Buffer.from('wsl: 检测到 localhost 代理配置\r\n', 'utf8')
    // Split inside a multi-byte UTF-8 sequence to exercise StringDecoder.
    filter.push(banner.subarray(0, 5))
    filter.push(banner.subarray(5, 9))
    filter.push(banner.subarray(9))
    filter.push(Buffer.from('command-error\n'))
    filter.end()
    expect(Buffer.concat(chunks).toString('utf8')).toBe('command-error\n')
    const plain: Buffer[] = []
    const other = new WslStderrFilter(chunk => plain.push(chunk))
    other.push(Buffer.from('ordinary\n'))
    other.end()
    expect(Buffer.concat(plain).toString('utf8')).toBe('ordinary\n')
  })
})

describe('WSL provider binding', () => {
  const record = (patch: Partial<WorkspaceRecord> = {}): WorkspaceRecord => ({
    schemaVersion: 2,
    id: 'ws-1',
    title: 'proj',
    provider: { id: 'wsl', connectionRef: { id: 'Ubuntu-22.04', alias: 'Ubuntu-22.04' } },
    location: { kind: 'posix', root: '/home/jzh/proj/', options: { user: 'jzh' } },
    anchor: { path: 'C:\\Users\\x\\.dsh\\ssh-workspaces\\ws-1', mode: 'managed' },
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...patch,
  })

  it('parses distro, user and normalized root without executing wsl.exe', () => {
    expect(parseWslBinding(record())).toEqual({ distro: 'Ubuntu-22.04', root: '/home/jzh/proj', user: 'jzh' })
    expect(wslProviderManifest).toMatchObject({ id: 'wsl', version: '0.1.0', apiVersion: 2 })
  })

  it('rejects SSH records and non-POSIX roots', () => {
    expect(() => parseWslBinding(record({ provider: { id: 'ssh', connectionRef: { id: 'h' } } }))).toThrow(/not a WSL/)
    expect(() => parseWslBinding(record({ location: { kind: 'posix', root: 'C:\\work' } }))).toThrow(/absolute POSIX/)
    expect(() => parseWslBinding(record({ location: { kind: 'posix', root: 'relative/path' } }))).toThrow(/absolute POSIX/)
  })
})
