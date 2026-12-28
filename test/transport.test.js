import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Members } from '../plugin/src/members.js'
import { PeerMesh } from '../plugin/src/mesh.js'
import { createTransport as createHyperswarmTransport } from '../plugin/src/transport/hyperswarm.js'
import { loadTransport } from '../plugin/src/transport/index.js'
import { publicKeyFromSeed } from '../plugin/src/transport/keys.js'
import { createMemoryHub } from '../plugin/src/transport/memory.js'
import { fakeTimers, SYNC_LIMIT } from './support/node.js'

/** @typedef {import('../plugin/src/transport/index.js').Conn} Conn */
/** @typedef {import('../plugin/src/transport/index.js').Transport} Transport */
/** @typedef {import('../plugin/src/transport/index.js').TransportModule} TransportModule */

const PLUGIN = fileURLToPath(new URL('../plugin/', import.meta.url))

/** @param {Transport} transport */
function collect(transport) {
  /** @type {Conn[]} */
  const conns = []
  transport.on('connection', (conn) => conns.push(conn))
  return conns
}

/**
 * @param {Conn} conn
 * @returns {Promise<string>}
 */
function read(conn) {
  return new Promise((resolve) => conn.on('data', (chunk) => resolve(String(chunk))))
}

/** @param {Conn} conn */
const closed = (conn) => new Promise((resolve) => conn.on('close', () => resolve(undefined)))

/**
 * Two started transports on one topic and the first connection on each end.
 * @param {TransportModule} module
 */
async function pair({ createTransport }) {
  const topic = randomBytes(32)
  const ta = createTransport({ seed: randomBytes(32), topic })
  const tb = createTransport({ seed: randomBytes(32), topic })
  const gotA = new Promise((resolve) => ta.on('connection', resolve))
  const gotB = new Promise((resolve) => tb.on('connection', resolve))
  await Promise.all([ta.start(), tb.start()])
  const connA = /** @type {Conn} */ (await gotA)
  const connB = /** @type {Conn} */ (await gotB)
  return { ta, tb, connA, connB }
}

/** @param {TransportModule} module */
async function assertExchange(module) {
  const { ta, tb, connA, connB } = await pair(module)
  try {
    assert.deepEqual(connA.remotePublicKey, tb.publicKey)
    assert.deepEqual(connB.remotePublicKey, ta.publicKey)
    assert.deepEqual(connA.handshakeHash, connB.handshakeHash)
    const atB = read(connB)
    connA.write('x')
    assert.equal(await atB, 'x')
    const atA = read(connA)
    connB.write('y')
    assert.equal(await atA, 'y')
  } finally {
    await Promise.all([ta.destroy(), tb.destroy()])
  }
}

test('two transports on one topic connect and exchange data both ways', async () => {
  await assertExchange(createMemoryHub())
})

test('the default memory hub is shared by the whole process', async () => {
  await assertExchange(await loadTransport('memory'))
})

test('data written before the remote listens is delivered later, not lost', async () => {
  const { connA, connB, ta, tb } = await pair(createMemoryHub())
  connA.write('one')
  connA.write('two')
  await sleep(20)
  let received = ''
  connB.on('data', (chunk) => {
    received += String(chunk)
  })
  assert.equal(received, '')
  await sleep(20)
  assert.equal(received, 'onetwo')
  await Promise.all([ta.destroy(), tb.destroy()])
})

test('write never delivers synchronously', async () => {
  const { connA, connB, ta, tb } = await pair(createMemoryHub())
  let received = ''
  connB.on('data', (chunk) => {
    received += String(chunk)
  })
  await sleep(10)
  connA.write('x')
  assert.equal(received, '')
  await Promise.all([ta.destroy(), tb.destroy()])
})

test('publicKey is deterministic from the seed', () => {
  const hub = createMemoryHub()
  const seed = randomBytes(32)
  const topic = randomBytes(32)
  const first = hub.createTransport({ seed, topic })
  assert.deepEqual(first.publicKey, hub.createTransport({ seed, topic }).publicKey)
  assert.deepEqual(first.publicKey, hub.publicKeyFromSeed(seed))
  assert.equal(first.publicKey.length, 32)
})

test('publicKeyFromSeed matches the key Hyperswarm derives from the same seed', async () => {
  const DHT = createRequire(join(PLUGIN, 'package.json'))('hyperdht')
  const hyperswarm = await loadTransport('hyperswarm')
  for (let i = 0; i < 20; i++) {
    const seed = randomBytes(32)
    assert.deepEqual(hyperswarm.publicKeyFromSeed(seed), Buffer.from(DHT.keyPair(seed).publicKey))
  }
  const seed = randomBytes(32)
  const transport = hyperswarm.createTransport({ seed, topic: randomBytes(32) })
  assert.deepEqual(transport.publicKey, Buffer.from(DHT.keyPair(seed).publicKey))
  await transport.destroy()
  await transport.destroy()
})

