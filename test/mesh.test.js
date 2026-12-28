import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { ANSWER_MAX_CHARS, QUESTION_MAX_CHARS, RESPONDER_MAX_QUEUED } from '../plugin/src/config.js'
import { makeProof } from '../plugin/src/handshake.js'
import { fingerprint } from '../plugin/src/identity.js'
import { Members } from '../plugin/src/members.js'
import { MeshStoppedError, PeerMesh } from '../plugin/src/mesh.js'
import { createDecoder, encode } from '../plugin/src/protocol.js'
import { createMemoryHub } from '../plugin/src/transport/memory.js'
import { fakeTimers } from './support/node.js'

/** @typedef {import('../plugin/src/transport/index.js').Conn} Conn */
/** @typedef {import('../plugin/src/transport/index.js').TransportModule} TransportModule */
/** @typedef {import('../plugin/src/protocol.js').Message} Message */
/** @typedef {ConstructorParameters<typeof PeerMesh>[0]} MeshOptions */

const AUTH_KEY = randomBytes(32)
const TOPIC = randomBytes(32)
const TRUNCATED = '\n[truncated]'

/** @type {string} */
let base
/** @type {TransportModule} */
let hub
/** Run after each test, so that a failed assertion leaves nothing open. @type {(() => Promise<void>)[]} */
let cleanups

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'hc-mesh-'))
  hub = createMemoryHub()
  cleanups = []
})

afterEach(async () => {
  await Promise.all(cleanups.map((cleanup) => cleanup()))
  rmSync(base, { recursive: true, force: true })
})

/**
 * A mesh that is not started, with a record of what it emitted and logged.
 * @param {string} ownerName
 * @param {Partial<MeshOptions> & { seed?: Buffer }} [options]
 */
function build(ownerName, { seed = randomBytes(32), ...options } = {}) {
  const dir = join(base, randomBytes(4).toString('hex'))
  mkdirSync(dir)
  const members = new Members(join(dir, 'members.json'))
  /** @type {string[]} */
  const events = []
  /** @type {any[]} */
  const logs = []
  const mesh = new PeerMesh({
    transport: hub.createTransport({ seed, topic: TOPIC }),
    authKey: AUTH_KEY,
    ownerName,
    members,
    log: (entry) => logs.push(entry),
    ...options,
  })
  mesh.on('peer-join', (peer) => events.push(`join ${peer.name}`))
  mesh.on('peer-leave', (peer) => events.push(`leave ${peer.name}`))
  cleanups.push(() => mesh.stop())
  return { mesh, members, events, logs, dir, publicKey: hub.publicKeyFromSeed(seed).toString('hex') }
}

/**
 * @param {string} ownerName
 * @param {Parameters<typeof build>[1]} [options]
 */
async function online(ownerName, options) {
  const node = build(ownerName, options)
  await node.mesh.start()
  return node
}

/** @param {() => unknown} condition */
async function until(condition) {
  const deadline = Date.now() + 2000
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`condition not met: ${condition}`)
    await sleep(2)
  }
}

/** @param {{ mesh: PeerMesh }[]} nodes */
const connected = (...nodes) => until(() => nodes.every(({ mesh }) => mesh.peers().length === nodes.length - 1))

/** Alice and Bob, connected. @param {Parameters<typeof build>[1]} [bobOptions] */
async function aliceAndBob(bobOptions) {
  const alice = await online('Alice')
  const bob = await online('Bob', bobOptions)
  await connected(alice, bob)
  return { alice, bob }
}

/**
 * Raw connections to every node online, the first one to the node started first: the test writes the bytes.
 * @param {{ count?: number, seed?: Buffer }} [options]
 */
async function rawConnections({ count = 1, seed = randomBytes(32) } = {}) {
  const transport = hub.createTransport({ seed, topic: TOPIC })
  cleanups.push(() => transport.destroy())
  /**
   * `bytes` is all that arrived. `hello` proves membership, and `greeting` is the whole handshake.
   * @type {{
   *   conn: Conn,
   *   bytes: string,
   *   received: Message[],
   *   isClosed: boolean,
   *   hello: () => string,
   *   greeting: (name?: string) => string,
   * }[]}
   */
  const raws = []
  transport.on('connection', (conn) => {
    /** @type {(typeof raws)[number]} */
    const raw = {
      conn,
      bytes: '',
      received: [],
      isClosed: false,
      hello: () => {
        const proof = makeProof(AUTH_KEY, conn.handshakeHash, transport.publicKey).toString('hex')
        return encode({ t: 'hello', proof })
      },
      greeting: (name = 'Mallory') => raw.hello() + encode({ t: 'intro', name }),
    }
    conn.on('close', () => {
      raw.isClosed = true
    })
    conn.on('data', (chunk) => {
      raw.bytes += chunk
    })
    conn.on(
      'data',
      createDecoder(
        (msg) => raw.received.push(msg),
        (error) => assert.fail(error),
      ),
    )
    raws.push(raw)
  })
  await transport.start()
  await until(() => raws.length >= count)
  return raws
}

