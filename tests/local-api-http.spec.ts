/** Real loopback HTTP, but an in-memory store and no on-disk session, vault or profile. */
import { randomUUID } from 'node:crypto'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test, vi } from 'vitest'
import { LocalVaultApi } from '../src/local-api.ts'
import { publishSession, type LocalApiSession } from '../src/local-api-session.ts'
import type { VaultEntry, VaultStore } from '../src/store.ts'
import { bytesToBase32 } from '../src/totp.ts'

vi.mock('../src/local-api-session.ts', () => ({ publishSession: vi.fn() }))

const row: VaultEntry = {
  id: 'local-item', title: '演示', kind: 'ssh', username: 'demo', host: 'box.example.invalid',
  password: 'synthetic-value', createdAt: 1, updatedAt: 1,
  otpSecret: bytesToBase32(Buffer.from('12345678901234567890', 'ascii')), // RFC 6238 test vector
}
const query = { query: '演示', limit: 1 }
const get = { id: row.id, fields: ['username', 'password'] }
const error = (status: number, code: string) => ({ status, body: { error: code } })

interface Options { method?: string; headers?: Record<string, string>; auth?: boolean }

/** No URL resolution, shared socket pool, or redirect following. */
function send(session: LocalApiSession, path: string, value?: unknown, options: Options = {}) {
  const payload = typeof value === 'string' ? value : JSON.stringify(value)
  return new Promise<{ status: number | undefined; body: unknown }>((resolve, reject) => {
    const req = request({
      hostname: '127.0.0.1', family: 4, port: session.port, agent: false, path,
      method: options.method ?? (payload === undefined ? 'GET' : 'POST'),
      headers: {
        ...(options.auth === false ? {} : { Authorization: 'Bearer ' + session.token }),
        ...(payload === undefined ? {} : { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }),
        ...options.headers,
      },
      signal: AbortSignal.timeout(3_000),
    }, res => {
      let text = ''
      res.setEncoding('utf8')
      res.on('error', reject)
      res.on('data', chunk => { text += chunk })
      res.once('end', () => {
        try {
          expect(res.headers['content-type']).toMatch(/^application\/json/)
          expect(res.headers['cache-control']).toBe('no-store')
          expect(res.headers['access-control-allow-origin']).toBeUndefined()
          resolve({ status: res.statusCode, body: JSON.parse(text) })
        } catch (err) { reject(err) }
      })
    })
    req.on('error', reject)
    req.end(payload)
  })
}

function fixture() {
  const tempHome = join(tmpdir(), 'vault-loopback-' + randomUUID()) // Never created: publication is mocked.
  const api = new LocalVaultApi(tempHome, 0)
  const clear = vi.fn(async () => {})
  const publish = vi.mocked(publishSession).mockReset().mockResolvedValue(clear)
  const valid = vi.fn(() => true)
  const scope = vi.fn(() => true)
  const checkDisk = vi.fn(async () => true)
  const store = {
    localReadGuard: vi.fn(() => valid),
    list: vi.fn(() => [row]),
    get: vi.fn((id: string) => id === row.id ? row : undefined),
    audit: vi.fn(), touch: vi.fn(),
  } satisfies Pick<VaultStore, 'localReadGuard' | 'list' | 'get' | 'audit' | 'touch'>
  const start = (hours?: number) => api.start(store as unknown as VaultStore, scope, checkDisk, hours)
  const session = () => publish.mock.calls.at(-1)![1]
  return { api, start, session, store, publish, clear, scope, valid, checkDisk, tempHome }
}

async function withApi(run: (f: ReturnType<typeof fixture>) => Promise<void>) {
  const f = fixture()
  try { await run(f) } finally {
    try { await f.api.stop() } finally { f.publish.mockReset(); vi.restoreAllMocks() }
  }
}

