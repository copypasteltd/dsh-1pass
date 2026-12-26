// Run serially, after build: node tests/e2e/local-api.mjs [unpacked-package-root]
// Real fixed-port gateway + standalone service. Never use an existing vault or CLI home.
import assert from 'node:assert/strict'
import { spawn, execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtemp, realpath, rm, writeFile, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { once } from 'node:events'
import { Context } from '@deepseek-ai/cordis'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'

const root = await mkdtemp(join(await realpath(tmpdir()), 'vault-http-check-'))
const pkg = process.argv[2] ? resolve(process.argv[2]) : fileURLToPath(new URL('../../', import.meta.url))
const run = promisify(execFile)
const cli = join(pkg, 'lib', 'cli.js')
const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR, DSH_HOME: root, USERPROFILE: process.env.USERPROFILE, HOME: process.env.HOME, TEMP: root, TMP: root }
const previous = process.env.DSH_HOME
process.env.DSH_HOME = root
// On a development host the normal port may be serving a real vault. In this mode
// use the regular ephemeral listener only in this test's Gateway. The clean CI run
// also exercises the fixed-port standalone service and health-check command.
const isolated = process.env.DSH_TEST_EPHEMERAL_HTTP === '1'
let url = 'http://127.0.0.1:17831'
const file = join(root, 'vault', 'default.json')
const pass = randomUUID()
const ctx = new Context()
let child, gateway, vault
async function client(...args) {
  const result = await run(process.execPath, [cli, 'local', ...args], { env, timeout: 15000, windowsHide: true })
  return JSON.parse(result.stdout)
}
async function post(path, body, auth) {
  const response = await fetch(url + '/v1/' + path, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(5000),
    headers: { 'Content-Type': 'application/json', ...(auth ? { Authorization: 'Bearer ' + auth } : {}) }, body: JSON.stringify(body) })
  return [response.status, await response.json()]
}
try {
  vault = await import('../../lib/index.js')
  const { readSession } = await import('../../lib/local-api-session.js')
  await ctx.plugin(SystemPrompt); await ctx.plugin(ToolRuntime)
  await ctx.plugin(vault, { tools: 'basic', accessMode: 'ask', masterPasswordEnv: 'UNSET_VAULT_TEST_' + randomUUID() })
  gateway = ctx.get('vault')
  if (isolated) {
    const { LocalVaultApi } = await import('../../lib/local-api.js')
    gateway.localServer = new LocalVaultApi(root, 0)
  }
  assert.equal((await gateway.localApi('status')).running, false)
  await assert.rejects(gateway.localApi('start'), /LOCAL_API_LOCKED/)
  await gateway.openWithPassword(pass)
  const item = await gateway.add({ title: 'local-fixture', username: 'demo', password: 'fixture-value', otpSecret: 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ' })
  const high = await gateway.add({ title: 'private-fixture', password: 'fixture-high', sensitivity: 'high' })
  const beforeStart = Date.now()
  const started = await gateway.localApi('start', 2.5)
  assert.ok(started.expiresAt >= beforeStart + 2.5 * 3600000 && started.expiresAt <= Date.now() + 2.5 * 3600000)
  if (isolated) url = started.url
  assert.match(url, /^http:\/\/127\.0\.0\.1:\d+$/)
  assert.equal(started.url, url); assert.ok(started.running && !('token' in started))
  const { token } = await readSession(root)
  const health = isolated ? await (await fetch(url + '/health', { redirect: 'error' })).json() : await client('health')
  assert.deepEqual(health, { ok: true, service: 'dsh-1pass', version: 1 })
  assert.equal((await post('search', { query: 'local' }))[0], 401)
  const result = await client('search', 'fixture')
  assert.equal(result.total, 1); assert.equal(result.results[0].id, item.id)
  assert.deepEqual(await client('get', item.id, '--fields', 'username,password'), { entry: { username: 'demo', password: 'fixture-value' } })
  assert.match((await client('totp', item.id)).code, /^\d{6}$/)
  assert.equal((await post('get', { id: high.id, fields: ['password'] }, token))[0], 404)
  await gateway.lock()
  assert.equal((await gateway.localApi('status')).running, false)
  await gateway.unlock()
  const unlimited = await gateway.localApi('start', 0)
  if (isolated) url = unlimited.url
  assert.equal(unlimited.expiresAt, 0)
  assert.equal((await readSession(root)).expiresAt, 0)
  assert.equal((await client('search', 'fixture')).total, 1)
  assert.equal((await post('get', { id: item.id, fields: ['password'] }, token))[0], 401)
  await gateway.switchVault('second')
  assert.equal((await gateway.localApi('status')).running, false)
  await gateway.localApi('stop')
  await assert.rejects(readSession(root))
  console.log('PASS gateway: health, anonymous denial, read, selected fields, OTP, high, lock, rotation, switch, stop')
  if (!isolated) await testStandalone(item)
  else console.log('SKIP fixed-port standalone: existing listener left untouched')
} finally {
  if (child && child.exitCode === null && child.signalCode === null) { const exit = once(child, 'close'); child.kill(); await exit }
  await gateway?.localApi('stop').catch(() => {})
  if (vault) ctx.registry.delete(vault)
  ctx.registry.delete(ToolRuntime); ctx.registry.delete(SystemPrompt)
  if (previous === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = previous
  await rm(root, { recursive: true, force: true, maxRetries: 16, retryDelay: 100 })
}

async function testStandalone(item) {
  // The preceding search schedules a debounced write for the first GUI vault.
  // Drain its audit queue before measuring what the standalone reader changes.
  await gateway.switchVault('default')
  assert.equal((await gateway.lock()).locked, true)
  const { readSession } = await import('../../lib/local-api-session.js')
  const lock = file + '.lock'
  await writeFile(lock, 'synthetic-writer', { flag: 'wx' })
  const original = await readFile(file)
  const auditFile = file.replace(/\.json$/, '-audit.json')
  const originalAudit = await readFile(auditFile)
  child = spawn(process.execPath, [cli, 'serve', '--hours', '0', '--password-stdin'], { env, windowsHide: true, stdio: 'pipe' })
  const done = once(child, 'close')
  const lines = createInterface({ input: child.stdout })
  const first = once(lines, 'line', { signal: AbortSignal.timeout(15000) })
  let diagnostics = ''
  child.stderr.on('data', chunk => { diagnostics += chunk })
  child.stdin.end(pass + '\n')
  const [line] = await Promise.race([first, done.then(() => { throw new Error('startup failed: ' + diagnostics) })])
  assert.equal(JSON.parse(line).url, url)
  assert.equal(JSON.parse(line).expiresAt, 0)
  assert.equal((await readSession(root)).expiresAt, 0)
  assert.equal((await client('search', 'local-fixture')).total, 1)
  if (process.platform === 'win32' && process.argv[2]) {
    const shortcut = join(pkg, '..', '1pass-local.cmd')
    const cmd = join(process.env.SystemRoot, 'System32', 'cmd.exe')
    const result = await run(cmd, ['/d', '/c', '1pass-local.cmd search local-fixture'], {
      cwd: resolve(shortcut, '..'), env, timeout: 15000, windowsHide: true,
    })
    assert.equal(JSON.parse(result.stdout).total, 1)
    console.log('PASS Windows shortcut client: temporary home, independently launched')
  }
  assert.deepEqual(await client('get', item.id, '--field', 'username'), { entry: { username: 'demo' } })
  assert.equal(await readFile(lock, 'utf8'), 'synthetic-writer')
  assert.deepEqual(await readFile(file), original)
  await writeFile(file, Buffer.concat([original, Buffer.from(' ')]))
  const stale = await client('search', 'fixture').then(() => '', e => e.stderr)
  assert.match(stale, /VAULT_CHANGED/)
  const timeout = setTimeout(() => child.kill(), 8000)
  const [code] = await done; clearTimeout(timeout)
  assert.equal(code, 1); assert.equal(diagnostics.trim(), 'VAULT_CHANGED')
  assert.deepEqual(await readFile(auditFile), originalAudit)
  await assert.rejects(readSession(root))
  console.log('PASS standalone: child processes, read-only snapshot, unchanged audit/lock, stale rejection, shutdown')
}