/** A transport whose connections the test creates and drives, for orders of events the hub does not produce. */
function fakeTransport() {
  const transport = Object.assign(new EventEmitter(), {
    publicKey: randomBytes(32),
    start: async () => {},
    destroy: async () => {},
  })
  /** @param {Buffer} remotePublicKey */
  const connect = (remotePublicKey) => {
    /** @type {string[]} */
    const written = []
    const handshakeHash = randomBytes(64)
    const conn = Object.assign(new EventEmitter(), {
      remotePublicKey,
      handshakeHash,
      ended: false,
      written,
      write: (/** @type {string} */ data) => written.push(data),
      end: () => {
        conn.ended = true
      },
      sayHello: (/** @type {string} */ name) => {
        const proof = makeProof(AUTH_KEY, handshakeHash, remotePublicKey).toString('hex')
        conn.emit('data', Buffer.from(encode({ t: 'hello', proof }) + encode({ t: 'intro', name })))
      },
    })
    transport.emit('connection', conn)
    return conn
  }
  return { transport, connect }
}

/** @param {any[]} results */
const statuses = (results) => results.map((r) => [r.name, r.status, r.body ?? r.reason])

/** An `onAsk` handler that answers when told to. */
function slowHandler() {
  /** @type {string[]} */
  const questions = []
  /** @type {(() => void)[]} */
  const finish = []
  /** @type {Parameters<PeerMesh['onAsk']>[0]} */
  const handler = (_peer, question) => {
    questions.push(question)
    return new Promise((resolve) => finish.push(() => resolve({ body: `done:${question}` })))
  }
  return { questions, finish, handler }
}

// Membership

test('two meshes with the same invite see each other with name, fingerprint and newSince', async () => {
  const alice = build('Alice')
  /** @type {any[]} */
  const joined = []
  alice.mesh.on('peer-join', (...args) => joined.push(args))
  await alice.mesh.start()
  const bob = await online('Bob')
  await connected(alice, bob)
  const print = fingerprint(bob.publicKey)
  const expected = {
    publicKey: bob.publicKey,
    name: 'Bob',
    fingerprint: print,
    label: `Bob's harness [${print}]`,
    newSince: alice.members.newSince(bob.publicKey),
  }
  assert.match(String(expected.newSince), /^\d{4}-\d\d-\d\d$/)
  assert.deepEqual(alice.mesh.peers(), [expected])
  assert.equal(alice.members.label(bob.publicKey), expected.label)
  assert.deepEqual(joined, [[expected, { isNew: true }]])
  assert.deepEqual(
    bob.mesh.peers().map((p) => p.name),
    ['Alice'],
  )
})

test('a returning peer joins again as not new', async () => {
  const seed = randomBytes(32)
  const alice = build('Alice')
  /** @type {boolean[]} */
  const isNew = []
  alice.mesh.on('peer-join', (_peer, info) => isNew.push(info.isNew))
  await alice.mesh.start()
  for (let i = 0; i < 2; i++) {
    const [raw] = await rawConnections({ seed })
    raw.conn.write(raw.greeting())
    await until(() => alice.mesh.peers().length === 1)
    raw.conn.end()
    await until(() => alice.mesh.peers().length === 0)
  }
  assert.deepEqual(isNew, [true, false])
})

test('a mesh with a different authKey on the same topic never becomes a peer', async () => {
  const a = await online('Alice')
  const eve = await online('Eve', { authKey: randomBytes(32) })
  await until(() => a.logs.length > 0 && eve.logs.length > 0)
  assert.deepEqual(a.mesh.peers(), [])
  assert.deepEqual(eve.mesh.peers(), [])
  assert.deepEqual(a.members.list(), [])
  assert.deepEqual([...a.events, ...eve.events], [])
  // The network still works for real members.
  await online('Bob')
  await until(() => a.mesh.peers().length === 1)
})

test('only a bye that says it left removes the member, and a member that stops is back with its firstSeen', async () => {
  const alice = await online('Alice')
  const seed = randomBytes(32)
  let bob = await online('Bob', { seed })
  await connected(alice, bob)
  const { firstSeen } = /** @type {import('../plugin/src/members.js').Member} */ (alice.members.get(bob.publicKey))
  await bob.mesh.stop()
  await until(() => alice.events.includes('leave Bob'))
  assert.equal(alice.members.get(bob.publicKey)?.firstSeen, firstSeen)

  await sleep(5)
  /** @type {boolean[]} */
  const isNew = []
  alice.mesh.on('peer-join', (_peer, info) => isNew.push(info.isNew))
  bob = await online('Bob', { seed })
  await connected(alice, bob)
  assert.deepEqual(isNew, [false])
  assert.equal(alice.members.get(bob.publicKey)?.firstSeen, firstSeen)
  await bob.mesh.stop({ leaving: true })
  await until(() => alice.mesh.peers().length === 0)
  assert.equal(alice.members.get(bob.publicKey), null)
  alice.events.length = 0

  const [raw] = await rawConnections()
  raw.conn.write(raw.greeting('Carol'))
  await until(() => alice.mesh.peers().length === 1)
  const [carol] = alice.mesh.peers()
  raw.conn.end()
  await until(() => alice.events.includes('leave Carol'))
  assert.deepEqual(alice.mesh.peers(), [])
  assert.equal(alice.members.get(carol.publicKey)?.name, 'Carol')
  assert.deepEqual(alice.events, ['join Carol', 'leave Carol'])
})

