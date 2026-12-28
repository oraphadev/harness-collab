import assert from 'node:assert/strict'
import { once } from 'node:events'
import fs, {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { connect, createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, test } from 'node:test'
import { ipcRequest, startIpcServer } from '../plugin/src/node/ipc.js'
import { createSandbox, fakeTimers, until } from './support/node.js'

/** @type {string} */
let base
/** @type {string} */
let path
/** @type {(() => unknown)[]} */
let cleanups

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'hc-'))
  path = join(base, 'run', 'x.sock')
  cleanups = []
})
afterEach(async () => {
  for (const cleanup of cleanups) await cleanup()
  rmSync(base, { recursive: true, force: true })
})

/** @param {Parameters<typeof startIpcServer>[1]} [handlers] */
async function serve(handlers = {}) {
  const server = await startIpcServer(path, handlers)
  cleanups.push(() => server.close())
  return server
}

/**
 * Sends raw bytes and resolves with everything received until the connection closes.
 * @param {string} data
 * @returns {Promise<string>}
 */
const raw = (data) =>
  new Promise((resolve) => {
    let received = ''
    const socket = connect(path, () => socket.write(data))
    socket.on('data', (chunk) => {
      received += chunk
    })
    socket.on('error', () => {})
    socket.on('close', () => resolve(received))
  })

const request = (/** @type {object} */ message, timeoutMs = 2000) => ipcRequest(path, message, { timeoutMs })

test('request and response round-trip; socket file is 0600', async () => {
  const server = await serve({ status: async (message) => ({ ok: true, echo: message.text }) })
  const text = 'line one\nline two é'
  assert.deepEqual(await request({ op: 'status', text }), { ok: true, echo: text })
  assert.equal(statSync(path).mode & 0o777, 0o600)
  assert.equal(statSync(dirname(path)).mode & 0o777, 0o700)
  await server.close()
  assert.equal(existsSync(path), false)
})

test('a stale socket file from a crashed node is replaced on start', async () => {
  const sandbox = createSandbox()
  cleanups.push(() => sandbox.cleanup())
  const alice = sandbox.harness('Alice')
  const node = sandbox.cli(alice, ['up', '--session', 's1'])
  await until(() => existsSync(alice.socket) && statSync(alice.socket).mode % 0o1000 === 0o600)
  node.child.kill('SIGKILL')
  await node.closed()
  assert.ok(existsSync(alice.socket))
  const server = await startIpcServer(alice.socket, { status: () => ({ ok: true }) })
  cleanups.unshift(() => server.close())
  assert.deepEqual(await ipcRequest(alice.socket, { op: 'status' }, { timeoutMs: 2000 }), { ok: true })
})

test('a regular file in the place of the socket is replaced on start', async () => {
  mkdirSync(dirname(path), { mode: 0o700 })
  writeFileSync(path, '')
  await assert.rejects(request({ op: 'status' }), { code: 'OFFLINE' })
  await serve({ status: () => ({ ok: true }) })
  assert.deepEqual(await request({ op: 'status' }), { ok: true })
})

test('a socket that something is listening on is never taken', async () => {
  await serve({ status: () => ({ ok: true, first: true }) })
  await assert.rejects(startIpcServer(path, {}), { code: 'IN_USE' })
  assert.deepEqual(await request({ op: 'status' }), { ok: true, first: true })
})

test('request against a missing socket rejects with OFFLINE in under 1 s', async () => {
  const startedAt = performance.now()
  await assert.rejects(request({ op: 'status' }, 60_000), { name: 'IpcError', code: 'OFFLINE' })
  assert.ok(performance.now() - startedAt < 1000)
})

