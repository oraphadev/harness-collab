import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import fs, { existsSync, mkdirSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { createServer } from 'node:net'
import { dirname } from 'node:path'
import { afterEach, beforeEach, test } from 'node:test'
import { startIpcServer } from '../plugin/src/node/ipc.js'
import { AlreadyRunningError, acquireLock, readLock } from '../plugin/src/node/lock.js'
import { closing, createSandbox, firstOutput, SYNC_LIMIT } from './support/node.js'

/** @type {import('./support/node.js').Sandbox} */
let sandbox
/** @type {import('./support/node.js').Harness} */
let alice

beforeEach(() => {
  sandbox = createSandbox()
  alice = sandbox.harness('Alice')
})
afterEach(() => sandbox.cleanup())

const MINUTE_MS = 60_000

/** @param {Partial<import('../plugin/src/node/lock.js').LockInfo>} [fields] */
const info = (fields) => ({
  pid: process.pid,
  sessionId: 's1',
  socketPath: alice.socket,
  startedAt: new Date().toISOString(),
  ...fields,
})

const ago = (/** @type {number} */ ms) => new Date(Date.now() - ms).toISOString()

/** A pid that was just in use and no longer is. */
const deadPid = () => Number(spawnSync(process.execPath, ['-e', ''], SYNC_LIMIT).pid)

/**
 * Something that listens on the socket of `alice` and reports `pid` as its own.
 * @param {number} pid
 */
async function answerAs(pid) {
  const server = await startIpcServer(alice.socket, { status: () => ({ ok: true, pid }) })
  sandbox.defer(() => server.close())
}

test('second acquire while the holder lives throws AlreadyRunningError with holder info', async () => {
  const held = info()
  const release = await acquireLock(alice.key, held, alice.env)
  assert.deepEqual(await readLock(alice.key, alice.env), held)
  assert.equal(statSync(alice.lock).mode & 0o777, 0o600)
  await assert.rejects(acquireLock(alice.key, info({ sessionId: 's2' }), alice.env), (error) => {
    assert.ok(error instanceof AlreadyRunningError)
    assert.deepEqual(error.info, held)
    assert.equal(error.message, 'already online in session s1')
    return true
  })
  release()
  assert.equal(existsSync(alice.lock), false)
  assert.equal(await readLock(alice.key, alice.env), null)
  const again = await acquireLock(alice.key, info({ sessionId: 's2' }), alice.env)
  again()
})

test('the ancestors of the holder are kept, and a lock without them or with nonsense in their place is accepted', async () => {
  const held = info({ ancestors: [12, 7] })
  const release = await acquireLock(alice.key, held, alice.env)
  assert.deepEqual(await readLock(alice.key, alice.env), held)
  release()
  for (const ancestors of [undefined, null, 'x', [1.5], ['7']]) {
    writeFileSync(alice.lock, JSON.stringify({ ...info(), ancestors }))
    const holder = await readLock(alice.key, alice.env)
    assert.equal(holder?.sessionId, 's1')
    assert.equal(holder?.ancestors, undefined)
  }
})

test('a lock left by a dead pid is taken over, and readLock returns null for it', async () => {
  writeFileSync(alice.lock, JSON.stringify(info({ pid: deadPid() })))
  assert.equal(await readLock(alice.key, alice.env), null)
  await acquireLock(alice.key, info({ sessionId: 's2' }), alice.env)
  assert.equal((await readLock(alice.key, alice.env))?.sessionId, 's2')
  assert.deepEqual(readdirSync(dirname(alice.lock)).sort(), ['node.lock', 'secrets.json'])
})

test('a lock older than 10 s whose pid is alive but whose node does not answer is taken over', async () => {
  writeFileSync(alice.lock, JSON.stringify(info({ startedAt: ago(11_000) })))
  assert.equal(await readLock(alice.key, alice.env), null)
  await acquireLock(alice.key, info({ sessionId: 's2' }), alice.env)
  assert.equal((await readLock(alice.key, alice.env))?.sessionId, 's2')
})

test('a lock younger than 10 s is respected although its node does not answer yet', async () => {
  writeFileSync(alice.lock, JSON.stringify(info({ startedAt: ago(5000) })))
  assert.equal((await readLock(alice.key, alice.env))?.sessionId, 's1')
  await assert.rejects(acquireLock(alice.key, info({ sessionId: 's2' }), alice.env), AlreadyRunningError)
})

test('an old lock whose node answers is respected, unless another process is the one that answers', async () => {
  await answerAs(process.pid)
  writeFileSync(alice.lock, JSON.stringify(info({ startedAt: ago(MINUTE_MS) })))
  assert.equal((await readLock(alice.key, alice.env))?.sessionId, 's1')
  await assert.rejects(acquireLock(alice.key, info({ sessionId: 's2' }), alice.env), AlreadyRunningError)
  // Alive, but not the process behind the socket.
  writeFileSync(alice.lock, JSON.stringify(info({ pid: process.ppid, startedAt: ago(MINUTE_MS) })))
  assert.equal(await readLock(alice.key, alice.env), null)
})

for (const [name, onConnection] of /** @type {[string, (socket: import('node:net').Socket) => void][]} */ ([
  ['never answers', () => {}],
  ['hangs up', (socket) => socket.destroy()],
  ['sends nonsense', (socket) => socket.end('nonsense\n')],
])) {
  test(`an old lock whose socket accepts the connection is respected, although it ${name}`, async () => {
    mkdirSync(dirname(alice.socket), { mode: 0o700 })
    /** @type {Set<import('node:net').Socket>} */
    const sockets = new Set()
    const server = createServer((socket) => {
      sockets.add(socket.on('error', () => {}))
      onConnection(socket)
    })
    await new Promise((resolve) => server.listen(alice.socket, () => resolve(undefined)))
    sandbox.defer(async () => {
      server.close()
      for (const socket of sockets) socket.destroy()
    })
    writeFileSync(alice.lock, JSON.stringify(info({ startedAt: ago(MINUTE_MS) })))
    assert.equal((await readLock(alice.key, alice.env))?.sessionId, 's1')
    await assert.rejects(acquireLock(alice.key, info({ sessionId: 's2' }), alice.env), AlreadyRunningError)
  })
}

test('a young lock is stale when another process answers on its socket', async () => {
  await answerAs(process.pid)
  writeFileSync(alice.lock, JSON.stringify(info({ pid: process.ppid })))
  assert.equal(await readLock(alice.key, alice.env), null)
})

test('of several processes that find the same stale lock, one takes it', async () => {
  writeFileSync(alice.lock, JSON.stringify(info({ startedAt: ago(MINUTE_MS) })))
  const attempts = await Promise.allSettled(
    ['a', 'b', 'c'].map((sessionId) => acquireLock(alice.key, info({ sessionId }), alice.env)),
  )
  assert.deepEqual(attempts.map(({ status }) => status).sort(), ['fulfilled', 'rejected', 'rejected'])
})

for (const [name, content] of [
  ['empty', () => ''],
  ['not JSON', () => '{"pid":'],
  ['not an object', () => 'null'],
  ['a pid that names a process group', () => JSON.stringify(info({ pid: 0 }))],
  ['a negative pid', () => JSON.stringify(info({ pid: -1 }))],
  ['no valid start time', () => JSON.stringify(info({ startedAt: 'today' }))],
]) {
  test(`a lock with unreadable content is stale (${name})`, async () => {
    writeFileSync(alice.lock, /** @type {() => string} */ (content)())
    assert.equal(await readLock(alice.key, alice.env), null)
    const release = await acquireLock(alice.key, info(), alice.env)
    release()
    assert.equal(existsSync(alice.lock), false)
  })
}

test('release leaves a lock that names another pid', async () => {
  const release = await acquireLock(alice.key, info(), alice.env)
  writeFileSync(alice.lock, JSON.stringify(info({ pid: process.ppid, sessionId: 'other' })))
  release()
  assert.equal((await readLock(alice.key, alice.env))?.sessionId, 'other')
})

test('a guard left by a process that was killed does not block the lock', async () => {
  const guard = `${alice.lock}.guard`
  writeFileSync(guard, '')
  utimesSync(guard, new Date(), new Date(Date.now() - MINUTE_MS))
  await acquireLock(alice.key, info(), alice.env)
  assert.equal((await readLock(alice.key, alice.env))?.sessionId, 's1')
  assert.equal(existsSync(guard), false)
})

test('release reads the lock and removes it under the guard that a takeover needs', async (t) => {
  const release = await acquireLock(alice.key, info(), alice.env)
  const guard = `${alice.lock}.guard`
  /** @type {[string, boolean][]} */
  const steps = []
  t.after(syncBuiltinESMExports)
  for (const name of /** @type {const} */ (['readFileSync', 'rmSync'])) {
    const original = /** @type {(...args: any[]) => any} */ (fs[name])
    t.mock.method(fs, name, (/** @type {any[]} */ ...args) => {
      if (args[0] === alice.lock) steps.push([name, existsSync(guard)])
      return original(...args)
    })
  }
  syncBuiltinESMExports()
  release()
  assert.deepEqual(steps, [
    ['readFileSync', true],
    ['rmSync', true],
  ])
  assert.equal(existsSync(alice.lock), false)
  assert.equal(existsSync(guard), false)
})

test('a lock taken over while release waits for the guard is left alone', async () => {
  const release = await acquireLock(alice.key, info(), alice.env)
  const guard = `${alice.lock}.guard`
  // Another process in the middle of a takeover: it holds the guard, writes its lock and lets go.
  const script = `
    const fs = require('node:fs')
    const [lock, content] = process.argv.slice(1)
    fs.writeFileSync(lock + '.guard', '')
    console.log('ready')
    setTimeout(() => {
      fs.writeFileSync(lock, content)
      fs.rmSync(lock + '.guard')
    }, 200)
  `
  const content = JSON.stringify(info({ pid: process.ppid, sessionId: 'newcomer' }))
  const child = spawn(process.execPath, ['-e', script, alice.lock, content], { stdio: ['ignore', 'pipe', 'inherit'] })
  const exited = closing(child)
  await firstOutput(child)
  release()
  assert.equal(existsSync(guard), false)
  assert.equal(fs.readFileSync(alice.lock, 'utf8'), content)
  await exited()
})

test('release does nothing when the state directory is gone', async () => {
  const release = await acquireLock(alice.key, info(), alice.env)
  rmSync(dirname(alice.lock), { recursive: true })
  release()
  assert.equal(existsSync(dirname(alice.lock)), false)
})