test('loopback exposes only health without authorization and projects successful data reads', () =>
  withApi(async ({ api, start, session, publish, tempHome, store, checkDisk }) => {
    const state = await start()
    const s = session()
    expect(publish.mock.calls[0]![0]).toBe(tempHome)
    expect(s.port).toBeGreaterThan(0)
    expect(state).toEqual({ running: true, url: `http://127.0.0.1:${s.port}`, expiresAt: s.expiresAt })
    expect(api.status()).toEqual(state)
    expect(await send(s, '/health', undefined, { auth: false })).toEqual({
      status: 200, body: { ok: true, service: 'dsh-1pass', version: 1 },
    })
    expect(checkDisk).not.toHaveBeenCalled()
    expect(await send(s, '/v1/search', query)).toEqual({ status: 200, body: { results: [{
      id: row.id, title: row.title, kind: row.kind, host: row.host, username: row.username, hasOtp: true,
    }], total: 1 } })
    expect(await send(s, '/v1/get', get)).toEqual({ status: 200, body: { entry: { username: row.username, password: row.password } } })
    const otp = await send(s, '/v1/totp', { id: row.id })
    expect(otp).toEqual({ status: 200, body: { code: expect.stringMatching(/^[0-9]{6}$/), secondsRemaining: expect.any(Number) } })
    expect(store.audit.mock.calls).toEqual([['search'], ['read', row.id, row.title], ['totp', row.id, row.title]])
    expect(store.touch).toHaveBeenCalledTimes(3)
  }))

test('rejects foreign hosts, browser requests, preflight and absent or wrong credentials before vault checks', () =>
  withApi(async ({ start, session, store, checkDisk }) => {
    await start()
    const s = session()
    for (const headers of [{ Host: 'example.invalid' }, { Origin: 'https://example.invalid' }, { 'Sec-Fetch-Mode': 'cors', 'Sec-Fetch-Site': 'cross-site' }]) {
      expect(await send(s, '/v1/search', query, { headers })).toEqual(error(403, 'FORBIDDEN'))
    }
    expect(await send(s, '/v1/get', undefined, { auth: false, method: 'OPTIONS' })).toEqual(error(404, 'NOT_FOUND'))
    expect(await send(s, '/v1/get', undefined, { auth: false, method: 'OPTIONS', headers: { Origin: 'null' } })).toEqual(error(403, 'FORBIDDEN'))
    for (const path of ['/v1/search', '/v1/get', '/v1/totp']) {
      expect(await send(s, path, {}, { auth: false })).toEqual(error(401, 'UNAUTHORIZED'))
    }
    expect(await send(s, '/v1/get', get, { headers: { Authorization: 'Bearer wrong' } })).toEqual(error(401, 'UNAUTHORIZED'))
    expect(await send(s, '/v1/unlock', {})).toEqual(error(404, 'NOT_FOUND'))
    for (const fn of [store.list, store.get, store.touch, store.audit, checkDisk]) expect(fn).not.toHaveBeenCalled()
  }))

test('rejects wrong media type, malformed JSON, oversized bodies and implicit full-entry reads', () =>
  withApi(async ({ start, session, store }) => {
    await start()
    const s = session()
    expect(await send(s, '/v1/get', get, { headers: { 'Content-Type': 'text/plain' } })).toEqual(error(415, 'EXPECTED_JSON'))
    expect(await send(s, '/v1/search', '{')).toEqual(error(400, 'INVALID_REQUEST'))
    expect(await send(s, '/v1/search', { query: 'x'.repeat(8192) })).toEqual(error(413, 'TOO_LARGE'))
    expect(await send(s, '/v1/get', { id: row.id })).toEqual(error(400, 'INVALID_REQUEST'))
    expect(await send(s, '/v1/get', { id: row.id, fields: ['otpSecret'] })).toEqual(error(400, 'INVALID_REQUEST'))
    for (const fn of [store.list, store.get, store.touch, store.audit]) expect(fn).not.toHaveBeenCalled()
  }))

test('concurrent and repeated starts share one lease; stopping twice clears once and restart rotates the token', () =>
  withApi(async ({ api, start, session, publish, clear }) => {
    expect(api.status().running).toBe(false)
    const [a, b] = await Promise.all([start(), start()])
    expect(b).toEqual(a)
    expect(await start()).toEqual(a)
    expect(publish).toHaveBeenCalledOnce()
    const previous = session()
    await api.stop()
    await api.stop()
    expect(api.status().running).toBe(false)
    expect(clear).toHaveBeenCalledOnce()
    await start()
    expect(publish).toHaveBeenCalledTimes(2)
    expect(await send({ ...session(), token: previous.token }, '/v1/get', get)).toEqual(error(401, 'UNAUTHORIZED'))
    expect((await send(session(), '/v1/get', get)).status).toBe(200)
  }))

