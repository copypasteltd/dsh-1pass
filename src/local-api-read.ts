/** Synchronous projection for a host-authorized, already-unlocked vault instance. */
import type { VaultEntry, VaultStore } from './store.ts'
import { otpInputIssue } from './otp-input.ts'
import { parseTotpSecret, totp } from './totp.ts'

type Reply = { status: number; body: Record<string, unknown> }
const getFields = new Set<string>([
  'id', 'title', 'kind', 'username', 'email', 'phone', 'password', 'host', 'ip', 'port',
  'sshAuth', 'privateKey', 'certificate', 'keyPassphrase', 'apiKey', 'secret',
  'accessToken', 'refreshToken', 'expiresAt', 'url',
] satisfies (keyof VaultEntry)[])
const summaryFields = ['id', 'title', 'kind', 'host', 'username', 'port', 'ip', 'sshAuth'] as const

function error(status: number, code: string): Reply {
  return { status, body: { error: code } }
}

function validBody(body: unknown, keys: string[]): body is Record<string, unknown> {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return false
  const prototype = Object.getPrototypeOf(body)
  if (prototype !== Object.prototype && prototype !== null) return false
  return Reflect.ownKeys(body).every(key => typeof key === 'string' && keys.includes(key)
    && 'value' in Object.getOwnPropertyDescriptor(body, key)!)
}

function validFields(fields: unknown): fields is (keyof VaultEntry)[] {
  if (!Array.isArray(fields) || fields.length === 0 || fields.length > getFields.size) return false
  const seen = new Set<string>()
  for (const field of fields) {
    if (typeof field !== 'string' || !getFields.has(field) || seen.has(field)) return false
    seen.add(field)
  }
  return true
}

function visible(entry: VaultEntry): boolean {
  return entry.deletedAt === undefined && (entry.sensitivity === undefined || entry.sensitivity === 'normal')
}

/** Copy only named own scalars, even for malformed or legacy imported records. */
function project(entry: VaultEntry, fields: readonly (keyof VaultEntry)[]): Record<string, string | number> {
  const result: Record<string, string | number> = {}
  for (const field of fields) {
    if (field === 'kind' && entry.kind === undefined) {
      result.kind = 'login'
      continue
    }
    if (!Object.hasOwn(entry, field)) continue
    const value = entry[field]
    if (typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value))) result[field] = value
  }
  return result
}

function search(store: VaultStore, body: unknown): Reply {
  if (!validBody(body, ['query', 'limit']) || !Object.hasOwn(body, 'query') || typeof body.query !== 'string'
    || body.query.length > 256 || !body.query.trim()) return error(400, 'INVALID_REQUEST')
  const limit = Object.hasOwn(body, 'limit') ? body.limit : 20
  if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > 20) return error(400, 'INVALID_REQUEST')
  const needle = body.query.trim().toLowerCase()
  const matches = (value: unknown) => typeof value === 'string' && value.toLowerCase().includes(needle)
  const results: Record<string, unknown>[] = []
  // VaultStore.search also matches private notes and arbitrary custom values.
  for (const entry of store.list()) {
    if (!visible(entry)) continue
    if (![entry.id, entry.title, entry.host, entry.ip, entry.username, entry.email].some(matches)
      && !(Array.isArray(entry.tags) && entry.tags.some(matches))) continue
    const summary: Record<string, unknown> = project(entry, summaryFields)
    if (typeof entry.otpSecret === 'string' && entry.otpSecret.length > 0) summary.hasOtp = true
    results.push(summary)
    if (results.length === limit) break
  }
  store.audit('search') // Never persist the client's query.
  store.touch()
  return { status: 200, body: { results, total: results.length } }
}

function currentCode(seed: string | undefined): Reply {
  try {
    if (typeof seed !== 'string' || !seed.trim() || otpInputIssue(seed)) return error(422, 'TOTP_UNAVAILABLE')
    const now = Date.now()
    const { periodSeconds } = parseTotpSecret(seed)
    const secondsRemaining = periodSeconds - Math.floor(now / 1000) % periodSeconds
    return { status: 200, body: { code: totp(seed, now), secondsRemaining } }
  } catch {
    return error(422, 'TOTP_UNAVAILABLE')
  }
}

/** The caller owns session authentication, active-store identity and lock/expiry checks. */
export function readLocalEntry(store: VaultStore, path: string, body: unknown): Reply {
  try {
    if (path === '/v1/search') return search(store, body)
    if (path !== '/v1/get' && path !== '/v1/totp') return error(404, 'NOT_FOUND')
    const get = path === '/v1/get'
    if (!validBody(body, get ? ['id', 'fields'] : ['id']) || !Object.hasOwn(body, 'id')
      || typeof body.id !== 'string' || !body.id || body.id.length > 128 || body.id !== body.id.trim()) {
      return error(400, 'INVALID_REQUEST')
    }
    let fields: (keyof VaultEntry)[] | undefined
    if (get) {
      if (!Object.hasOwn(body, 'fields') || !validFields(body.fields)) return error(400, 'INVALID_REQUEST')
      fields = body.fields
    }
    const entry = store.get(body.id)
    if (!entry || !visible(entry)) return error(404, 'NOT_FOUND')
    const reply = fields ? { status: 200, body: { entry: project(entry, fields) } } : currentCode(entry.otpSecret)
    if (reply.status === 200) {
      store.audit(get ? 'read' : 'totp', entry.id, entry.title)
      store.touch()
    }
    return reply
  } catch {
    return error(500, 'READ_FAILED')
  }
}
