/** A single, revocable, GUI- or CLI-authorized local read session. No HTTP unlock. */
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { readLocalEntry } from './local-api-read.ts'
import { localApiExpiry } from './local-api-duration.ts'
import { publishSession } from './local-api-session.ts'
import type { VaultStore } from './store.ts'

const HOST = '127.0.0.1'
const BODY_LIMIT = 8 * 1024
const ROUTES = new Set(['/v1/search', '/v1/get', '/v1/totp'])

type LocalApiStatus = { running: boolean; url: string; expiresAt?: number }
type Lease = {
  server: Server
  expiresAt: number
  url: string
  current: () => boolean
  ready: boolean
  clear?: () => Promise<void>
  timer?: ReturnType<typeof setInterval>
}

function reply(res: ServerResponse, status: number, body: object) {
  if (res.destroyed || res.writableEnded) return
  const text = JSON.stringify(body)
  if (Buffer.byteLength(text) > 1024 * 1024) return error(res, 413, 'TOO_LARGE')
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff', 'Connection': 'close',
  })
  res.end(text)
}

function error(res: ServerResponse, status: number, code: string): void {
  reply(res, status, { error: code })
}

function direct(req: IncomingMessage) {
  return req.socket.remoteAddress === HOST && req.headersDistinct.host?.length === 1
    && req.headers.host === `${HOST}:${req.socket.localPort}`
    // Node's fetch also sends Sec-Fetch-Mode: cors; browsers additionally send Origin or Sec-Fetch-Site.
    && !Object.keys(req.headers).some(name => /^(?:origin$|referer$|sec-fetch-(?:site|dest|user)$|forwarded$|x-forwarded-|proxy-)/.test(name))
}

function authenticated(req: IncomingMessage, bearer: Buffer) {
  if (req.headersDistinct.authorization?.length !== 1) return false
  const header = Buffer.from(req.headers.authorization ?? '')
  return header.length === bearer.length && timingSafeEqual(header, bearer)
}

async function jsonBody(req: IncomingMessage, res: ServerResponse): Promise<unknown> {
  const chunks: Buffer[] = []
  let length = 0
  for await (const chunk of req) {
    length += chunk.length
    if (length > BODY_LIMIT) { error(res, 413, 'TOO_LARGE'); return }
    chunks.push(chunk)
  }
  try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))) }
  catch { error(res, 400, 'INVALID_REQUEST'); return }
}

export class LocalVaultApi {
  private active: Lease | undefined
  private pending: { generation: number; task: Promise<LocalApiStatus> } | undefined
  private cleanup: Promise<void> = Promise.resolve()
  private generation = 0

  constructor(private readonly home: string, private readonly port = 17831) {}

  status(): LocalApiStatus {
    const lease = this.active
    if (lease && !lease.current()) this.revoke()
    if (lease?.ready && this.active === lease) return { running: true, url: lease.url, expiresAt: lease.expiresAt }
    return { running: false, url: `http://${HOST}:${this.port}` }
  }

  /** Invalidate synchronously, including a start awaiting bind or credential publication. */
  revoke(): void {
    this.generation++
    const lease = this.active
    this.active = undefined
    if (!lease) return
    lease.ready = false
    clearInterval(lease.timer)
    const closed = new Promise<void>(resolve => {
      lease.server.close(() => resolve())
      lease.server.closeAllConnections()
    })
    this.cleanup = Promise.all([closed, lease.clear?.().catch(() => {})]).then(() => {})
  }

  async stop(): Promise<void> {
    this.revoke()
    await this.pending?.task.catch(() => {})
    await this.cleanup
  }

  async start(store: VaultStore, inScope: () => boolean, checkDisk?: () => Promise<boolean>, hours = 1): Promise<LocalApiStatus> {
    const state = this.status()
    if (state.running) return state
    const previous = this.pending
    const generation = this.generation
    if (previous?.generation === generation) return previous.task
    const task = (async () => {
      if (previous) await previous.task.catch(() => {})
      return this.open(store, inScope, generation, hours, checkDisk)
    })()
    this.pending = { generation, task }
    try { return await task } finally { if (this.pending?.task === task) this.pending = undefined }
  }