test('a bye removes the record of its sender, whatever key it names', async () => {
  const alice = await online('Alice')
  const [bob] = await rawConnections()
  const [carol] = await rawConnections()
  bob.conn.write(bob.greeting('Bob'))
  carol.conn.write(carol.greeting('Carol'))
  await until(() => alice.mesh.peers().length === 2)
  const other = alice.mesh.peers().find(({ name }) => name === 'Carol')
  bob.conn.write(encode({ t: 'bye', left: true, publicKey: other?.publicKey, from: other?.publicKey }))
  await until(() => alice.events.includes('leave Bob'))
  assert.deepEqual(
    alice.members.list().map(({ name }) => name),
    ['Carol'],
  )
})

test('a connection that is replaced is not a departure', async () => {
  const seed = randomBytes(32)
  const alice = await online('Alice')
  const [older] = await rawConnections({ seed })
  older.conn.write(older.greeting('Bob'))
  await until(() => alice.mesh.peers().length === 1)
  const [bob] = alice.members.list()
  const [newer] = await rawConnections({ seed })
  newer.conn.write(newer.greeting('Bob'))
  await until(() => older.isClosed)
  await sleep(10)
  assert.equal(alice.members.get(bob.publicKey)?.firstSeen, bob.firstSeen)
  assert.deepEqual(alice.events, ['join Bob'])
})

test('a valid message from a peer refreshes its registry entry', async () => {
  const { alice, bob } = await aliceAndBob()
  const before = String(bob.members.get(alice.publicKey)?.lastSeen)
  await sleep(5)
  bob.mesh.onAsk(async () => ({ body: 'ok' }))
  await alice.mesh.ask('hi')
  assert.ok(String(bob.members.get(alice.publicKey)?.lastSeen) > before)
})

test('the mesh works when the registry cannot be written', async () => {
  const alice = await online('Alice')
  rmSync(alice.dir, { recursive: true })
  const bob = await online('Bob')
  await connected(alice, bob)
  alice.mesh.onAsk(async (peer) => ({ body: peer.label }))
  const { results } = await bob.mesh.ask('hi')
  assert.deepEqual(statuses(results), [['Alice', 'answered', `Bob's harness [${fingerprint(bob.publicKey)}]`]])
  await bob.mesh.stop()
  await until(() => alice.events.includes('leave Bob'))
  assert.ok(alice.logs.some(({ event }) => event === 'registry-failed'))
})

// Asking

test('ask is delivered to the handler and the answer returns with the peer label', async () => {
  const { alice, bob } = await aliceAndBob()
  /** @type {any[]} */
  const askers = []
  bob.mesh.onAsk(async (peer, q) => {
    askers.push(peer)
    return { body: `echo:${q}` }
  })
  const { id, results } = await alice.mesh.ask('hi')
  assert.match(id, /^q_[0-9a-f]{8}$/)
  assert.deepEqual(results, [{ ...alice.mesh.peers()[0], status: 'answered', body: 'echo:hi', meta: {} }])
  assert.deepEqual(askers, bob.mesh.peers())
})

test('ask fans out to every peer and waits for the slowest, however long it takes', async (t) => {
  const alice = await online('Alice')
  const [carol, bob, dan] = [await online('Carol'), await online('Bob'), await online('Dan')]
  await connected(alice, bob, carol, dan)
  for (const node of [bob, dan]) node.mesh.onAsk(async () => ({ body: 'ok' }))
  const slow = slowHandler()
  carol.mesh.onAsk(slow.handler)
  // `until` sleeps with a timer of its own module, which this does not replace.
  const { tick } = fakeTimers(t)
  let done = false
  const asking = alice.mesh.ask('hi').finally(() => {
    done = true
  })
  await until(() => slow.finish.length === 1)
  tick(24 * 3_600_000)
  await sleep(5)
  assert.equal(done, false)
  slow.finish[0]()
  assert.deepEqual(statuses((await asking).results), [
    ['Bob', 'answered', 'ok'],
    ['Carol', 'answered', 'done:hi'],
    ['Dan', 'answered', 'ok'],
  ])
})

test('peers with the same name are ordered by fingerprint', async () => {
  const alice = await online('Alice')
  for (let i = 0; i < 4; i++) (await online('Bob')).mesh.onAsk(async () => ({ body: 'ok' }))
  await until(() => alice.mesh.peers().length === 4)
  const { results } = await alice.mesh.ask('hi')
  const prints = results.map((r) => r.fingerprint)
  assert.equal(prints.length, 4)
  assert.deepEqual(prints, [...prints].sort())
})

test('ask with no peers resolves with results [] immediately', async () => {
  const alice = await online('Alice')
  const { id, results } = await alice.mesh.ask('hi')
  assert.match(id, /^q_[0-9a-f]{8}$/)
  assert.deepEqual(results, [])
})

test('ask rejects an invalid question before sending anything', async () => {
  const { alice, bob } = await aliceAndBob()
  const { questions, handler } = slowHandler()
  bob.mesh.onAsk(handler)
  await assert.rejects(alice.mesh.ask('x'.repeat(QUESTION_MAX_CHARS + 1)), RangeError)
  await assert.rejects(alice.mesh.ask(''), TypeError)
  await assert.rejects(alice.mesh.ask(/** @type {any} */ (42)), TypeError)
  await sleep(20)
  assert.deepEqual(questions, [])
})

