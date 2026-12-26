/** Pure CLI tests: no socket, session file or unlocked vault is used. */
import { EventEmitter } from 'node:events'
import type { RequestOptions } from 'node:http'
import { resolve } from 'node:path'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { runLocalClient } from '../src/local-api-client.ts'

const { request, readSession } = vi.hoisted(() => ({ request: vi.fn(), readSession: vi.fn() }))
vi.mock('node:http', () => ({ request }))
vi.mock('../src/local-api-session.ts', () => ({ readSession }))

const health = { ok: true, service: 'dsh-1pass', version: 1 }
const session = () => ({ port: 19283, token: 'test_session_only', expiresAt: Date.now() + 60_000 })
const env = { DSH_HOME: './mock-home', HTTP_PROXY: 'http://example.invalid', NODE_USE_ENV_PROXY: '1' }
const ask = vi.fn()

async function run(...args: string[]) {
  let out = '', err = ''
  const code = await runLocalClient(args, {
    env, out: s => { out += s }, err: s => { err += s }, readPassword: ask, readStdinLine: ask,
  })
  return { code, out, err }
}

const ok = (value: unknown) => ({ code: 0, out: JSON.stringify(value) + '\n', err: '' })
const fail = (error: string, code = 1) => ({ code, out: '', err: JSON.stringify({ error }) + '\n' })

// Fake the two sides of node:http; errors and data events originate in memory only.
function reply(value: unknown, statusCode = 200, chunks = [Buffer.from(JSON.stringify(value))]) {
  const res = Object.assign(new EventEmitter(), { statusCode, destroy: vi.fn() })
  const req = Object.assign(new EventEmitter(), { destroy: vi.fn(), setHeader: vi.fn(), end: vi.fn() })
  request.mockImplementationOnce((_options: RequestOptions, receive: (response: typeof res) => void) => {
    req.end.mockImplementation(() => {
      receive(res)
      for (const chunk of chunks) {
        if (res.destroy.mock.calls.length) return
        res.emit('data', chunk)
      }
      res.emit('end')
    })
    return req
  })
  return { req, res }
}

beforeEach(() => {
  vi.resetAllMocks()
  readSession.mockImplementation(async () => session())
})

afterEach(() => {
  vi.useRealTimers()
  expect(ask).not.toHaveBeenCalled()
})

test('health uses the fixed IPv4 endpoint, not the session or proxy, and emits only the public contract', async () => {
  const { req } = reply({ ...health, token: 'internal' })
  expect(await run('health')).toEqual(ok(health))
  expect(readSession).not.toHaveBeenCalled()
  expect(request.mock.calls[0]![0]).toEqual({ hostname: '127.0.0.1', family: 4, port: 17831, agent: false, method: 'GET', path: '/health' })
  expect(req.setHeader).not.toHaveBeenCalled()
  expect(req.end).toHaveBeenCalledWith(undefined)
})

test('search posts UTF-8 JSON using only the local session and strips unadvertised fields', async () => {
  const row = { id: 'one', title: '测试', kind: 'ssh', host: 'local', username: 'user', port: '22', ip: '127.0.0.1', sshAuth: 'certificate', hasOtp: true }
  const { req } = reply({ results: [{ ...row, password: 'not-requested', notes: 'private' }], total: 1 })
  expect(await run('search', ' 测试 ', '--limit', '1')).toEqual(ok({ results: [row], total: 1 }))
  expect(readSession).toHaveBeenCalledWith(resolve(env.DSH_HOME))
  expect(request.mock.calls[0]![0]).toEqual({ hostname: '127.0.0.1', family: 4, port: 19283, agent: false, method: 'POST', path: '/v1/search' })
  const body = JSON.stringify({ query: '测试', limit: 1 })
  expect(req.setHeader).toHaveBeenCalledWith('Host', '127.0.0.1:19283')
  expect(req.setHeader).toHaveBeenCalledWith('Authorization', 'Bearer ' + session().token)
  expect(req.setHeader).toHaveBeenCalledWith('Content-Type', 'application/json')
  expect(req.setHeader).toHaveBeenCalledWith('Content-Length', Buffer.byteLength(body))
  expect(req.end).toHaveBeenCalledWith(body)
})