  private async open(store: VaultStore, inScope: () => boolean, generation: number, hours: number, checkDisk?: () => Promise<boolean>) {
    const valid = store.localReadGuard()
    await this.cleanup
    const expiresAt = localApiExpiry(hours, Date.now())
    const current = () => generation === this.generation && (expiresAt === 0 || Date.now() < expiresAt) && inScope() && valid()
    if (!current()) throw new Error('LOCAL_API_LOCKED')
    const token = randomBytes(32).toString('base64url')
    const bearer = Buffer.from('Bearer ' + token)
    const server = createServer({ maxHeaderSize: 8192, headersTimeout: 5000, requestTimeout: 8000 })
    const lease: Lease = { server, current, expiresAt, url: '', ready: false }
    this.active = lease
    let bucket = 0, count = 0
    async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
      if (!direct(req)) return error(res, 403, 'FORBIDDEN')
      if (!lease.ready || !current()) return error(res, 423, 'LOCKED')
      if (req.method === 'GET' && req.url === '/health') {
        return reply(res, 200, { ok: true, service: 'dsh-1pass', version: 1 })
      }
      if (req.method !== 'POST' || !req.url || !ROUTES.has(req.url)) return error(res, 404, 'NOT_FOUND')
      if (!authenticated(req, bearer)) return error(res, 401, 'UNAUTHORIZED')
      const now = Math.floor(Date.now() / 1000)
      if (bucket !== now) { bucket = now; count = 0 }
      if (++count > 30) return error(res, 429, 'TOO_MANY_REQUESTS')
      if (req.headersDistinct['content-type']?.length !== 1 || req.headers['content-encoding'] !== undefined ||
        !/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(req.headers['content-type'] ?? '')) {
        return error(res, 415, 'EXPECTED_JSON')
      }
      if (Number(req.headers['content-length']) > BODY_LIMIT) return error(res, 413, 'TOO_LARGE')
      const body = await jsonBody(req, res)
      if (body === undefined || res.destroyed) return
      if (checkDisk && !await checkDisk()) return error(res, 409, 'VAULT_CHANGED')
      // Recheck after any asynchronous I/O. Reading and committing the response are synchronous.
      if (!lease.ready || !current() || res.destroyed) return error(res, 423, 'LOCKED')
      const result = readLocalEntry(store, req.url, body)
      if (!current()) return error(res, 423, 'LOCKED')
      reply(res, result.status, result.body)
    }
    server.maxConnections = 32
    server.setTimeout(8000, socket => socket.destroy())
    server.on('request', (req, res) => {
      const deadline = setTimeout(() => req.destroy(), 10_000)
      res.once('close', () => clearTimeout(deadline))
      void handle(req, res).catch(() => error(res, 503, 'UNAVAILABLE'))
    })
    try {
      await new Promise<void>((resolve, reject) => {
        const failed = (err: NodeJS.ErrnoException) => reject(err)
        const cancelled = () => reject(new Error('LOCAL_API_LOCKED'))
        server.once('close', cancelled)
        server.once('error', failed)
        server.listen({ host: HOST, port: this.port, exclusive: true }, () => {
          server.off('close', cancelled)
          server.off('error', failed)
          server.on('error', () => { if (this.active === lease) this.revoke() })
          resolve()
        })
      })
      const address = server.address()
      if (!current() || !address || typeof address === 'string') throw new Error('LOCAL_API_LOCKED')
      lease.url = `http://${HOST}:${address.port}`
      const clear = await publishSession(this.home, { port: address.port, token, expiresAt })
      if (!current()) { await clear(); throw new Error('LOCAL_API_LOCKED') }
      lease.clear = clear
      lease.ready = true
      lease.timer = setInterval(() => { if (!current() && this.active === lease) this.revoke() }, 1000)
      lease.timer.unref()
      return this.status()
    } catch (cause) {
      if (this.active === lease) this.revoke()
      if ((cause as NodeJS.ErrnoException)?.code === 'EADDRINUSE') throw new Error('LOCAL_API_PORT_IN_USE')
      if (!valid() || !inScope()) throw new Error('LOCAL_API_LOCKED')
      throw new Error('LOCAL_API_UNAVAILABLE')
    }
  }
}