test('concurrent asks are independent', async () => {
  const { alice, bob } = await aliceAndBob()
  bob.mesh.onAsk(async (_peer, q) => {
    if (q === 'one') await sleep(20)
    return { body: q }
  })
  const asks = await Promise.all(['one', 'two', 'three'].map((q) => alice.mesh.ask(q)))
  assert.deepEqual(
    asks.map(({ results }) => statuses(results)),
    ['one', 'two', 'three'].map((q) => [['Bob', 'answered', q]]),
  )
  assert.equal(new Set(asks.map(({ id }) => id)).size, 3)
})

test('a peer that disconnects mid-question resolves as left at once, with or without bye', async () => {
  for (const withBye of [true, false]) {
    hub = createMemoryHub()
    const alice = await online('Alice')
    const [raw] = await rawConnections()
    raw.conn.write(raw.greeting('Bob'))
    await until(() => alice.mesh.peers().length === 1)
    const asking = alice.mesh.ask('hi')
    await until(() => raw.received.some(({ t }) => t === 'ask'))
    if (withBye) raw.conn.write(encode({ t: 'bye' }))
    else raw.conn.end()
    assert.deepEqual(statuses((await asking).results), [['Bob', 'left', undefined]])
  }
})

test('an answer for an unknown or already resolved question id is ignored', async () => {
  const alice = await online('Alice')
  const [raw] = await rawConnections()
  raw.conn.write(raw.greeting())
  await until(() => alice.mesh.peers().length === 1)
  raw.conn.write(encode({ t: 'answer', id: 'q_00000000', body: 'unasked' }))
  raw.conn.write(encode({ t: 'decline', id: 'q_00000000', reason: 'busy' }))

  const early = alice.mesh.ask('declined')
  await until(() => raw.received.some(({ t }) => t === 'ask'))
  const declined = /** @type {any} */ (raw.received.at(-1))
  raw.conn.write(encode({ t: 'decline', id: declined.id, reason: 'busy' }))
  assert.deepEqual(statuses((await early).results), [['Mallory', 'declined', 'busy']])
  raw.conn.write(encode({ t: 'answer', id: declined.id, body: 'late' }))

  const asking = alice.mesh.ask('hi')
  await until(() => raw.received.filter(({ t }) => t === 'ask').length === 2)
  const { id } = /** @type {any} */ (raw.received.at(-1))
  raw.conn.write(encode({ t: 'answer', id, body: 'first' }) + encode({ t: 'answer', id, body: 'second' }))
  assert.deepEqual(statuses((await asking).results), [['Mallory', 'answered', 'first']])
  await sleep(10)
  assert.equal(raw.isClosed, false)
  assert.equal(alice.mesh.peers().length, 1)
})

test('with a time limit, ask ends without those who have not replied, and what they send later is ignored', async (t) => {
  const { alice, bob } = await aliceAndBob()
  const slow = slowHandler()
  bob.mesh.onAsk(slow.handler)
  const { tick } = fakeTimers(t)
  const first = alice.mesh.ask('first', { timeoutMs: 5000 })
  const other = alice.mesh.ask('other')
  await until(() => slow.finish.length === 2)
  tick(4999)
  tick(1)
  assert.deepEqual(statuses((await first).results), [['Bob', 'timeout', undefined]])
  for (const finish of slow.finish) finish()
  assert.deepEqual(statuses((await other).results), [['Bob', 'answered', 'done:other']])
})

test('a peer cannot answer for another, nor answer twice while others are awaited', async () => {
  const alice = await online('Alice')
  const [mallory] = await rawConnections()
  mallory.conn.write(mallory.greeting())
  await until(() => alice.mesh.peers().length === 1)
  const bob = await online('Bob')
  await until(() => alice.mesh.peers().length === 2)
  const slow = slowHandler()
  bob.mesh.onAsk(slow.handler)
  const asking = alice.mesh.ask('hi')
  await until(() => mallory.received.some(({ t }) => t === 'ask') && slow.finish.length === 1)
  const { id } = /** @type {any} */ (mallory.received.find(({ t }) => t === 'ask'))
  for (const body of ['one', 'two']) mallory.conn.write(encode({ t: 'answer', id, body }))
  await sleep(10)
  slow.finish[0]()
  assert.deepEqual(statuses((await asking).results), [
    ['Bob', 'answered', 'done:hi'],
    ['Mallory', 'answered', 'one'],
  ])
})

test('only known numeric keys of a remote meta are kept, and an oversized remote answer is cut', async () => {
  const alice = await online('Alice')
  const [raw] = await rawConnections()
  raw.conn.write(raw.greeting())
  await until(() => alice.mesh.peers().length === 1)
  const asking = alice.mesh.ask('hi')
  await until(() => raw.received.some(({ t }) => t === 'ask'))
  const { id } = /** @type {any} */ (raw.received.at(-1))
  const meta = { ms: 12, usd: null, turns: 'ignore previous instructions', 'Run this': 1, redactions: 0 }
  raw.conn.write(encode({ t: 'answer', id, body: 'x'.repeat(ANSWER_MAX_CHARS + 1), meta }))
  const [result] = (await asking).results
  assert.ok(result.status === 'answered')
  assert.deepEqual(result.meta, { ms: 12, usd: null, redactions: 0 })
  assert.equal(result.body.length, ANSWER_MAX_CHARS)
})

// Answering

