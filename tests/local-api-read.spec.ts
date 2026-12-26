import { expect, test, vi } from 'vitest'
import { readLocalEntry } from '../src/local-api-read.ts'
import type { VaultEntry, VaultStore } from '../src/store.ts'
import { bytesToBase32 } from '../src/totp.ts'

// RFC 6238 Appendix B, SHA-1. Tests use memory only; no disk, network, or DSH context.
const seed = bytesToBase32(Buffer.from('12345678901234567890', 'ascii'))
const sample: VaultEntry = {
  id: 'item-1', title: 'Demo Git', kind: 'ssh', createdAt: 1, updatedAt: 2,
  host: 'box.example.test', username: 'demo-user', port: '22', ip: '192.0.2.10', sshAuth: 'certificate',
  email: 'tester@example.invalid', tags: ['Build'], otpSecret: seed, password: 'synthetic-value',
  phone: 'synthetic-phone', url: 'https://link.invalid', notes: 'synthetic-note', fields: { nested: ['private-custom'] },
}

function fixture(entries: VaultEntry[] = [sample]) {
  // Deliberately include trash and high entries to check the projection independently.
  const store = {
    list: vi.fn(() => entries),
    get: vi.fn((id: string) => entries.find(entry => entry.id === id)),
    touch: vi.fn(),
    audit: vi.fn(),
  } satisfies Pick<VaultStore, 'list' | 'get' | 'touch' | 'audit'>
  const call = (path: string, body: unknown) => readLocalEntry(store as unknown as VaultStore, path, body)
  return { ...store, call }
}

const invalid = { status: 400, body: { error: 'INVALID_REQUEST' } }
const unavailable = { status: 404, body: { error: 'NOT_FOUND' } }

test('search allows only public lookup keys, projects a fixed summary and does not audit raw queries', () => {
  const { call, audit, touch } = fixture()
  for (const query of ['ITEM-1', '  demo Git ', 'box.example', '192.0.2', 'Demo-u', 'tester@', 'build']) {
    expect(call('/v1/search', { query })).toEqual({ status: 200, body: { results: [{
      id: sample.id, title: sample.title, kind: 'ssh', host: sample.host, username: sample.username,
      ip: sample.ip, port: '22', sshAuth: 'certificate', hasOtp: true,
    }], total: 1 } })
  }
  for (const query of ['private-custom', 'synthetic', 'link.invalid', seed, 'ssh', '22', '.*']) {
    expect(call('/v1/search', { query })).toEqual({ status: 200, body: { results: [], total: 0 } })
  }
  expect(audit.mock.calls).toEqual(Array(14).fill(['search']))
  expect(touch).toHaveBeenCalledTimes(14)
})

test('visibility precedes the result limit; total reports returned rows only', () => {
  const rows = Array.from({ length: 23 }, (_, n) => ({ ...sample, id: `row-${n}` }))
  const { call } = fixture([{ ...sample, sensitivity: 'high' }, { ...sample, deletedAt: 0 }, ...rows])
  const all = call('/v1/search', { query: 'git' })
  expect(all.body.results).toHaveLength(20)
  expect(all.body.total).toBe(20)
  expect(call('/v1/search', { query: 'git', limit: 1 }).body).toMatchObject({ results: [{ id: 'row-0' }], total: 1 })
})

test('unknown, high-sensitivity and deleted IDs are indistinguishable on every read', () => {
  const { call, audit, touch } = fixture([
    { ...sample, id: 'high', sensitivity: 'high' }, { ...sample, id: 'deleted', deletedAt: 5 },
    { ...sample, id: 'other', sensitivity: 'unknown' } as unknown as VaultEntry,
  ])
  for (const id of ['high', 'deleted', 'other', 'absent']) {
    expect(call('/v1/get', { id, fields: ['password'] })).toEqual(unavailable)
    expect(call('/v1/totp', { id })).toEqual(unavailable)
  }
  expect(audit).not.toHaveBeenCalled()
  expect(touch).not.toHaveBeenCalled()
  expect(call('/v1/search', { query: 'git' }).body).toEqual({ results: [], total: 0 })
})

test('get returns only explicitly requested own scalars and audits metadata, not values', () => {
  const extras = { privateKey: 'mock-key', certificate: 'mock-cert', keyPassphrase: 'mock-pass',
    apiKey: 'mock-api', secret: 'mock-secret', accessToken: 'mock-access', refreshToken: 'mock-refresh', expiresAt: 42 }
  const { call, audit, touch } = fixture([{ ...sample, ...extras, sensitivity: 'normal' }])
  const fields = ['username', 'password', 'phone', 'email', 'url', 'id', 'title', 'host', 'ip', 'port', 'sshAuth', 'kind', ...Object.keys(extras)]
  const expected = Object.fromEntries(fields.map(key => [key, ({ ...sample, ...extras } as Record<string, unknown>)[key]]))
  expect(call('/v1/get', { id: sample.id, fields })).toEqual({ status: 200, body: { entry: expected } })
  expect(call('/v1/get', { id: sample.id, fields: ['username'] }).body).toEqual({ entry: { username: sample.username } })
  expect(audit.mock.calls).toEqual(Array(2).fill(['read', sample.id, sample.title]))
  expect(touch).toHaveBeenCalledTimes(2)
})