test.each([0.5, 24, 24 * 365])('respects a custom %s hour lifetime without resetting on read', hours =>
  withApi(async ({ api, start, session }) => {
    const now = Date.now()
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
    const state = await start(hours)
    expect(state.expiresAt).toBe(now + hours * 3_600_000)
    clock.mockReturnValue(state.expiresAt! - 1)
    expect((await send(session(), '/v1/search', query)).status).toBe(200)
    clock.mockReturnValue(state.expiresAt!)
    expect(api.status().running).toBe(false)
  }))

test('zero is unlimited, with authentication and explicit stop still enforced', () =>
  withApi(async ({ api, start, session, clear }) => {
    expect((await start(0)).expiresAt).toBe(0)
    expect(session().expiresAt).toBe(0)
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 100 * 365 * 24 * 3600000)
    expect((await send(session(), '/v1/search', query, { auth: false })).status).toBe(401)
    expect((await send(session(), '/v1/search', query)).status).toBe(200)
    expect(api.status().running).toBe(true)
    await api.stop()
    expect(api.status().running).toBe(false)
    expect(clear).toHaveBeenCalledOnce()
  }))

test.each([-1, NaN, Infinity, 1e-12, 1e30, null, '0'])('rejects invalid hours: %s', hours =>
  withApi(async ({ start, publish }) => {
    await expect(start(hours as number)).rejects.toThrow('LOCAL_API_INVALID_HOURS')
    expect(publish).not.toHaveBeenCalled()
  }))

test('default lifetime is one hour even with successful reads and repeated starts; TCP timers remain real', () =>
  withApi(async ({ api, start, session, clear }) => {
    const now = Date.now()
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
    const state = await start()
    const end = now + 60 * 60_000
    expect(state.expiresAt).toBe(end)
    clock.mockReturnValue(end - 1)
    expect((await send(session(), '/v1/search', query)).status).toBe(200)
    expect(await start()).toEqual(state)
    clock.mockReturnValue(end)
    expect(api.status().running).toBe(false)
    await api.stop()
    expect(clear).toHaveBeenCalledOnce()
  }))

test('stop during session publication cannot expose a read or leave a late credential active', () =>
  withApi(async ({ api, start, session, publish, clear, store }) => {
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    let entered!: () => void
    const publishing = new Promise<void>(resolve => { entered = resolve })
    publish.mockImplementationOnce(async () => { entered(); await gate; return clear })
    const pending = start()
    try {
      await Promise.race([publishing, pending])
      expect(api.status().running).toBe(false)
      expect(await send(session(), '/v1/get', get)).toEqual(error(423, 'LOCKED'))
      const stopping = api.stop()
      release()
      await expect(pending).rejects.toThrow(/^LOCAL_API_/)
      await stopping
      expect(clear).toHaveBeenCalledOnce()
      expect(api.status().running).toBe(false)
      expect(store.get).not.toHaveBeenCalled()
    } finally { release() }
  }))

test('publication failure does not expose diagnostics or poison a later start', () =>
  withApi(async ({ api, start, publish }) => {
    publish.mockRejectedValueOnce(new Error('private diagnostic'))
    await expect(start()).rejects.toThrow(/^LOCAL_API_UNAVAILABLE$/)
    expect(api.status().running).toBe(false)
    expect((await start()).running).toBe(true)
  }))

test('a changed disk snapshot or revoked scope at the async boundary prevents access', () =>
  withApi(async ({ api, start, session, checkDisk, scope, store, clear }) => {
    await start()
    checkDisk.mockResolvedValueOnce(false)
    expect(await send(session(), '/v1/get', get)).toEqual(error(409, 'VAULT_CHANGED'))
    checkDisk.mockImplementationOnce(async () => { scope.mockReturnValue(false); return true })
    expect(await send(session(), '/v1/get', get)).toEqual(error(423, 'LOCKED'))
    expect(api.status().running).toBe(false)
    await api.stop()
    expect(clear).toHaveBeenCalledOnce()
    for (const fn of [store.get, store.touch, store.audit]) expect(fn).not.toHaveBeenCalled()
  }))

test('a lock invalidates the original store guard and cannot be undone by a later unlock', () =>
  withApi(async ({ api, start, valid, clear, publish }) => {
    await start()
    valid.mockReturnValue(false)
    expect(api.status().running).toBe(false)
    await expect(start()).rejects.toThrow(/^LOCAL_API_LOCKED$/)
    valid.mockReturnValue(true)
    expect(api.status().running).toBe(false)
    expect(publish).toHaveBeenCalledOnce()
    expect(clear).toHaveBeenCalledOnce()
  }))
