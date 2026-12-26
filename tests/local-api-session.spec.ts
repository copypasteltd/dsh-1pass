import { randomBytes } from 'node:crypto'
import { chmod, link, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { publishSession, readSession, type LocalApiSession } from '../src/local-api-session.ts'

const windows = process.platform === 'win32'
const unavailable = /^SESSION_UNAVAILABLE$/
const sample = (port = 17831): LocalApiSession => ({
  port, token: randomBytes(32).toString('base64url'), expiresAt: Date.now() + 60_000,
})

describe('local API session file', () => {
  let home: string
  let dir: string
  let file: string
  beforeEach(async () => {
    home = await mkdtemp(join(await realpath(tmpdir()), 'dsh-local-api-'))
    dir = join(home, 'local-api')
    file = join(dir, 'session.json')
  })
  afterEach(async () => {
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
    await rm(home, { recursive: true, force: true })
  })

  it('roundtrips both port bounds, publishes privately, and revokes only its own generation', async () => {
    const first = sample(1)
    const second = sample(65535)
    const revokeFirst = await publishSession(home, first)
    expect(await readSession(home)).toEqual(first)
    if (windows) {
      const raw = await readFile(file, 'utf8')
      expect(raw).not.toContain(first.token)
      const { dpapi } = JSON.parse(raw)
      expect(Buffer.from(dpapi, 'base64').includes(first.token)).toBe(false)
    } else {
      expect((await stat(dir)).mode & 0o777).toBe(0o700)
      expect((await stat(file)).mode & 0o777).toBe(0o600)
    }
    const revokeSecond = await publishSession(home, second)
    await revokeFirst()
    expect(await readSession(home)).toEqual(second)
    expect(await readdir(dir)).toEqual(['session.json'])
    await Promise.all([revokeSecond(), revokeSecond()])
    expect(await readdir(dir)).toEqual([])
    await expect(readSession(home)).rejects.toThrow(unavailable)
  }, 30_000)

  it('rejects absent sessions without creating directories and never accepts relative homes', async () => {
    await expect(readSession(home)).rejects.toThrow(unavailable)
    await expect(readSession('.')).rejects.toThrow(unavailable)
    await expect(publishSession('.', sample())).rejects.toThrow(unavailable)
    expect(await readdir(home)).toEqual([])
  })

  it('validates the port, canonical 32-byte token and lifetime before creating files', async () => {
    const good = sample()
    for (const port of [0, -1, 65536, NaN, 1.5]) {
      await expect(publishSession(home, { ...good, port })).rejects.toThrow(unavailable)
    }
    for (const token of ['', good.token + '=', good.token.slice(1), good.token.slice(0, -1) + 'B', ' '.repeat(43)]) {
      await expect(publishSession(home, { ...good, token })).rejects.toThrow(unavailable)
    }
    for (const expiresAt of [NaN, Infinity, -Infinity, -1, Date.now(), good.expiresAt + 0.5, 8_640_000_000_000_001]) {
      await expect(publishSession(home, { ...good, expiresAt })).rejects.toThrow(unavailable)
    }
    expect(await readdir(home)).toEqual([])
  })

  it('treats zero as untimed until explicitly revoked', async () => {
    const session = { ...sample(), expiresAt: 0 }
    const revoke = await publishSession(home, session)
    vi.spyOn(Date, 'now').mockReturnValue(8_640_000_000_000_000)
    expect(await readSession(home)).toEqual(session)
    await revoke()
    await expect(readSession(home)).rejects.toThrow(unavailable)
  }, 30_000)

  const start = Date.UTC(2026, 0, 1)
  it.each([1, 31 * 86_400_000, 8_640_000_000_000_000 - start])(
    'accepts a %s ms lifetime, expires at the exact deadline and remains revocable', async duration => {
      const clock = vi.spyOn(Date, 'now').mockReturnValue(start)
      const session = { ...sample(), expiresAt: start + duration }
      const revoke = await publishSession(home, session)
      clock.mockReturnValue(session.expiresAt - 1)
      expect(await readSession(home)).toEqual(session)
      clock.mockReturnValue(session.expiresAt)
      await expect(readSession(home)).rejects.toThrow(unavailable)
      await revoke()
      expect(await readdir(dir)).toEqual([])
    }, 30_000,
  )

  it('rejects oversized, malformed, ambiguous or wrong-platform data without echoing it', async () => {
    await mkdir(dir, { mode: 0o700 })
    const session = sample()
    const foreign = windows ? { posix: session } : { dpapi: 'AA==' }
    for (const raw of [session.token, 'x'.repeat(4097), JSON.stringify(session),
      JSON.stringify({ version: 1, ...foreign }), JSON.stringify({ version: 1, posix: session, dpapi: 'AA==' }),
      JSON.stringify({ version: 1, posix: { ...session, port: 0 } }),
      JSON.stringify({ version: 1, posix: { ...session, token: 'invalid' } })]) {
      await writeFile(file, raw, { mode: 0o600 })
      await expect(readSession(home)).rejects.toThrow(unavailable)
    }
  })

  it('refuses linked directories on both read and publish', async () => {
    const target = join(home, 'other')
    await mkdir(target, { mode: 0o700 })
    await symlink(target, dir, windows ? 'junction' : 'dir')
    await expect(readSession(home)).rejects.toThrow(unavailable)
    await expect(publishSession(home, sample())).rejects.toThrow(unavailable)
    expect(await readdir(target)).toEqual([])
  })

  it('refuses hard links and does not replace their targets or leave temporary files', async () => {
    const other = join(home, 'other')
    await mkdir(dir, { mode: 0o700 })
    await writeFile(other, 'unchanged', { mode: 0o600 })
    await link(other, file)
    await expect(readSession(home)).rejects.toThrow(unavailable)
    await expect(publishSession(home, sample())).rejects.toThrow(unavailable)
    expect(await readFile(other, 'utf8')).toBe('unchanged')
    expect(await readdir(dir)).toEqual(['session.json'])
  }, 15_000)

  it.skipIf(windows)('refuses symbolic links and insecure permissions without repairing them', async () => {
    await publishSession(home, sample())
    for (const [path, mode, restore] of [[file, 0o640, 0o600], [dir, 0o750, 0o700], [home, 0o770, 0o700]] as const) {
      await chmod(path, mode)
      await expect(readSession(home)).rejects.toThrow(unavailable)
      await expect(publishSession(home, sample())).rejects.toThrow(unavailable)
      expect((await stat(path)).mode & 0o777).toBe(mode)
      await chmod(path, restore)
    }
    const other = join(home, 'other')
    await writeFile(other, await readFile(file), { mode: 0o600 })
    await rm(file)
    await symlink(other, file)
    await expect(readSession(home)).rejects.toThrow(unavailable)
    await expect(publishSession(home, sample())).rejects.toThrow(unavailable)
  })

  it.skipIf(!windows)('fails closed on untrusted PowerShell paths, without a plaintext fallback', async () => {
    vi.stubEnv('SystemRoot', home)
    await expect(publishSession(home, sample())).rejects.toThrow(unavailable)
    expect(await readdir(dir)).toEqual([])
  })
})