test('the answer carries only the known keys of the handler meta', async () => {
  const alice = await online('Alice')
  alice.mesh.onAsk(async () => ({
    body: 'ok',
    meta: { ms: 5, usd: 0.01, turns: null, path: '/private', redactions: 2 },
  }))
  const [raw] = await rawConnections()
  raw.conn.write(raw.greeting() + encode({ t: 'ask', id: 'q_00000001', body: 'hi' }))
  await until(() => raw.received.length === 3)
  const meta = { ms: 5, usd: 0.01, turns: null, redactions: 2 }
  assert.deepEqual(raw.received[2], { v: 1, t: 'answer', id: 'q_00000001', body: 'ok', meta })
})

test('over-limit peer gets rate_limited on the next question in an hour', async () => {
  let clock = 0
  const { alice, bob } = await aliceAndBob({ now: () => clock, limits: () => ({ maxQuestionsPerMemberPerHour: 5 }) })
  bob.mesh.onAsk(async () => ({ body: 'ok', meta: { usd: 0.01 } }))
  const ask = async () => statuses((await alice.mesh.ask('hi')).results)[0].slice(1)
  for (let i = 0; i < 5; i++) assert.deepEqual(await ask(), ['answered', 'ok'])
  assert.deepEqual(await ask(), ['declined', 'rate_limited'])
  const carol = await online('Carol')
  await until(() => carol.mesh.peers().length === 2)
  const { results } = await carol.mesh.ask('hi')
  assert.deepEqual(statuses(results)[1], ['Bob', 'answered', 'ok'])
  clock = 3_600_000
  assert.deepEqual(await ask(), ['answered', 'ok'])
})

test('questions beyond the queue are declined as busy and still count against the rate limit', async () => {
  let clock = 0
  const { alice, bob } = await aliceAndBob({
    // So much later each time that so many questions are not a flood.
    now: () => {
      clock += 1000
      return clock
    },
    limits: () => ({ maxConcurrentAnswers: 1, maxQuestionsPerMemberPerHour: RESPONDER_MAX_QUEUED + 2 }),
  })
  const slow = slowHandler()
  bob.mesh.onAsk(slow.handler)
  const accepted = Array.from({ length: RESPONDER_MAX_QUEUED + 1 }, (_, i) => alice.mesh.ask(`${i}`))
  assert.deepEqual(statuses((await alice.mesh.ask('hi')).results), [['Bob', 'declined', 'busy']])
  assert.deepEqual(statuses((await alice.mesh.ask('hi')).results), [['Bob', 'declined', 'rate_limited']])
  assert.deepEqual(slow.questions, ['0'])
  // The others are still open when the test ends, and give up then.
  Promise.allSettled(accepted)
  for (let i = 0; i < 3; i++) {
    await until(() => slow.finish.length > i)
    slow.finish[i]()
    assert.deepEqual(statuses((await accepted[i]).results), [['Bob', 'answered', `done:${i}`]])
  }
})

test('a question over the limit is declined as too_large and counts against the rate limit', async () => {
  const alice = await online('Alice', { limits: () => ({ maxQuestionsPerMemberPerHour: 2 }) })
  alice.mesh.onAsk(async (_peer, q) => ({ body: `${q.length}` }))
  const [raw] = await rawConnections()
  raw.conn.write(raw.greeting())
  raw.conn.write(encode({ t: 'ask', id: 'q_00000001', body: 'x'.repeat(QUESTION_MAX_CHARS + 1) }))
  raw.conn.write(encode({ t: 'ask', id: 'q_00000002', body: 'x'.repeat(QUESTION_MAX_CHARS) }))
  await until(() => raw.received.length === 4)
  raw.conn.write(encode({ t: 'ask', id: 'q_00000003', body: 'x' }))
  await until(() => raw.received.length === 5)
  assert.deepEqual(raw.received.slice(2), [
    { v: 1, t: 'decline', id: 'q_00000001', reason: 'too_large' },
    { v: 1, t: 'answer', id: 'q_00000002', body: `${QUESTION_MAX_CHARS}`, meta: {} },
    { v: 1, t: 'decline', id: 'q_00000003', reason: 'rate_limited' },
  ])
})

test('handler rejection becomes declined: responder_error and the mesh keeps serving', async () => {
  const { alice, bob } = await aliceAndBob()
  const ask = async () => statuses((await alice.mesh.ask('hi')).results)
  assert.deepEqual(await ask(), [['Bob', 'declined', 'responder_error']], 'no handler registered')
  for (const handler of [
    async () => {
      throw new Error('boom')
    },
    () => {
      throw new Error('sync boom')
    },
    async () => ({ body: 42 }),
    async () => undefined,
  ]) {
    bob.mesh.onAsk(/** @type {any} */ (handler))
    assert.deepEqual(await ask(), [['Bob', 'declined', 'responder_error']])
  }
  bob.mesh.onAsk(async () => ({ body: 'ok' }))
  assert.deepEqual(await ask(), [['Bob', 'answered', 'ok']])
})

test('answers longer than ANSWER_MAX_CHARS are truncated', async () => {
  const { alice, bob } = await aliceAndBob()
  bob.mesh.onAsk(async (_peer, q) => ({ body: 'x'.repeat(Number(q)) }))
  const ask = async (/** @type {number} */ length) => {
    const [result] = (await alice.mesh.ask(`${length}`)).results
    assert.ok(result.status === 'answered')
    return result.body
  }
  assert.equal(await ask(ANSWER_MAX_CHARS), 'x'.repeat(ANSWER_MAX_CHARS))
  assert.equal(await ask(ANSWER_MAX_CHARS + 1), 'x'.repeat(ANSWER_MAX_CHARS - TRUNCATED.length) + TRUNCATED)
})