test('a server that never responds is a TIMEOUT, and one that hangs up is OFFLINE', async () => {
  mkdirSync(dirname(path), { mode: 0o700 })
  let hangUp = false
  const server = createServer((socket) => {
    socket.on('error', () => {})
    if (hangUp) socket.destroy()
  })
  await new Promise((resolve) => server.listen(path, () => resolve(undefined)))
  cleanups.push(() => server.close())
  await assert.rejects(request({ op: 'status' }, 50), { code: 'TIMEOUT' })
  hangUp = true
  await assert.rejects(request({ op: 'status' }), { code: 'OFFLINE' })
})

test('a request without a time limit waits for its response, and ends when the server closes', async (t) => {
  /** @type {((response: object) => void)[]} */
  const respond = []
  const server = await serve({ ask: () => new Promise((resolve) => respond.push(resolve)) })
  const { tick } = fakeTimers(t)
  const first = ipcRequest(path, { op: 'ask' }, { timeoutMs: null })
  const second = ipcRequest(path, { op: 'ask' }, { timeoutMs: null })
  const cut = assert.rejects(second, { code: 'OFFLINE' })
  await until(() => respond.length === 2)
  tick(24 * 3_600_000)
  respond[0]({ ok: true })
  assert.deepEqual(await first, { ok: true })
  await server.close()
  await cut
})

test('bad requests and failing handlers get an error and leave the server up', async () => {
  await serve({
    ask: () => {
      throw new Error('sync')
    },
    stop: () => Promise.reject(new Error('async')),
    status: () => ({ ok: true }),
  })
  assert.deepEqual(await request({ op: 'nope' }), { ok: false, error: 'unknown_op' })
  assert.deepEqual(await request({ op: 'constructor' }), { ok: false, error: 'unknown_op' })
  assert.deepEqual(await request({}), { ok: false, error: 'unknown_op' })
  for (const line of ['{"op":', 'null', '[]', '"ask"', ''])
    assert.deepEqual(JSON.parse(await raw(`${line}\n`)), { ok: false, error: 'bad_request' })
  assert.deepEqual(await request({ op: 'ask' }), { ok: false, error: 'internal' })
  assert.deepEqual(await request({ op: 'stop' }), { ok: false, error: 'internal' })
  assert.deepEqual(await request({ op: 'status' }), { ok: true })
})

test('a request over 64 KB closes the connection without an answer', async () => {
  await serve({ status: () => ({ ok: true }) })
  assert.equal(await raw('x'.repeat(70_000)), '')
  assert.equal(await raw(`${JSON.stringify({ op: 'status', pad: 'x'.repeat(70_000) })}\n`), '')
  assert.deepEqual(await request({ op: 'status' }), { ok: true })
})

test('closing does not wait for a client that stays connected', async () => {
  const server = await serve({ status: () => ({ ok: true }) })
  const idle = raw('')
  await request({ op: 'status' })
  await server.close()
  assert.equal(await idle, '')
})

test('a socket directory open to others is tightened, and a symlink is refused', async () => {
  mkdirSync(dirname(path))
  chmodSync(dirname(path), 0o777)
  const server = await startIpcServer(path, {})
  assert.equal(statSync(dirname(path)).mode & 0o777, 0o700)
  await server.close()

  const real = join(base, 'real')
  mkdirSync(real)
  rmSync(dirname(path), { recursive: true })
  symlinkSync(real, dirname(path))
  await assert.rejects(startIpcServer(path, {}), { code: 'UNSAFE_DIR', message: /not a private directory/ })
  assert.equal(existsSync(path), false)
})

test('closing cuts off a client that does not read, within 1 s', async () => {
  const server = await serve({ status: () => ({ ok: true, text: 'x'.repeat(5_000_000) }) })
  const client = connect(path, () => client.write('{"op":"status"}\n'))
  client.on('error', () => {})
  cleanups.push(() => client.destroy())
  // Readable and never read: the rest of the response stays with the server.
  await once(client, 'readable')
  const startedAt = performance.now()
  await server.close()
  assert.ok(performance.now() - startedAt < 1000)
  assert.equal(existsSync(path), false)
})

