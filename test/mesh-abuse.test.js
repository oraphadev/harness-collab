// What a hostile or broken peer can cost: every limit, with the connection driven by the test.
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import {
  ANSWER_CACHE_MAX_PER_PEER,
  ANSWER_CACHE_MS,
  ASK_TIMEOUT_MS,
  FLOOD_MAX_MESSAGES,
  FLOOD_WINDOW_MS,
  MAX_PENDING_HANDSHAKES,
  MEMBERS_MAX,
  QUESTION_MAX_CHARS,
  RATE_LIMIT_PER_PEER_PER_HOUR,
  REFUSALS_BEFORE_DROP,
  RESPONDER_CONCURRENCY,
  RESPONDER_ESTIMATED_COST_USD,
  RESPONDER_MAX_QUEUED,
  TOUCH_INTERVAL_MS,
} from '../plugin/src/config.js'
import { makeProof } from '../plugin/src/handshake.js'
import { fingerprint } from '../plugin/src/identity.js'
import { Members } from '../plugin/src/members.js'
import { PeerMesh } from '../plugin/src/mesh.js'
import { encode } from '../plugin/src/protocol.js'

const AUTH_KEY = randomBytes(32)

/** @type {string} */
let base
/** @type {(() => Promise<void>)[]} */
let cleanups

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'hc-abuse-'))
  cleanups = []
})

afterEach(async () => {
  await Promise.all(cleanups.map((cleanup) => cleanup()))
  rmSync(base, { recursive: true, force: true })
})

/** Counts writes to the registry. */
class CountingMembers extends Members {
  touches = 0

  /** @param {string} publicKey */
  touch(publicKey) {
    this.touches++
    super.touch(publicKey)
  }
}

/**
 * A started mesh with a clock the test moves, on a transport whose connections the test creates.
 * @param {Partial<ConstructorParameters<typeof PeerMesh>[0]>} [options]
 */
async function setup(options) {
  const clock = { now: 1_000_000 }
  const members = new CountingMembers(join(base, 'members.json'))
  /** @type {any[]} */
  const logs = []
  const transport = Object.assign(new EventEmitter(), {
    publicKey: randomBytes(32),
    start: async () => {},
    destroy: async () => {},
  })
  const mesh = new PeerMesh({
    transport,
    authKey: AUTH_KEY,
    ownerName: 'Alice',
    members,
    log: (entry) => logs.push(entry),
    now: () => clock.now,
    ...options,
  })
  cleanups.push(() => mesh.stop())
  await mesh.start()

  const connect = (key = randomBytes(32)) => {
    /** @type {any[]} */
    const received = []
    const handshakeHash = randomBytes(64)
    const conn = Object.assign(new EventEmitter(), {
      remotePublicKey: key,
      handshakeHash,
      ended: false,
      received,
      write: (/** @type {string} */ data) => received.push(JSON.parse(data)),
      end: () => {
        conn.ended = true
      },
      /** @param {object[]} messages delivered as one chunk */
      deliver: (...messages) => conn.emit('data', Buffer.from(messages.map(encode).join(''))),
      join: (/** @type {string} */ name) => {
        const proof = makeProof(AUTH_KEY, handshakeHash, key).toString('hex')
        conn.deliver({ t: 'hello', proof }, { t: 'intro', name })
        return conn
      },
      replies: () => received.filter(({ t }) => t === 'answer' || t === 'decline'),
    })
    transport.emit('connection', conn)
    return conn
  }
  return { mesh, members, logs, clock, connect }
}

const questionId = (/** @type {number} */ n) => `q_${n.toString(16).padStart(8, '0')}`
const ask = (/** @type {number} */ n, body = 'hi') => ({ t: 'ask', id: questionId(n), body })
/** @param {number} count @param {(n: number) => object} make */
const many = (count, make) => Array.from({ length: count }, (_, n) => make(n))

test('the limits have the agreed values', () => {
  assert.deepEqual(
    [REFUSALS_BEFORE_DROP, FLOOD_MAX_MESSAGES, FLOOD_WINDOW_MS, TOUCH_INTERVAL_MS, MAX_PENDING_HANDSHAKES],
    [20, 100, 10_000, 60_000, 16],
  )
  assert.deepEqual([ANSWER_CACHE_MS, ANSWER_CACHE_MAX_PER_PEER], [120_000, 64])
  assert.equal(RESPONDER_ESTIMATED_COST_USD, 0.6)
})