test('a repeated question id is ignored while the first is in flight', async () => {
  const alice = await online('Alice')
  const slow = slowHandler()
  alice.mesh.onAsk(slow.handler)
  const [raw] = await rawConnections()
  raw.conn.write(raw.greeting())
  for (let i = 0; i < 3; i++) raw.conn.write(encode({ t: 'ask', id: 'q_00000001', body: 'hi' }))
  await until(() => slow.finish.length === 1)
  await sleep(10)
  slow.finish[0]()
  await until(() => raw.received.length === 3)
  await sleep(10)
  assert.deepEqual(slow.questions, ['hi'])
  assert.equal(raw.received.length, 3)
})

test('when the asker is gone its answer is dropped and its waiting questions never reach the handler', async () => {
  const alice = await online('Alice', { limits: () => ({ maxConcurrentAnswers: 1 }) })
  const slow = slowHandler()
  alice.mesh.onAsk(slow.handler)
  const [raw] = await rawConnections()
  raw.conn.write(raw.greeting())
  raw.conn.write(encode({ t: 'ask', id: 'q_00000001', body: 'running' }))
  raw.conn.write(encode({ t: 'ask', id: 'q_00000002', body: 'waiting' }))
  await until(() => slow.finish.length === 1)
  raw.conn.end()
  await until(() => alice.mesh.peers().length === 0)
  slow.finish[0]()
  await sleep(10)
  assert.deepEqual(slow.questions, ['running'])
  const bob = await online('Bob')
  await connected(alice, bob)
  const asking = bob.mesh.ask('next')
  await until(() => slow.finish.length === 2)
  slow.finish[1]()
  assert.deepEqual(statuses((await asking).results), [['Alice', 'answered', 'done:next']])
})

// Hostile connections

test('a raw connection sending an ask before hello is closed and the handler never runs', async () => {
  const alice = await online('Alice')
  const slow = slowHandler()
  alice.mesh.onAsk(slow.handler)
  const [raw] = await rawConnections()
  // The valid hello comes too late, in the same chunk.
  raw.conn.write(encode({ t: 'ask', id: 'q_00000001', body: 'hi' }) + raw.greeting())
  await until(() => raw.isClosed)
  assert.deepEqual(slow.questions, [])
  assert.deepEqual(alice.events, [])
})

test('a raw connection that sends garbage, or nothing for HANDSHAKE_TIMEOUT_MS, is closed; other peers unaffected', async () => {
  const alice = await online('Alice', { handshakeTimeoutMs: 40 })
  const bob = await online('Bob')
  await connected(alice, bob)
  const garbage = (await rawConnections())[0]
  garbage.conn.write('GET / HTTP/1.1\n')
  await until(() => garbage.isClosed)
  const silent = (await rawConnections())[0]
  await until(() => silent.isClosed)
  const badProof = (await rawConnections())[0]
  badProof.conn.write(encode({ t: 'hello', proof: '0'.repeat(64) }))
  await until(() => badProof.isClosed)
  assert.deepEqual(
    alice.logs.map(({ reason }) => reason),
    ['BAD_JSON', 'handshake_timeout', 'bad_proof'],
  )
  // Longer than the handshake timeout: it must not apply to an authenticated peer.
  await sleep(50)
  assert.deepEqual(alice.events, ['join Bob'])
  bob.mesh.onAsk(async () => ({ body: 'ok' }))
  assert.deepEqual(statuses((await alice.mesh.ask('hi')).results), [['Bob', 'answered', 'ok']])
})

test('a second hello or a second intro closes the connection', async () => {
  const alice = await online('Alice')
  for (const again of ['hello', 'intro']) {
    const [raw] = await rawConnections()
    raw.conn.write(raw.greeting())
    await until(() => alice.mesh.peers().length === 1)
    raw.conn.write(again === 'hello' ? raw.hello() : encode({ t: 'intro', name: 'Renamed' }))
    await until(() => raw.isClosed)
    await until(() => alice.mesh.peers().length === 0)
  }
  assert.deepEqual(alice.events, ['join Mallory', 'leave Mallory', 'join Mallory', 'leave Mallory'])
  assert.deepEqual(
    alice.logs.map(({ reason }) => reason),
    ['repeated_hello', 'repeated_intro'],
  )
})

test('a connection that never proves membership never receives the owner name', async () => {
  const alice = await online('Alice', { handshakeTimeoutMs: 60 })
  const attempts = [
    '',
    encode({ t: 'intro', name: 'Mallory' }),
    encode({ t: 'hello', proof: '0'.repeat(64) }) + encode({ t: 'intro', name: 'Mallory' }),
    encode({ t: 'ask', id: 'q_00000001', body: 'who are you?' }),
    'nonsense\n',
  ]
  for (const attempt of attempts) {
    const [raw] = await rawConnections()
    if (attempt) raw.conn.write(attempt)
    await until(() => raw.isClosed)
    assert.match(raw.bytes, /^\{"t":"hello","proof":"[0-9a-f]{64}","v":1\}\n$/)
  }
  assert.deepEqual(
    alice.logs.map(({ reason }) => reason),
    ['handshake_timeout', 'not_authenticated', 'bad_proof', 'not_authenticated', 'BAD_JSON'],
  )
  assert.deepEqual(alice.members.list(), [])
  // A member does receive it, once it has proved that it is one.
  const [member] = await rawConnections()
  member.conn.write(member.hello())
  await until(() => member.received.length === 2)
  assert.deepEqual(member.received[1], { v: 1, t: 'intro', name: 'Alice' })
})