test('publicKeyFromSeed rejects a seed that is not 32 bytes', () => {
  assert.throws(() => publicKeyFromSeed(Buffer.alloc(31)), TypeError)
})

test('different topics never connect', async () => {
  const hub = createMemoryHub()
  const ta = hub.createTransport({ seed: randomBytes(32), topic: randomBytes(32) })
  const tb = hub.createTransport({ seed: randomBytes(32), topic: randomBytes(32) })
  const seen = [collect(ta), collect(tb)]
  await Promise.all([ta.start(), tb.start()])
  await sleep(50)
  assert.deepEqual(seen, [[], []])
  await Promise.all([ta.destroy(), tb.destroy()])
})

test('destroy closes connections and is idempotent', async () => {
  const { ta, tb, connA, connB } = await pair(createMemoryHub())
  const both = Promise.all([closed(connA), closed(connB)])
  const atB = read(connB)
  connA.write('last words')
  await ta.destroy()
  await ta.destroy()
  await both
  assert.equal(await atB, 'last words')
  connA.write('ignored')
  connB.write('ignored')
  connB.end()
  await tb.destroy()
})

test('a duplicateConnections hub opens two connections per pair, in the same order on both ends', async () => {
  const hub = createMemoryHub({ duplicateConnections: true })
  const topic = randomBytes(32)
  const ta = hub.createTransport({ seed: randomBytes(32), topic })
  const tb = hub.createTransport({ seed: randomBytes(32), topic })
  const a = collect(ta)
  const b = collect(tb)
  await Promise.all([ta.start(), tb.start()])
  await sleep(10)
  assert.equal(a.length, 2)
  assert.equal(b.length, 2)
  assert.deepEqual(a[0].handshakeHash, b[0].handshakeHash)
  assert.deepEqual(a[1].handshakeHash, b[1].handshakeHash)
  assert.notDeepEqual(a[0].handshakeHash, a[1].handshakeHash)
  await Promise.all([ta.destroy(), tb.destroy()])
})

/**
 * A stand-in for Hyperswarm: no network, and the test decides when connections come and go.
 * @param {import('node:test').TestContext} t
 * @param {{ refreshMs?: number, cooperative?: boolean, destroySwarm?: (options?: { force?: boolean }) => Promise<void> }} [options]
 *   `cooperative: false` gives sockets whose `end` never leads to `close`
 */
async function faked(t, { refreshMs, cooperative = true, destroySwarm = async () => {} } = {}) {
  const timers = fakeTimers(t)
  /** @type {unknown[]} */
  const refreshes = []
  const swarm = Object.assign(new EventEmitter(), {
    join: () => ({
      refresh: async (/** @type {unknown} */ flags) => {
        refreshes.push(flags)
        throw new Error('refresh failed')
      },
    }),
    flush: async () => {},
    destroy: destroySwarm,
  })
  const connect = () => {
    const socket = Object.assign(new EventEmitter(), {
      remotePublicKey: randomBytes(32),
      handshakeHash: randomBytes(64),
      destroyed: false,
      written: /** @type {string[]} */ ([]),
      write: (/** @type {string} */ data) => socket.written.push(data),
      end: () => {
        if (cooperative) socket.destroy()
      },
      resume: () => {},
      destroy: () => {
        if (socket.destroyed) return
        socket.destroyed = true
        socket.emit('close')
      },
    })
    swarm.emit('connection', socket)
    return socket
  }
  const transport = createHyperswarmTransport({
    seed: randomBytes(32),
    topic: randomBytes(32),
    createSwarm: () => swarm,
    refreshMs,
  })
  const conns = collect(transport)
  return { transport, conns, refreshes, connect, tick: timers.tick }
}

test('the hyperswarm adapter repeats discovery while alone, and survives a failed refresh', async (t) => {
  const { transport, refreshes, tick } = await faked(t)
  tick(60_000)
  assert.equal(refreshes.length, 0, 'nothing before start')
  await transport.start()
  tick(14_999)
  assert.equal(refreshes.length, 0)
  tick(1)
  assert.deepEqual(refreshes, [{ client: true, server: true }])
  tick(15_000)
  assert.equal(refreshes.length, 2)
  await transport.destroy()
  tick(60_000)
  assert.equal(refreshes.length, 2)
})

test('the hyperswarm adapter stops repeating discovery while a connection is open', async (t) => {
  const { transport, refreshes, connect, tick } = await faked(t, { refreshMs: 10 })
  await transport.start()
  const first = connect()
  const second = connect()
  tick(100)
  assert.equal(refreshes.length, 0)
  first.destroy()
  tick(100)
  assert.equal(refreshes.length, 0, 'one connection is still open')
  second.destroy()
  tick(10)
  assert.equal(refreshes.length, 1)
  connect()
  tick(100)
  assert.equal(refreshes.length, 1)
  // Closing this last connection must not restart the timer.
  await transport.destroy()
  tick(100)
  assert.equal(refreshes.length, 1)
})