test('a chunk of 5,000 questions causes a bounded number of writes and log entries, then the end', async () => {
  const { mesh, logs, connect } = await setup()
  mesh.onAsk(async () => ({ body: 'ok' }))
  const mallory = connect().join('Mallory')
  mallory.deliver(...many(5000, (n) => ask(n)))
  await sleep(10)
  assert.equal(mallory.ended, true)
  assert.equal(mallory.replies().length, REFUSALS_BEFORE_DROP)
  // Also logged: the questions within the rate limit that found the queue full.
  const busy = RATE_LIMIT_PER_PEER_PER_HOUR - RESPONDER_CONCURRENCY - RESPONDER_MAX_QUEUED
  assert.equal(logs.length, REFUSALS_BEFORE_DROP + busy + 1)
  assert.deepEqual(
    logs.filter(({ event }) => event === 'connection-closed').map(({ reason }) => reason),
    ['too_many_refusals'],
  )
  assert.deepEqual(mesh.peers(), [])
})

test('refusals are counted per key across connections and kinds, until the window passes', async () => {
  const { mesh, logs, clock, connect } = await setup({
    rateLimit: { max: 1, windowMs: 1000 },
    refusalsBeforeDrop: 2,
  })
  mesh.onAsk(async () => ({ body: 'ok' }))
  const key = randomBytes(32)
  const first = connect(key).join('Mallory')
  first.deliver(ask(1, 'x'.repeat(QUESTION_MAX_CHARS + 1)), ask(2))
  assert.deepEqual(
    first.replies().map(({ reason }) => reason),
    ['too_large', 'rate_limited'],
  )
  assert.equal(first.ended, false)
  first.emit('close')

  const second = connect(key).join('Mallory')
  second.deliver(ask(3), ask(4))
  assert.equal(second.ended, true)
  assert.deepEqual(second.replies(), [])
  assert.equal(logs.filter(({ reason }) => reason === 'too_many_refusals').length, 1)

  // Another peer has its own count.
  const bob = connect().join('Bob')
  bob.deliver(ask(1))
  await sleep(0)
  assert.equal(bob.replies()[0].t, 'answer')

  clock.now += 1000
  const third = connect(key).join('Mallory')
  third.deliver(ask(5), ask(6))
  await sleep(0)
  assert.equal(third.ended, false)
  assert.deepEqual(
    third
      .replies()
      .map(({ t }) => t)
      .sort(),
    ['answer', 'decline'],
  )
})

test('declines that are our own doing, busy or responder_error, never drop a peer', async () => {
  const { mesh, connect } = await setup({ rateLimit: { max: 100, windowMs: 3_600_000 } })
  mesh.onAsk(() => Promise.reject(new Error('broken')))
  const bob = connect().join('Bob')
  for (let n = 0; n < 25; n++) {
    bob.deliver(ask(n))
    await sleep(0)
  }
  // One runs, three wait and the others find the queue full.
  bob.deliver(...many(29, (n) => ask(100 + n)))
  await sleep(5)
  const reasons = bob.replies().map(({ reason }) => reason)
  assert.equal(reasons.filter((reason) => reason === 'responder_error').length, 25 + 4)
  assert.equal(reasons.filter((reason) => reason === 'busy').length, 25)
  assert.equal(bob.ended, false)
  assert.equal(mesh.peers().length, 1)
})

test('a cached reply is sent again once per connection, and further repeats still count as messages', async () => {
  const { mesh, logs, connect } = await setup()
  let runs = 0
  mesh.onAsk(async () => ({ body: `run ${++runs}` }))
  const key = randomBytes(32)
  const older = connect(key).join('Bob')
  older.deliver(ask(1))
  await sleep(0)
  older.deliver(ask(1), ask(1), ask(1))
  assert.equal(older.replies().length, 2)

  const newer = connect(key).join('Bob')
  newer.deliver(...many(10, () => ask(1)))
  await sleep(0)
  assert.deepEqual(
    newer.replies().map(({ body }) => body),
    ['run 1'],
  )
  assert.equal(runs, 1)
  assert.equal(newer.ended, false)
  newer.deliver(...many(FLOOD_MAX_MESSAGES, () => ask(1)))
  assert.equal(newer.ended, true)
  assert.equal(newer.replies().length, 1)
  assert.equal(logs.at(-1).reason, 'flood')
})