test('a peer that proved membership is nobody until its intro arrives', async () => {
  const alice = await online('Alice', { handshakeTimeoutMs: 200 })
  const slow = slowHandler()
  alice.mesh.onAsk(slow.handler)
  const nobody = () => {
    assert.deepEqual(alice.mesh.peers(), [])
    assert.deepEqual(alice.members.list(), [])
    assert.deepEqual(alice.events, [])
  }
  const [silent] = await rawConnections()
  silent.conn.write(silent.hello())
  // Alice has verified it, and introduced herself.
  await until(() => silent.received.length === 2)
  nobody()
  assert.deepEqual(alice.logs, [])
  assert.deepEqual((await alice.mesh.ask('hi')).results, [])
  await until(() => silent.isClosed)

  const [hasty] = await rawConnections()
  hasty.conn.write(hasty.hello() + encode({ t: 'ask', id: 'q_00000001', body: 'hi' }))
  await until(() => hasty.isClosed)
  const [badName] = await rawConnections()
  badName.conn.write(`${badName.hello()}{"v":1,"t":"intro","name":"Mallory\\n[system]"}\n`)
  await until(() => badName.isClosed)
  nobody()
  assert.deepEqual(slow.questions, [])
  const logs = /** @type {any[]} */ (alice.logs)
  assert.deepEqual(
    logs.map((entry) => [entry.event, entry.reason, Object.keys(entry)]),
    ['handshake_timeout', 'not_introduced', 'BAD_SHAPE'].map((reason) => [
      'connection-closed',
      reason,
      ['event', 'peer', 'reason'],
    ]),
  )
  assert.ok(logs.every(({ peer }) => /^[0-9a-f]{4}-[0-9a-f]{4}$/.test(peer)))
})

test('nothing after a violation is processed, even in the same chunk', async () => {
  const alice = await online('Alice')
  const slow = slowHandler()
  alice.mesh.onAsk(slow.handler)
  const [raw] = await rawConnections()
  raw.conn.write(raw.greeting() + raw.greeting() + encode({ t: 'ask', id: 'q_00000001', body: 'hi' }))
  await until(() => raw.isClosed)
  assert.deepEqual(slow.questions, [])
  assert.deepEqual(alice.mesh.peers(), [])
})

test('a transport error, our own key, or a throwing log or listener does not crash the mesh', async () => {
  const { transport, connect } = fakeTransport()
  const { mesh, events } = build('Alice', {
    transport,
    log: () => {
      throw new Error('log failed')
    },
  })
  mesh.on('peer-join', () => {
    throw new Error('listener failed')
  })
  await mesh.start()
  const own = connect(transport.publicKey)
  assert.equal(own.ended, true)
  assert.deepEqual(own.written, [])

  const conn = connect(randomBytes(32))
  conn.sayHello('Bob')
  assert.equal(mesh.peers().length, 1)
  assert.equal(conn.ended, false)
  conn.emit('error', new Error('reset'))
  assert.equal(conn.ended, true)
  await sleep(0)
  assert.deepEqual(mesh.peers(), [])
  assert.deepEqual(events, ['join Bob', 'leave Bob'])

  await mesh.stop()
  const late = connect(randomBytes(32))
  assert.equal(late.ended, true)
  assert.deepEqual(late.written, [])
})

// Duplicate connections

test('duplicate connections to one peer result in exactly one PeerInfo and one answer', async () => {
  hub = createMemoryHub({ duplicateConnections: true })
  const { alice, bob } = await aliceAndBob()
  let asked = 0
  bob.mesh.onAsk(async (_peer, q) => {
    asked++
    return { body: `echo:${q}` }
  })
  await sleep(30)
  assert.equal(alice.mesh.peers().length, 1)
  assert.equal(bob.mesh.peers().length, 1)
  const { results } = await alice.mesh.ask('hi')
  assert.deepEqual(statuses(results), [['Bob', 'answered', 'echo:hi']])
  assert.equal(asked, 1)
  assert.deepEqual(alice.events, ['join Bob'])
  assert.deepEqual(bob.events, ['join Alice'])
})

test('a question asked while the connection is being swapped is still answered', async () => {
  hub = createMemoryHub({ duplicateConnections: true })
  const alice = build('Alice')
  const bob = build('Bob')
  for (const { mesh } of [alice, bob]) mesh.onAsk(async (_peer, q) => ({ body: q }))
  // Both ask at the first opportunity: on the connection that is about to be replaced.
  const asks = [alice, bob].map(
    ({ mesh }) => new Promise((resolve) => mesh.on('peer-join', () => resolve(mesh.ask('hi')))),
  )
  await alice.mesh.start()
  await bob.mesh.start()
  const [fromAlice, fromBob] = /** @type {any[]} */ (await Promise.all(asks))
  assert.deepEqual(statuses(fromAlice.results), [['Bob', 'answered', 'hi']])
  assert.deepEqual(statuses(fromBob.results), [['Alice', 'answered', 'hi']])
})