test('end cuts a connection the peer keeps open, and stops delivering its data at once', async (t) => {
  const { transport, conns, refreshes, connect, tick } = await faked(t, { refreshMs: 5000, cooperative: false })
  await transport.start()
  const socket = connect()
  const [conn] = conns
  /** @type {string[]} */
  const received = []
  let closes = 0
  conn.on('data', (chunk) => received.push(String(chunk)))
  conn.on('close', () => closes++)
  socket.emit('data', 'before')
  conn.end()
  socket.emit('data', 'after')
  assert.deepEqual(received, ['before'])
  tick(999)
  assert.equal(socket.destroyed, false)
  tick(1)
  assert.equal(socket.destroyed, true)
  assert.equal(closes, 1)
  tick(5000)
  assert.equal(refreshes.length, 1, 'alone again, so discovery resumes')
  await transport.destroy()
})

test('a socket error does not crash, and closes its connection', async (t) => {
  const { transport, conns, connect } = await faked(t)
  await transport.start()
  const socket = connect()
  let closes = 0
  conns[0].on('close', () => closes++)
  socket.emit('error', new Error('connection reset'))
  assert.equal(closes, 1)
  await transport.destroy()
})

test('destroy resolves even when the swarm rejects, and forces it closed', async (t) => {
  /** @type {unknown[]} */
  const calls = []
  const { transport } = await faked(t, {
    destroySwarm: async (options) => {
      calls.push(options)
      throw new Error('Node was destroyed')
    },
  })
  await transport.start()
  await transport.destroy()
  assert.deepEqual(calls, [undefined, { force: true }])
})

test('write after close does nothing', async (t) => {
  const { transport, conns, connect } = await faked(t)
  await transport.start()
  const ended = connect()
  conns[0].end()
  conns[0].write('late')
  const lost = connect()
  lost.destroy()
  conns[1].write('late')
  assert.deepEqual([ended.written, lost.written], [[], []])
  await transport.destroy()
})

test('a memory connection delivers nothing to the side that called end', async () => {
  const { connA, connB, ta, tb } = await pair(createMemoryHub())
  /** @type {string[]} */
  const received = []
  connA.on('data', (chunk) => received.push(String(chunk)))
  connB.write('in flight')
  connA.end()
  connB.write('later')
  await sleep(20)
  assert.deepEqual(received, [])
  await Promise.all([ta.destroy(), tb.destroy()])
})

