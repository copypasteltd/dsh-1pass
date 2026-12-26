import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { constants, type BigIntStats } from 'node:fs'
import { lstat, mkdir, open, realpath, rename, rmdir, unlink } from 'node:fs/promises'
import { isAbsolute, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

export interface LocalApiSession {
  port: number
  token: string
  /** Unix milliseconds, or 0 for no timer while the server session is active. */
  expiresAt: number
}

const windows = process.platform === 'win32'
const maxBytes = 4096
const maxDateMs = 8_640_000_000_000_000 // ECMAScript Date time value limit
const unavailable = () => new Error('SESSION_UNAVAILABLE')

function checked(value: LocalApiSession): LocalApiSession {
  const { port, token, expiresAt } = value
  const now = Date.now()
  if (!Number.isInteger(port) || port < 1 || port > 65535 ||
      !Number.isSafeInteger(expiresAt) || expiresAt > maxDateMs ||
      (expiresAt !== 0 && expiresAt <= now) ||
      typeof token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(token) ||
      Buffer.from(token, 'base64url').toString('base64url') !== token) throw unavailable()
  return { port, token, expiresAt }
}

// Only the fixed script is passed on the command line. Data travels over private
// pipes; neither the child's output nor its errors are forwarded to the caller.
const dpapiScript = [
  "$ErrorActionPreference='Stop'; $PSModuleAutoLoadingPreference='None'",
  'try {',
  "[void][Reflection.Assembly]::Load('System.Security, Version=4.0.0.0, Culture=neutral, PublicKeyToken=b03f5f7f11d50a3a')",
  '$data = [Convert]::FromBase64String([Console]::In.ReadLine())',
  "$entropy = [Text.Encoding]::UTF8.GetBytes('dsh-1pass/local-api/v1')",
  '$scope = [Security.Cryptography.DataProtectionScope]::CurrentUser',
  "if ([Console]::In.ReadLine() -eq 'unprotect') {",
  '  $out = [Security.Cryptography.ProtectedData]::Unprotect($data,$entropy,$scope)',
  '} else {',
  '  $out = [Security.Cryptography.ProtectedData]::Protect($data,$entropy,$scope)',
  '}',
  '[Console]::Out.Write([Convert]::ToBase64String($out))',
  '} catch { exit 1 }',
].join('\n')

async function dpapi(data: Buffer, operation: 'protect' | 'unprotect'): Promise<Buffer> {
  const root = process.env.SystemRoot ?? 'C:\\Windows'
  if (!/^[a-z]:\\Windows$/i.test(root)) throw unavailable()
  const system = join(root, 'System32')
  const cwd = join(system, 'WindowsPowerShell', 'v1.0')
  const exe = join(cwd, 'powershell.exe')
  if ((await realpath(exe)).toLowerCase() !== exe.toLowerCase()) throw unavailable()
  const output = await new Promise<string>((accept, reject) => {
    const fail = () => reject(unavailable())
    const child = execFile(exe, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', dpapiScript], {
      cwd, windowsHide: true, timeout: 10_000, maxBuffer: maxBytes, encoding: 'utf8',
      env: { SystemRoot: root, WINDIR: root, PATH: system, PSModulePath: join(cwd, 'Modules') },
    }, (err, stdout) => err ? fail() : accept(stdout))
    if (!child.stdin) return fail()
    child.stdin.on('error', fail).end(`${data.toString('base64')}\n${operation}\n`)
  })
  const bytes = Buffer.from(output, 'base64')
  if (!bytes.length || bytes.toString('base64') !== output) throw unavailable()
  return bytes
}

function privateToUser(stat: BigIntStats, forbidden: bigint) {
  if (!windows && (!process.geteuid || stat.uid !== BigInt(process.geteuid()) ||
      (stat.mode & forbidden) !== 0n)) throw unavailable()
}