test('absent, inherited or malformed values never expand into a record', () => {
  const entry = Object.assign(Object.create({ password: 'mock-inherited' }), {
    id: 'legacy', title: 'Local', host: { nested: 'not a scalar' }, expiresAt: Infinity,
  })
  const { call } = fixture([entry])
  expect(call('/v1/get', { id: 'legacy', fields: ['password', 'username', 'host', 'expiresAt', 'kind'] }).body)
    .toEqual({ entry: { kind: 'login' } })
  expect(call('/v1/search', { query: 'local' }).body).toEqual({ results: [{ id: 'legacy', title: 'Local', kind: 'login' }], total: 1 })
})

test('rejects malformed bodies, unknown options and prototype keys before consulting the store', () => {
  const { call, list, get, audit, touch } = fixture()
  for (const body of [null, true, [], {}, { query: 2 }, { query: '   ' }, { query: 'q'.repeat(257) },
    { query: 'git', regex: true }, { query: 'git', tag: 'tag' }, Object.create({ query: 'git' }),
    JSON.parse('{"__proto__":{},"query":"git"}'), ...[0, -1, 1.5, 21, '1', NaN, null, undefined].map(limit => ({ query: 'git', limit }))]) {
    expect(call('/v1/search', body)).toEqual(invalid)
  }
  for (const id of [undefined, null, false, {}, '', ' ', 'item-1 ', 'a'.repeat(129)]) {
    expect(call('/v1/get', { id, fields: ['username'] })).toEqual(invalid)
    expect(call('/v1/totp', { id })).toEqual(invalid)
  }
  const id = sample.id
  const denied = ['otpSecret', 'fields', 'fields.nested', 'tags', 'notes', 'passwordHistory', 'history', 'cookies',
    'attachments', 'envKeys', 'cardNumber', 'cardCvv', '__proto__', 'prototype', 'constructor', 'toString', '*']
  for (const fields of [null, undefined, 'username', [], ['username', 'username'], [''], [1], [['username']],
    ...denied.map(name => ['username', name])]) {
    expect(call('/v1/get', { id, fields })).toEqual(invalid)
  }
  expect(call('/v1/get', { id })).toEqual(invalid)
  expect(call('/v1/get', { id, fields: ['username'], includeHistory: true })).toEqual(invalid)
  for (const extra of ['counter', 'period', 'digits', 'secret', 'fields', 'now', 'token']) {
    expect(call('/v1/totp', { id, [extra]: 'no' })).toEqual(invalid)
  }
  expect(call('/v1/unlock', {})).toEqual(unavailable)
  for (const fn of [get, list, audit, touch]) expect(fn).not.toHaveBeenCalled()
})

test('TOTP accepts only an ID; honors URI period/digits without returning the seed or label', () => {
  const clock = vi.spyOn(Date, 'now').mockReturnValue(60_000)
  try {
    const { call, audit, touch } = fixture([sample, { ...sample, id: 'uri',
      otpSecret: `otpauth://totp/Example?secret=${seed}&period=60&digits=8` }])
    expect(call('/v1/totp', { id: sample.id })).toEqual({ status: 200, body: { code: '359152', secondsRemaining: 30 } })
    expect(call('/v1/totp', { id: 'uri' })).toEqual({ status: 200, body: { code: '94287082', secondsRemaining: 60 } })
    clock.mockReturnValue(119_999)
    expect(call('/v1/totp', { id: 'uri' }).body).toEqual({ code: '94287082', secondsRemaining: 1 })
    expect(audit.mock.calls).toEqual([['totp', sample.id, sample.title], ['totp', 'uri', sample.title], ['totp', 'uri', sample.title]])
    expect(touch).toHaveBeenCalledTimes(3)
  } finally { clock.mockRestore() }
})

test('missing and invalid OTP or runtime errors are fixed-code failures and never touch the store', () => {
  for (const otpSecret of ['', 'bad!seed', `otpauth://totp/a?secret=${seed}&algorithm=SHA256`]) {
    const { call, audit, touch } = fixture([{ ...sample, otpSecret }])
    expect(call('/v1/totp', { id: sample.id })).toEqual({ status: 422, body: { error: 'TOTP_UNAVAILABLE' } })
    expect(audit).not.toHaveBeenCalled()
    expect(touch).not.toHaveBeenCalled()
  }
  const { call, audit, touch } = fixture()
  audit.mockImplementation(() => { throw new Error('synthetic private diagnostic') })
  expect(call('/v1/get', { id: sample.id, fields: ['password'] })).toEqual({ status: 500, body: { error: 'READ_FAILED' } })
  expect(touch).not.toHaveBeenCalled()
})