test('search accepts the full limit range and rejects surrounding integers before session access', async () => {
  const empty = { results: [], total: 0 }
  for (let limit = -1; limit <= 22; limit++) {
    const valid = limit >= 1 && limit <= 20
    if (valid) reply(empty)
    expect(await run('search', 'test', '--limit', String(limit))).toEqual(valid ? ok(empty) : fail('INVALID_REQUEST', 2))
  }
  expect(readSession).toHaveBeenCalledTimes(20)
  expect(request).toHaveBeenCalledTimes(20)
})

test('get requires explicit fields; single and comma-list forms preserve only requested, present keys', async () => {
  const entry = { host: 'example.invalid', username: 'account', password: 'omitted', expiresAt: 42 }
  const first = reply({ entry })
  expect(await run('get', 'one', '--fields', 'host, username,ip,expiresAt')).toEqual(ok({ entry: { host: entry.host, username: entry.username, expiresAt: 42 } }))
  expect(request.mock.calls[0]![0].path).toBe('/v1/get')
  expect(first.req.end).toHaveBeenCalledWith(JSON.stringify({ id: 'one', fields: ['host', 'username', 'ip', 'expiresAt'] }))
  const second = reply({ entry })
  expect(await run('get', 'one', '--field', 'username')).toEqual(ok({ entry: { username: entry.username } }))
  expect(second.req.end).toHaveBeenCalledWith(JSON.stringify({ id: 'one', fields: ['username'] }))
})

test('totp preserves leading zeroes and excludes secrets', async () => {
  const otp = { code: '012345', secondsRemaining: 12 }
  const { req } = reply({ ...otp, otpSecret: 'not-requested' })
  expect(await run('totp', 'one')).toEqual(ok(otp))
  expect(request.mock.calls[0]![0].path).toBe('/v1/totp')
  expect(req.end).toHaveBeenCalledWith(JSON.stringify({ id: 'one' }))
})

test('invalid CLI shapes, override attempts and implicit reads fail before any session or network use', async () => {
  for (const args of [
    [], ['show'], ['health', '--port', '3000'], ['search'], ['search', '  '], ['search', 'x'.repeat(257)], ['search', 'x'.padEnd(257)],
    ['search', 'a', '--limit'], ['search', 'a', '--limit', '3e0'], ['search', 'a', '--limit', '1.5'],
    ['search', 'a', '--url', 'https://example.invalid'], ['search', '--all'], ['get', 'one'], ['get', 'one', '--all'],
    ['get', 'one', '--fields', 'host,'], ['get', 'one', '--fields', 'host,host'], ['get', 'one', '--fields', '*'],
    ['get', 'one', '--field', 'host,username'], ['get', 'one', '--field', '--all'], ['get', 'one', '--field', 'host', '--all'],
    ['totp', ' one'], ['totp', 'x'.repeat(129)], ['totp', 'one', '--password-stdin'],
  ]) expect(await run(...args)).toEqual(fail('INVALID_REQUEST', 2))
  expect(readSession).not.toHaveBeenCalled()
  expect(request).not.toHaveBeenCalled()
})

test('zero means no deadline; timed sessions accept one millisecond through the JS Date limit', async () => {
  vi.useFakeTimers()
  const now = Date.now()
  const empty = { results: [], total: 0 }
  for (const expiresAt of [0, now + 1, now + 90 * 60_000, 8_640_000_000_000_000]) {
    readSession.mockResolvedValueOnce({ ...session(), expiresAt })
    const { req } = reply(empty)
    expect(await run('search', 'one')).toEqual(ok(empty))
    expect(req.setHeader).toHaveBeenCalledWith('Authorization', 'Bearer ' + session().token)
  }
  readSession.mockResolvedValueOnce({ ...session(), expiresAt: 0 })
  reply({}, 409)
  expect(await run('search', 'one')).toEqual(fail('VAULT_CHANGED'))
})