test('a flood of unsolicited answers closes the connection and other peers keep being served', async () => {
  const { mesh, members, logs, connect } = await setup()
  mesh.onAsk(async () => ({ body: 'ok' }))
  const bob = connect().join('Bob')
  const mallory = connect().join('Mallory')
  mallory.deliver(...many(5000, (n) => ({ t: 'answer', id: questionId(n), body: 'unasked' })))
  assert.equal(mallory.ended, true)
  assert.equal(members.touches, 1)
  assert.deepEqual(logs, [{ event: 'connection-closed', peer: fingerprint(mallory.remotePublicKey), reason: 'flood' }])
  bob.deliver(ask(1))
  await sleep(0)
  assert.equal(bob.replies()[0].body, 'ok')
  assert.deepEqual(
    mesh.peers().map(({ name }) => name),
    ['Bob'],
  )
})

test('messages spread over time are not a flood', async () => {
  const { clock, connect } = await setup({ flood: { max: 4, windowMs: 100 } })
  const bob = connect().join('Bob')
  const answer = { t: 'answer', id: questionId(1), body: 'late' }
  // The two messages of the handshake count too.
  bob.deliver(answer, answer)
  clock.now += 100
  bob.deliver(answer, answer, answer, answer)
  assert.equal(bob.ended, false)
  bob.deliver(answer)
  assert.equal(bob.ended, true)
})

test('the registry is touched once per interval and peer, however many messages arrive', async () => {
  const { members, clock, connect } = await setup()
  const answer = { t: 'answer', id: questionId(1), body: 'late' }
  const key = randomBytes(32)
  const bob = connect(key).join('Bob')
  bob.deliver(...many(30, () => answer))
  assert.equal(members.touches, 1)
  connect(key).join('Bob').deliver(answer)
  assert.equal(members.touches, 1, 'a new connection does not reset the interval')
  const carol = connect().join('Carol')
  carol.deliver(answer)
  assert.equal(members.touches, 2)
  clock.now += TOUCH_INTERVAL_MS
  carol.deliver(answer, answer)
  assert.equal(members.touches, 3)
})

test('the 17th pending handshake is closed while 16 are open; an authenticated peer is unaffected', async () => {
  const { mesh, logs, clock, connect } = await setup()
  mesh.onAsk(async () => ({ body: 'ok' }))
  const bob = connect().join('Bob')
  const pending = Array.from({ length: MAX_PENDING_HANDSHAKES }, () => connect())
  const refused = [connect(), connect()]
  assert.deepEqual(
    refused.map(({ ended, received }) => [ended, received.length]),
    [
      [true, 0],
      [true, 0],
    ],
  )
  // Nobody else listens to it: an error must not be thrown.
  refused[0].emit('error', new Error('reset'))
  assert.ok(pending.every(({ ended }) => !ended))
  assert.deepEqual(logs, [{ event: 'connection-refused', reason: 'too_many_handshakes' }])
  clock.now += 60_000
  connect()
  assert.equal(logs.length, 2)

  bob.deliver(ask(1))
  await sleep(0)
  assert.equal(bob.replies()[0].body, 'ok')

  // Room is made by authenticating as well as by closing.
  pending[0].join('Carol')
  assert.equal(connect().ended, false)
  assert.equal(connect().ended, true)
  pending[1].emit('close')
  assert.equal(connect().ended, false)
})

test('a repeated question gets the same reply on a new connection, without running or counting again', async () => {
  const { mesh, clock, connect } = await setup({ rateLimit: { max: 2, windowMs: 3_600_000 } })
  let runs = 0
  mesh.onAsk(async () => ({ body: `run ${++runs}` }))
  const key = randomBytes(32)
  const older = connect(key).join('Bob')
  older.deliver(ask(1))
  await sleep(0)
  const newer = connect(key).join('Bob')
  assert.equal(older.ended, true)
  clock.now += ANSWER_CACHE_MS - 1
  newer.deliver(ask(1))
  await sleep(0)
  assert.equal(runs, 1)
  assert.deepEqual(newer.replies(), older.replies())

  // The same id from another peer is another question.
  const carol = connect().join('Carol')
  carol.deliver(ask(1))
  await sleep(0)
  assert.equal(carol.replies()[0].body, 'run 2')

  // Only one use was counted so far: one is left, and then none.
  newer.deliver(ask(2))
  await sleep(0)
  newer.deliver(ask(3))
  assert.deepEqual(
    newer.replies().map((reply) => reply.body ?? reply.reason),
    ['run 1', 'run 3', 'rate_limited'],
  )
})