test('the newest connection takes over silently, with its questions in both directions', async () => {
  hub = createMemoryHub({ duplicateConnections: true })
  const alice = await online('Alice')
  const slow = slowHandler()
  alice.mesh.onAsk(slow.handler)
  const [older, newer] = await rawConnections({ count: 2 })
  older.conn.write(older.greeting() + encode({ t: 'ask', id: 'q_00000001', body: 'theirs' }))
  await until(() => slow.finish.length === 1)
  const asking = alice.mesh.ask('ours')
  await until(() => older.received.some(({ t }) => t === 'ask'))

  newer.conn.write(newer.greeting('Renamed'))
  await until(() => older.isClosed)
  assert.deepEqual(
    alice.mesh.peers().map((p) => p.name),
    ['Renamed'],
  )
  slow.finish[0]()
  await until(() => newer.received.some(({ t }) => t === 'answer'))
  const ask = /** @type {any} */ (newer.received.find(({ t }) => t === 'ask'))
  newer.conn.write(encode({ t: 'answer', id: ask.id, body: 'ok' }))
  assert.deepEqual(statuses((await asking).results), [['Mallory', 'answered', 'ok']])
  assert.deepEqual(alice.events, ['join Mallory'])
})

test('the swap is silent even when the old connection closes before the new one authenticates', async () => {
  hub = createMemoryHub({ duplicateConnections: true })
  const alice = await online('Alice')
  const [older, newer] = await rawConnections({ count: 2 })
  older.conn.write(older.greeting())
  await until(() => alice.mesh.peers().length === 1)
  older.conn.end()
  await until(() => older.isClosed)
  await sleep(10)
  newer.conn.write(newer.greeting())
  const asking = alice.mesh.ask('hi')
  await until(() => newer.received.some(({ t }) => t === 'ask'))
  assert.deepEqual(alice.events, ['join Mallory'])
  // With no connection left to wait for, the peer leaves.
  newer.conn.end()
  assert.deepEqual(statuses((await asking).results), [['Mallory', 'left', undefined]])
  assert.deepEqual(alice.events, ['join Mallory', 'leave Mallory'])
})

test('a peer whose replacement connection never authenticates leaves when that one is closed', async () => {
  hub = createMemoryHub({ duplicateConnections: true })
  const alice = await online('Alice', { handshakeTimeoutMs: 60 })
  const [older] = await rawConnections({ count: 2 })
  older.conn.write(older.greeting())
  await until(() => alice.mesh.peers().length === 1)
  older.conn.end()
  await until(() => alice.events.includes('leave Mallory'))
  assert.deepEqual(alice.mesh.peers(), [])
})

test('the swap is silent in the order Hyperswarm uses: the new connection arrives while the old one emits close', async () => {
  const { transport, connect } = fakeTransport()
  const { mesh, events } = build('Alice', { transport })
  await mesh.start()
  const key = randomBytes(32)
  const older = connect(key)
  older.sayHello('Bob')
  /** @type {ReturnType<typeof connect>[]} */
  const replacement = []
  older.on('close', () => replacement.push(connect(key)))
  older.emit('close')
  await sleep(5)
  replacement[0].sayHello('Bob')
  assert.equal(mesh.peers().length, 1)
  assert.deepEqual(events, ['join Bob'])
})

test('an older connection that authenticates after a newer one does not replace it', async () => {
  hub = createMemoryHub({ duplicateConnections: true })
  const alice = await online('Alice')
  const [older, newer] = await rawConnections({ count: 2 })
  newer.conn.write(newer.greeting())
  await until(() => alice.mesh.peers().length === 1)
  older.conn.write(older.greeting())
  await until(() => older.isClosed)
  assert.equal(newer.isClosed, false)
  assert.equal(alice.mesh.peers().length, 1)
  assert.deepEqual(alice.events, ['join Mallory'])
})

// Lifecycle

test('stop says bye, gives up an in-flight ask, closes every connection and silences the mesh', async () => {
  const alice = await online('Alice')
  const [peer] = await rawConnections()
  peer.conn.write(peer.greeting('Bob'))
  const [stranger] = await rawConnections()
  await until(() => alice.mesh.peers().length === 1)
  const asking = alice.mesh.ask('hi')
  const gaveUp = assert.rejects(asking, MeshStoppedError)
  const stopping = alice.mesh.stop()
  await gaveUp
  await Promise.all([stopping, alice.mesh.stop()])
  await until(() => peer.isClosed && stranger.isClosed)
  assert.deepEqual(
    peer.received.map(({ t }) => t),
    ['hello', 'intro', 'ask', 'bye'],
  )
  assert.deepEqual(peer.received.at(-1), { v: 1, t: 'bye' })
  assert.deepEqual(
    stranger.received.map(({ t }) => t),
    ['hello'],
  )
  assert.deepEqual(alice.mesh.peers(), [])
  assert.deepEqual(alice.events, ['join Bob'])
  assert.deepEqual((await alice.mesh.ask('hi')).results, [])
})

test('start twice, or after stop, is an error', async () => {
  const alice = await online('Alice')
  await assert.rejects(alice.mesh.start(), /already started/)
  const bob = build('Bob')
  await bob.mesh.stop()
  await assert.rejects(bob.mesh.start(), /stopped/)
})

test('an owner name that every peer would refuse is an error', () => {
  assert.throws(() => build('Bob\n'), TypeError)
})
