/** Script-facing, opt-in loopback client. Never opens the vault or prompts. */
import { request } from 'node:http'
import type { CliIo } from './cli.ts'
import { resolveDshHome } from './home-paths.ts'
import { readSession } from './local-api-session.ts'

const DEFAULT_PORT = 17831
const TIMEOUT_MS = 5_000
const MAX_BYTES = 1024 * 1024
const SUMMARY = ['id', 'title', 'kind', 'host', 'username', 'port', 'ip', 'sshAuth', 'hasOtp']
const ERRORS: Record<number, string> = {
  400: 'INVALID_REQUEST', 401: 'UNAUTHORIZED', 403: 'FORBIDDEN', 404: 'NOT_FOUND', 409: 'VAULT_CHANGED',
  413: 'TOO_LARGE', 415: 'EXPECTED_JSON', 422: 'TOTP_UNAVAILABLE', 423: 'LOCKED',
  429: 'TOO_MANY_REQUESTS', 500: 'READ_FAILED', 503: 'UNAVAILABLE',
}

type Command =
  | { path: '/health' }
  | { path: '/v1/search'; body: { query: string; limit?: number } }
  | { path: '/v1/get'; body: { id: string; fields: string[] } }
  | { path: '/v1/totp'; body: { id: string } }

function parse(args: string[]): Command | undefined {
  const [name, target, flag, value] = args
  if (name === 'health' && args.length === 1) return { path: '/health' }
  if (!target?.trim() || target.trim().startsWith('--')) return
  if (name === 'search') {
    const query = target.trim()
    if (target.length > 256) return
    if (args.length === 2) return { path: '/v1/search', body: { query } }
    if (args.length !== 4 || flag !== '--limit' || !value || !/^(?:[1-9]|1[0-9]|20)$/.test(value)) return
    return { path: '/v1/search', body: { query, limit: Number(value) } }
  }
  if (target !== target.trim() || target.length > 128) return
  if (name === 'totp' && args.length === 2) return { path: '/v1/totp', body: { id: target } }
  if (name !== 'get' || args.length !== 4 || (flag !== '--fields' && flag !== '--field') || !value) return
  // Check shape only. The service owns the allowlist of readable fields.
  const fields = value.split(',').map(field => field.trim())
  if ((flag === '--field' && fields.length !== 1) || fields.length > 20 || new Set(fields).size !== fields.length) return
  if (fields.some(field => !/^[a-zA-Z][a-zA-Z0-9]*$/.test(field))) return
  return { path: '/v1/get', body: { id: target, fields } }
}

interface Target { port: number; token?: string }

/** Return bytes on success, a fixed local error code otherwise. Never relay HTTP diagnostics. */
function exchange(command: Command, target: Target): Promise<Buffer | string> {
  let timer: ReturnType<typeof setTimeout> | undefined
  return new Promise<Buffer | string>((resolve, reject) => {
    const body = command.path === '/health' ? undefined : JSON.stringify(command.body)
    // Native HTTP does not follow redirects. A one-shot agent bypasses the global (possibly proxied) agent.
    const req = request({
      hostname: '127.0.0.1', family: 4, port: target.port, agent: false,
      path: command.path, method: body === undefined ? 'GET' : 'POST',
    }, res => {
      res.on('error', reject)
      if (res.statusCode !== 200) {
        resolve(ERRORS[res.statusCode ?? 0] ?? 'INVALID_RESPONSE')
        res.destroy()
        return
      }
      const chunks: Buffer[] = []
      let size = 0
      res.on('data', (chunk: Buffer) => {
        size += chunk.length
        if (size > MAX_BYTES) {
          resolve('TOO_LARGE')
          res.destroy()
          return
        }
        chunks.push(chunk)
      })
      res.once('end', () => resolve(Buffer.concat(chunks)))
    })
    req.on('error', reject)
    // Bound the entire exchange, not just periods of socket inactivity.
    timer = setTimeout(() => { resolve('TIMEOUT'); req.destroy() }, TIMEOUT_MS)
    if (body !== undefined) {
      // The service requires the explicit port in Host, even for HTTP's default port.
      req.setHeader('Host', `127.0.0.1:${target.port}`)
      req.setHeader('Content-Type', 'application/json')
      req.setHeader('Content-Length', Buffer.byteLength(body))
      req.setHeader('Authorization', `Bearer ${target.token}`)
    }
    req.end(body)
  }).finally(() => clearTimeout(timer))
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TypeError()
  return value as Record<string, unknown>
}

/** Only project the requested scalar fields, even if a peer returns an entire entry. */
function project(source: unknown, fields: string[]) {
  const item = record(source)
  const result: Record<string, unknown> = {}
  for (const key of fields) {
    if (!Object.hasOwn(item, key)) continue
    const value = item[key]
    const valid = key === 'hasOtp' ? typeof value === 'boolean'
      : key === 'expiresAt' ? Number.isFinite(value) : typeof value === 'string'
    if (!valid) throw new TypeError()
    result[key] = value
  }
  return result
}

function responseFor(command: Command, bytes: Buffer) {
  const data = record(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)))
  switch (command.path) {
    case '/health':
      if (data.ok !== true || data.service !== 'dsh-1pass' || data.version !== 1) throw new TypeError()
      return { ok: true, service: 'dsh-1pass', version: 1 }
    case '/v1/search': {
      if (!Array.isArray(data.results) || data.total !== data.results.length || data.results.length > (command.body.limit ?? 20)) throw new TypeError()
      const results = data.results.map(row => {
        const summary = project(row, SUMMARY)
        if (!summary.id || !summary.title || !summary.kind) throw new TypeError()
        return summary
      })
      return { results, total: results.length }
    }
    case '/v1/get':
      return { entry: project(data.entry, command.body.fields) }
    case '/v1/totp':
      if (typeof data.code !== 'string' || !/^[0-9]{6,10}$/.test(data.code) ||
          typeof data.secondsRemaining !== 'number' || !Number.isSafeInteger(data.secondsRemaining) || data.secondsRemaining < 0) throw new TypeError()
      return { code: data.code, secondsRemaining: data.secondsRemaining }
  }
}

export async function runLocalClient(args: string[], io: CliIo): Promise<number> {
  function fail(error: string, exit = 1) {
    io.err(JSON.stringify({ error }) + '\n')
    return exit
  }
  const command = parse(args)
  if (!command) return fail('INVALID_REQUEST', 2)
  let target: Target = { port: DEFAULT_PORT }
  if (command.path !== '/health') {
    try {
      const session = await readSession(resolveDshHome(undefined, io.env))
      // Zero disables time expiry only; every invocation still needs a valid session.
      const { expiresAt } = session
      if (!Number.isSafeInteger(expiresAt) || expiresAt < 0 || expiresAt > 8_640_000_000_000_000 ||
          (expiresAt !== 0 && expiresAt <= Date.now()) ||
          !Number.isInteger(session.port) || session.port < 1 || session.port > 65535 ||
          typeof session.token !== 'string' || !/^[A-Za-z0-9_-]+$/.test(session.token)) return fail('SESSION_UNAVAILABLE')
      target = session
    } catch {
      return fail('SESSION_UNAVAILABLE')
    }
  }
  const reply = await exchange(command, target).catch(() => 'UNAVAILABLE')
  if (typeof reply === 'string') return fail(reply)
  try {
    const output = JSON.stringify(responseFor(command, reply))
    if (target.token && output.includes(target.token)) return fail('INVALID_RESPONSE')
    io.out(output + '\n')
    return 0
  } catch {
    return fail('INVALID_RESPONSE')
  }
}