test('a reply finished while the connection is being replaced is delivered when the question is repeated', async () => {
  const { mesh, connect } = await setup()
  let runs = 0
  /** @type {(value: { body: string }) => void} */
  let finish = () => {}
  mesh.onAsk(() => {
    runs++
    return new Promise((resolve) => {
      finish = resolve
    })
  })
  const key = randomBytes(32)
  const older = connect(key).join('Bob')
  older.deliver(ask(1))
  const newer = connect(key)
  older.emit('close')
  finish({ body: 'done' })
  await sleep(5)
  newer.join('Bob').deliver(ask(1))
  assert.deepEqual(
    newer.replies().map(({ body }) => body),
    ['done'],
  )
  assert.equal(runs, 1)
})

test('cached replies expire and are limited per peer', async () => {
  const { mesh, clock, connect } = await setup({
    rateLimit: { max: 1000, windowMs: 1000 },
    flood: { max: 1000, windowMs: 1000 },
    answerCacheMs: 100,
  })
  let runs = 0
  mesh.onAsk(async () => ({ body: `run ${++runs}`, meta: { usd: 0 } }))
  const bob = connect().join('Bob')
  /** @param {number} n */
  const askAndWait = async (n) => {
    bob.deliver(ask(n))
    await sleep(0)
  }
  await askAndWait(0)
  clock.now += 100
  await askAndWait(0)
  assert.equal(runs, 2)
  for (let n = 1; n <= ANSWER_CACHE_MAX_PER_PEER; n++) await askAndWait(n)
  const before = runs
  await askAndWait(1)
  assert.equal(runs, before, 'still cached')
  await askAndWait(0)
  assert.equal(runs, before + 1, 'the oldest made room')
})

test('a failed handler is logged by code, or by name, never by message', async () => {
  const { mesh, logs, connect } = await setup()
  const bob = connect().join('Bob')
  const secret = 'quoted from the harness'
  const failures = [Object.assign(new Error(secret), { code: 'TIMEOUT' }), new RangeError(secret), undefined]
  for (const [n, failure] of failures.entries()) {
    mesh.onAsk(() => Promise.reject(failure))
    bob.deliver(ask(n))
    await sleep(0)
  }
  assert.deepEqual(
    logs.filter(({ event }) => event === 'handler-failed').map(({ error }) => error),
    ['TIMEOUT', 'RangeError', 'unknown'],
  )
  assert.ok(!JSON.stringify(logs).includes(secret))
  assert.equal(bob.replies().length, failures.length)
})

const HOUR_MS = 3_600_000
const spendLogs = (/** @type {any[]} */ logs) => logs.filter(({ event }) => event === 'spend-limit')

test('without a limit no spending declines a question, and it is still counted', async () => {
  const { mesh, logs, connect } = await setup()
  /** @type {number[]} */
  const spent = []
  mesh.onAsk(async (_peer, _question, _id, spentUsd) => {
    spent.push(spentUsd)
    return { body: 'ok', meta: { usd: 500 } }
  })
  const bob = connect().join('Bob')
  for (let n = 0; n < 3; n++) {
    bob.deliver(ask(n))
    await sleep(0)
  }
  assert.deepEqual(
    bob.replies().map(({ t }) => t),
    ['answer', 'answer', 'answer'],
  )
  assert.deepEqual(spent, [0, 500, 1000])
  assert.deepEqual(mesh.spend(), { usdLastHour: 1500, limitUsd: null, estimated: false })
  assert.deepEqual(spendLogs(logs), [])
})