test('without installed dependencies, help works and the hyperswarm transport says how to fix it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'harness-collab-'))
  try {
    cpSync(PLUGIN, dir, { recursive: true, filter: (source) => !source.endsWith('node_modules') })
    const copy = await import(pathToFileURL(join(dir, 'src/transport/index.js')).href)
    await assert.rejects(copy.loadTransport('hyperswarm'), {
      name: 'DepsMissingError',
      message: 'Runtime dependencies are missing. Run: harness-collab setup',
    })
    const bin = join(dir, 'bin/harness-collab')
    assert.equal(spawnSync(process.execPath, [bin, '--help'], SYNC_LIMIT).status, 0)
    const probe = spawnSync(process.execPath, [bin, 'probe'], { encoding: 'utf8', ...SYNC_LIMIT })
    assert.equal(probe.status, 1)
    assert.equal(probe.stderr, 'Runtime dependencies are missing. Run: harness-collab setup\n')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a network library that is there but fails to load is reported with its reason, not as missing', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'harness-collab-'))
  try {
    cpSync(PLUGIN, dir, { recursive: true, filter: (source) => !source.endsWith('node_modules') })
    const library = join(dir, 'node_modules', 'hyperswarm')
    mkdirSync(library, { recursive: true })
    writeFileSync(join(library, 'package.json'), '{"name":"hyperswarm","main":"index.js"}')
    const run = (/** @type {string} */ code) => {
      writeFileSync(join(library, 'index.js'), code)
      const { status, stderr } = spawnSync(process.execPath, [join(dir, 'bin/harness-collab'), 'probe'], {
        encoding: 'utf8',
        ...SYNC_LIMIT,
      })
      return { status, stderr }
    }
    const failed = 'harness-collab: the network library failed to load'
    assert.deepEqual(
      run("throw Object.assign(new Error('Cannot find addon\\nCandidates:'), { code: 'ADDON_NOT_FOUND' })"),
      {
        status: 1,
        stderr: `${failed} (ADDON_NOT_FOUND): Cannot find addon\n`,
      },
    )
    assert.deepEqual(run("throw new TypeError('x'.repeat(5000))"), {
      status: 1,
      stderr: `${failed} (TypeError): ${'x'.repeat(200)}\n`,
    })
    assert.equal(run('throw null').stderr, `${failed} (unknown): no message\n`)
    // Installed in part, which setup does repair.
    const missing = { status: 1, stderr: 'Runtime dependencies are missing. Run: harness-collab setup\n' }
    assert.deepEqual(run("require('no-such-package')"), missing)
    rmSync(join(library, 'index.js'))
    const { status, stderr } = spawnSync(process.execPath, [join(dir, 'bin/harness-collab'), 'probe'], {
      encoding: 'utf8',
      ...SYNC_LIMIT,
    })
    assert.deepEqual({ status, stderr }, missing)
    // A missing file of the plugin itself is something that setup does not repair.
    writeFileSync(join(library, 'index.js'), '')
    rmSync(join(dir, 'src/transport/keys.js'))
    assert.match(
      spawnSync(process.execPath, [join(dir, 'bin/harness-collab'), 'probe'], { encoding: 'utf8', ...SYNC_LIMIT })
        .stderr,
      /failed to load \(ERR_MODULE_NOT_FOUND\)/,
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('hyperswarm adapter satisfies the same contract on the local machine', {
  skip: !process.env.HC_NETWORK_TESTS,
  timeout: 120_000,
}, async () => {
  const hyperswarm = await loadTransport('hyperswarm')
  const { ta, tb, connA, connB } = await pair(hyperswarm)
  try {
    assert.deepEqual(connA.remotePublicKey, tb.publicKey)
    assert.deepEqual(connB.remotePublicKey, ta.publicKey)
    assert.deepEqual(connA.handshakeHash, connB.handshakeHash)
    const atB = read(connB)
    connA.write('x')
    assert.equal(await atB, 'x')
    const atA = read(connA)
    connB.write('y')
    assert.equal(await atA, 'y')
    const bClosed = closed(connB)
    await ta.destroy()
    await bClosed
    connB.write('ignored')
  } finally {
    await Promise.all([ta.destroy(), tb.destroy()])
  }
})

test('after a dropped connection two nodes meet again, with one connection each and messages on the new one', {
  skip: !process.env.HC_NETWORK_TESTS,
  timeout: 180_000,
}, async (t) => {
  const { createTransport } = await loadTransport('hyperswarm')
  const topic = randomBytes(32)
  const authKey = randomBytes(32)
  const base = mkdtempSync(join(tmpdir(), 'harness-collab-'))
  const nodes = ['Alice', 'Bob'].map((name) => {
    const transport = createTransport({ seed: randomBytes(32), topic })
    /** Every connection there has been, and those that are open. @type {Conn[]} */
    const all = []
    /** @type {Set<Conn>} */
    const open = new Set()
    transport.on('connection', (conn) => {
      all.push(conn)
      open.add(conn)
      conn.on('close', () => open.delete(conn))
    })
    const mesh = new PeerMesh({ transport, authKey, ownerName: name, members: new Members(join(base, `${name}.json`)) })
    mesh.onAsk(async (_peer, question) => ({ body: `${name}:${question}` }))
    return { transport, mesh, all, open }
  })
  const [alice, bob] = nodes
  t.after(async () => {
    await Promise.all(nodes.map(({ mesh }) => mesh.stop()))
    rmSync(base, { recursive: true, force: true })
  })
  const met = async () => {
    while (nodes.some(({ mesh, open }) => mesh.peers().length !== 1 || open.size !== 1)) await sleep(50)
  }
  const exchange = async (/** @type {string} */ question) => {
    for (const [from, to] of [
      [alice, 'Bob'],
      [bob, 'Alice'],
    ]) {
      const { results } = await /** @type {typeof alice} */ (from).mesh.ask(question, { timeoutMs: 20_000 })
      assert.deepEqual(
        results.map((result) => [result.status, /** @type {any} */ (result).body]),
        [['answered', `${to}:${question}`]],
      )
    }
  }
  await Promise.all(nodes.map(({ mesh }) => mesh.start()))
  await met()
  await exchange('first')

  const dropped = nodes.map(({ open }) => [...open][0])
  const gone = Promise.all(dropped.map(closed))
  dropped[0].end()
  await gone
  await met()
  await exchange('second')
  // Long enough for a second connection of the same pair to show up, if there were to be one.
  await sleep(3000)
  await met()
  for (const [i, { open, all }] of nodes.entries()) {
    const [conn] = open
    assert.notEqual(conn, dropped[i])
    assert.deepEqual(conn.remotePublicKey, nodes[1 - i].transport.publicKey)
    t.diagnostic(`connections over time: ${all.length}`)
  }
  assert.deepEqual([...alice.open][0].handshakeHash, [...bob.open][0].handshakeHash)
  await exchange('third')
})