test('invalid deadlines never enable a session or cause a request', async () => {
  const now = Date.now()
  for (const expiresAt of [null, undefined, false, '0', String(now + 60_000), NaN, Infinity, -1, now - 1, now + 60_000.5, 8_640_000_000_000_001]) {
    readSession.mockResolvedValueOnce({ ...session(), expiresAt })
    expect(await run('search', 'one')).toEqual(fail('SESSION_UNAVAILABLE'))
  }
  expect(request).not.toHaveBeenCalled()
})

test('unreadable, expired or malformed sessions never fall back or leak diagnostics', async () => {
  readSession.mockRejectedValueOnce(new Error(session().token))
  readSession.mockResolvedValueOnce({ ...session(), expiresAt: Date.now() })
  readSession.mockResolvedValueOnce({ ...session(), expiresAt: 0, port: 0 })
  readSession.mockResolvedValueOnce({ ...session(), token: 'bad\r\nheader' })
  for (let i = 0; i < 4; i++) expect(await run('search', 'one')).toEqual(fail('SESSION_UNAVAILABLE'))
  expect(request).not.toHaveBeenCalled()
})

test('HTTP failures use fixed diagnostics only, never follow redirects or retry', async () => {
  for (const [status, error] of [[307, 'INVALID_RESPONSE'], [401, 'UNAUTHORIZED'], [423, 'LOCKED'], [500, 'READ_FAILED']] as const) {
    const { res } = reply({ error: 'Bearer ' + session().token }, status)
    expect(await run('search', 'one')).toEqual(fail(error))
    expect(res.destroy).toHaveBeenCalledOnce()
  }
  expect(request).toHaveBeenCalledTimes(4)
})

test('rejects invalid JSON, wrong shapes, over-limit results and reflected credentials', async () => {
  reply(null, 200, [Buffer.from('not JSON ' + session().token)])
  expect(await run('search', 'one')).toEqual(fail('INVALID_RESPONSE'))
  reply({ ...health, service: 'other' })
  expect(await run('health')).toEqual(fail('INVALID_RESPONSE'))
  const row = { id: '1', kind: 'ssh', title: 'host' }
  reply({ results: [row, row], total: 2 })
  expect(await run('search', 'one', '--limit', '1')).toEqual(fail('INVALID_RESPONSE'))
  for (const username of [null, { secret: 'hidden' }, 'Bearer ' + session().token]) {
    reply({ entry: { username } })
    expect(await run('get', 'one', '--field', 'username')).toEqual(fail('INVALID_RESPONSE'))
  }
})

test('bounds total bytes across response chunks and destroys the stream', async () => {
  const { res } = reply(null, 200, [Buffer.alloc(1024 * 1024), Buffer.from('x')])
  expect(await run('health')).toEqual(fail('TOO_LARGE'))
  expect(res.destroy).toHaveBeenCalledOnce()
})

test('total deadline destroys an unresponsive request; transport errors cannot expose the header', async () => {
  vi.useFakeTimers()
  const req = Object.assign(new EventEmitter(), { destroy: vi.fn(), end: vi.fn(), setHeader: vi.fn() })
  request.mockReturnValueOnce(req)
  const pending = run('search', 'test')
  await vi.advanceTimersByTimeAsync(5_000)
  expect(await pending).toEqual(fail('TIMEOUT'))
  expect(req.destroy).toHaveBeenCalledOnce()
  const broken = Object.assign(new EventEmitter(), { setHeader: vi.fn(), end: vi.fn() })
  broken.end.mockImplementation(() => broken.emit('error', new Error('Bearer ' + session().token)))
  request.mockReturnValueOnce(broken)
  expect(await run('search', 'test')).toEqual(fail('UNAVAILABLE'))
  expect(vi.getTimerCount()).toBe(0)
})