async function directory(home: string, create: boolean) {
  if (!isAbsolute(home) || (windows && !/^[a-z]:[\\/][^:]*$/i.test(home))) throw unavailable()
  const base = resolve(home)
  const actual = await realpath(base)
  if (windows ? actual.toLowerCase() !== base.toLowerCase() : actual !== base) throw unavailable()
  const parent = await lstat(base, { bigint: true })
  if (!parent.isDirectory()) throw unavailable()
  privateToUser(parent, 0o022n)
  const dir = join(base, 'local-api')
  if (create) await mkdir(dir, { mode: 0o700 }).catch(err => { if (err.code !== 'EEXIST') throw err })
  const stat = await lstat(dir, { bigint: true })
  if (!stat.isDirectory()) throw unavailable()
  privateToUser(stat, 0o077n)
  return dir
}

function checkFile(stat: BigIntStats) {
  if (!stat.isFile() || stat.nlink !== 1n || stat.size > BigInt(maxBytes)) throw unavailable()
  privateToUser(stat, 0o077n)
}

async function fileInfo(file: string) {
  const stat = await lstat(file, { bigint: true }).catch(err => {
    if (err.code !== 'ENOENT') throw err
    return undefined
  })
  if (stat) checkFile(stat)
  return stat
}

async function readRecord(file: string) {
  const before = await fileInfo(file)
  if (!before) return undefined
  const handle = await open(file, windows ? 'r' : constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  const bytes = Buffer.alloc(maxBytes + 1)
  let length: number
  try {
    const stat = await handle.stat({ bigint: true })
    checkFile(stat)
    if (stat.dev !== before.dev || stat.ino !== before.ino) throw unavailable()
    length = (await handle.read(bytes)).bytesRead
    if (length !== Number(stat.size)) throw unavailable()
  } finally { await handle.close() }
  return { raw: bytes.toString('utf8', 0, length), stat: before }
}

// Serialize the final replace and compare/unlink across GUI instances. A lock
// collision must never cause us to delete someone else's lock or session.
async function withWriter(dir: string, mutate: (file: string) => Promise<void>) {
  const path = join(dir, '.writer')
  for (let attempt = 0; ; attempt++) {
    try {
      await mkdir(path, { mode: 0o700 })
      break
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST' || attempt >= 20) throw err
      await delay(15)
    }
  }
  try { await mutate(join(dir, 'session.json')) } finally { await rmdir(path) }
}

export async function publishSession(home: string, session: LocalApiSession): Promise<() => Promise<void>> {
  try {
    const current = checked(session)
    const dir = await directory(home, true)
    const plain = Buffer.from(JSON.stringify(current))
    const record = windows ? { dpapi: (await dpapi(plain, 'protect')).toString('base64') } : { posix: current }
    const payload = JSON.stringify({ version: 1, ...record })
    if (Buffer.byteLength(payload) > maxBytes) throw unavailable()
    const tmp = join(dir, `.${randomBytes(16).toString('hex')}.tmp`)
    const handle = await open(tmp, 'wx', 0o600)
    let own: BigIntStats
    try {
      try {
        own = await handle.stat({ bigint: true })
        checkFile(own)
        await handle.writeFile(payload)
      } finally { await handle.close() }
      await withWriter(dir, async file => {
        await fileInfo(file)
        checked(current)
        await rename(tmp, file)
      })
    } catch (err) {
      await unlink(tmp).catch(() => {})
      throw err
    }
    return async () => {
      try {
        await withWriter(await directory(home, false), async file => {
          const stored = await readRecord(file)
          if (stored && stored.stat.dev === own.dev && stored.stat.ino === own.ino &&
              stored.raw === payload) await unlink(file)
        })
      } catch { throw unavailable() }
    }
  } catch { throw unavailable() }
}

export async function readSession(home: string): Promise<LocalApiSession> {
  try {
    const file = join(await directory(home, false), 'session.json')
    const source = await readRecord(file)
    if (!source) throw unavailable()
    const raw = source.raw
    const record = JSON.parse(raw)
    if (windows) {
      if (typeof record.dpapi !== 'string' || !record.dpapi.length) throw unavailable()
      const data = Buffer.from(record.dpapi, 'base64')
      if (raw !== JSON.stringify({ version: 1, dpapi: data.toString('base64') })) throw unavailable()
      return checked(JSON.parse((await dpapi(data, 'unprotect')).toString('utf8')))
    }
    const current = checked(record.posix)
    if (raw !== JSON.stringify({ version: 1, posix: current })) throw unavailable()
    return current
  } catch { throw unavailable() }
}