test('a change of the limit applies to the next question', async () => {
  /** @type {number | null} */
  let limit = null
  const { mesh, connect } = await setup({ maxUsdPerHour: () => limit })
  mesh.onAsk(async () => ({ body: 'ok', meta: { usd: 1 } }))
  const bob = connect().join('Bob')
  for (const [n, next] of [null, 1, 1.5, null].entries()) {
    limit = next
    bob.deliver(ask(n))
    await sleep(0)
  }
  assert.deepEqual(
    bob.replies().map(({ t }) => t),
    ['answer', 'decline', 'answer', 'answer'],
  )
})

test('the hourly spend limit holds across identities, declines without dropping anyone, and lifts with time', async () => {
  const { mesh, logs, clock, connect } = await setup({ maxUsdPerHour: () => 3 })
  let runs = 0
  mesh.onAsk(async () => {
    runs++
    return { body: 'ok', meta: { usd: 0.5 } }
  })
  assert.deepEqual(mesh.spend(), { usdLastHour: 0, limitUsd: 3, estimated: false })
  // A new key for each question, as somebody with the invite can make.
  for (let n = 0; n < 6; n++) {
    connect().join('Mallory').deliver(ask(n))
    await sleep(0)
    clock.now += 60_000
  }
  assert.equal(runs, 6)
  assert.deepEqual(mesh.spend(), { usdLastHour: 3, limitUsd: 3, estimated: false })

  const bob = connect().join('Bob')
  for (let n = 0; n < RATE_LIMIT_PER_PEER_PER_HOUR; n++) bob.deliver(ask(n))
  await sleep(0)
  assert.equal(runs, 6)
  assert.equal(bob.replies().length, RATE_LIMIT_PER_PEER_PER_HOUR)
  assert.ok(bob.replies().every(({ t, reason }) => t === 'decline' && reason === 'rate_limited'))
  assert.equal(bob.ended, false)
  const [entry, ...more] = spendLogs(logs)
  assert.deepEqual(entry, { event: 'spend-limit', usdLastHour: 3, limitUsd: 3 })
  assert.deepEqual(more, [])

  const carol = connect().join('Carol')
  clock.now += 10 * 60_000 - 1
  carol.deliver(ask(1))
  assert.equal(spendLogs(logs).length, 1)
  clock.now += 1
  carol.deliver(ask(2))
  assert.equal(spendLogs(logs).length, 2)

  // An hour after the first answer, its cost no longer counts.
  clock.now += HOUR_MS - 16 * 60_000
  assert.equal(mesh.spend().usdLastHour, 2.5)
  carol.deliver(ask(3))
  await sleep(0)
  assert.equal(carol.replies().at(-1).t, 'answer')
})

test('declines for the spend limit do not count as refusals of the peer', async () => {
  const { mesh, connect } = await setup({
    rateLimit: { max: 5, windowMs: HOUR_MS },
    refusalsBeforeDrop: 1,
    maxUsdPerHour: () => 0.1,
  })
  mesh.onAsk(async () => ({ body: 'ok', meta: { usd: 0.1 } }))
  const bob = connect().join('Bob')
  bob.deliver(ask(1))
  await sleep(0)
  bob.deliver(ask(2), ask(3), ask(4), ask(5))
  assert.equal(bob.replies().length, 5)
  assert.equal(bob.ended, false)
  // The limit per peer is as before: one refusal here, then the end.
  bob.deliver(ask(6))
  assert.equal(bob.ended, false)
  bob.deliver(ask(7))
  assert.equal(bob.ended, true)
})

test('questions already waiting are declined when the answers before them reach the limit', async () => {
  const { mesh, connect } = await setup({ maxUsdPerHour: () => 0.5 })
  let runs = 0
  mesh.onAsk(async () => {
    runs++
    return { body: 'ok', meta: { usd: 0.5 } }
  })
  const peers = [1, 2, 3].map((n) => connect().join(`Peer ${n}`))
  for (const peer of peers) peer.deliver(ask(1))
  await sleep(5)
  assert.equal(runs, 1)
  assert.deepEqual(
    peers.map((peer) => peer.replies()[0].reason),
    [undefined, 'rate_limited', 'rate_limited'],
  )
})