test('closing never removes a socket that another server put at the path', async () => {
  const first = await serve({ status: () => ({ ok: true, first: true }) })
  rmSync(path)
  await serve({ status: () => ({ ok: true, second: true }) })
  await first.close()
  assert.deepEqual(await request({ op: 'status' }), { ok: true, second: true })
  assert.deepEqual(readdirSync(dirname(path)), ['x.sock'])
})

test('a server that starts while the previous one is still closing keeps its socket', async () => {
  const first = await serve({ status: () => ({ ok: true, text: 'x'.repeat(5_000_000) }) })
  const client = connect(path, () => client.write('{"op":"status"}\n'))
  client.on('error', () => {})
  cleanups.push(() => client.destroy())
  await once(client, 'readable')
  const closing = first.close()
  assert.equal(existsSync(path), false)
  await serve({ status: () => ({ ok: true, second: true }) })
  await closing
  assert.deepEqual(await request({ op: 'status' }), { ok: true, second: true })
})

test('a failure after listening closes the server and removes the socket', async (t) => {
  t.after(syncBuiltinESMExports)
  const mocked = t.mock.method(fs, 'chmodSync', () => {
    throw Object.assign(new Error('refused'), { code: 'EPERM' })
  })
  syncBuiltinESMExports()
  await assert.rejects(startIpcServer(path, {}), { code: 'LISTEN_FAILED', message: /cannot open .*EPERM/ })
  assert.equal(existsSync(path), false)
  mocked.mock.restore()
  syncBuiltinESMExports()
  await serve({ status: () => ({ ok: true }) })
  assert.deepEqual(await request({ op: 'status' }), { ok: true })
})

test('a request goes only to a socket in a private directory of this user', async () => {
  let received = 0
  const status = () => ({ ok: true, received: ++received })
  await serve({ status })
  for (const mode of [0o720, 0o702, 0o777]) {
    chmodSync(dirname(path), mode)
    await assert.rejects(request({ op: 'status' }), { code: 'OFFLINE' })
  }
  // Others may look, but not write.
  chmodSync(dirname(path), 0o755)
  assert.deepEqual(await request({ op: 'status' }), { ok: true, received: 1 })
  symlinkSync(dirname(path), join(base, 'link'))
  await assert.rejects(ipcRequest(join(base, 'link', 'x.sock'), { op: 'status' }, { timeoutMs: 2000 }), {
    code: 'OFFLINE',
  })
  assert.equal(received, 1)
})

for (const foreign of ['directory', 'socket']) {
  test(`a request never reaches a ${foreign} owned by another user`, async (t) => {
    let received = 0
    await serve({ status: () => ({ ok: true, received: ++received }) })
    const target = foreign === 'socket' ? path : dirname(path)
    const { lstatSync } = fs
    t.after(syncBuiltinESMExports)
    t.mock.method(fs, 'lstatSync', (/** @type {string} */ file, /** @type {any} */ options) => {
      const stats = /** @type {any} */ (lstatSync(file, options))
      if (stats && file === target) stats.uid += typeof stats.uid === 'bigint' ? 1n : 1
      return stats
    })
    syncBuiltinESMExports()
    await assert.rejects(request({ op: 'status' }), { code: 'OFFLINE' })
    assert.equal(received, 0)
  })
}

test('a failing handler is reported by operation and error code or name, never by message', async () => {
  /** @type {unknown[]} */
  const failures = []
  const server = await startIpcServer(
    path,
    {
      ask: () => Promise.reject(new TypeError('the question')),
      stop: () => {
        throw Object.assign(new Error('the question'), { code: 'ECODE' })
      },
    },
    (...failure) => failures.push(failure),
  )
  cleanups.push(() => server.close())
  assert.deepEqual(await request({ op: 'ask' }), { ok: false, error: 'internal' })
  assert.deepEqual(await request({ op: 'stop' }), { ok: false, error: 'internal' })
  assert.deepEqual(failures, [
    ['ask', 'TypeError'],
    ['stop', 'ECODE'],
  ])
})