test('an answer with no usable cost counts as an estimate, and so does a run that failed', async () => {
  const { mesh, connect } = await setup()
  const bob = connect().join('Bob')
  /** @type {[() => Promise<any>, number][]} */
  const cases = [
    [async () => ({ body: 'ok' }), RESPONDER_ESTIMATED_COST_USD],
    [async () => ({ body: 'ok', meta: { usd: null } }), RESPONDER_ESTIMATED_COST_USD],
    [async () => ({ body: 'ok', meta: { usd: -5 } }), RESPONDER_ESTIMATED_COST_USD],
    [() => Promise.reject(Object.assign(new Error('failed'), { usd: 0.25 })), 0.25],
    [() => Promise.reject(Object.assign(new Error('failed'), { usd: null })), RESPONDER_ESTIMATED_COST_USD],
    // Nothing ran.
    [() => Promise.reject(new Error('failed')), 0],
  ]
  let expected = 0
  for (const [n, [handler, usd]] of cases.entries()) {
    mesh.onAsk(handler)
    bob.deliver(ask(n))
    await sleep(0)
    expected += usd
    assert.equal(mesh.spend().usdLastHour.toFixed(6), expected.toFixed(6), `case ${n}`)
  }
})

test('the spend says it is estimated while a run that reported no cost is within the hour', async () => {
  const { mesh, clock, connect } = await setup()
  const bob = connect().join('Bob')
  /** @type {[() => Promise<any>, boolean][]} */
  const cases = [
    [async () => ({ body: 'ok', meta: { usd: 0.1 } }), false],
    [() => Promise.reject(Object.assign(new Error('failed'), { usd: 0.1 })), false],
    [() => Promise.reject(Object.assign(new Error('failed'), { usd: null })), true],
    [async () => ({ body: 'ok', meta: { usd: 0.1 } }), true],
  ]
  for (const [n, [handler, estimated]] of cases.entries()) {
    mesh.onAsk(handler)
    bob.deliver(ask(n))
    await sleep(0)
    assert.equal(mesh.spend().estimated, estimated, `case ${n}`)
  }
  clock.now += HOUR_MS
  assert.deepEqual(mesh.spend(), { usdLastHour: 0, limitUsd: null, estimated: false })
})

test('a question that waited longer than its asker does is declined as busy, and never runs', async () => {
  const { mesh, clock, connect } = await setup()
  /** @type {string[]} */
  const ran = []
  /** @type {(() => void)[]} */
  const finish = []
  mesh.onAsk((_peer, question) => {
    ran.push(question)
    return new Promise((resolve) => finish.push(() => resolve({ body: `done:${question}`, meta: { usd: 0 } })))
  })
  const bob = connect().join('Bob')
  bob.deliver(ask(1, 'first'), ask(2, 'late'), ask(3, 'too late'))
  await sleep(0)
  clock.now += ASK_TIMEOUT_MS
  finish[0]()
  await sleep(0)
  // Its asker is about to give up, but has not yet.
  assert.deepEqual(ran, ['first', 'late'])
  clock.now += 1
  finish[1]()
  await sleep(0)
  assert.deepEqual(ran, ['first', 'late'])
  assert.deepEqual(
    bob.replies().map(({ t, id, reason }) => [t, id, reason]),
    [
      ['answer', questionId(1), undefined],
      ['answer', questionId(2), undefined],
      ['decline', questionId(3), 'busy'],
    ],
  )
})

test('a registry that is full makes room without forgetting who is online', async () => {
  const { members, connect } = await setup()
  const bob = connect().join('Bob').remotePublicKey.toString('hex')
  const seen = (/** @type {number} */ minutes) => new Date(Date.now() - minutes * 60_000).toISOString()
  const others = Array.from({ length: MEMBERS_MAX - 1 }, (_, i) => ({
    publicKey: i.toString(16).padStart(64, '0'),
    name: `Member ${i}`,
    fingerprint: '0000-0000',
    firstSeen: seen(1000),
    lastSeen: seen(i + 1),
  }))
  const known = members.get(bob)
  // Bob is the one unheard of for longest, but he is connected.
  writeFileSync(
    join(base, 'members.json'),
    JSON.stringify({ members: [{ ...known, lastSeen: seen(1000) }, ...others] }),
  )
  const carol = connect().join('Carol').remotePublicKey.toString('hex')
  assert.equal(members.list().length, MEMBERS_MAX)
  assert.ok(members.get(bob) && members.get(carol))
  assert.equal(members.get(/** @type {any} */ (others.at(-1)).publicKey), null)
})
