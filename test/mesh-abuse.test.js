// What a hostile or broken peer can cost: every limit, with the connection driven by the test.
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { EventEmitter, getEventListeners } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { LimitError } from '../plugin/src/answer-limits.js'
import {
  ANSWER_CACHE_MAX_PER_PEER,
  ANSWER_CACHE_MS,
  FLOOD_MAX_MESSAGES,
  FLOOD_WINDOW_MS,
  MAX_PENDING_HANDSHAKES,
  MEMBERS_MAX,
  QUESTION_MAX_CHARS,
  REFUSALS_BEFORE_DROP,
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
const HOUR_MS = 3_600_000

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
      asked: () => received.filter(({ t }) => t === 'ask'),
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
  assert.equal(RESPONDER_MAX_QUEUED, 100)
})

/** A handler whose runs end when told to, or with an error of unknown cost when their asker leaves. */
function runs() {
  /** @type {{ question: string, maxBudgetUsd: number | null, killed: boolean, finish: (usd: number) => void }[]} */
  const started = []
  /** @type {Parameters<PeerMesh['onAsk']>[0]} */
  const handler = (_peer, question, _id, { maxBudgetUsd, signal }) =>
    new Promise((resolve, reject) => {
      const run = {
        question,
        maxBudgetUsd,
        killed: false,
        finish: (/** @type {number} */ usd) => resolve({ body: 'ok', meta: { usd } }),
      }
      signal.addEventListener('abort', () => {
        run.killed = true
        reject(Object.assign(new Error('killed'), { code: 'ABORTED', usd: null }))
      })
      started.push(run)
    })
  return { started, handler }
}

const reasons = (/** @type {{ replies: () => any[] }} */ peer) => peer.replies().map(({ t, reason }) => reason ?? t)

test('without limits, every question of a member runs at once, and none is refused', async () => {
  const { mesh, clock, connect } = await setup()
  const { started, handler } = runs()
  mesh.onAsk(handler)
  const bob = connect().join('Bob')
  for (let n = 0; n < 60; n++) bob.deliver(ask(n))
  assert.equal(started.length, 60)
  assert.ok(started.every(({ maxBudgetUsd }) => maxBudgetUsd === null))
  // However long they take.
  clock.now += 24 * HOUR_MS
  for (const run of started) run.finish(0.01)
  await sleep(0)
  assert.deepEqual(reasons(bob), Array(60).fill('answer'))
  // Too long is still refused, and never drops anyone.
  for (let n = 0; n < 2 * REFUSALS_BEFORE_DROP; n++) bob.deliver(ask(100 + n, 'x'.repeat(QUESTION_MAX_CHARS + 1)))
  assert.deepEqual(reasons(bob).slice(60), Array(2 * REFUSALS_BEFORE_DROP).fill('too_large'))
  assert.equal(bob.ended, false)
})

test('without limits, a chunk of 5,000 questions ends at the flood guard, and its runs are stopped', async () => {
  const { mesh, connect } = await setup()
  const { started, handler } = runs()
  mesh.onAsk(handler)
  const mallory = connect().join('Mallory')
  mallory.deliver(...many(5000, (n) => ask(n)))
  assert.equal(mallory.ended, true)
  // The two messages of the handshake count too.
  assert.equal(started.length, FLOOD_MAX_MESSAGES - 2)
  await sleep(0)
  assert.ok(started.every(({ killed }) => killed))
  assert.deepEqual(mallory.replies(), [])
})

test('a chunk of 5,000 questions causes a bounded number of writes and log entries, then the end', async () => {
  const { mesh, logs, connect } = await setup({
    limits: () => ({ maxQuestionsPerMemberPerHour: 20, maxConcurrentAnswers: 1 }),
  })
  mesh.onAsk(async () => ({ body: 'ok' }))
  const mallory = connect().join('Mallory')
  mallory.deliver(...many(5000, (n) => ask(n)))
  await sleep(10)
  assert.equal(mallory.ended, true)
  assert.equal(mallory.replies().length, REFUSALS_BEFORE_DROP)
  // Also logged: the questions within the rate limit, one running and the others waiting, which nobody was there for
  // any more.
  assert.equal(logs.length, REFUSALS_BEFORE_DROP + 20 + 1)
  assert.deepEqual(
    logs.filter(({ event }) => event === 'connection-closed').map(({ reason }) => reason),
    ['too_many_refusals'],
  )
  assert.deepEqual(mesh.peers(), [])
})

test('refusals are counted per key across connections and kinds, until the window passes', async () => {
  const { mesh, logs, clock, connect } = await setup({
    limits: () => ({ maxQuestionsPerMemberPerHour: 1 }),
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

  clock.now += HOUR_MS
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
  const { mesh, clock, connect } = await setup({
    limits: () => ({ maxQuestionsPerMemberPerHour: 1000, maxConcurrentAnswers: 1 }),
    refusalsBeforeDrop: 5,
  })
  mesh.onAsk(() => Promise.reject(new Error('broken')))
  const bob = connect().join('Bob')
  for (let n = 0; n < 25; n++) {
    bob.deliver(ask(n))
    await sleep(0)
  }
  clock.now += FLOOD_WINDOW_MS
  // One runs, the queue is full, and the last ten of Bob find it so.
  connect()
    .join('Carol')
    .deliver(...many(RESPONDER_MAX_QUEUED - 79, (n) => ask(n)))
  bob.deliver(...many(90, (n) => ask(100 + n)))
  await sleep(5)
  assert.equal(reasons(bob).filter((reason) => reason === 'responder_error').length, 25 + 80)
  assert.equal(reasons(bob).filter((reason) => reason === 'busy').length, 10)
  assert.equal(bob.ended, false)
  assert.equal(mesh.peers().length, 2)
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
  const { mesh, clock, connect } = await setup({ limits: () => ({ maxQuestionsPerMemberPerHour: 2 }) })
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

const spendLogs = (/** @type {any[]} */ logs) => logs.filter(({ event }) => event === 'spend-limit')

test('without a limit no spending declines a question, and it is still counted', async () => {
  const { mesh, logs, connect } = await setup()
  /** @type {(number | null)[]} */
  const budgets = []
  mesh.onAsk(async (_peer, _question, _id, { maxBudgetUsd }) => {
    budgets.push(maxBudgetUsd)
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
  assert.deepEqual(budgets, [null, null, null])
  assert.deepEqual(mesh.spend(), { usdLastHour: 1500, estimated: false })
  assert.deepEqual(spendLogs(logs), [])
})

test('a change of the limit applies to the next question', async () => {
  /** @type {number | null} */
  let limit = null
  const { mesh, connect } = await setup({ limits: () => ({ maxUsdPerHour: limit }) })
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
  const { mesh, logs, clock, connect } = await setup({ limits: () => ({ maxUsdPerHour: 3 }) })
  let runs = 0
  mesh.onAsk(async () => {
    runs++
    return { body: 'ok', meta: { usd: 0.5 } }
  })
  assert.deepEqual(mesh.spend(), { usdLastHour: 0, estimated: false })
  // A new key for each question, as somebody with the invite can make.
  for (let n = 0; n < 6; n++) {
    connect().join('Mallory').deliver(ask(n))
    await sleep(0)
    clock.now += 60_000
  }
  assert.equal(runs, 6)
  assert.deepEqual(mesh.spend(), { usdLastHour: 3, estimated: false })

  const bob = connect().join('Bob')
  for (let n = 0; n < 20; n++) bob.deliver(ask(n))
  await sleep(0)
  assert.equal(runs, 6)
  assert.equal(bob.replies().length, 20)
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
    limits: () => ({ maxQuestionsPerMemberPerHour: 5, maxUsdPerHour: 0.1 }),
    refusalsBeforeDrop: 1,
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
  const { mesh, connect } = await setup({ limits: () => ({ maxUsdPerHour: 0.5, maxConcurrentAnswers: 1 }) })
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

test('with only a spending limit, questions wait for the run that holds what is left, and are declined once it is spent', async () => {
  const { mesh, logs, connect } = await setup({ limits: () => ({ maxUsdPerHour: 1 }) })
  const { started, handler } = runs()
  mesh.onAsk(handler)
  const peers = ['Bob', 'Carol', 'Dan', 'Erin'].map((name) => connect().join(name))
  for (const peer of peers) peer.deliver(ask(1, peer === peers[0] ? 'first' : 'later'))
  await sleep(0)
  const budgets = () => started.map(({ maxBudgetUsd }) => maxBudgetUsd)
  assert.deepEqual(budgets(), [1])
  assert.deepEqual(peers.map(reasons), [[], [], [], []])
  started[0].finish(0.25)
  await sleep(0)
  assert.deepEqual(budgets(), [1, 0.75])
  assert.deepEqual(spendLogs(logs), [])
  // It spends all the rest: only now are the others declined, both at once.
  started[1].finish(0.75)
  await sleep(0)
  assert.equal(started.length, 2)
  assert.deepEqual(peers.map(reasons), [['answer'], ['answer'], ['rate_limited'], ['rate_limited']])
  assert.deepEqual(spendLogs(logs), [{ event: 'spend-limit', usdLastHour: 1, limitUsd: 1 }])
})

test('runs that overlap never hold more than the limit together', async () => {
  let limit = 1
  const { mesh, connect } = await setup({ limits: () => ({ maxUsdPerHour: limit }) })
  const { started, handler } = runs()
  mesh.onAsk(handler)
  const bob = connect().join('Bob')
  const budgets = () => started.map(({ maxBudgetUsd }) => maxBudgetUsd)
  bob.deliver(ask(1))
  // Raised while the first is running: the others get what it adds, each less what the ones before it hold.
  limit = 1.255
  bob.deliver(ask(2))
  limit = 1.5
  bob.deliver(ask(3), ask(4), ask(5))
  await sleep(0)
  assert.deepEqual(budgets(), [1, 0.25, 0.25])
  assert.equal(mesh.spend().usdLastHour, 0)

  // The cost takes the place of the reservation. One question gets all that is free again, not both.
  started[0].finish(0.2)
  await sleep(0)
  assert.equal(mesh.spend().usdLastHour, 0.2)
  assert.deepEqual(budgets(), [1, 0.25, 0.25, 0.8])
  assert.deepEqual(reasons(bob), ['answer'])

  // All that was handed out, spent: exactly the limit.
  for (const run of started.slice(1)) run.finish(Number(run.maxBudgetUsd))
  await sleep(0)
  assert.equal(mesh.spend().usdLastHour, 1.5)
  assert.equal(started.length, 4)
  assert.deepEqual(reasons(bob), ['answer', 'answer', 'answer', 'answer', 'rate_limited'])
})

test('with a spending limit, a run goes on when its asker leaves, and counts what it really cost', async () => {
  const { mesh, logs, connect } = await setup({ limits: () => ({ maxUsdPerHour: 2 }) })
  const { started, handler } = runs()
  mesh.onAsk(handler)
  const dan = connect().join('Dan')
  // Each asks, and leaves just before the end of a run that costs all it may. Nothing passes the limit.
  const keys = [1, 2, 3].map(() => randomBytes(32))
  for (const [n, key] of keys.entries()) {
    const mallory = connect(key).join('Mallory')
    mallory.deliver(ask(1, `mallory ${n}`), ask(2, 'never runs'))
    mallory.emit('close')
    await sleep(0)
  }
  assert.deepEqual(
    started.map(({ question, killed, maxBudgetUsd }) => [question, killed, maxBudgetUsd]),
    [['mallory 0', false, 2]],
  )
  dan.deliver(ask(1, 'dan'))
  started[0].finish(1.5)
  await sleep(0)
  assert.deepEqual(mesh.spend(), { usdLastHour: 1.5, estimated: false })
  assert.deepEqual([started.length, started[1].question, started[1].maxBudgetUsd], [2, 'dan', 0.5])
  const events = (/** @type {string} */ name) => logs.filter(({ event }) => event === name).map(({ id }) => id)
  assert.deepEqual(events('asker-left'), [questionId(1)])
  // The second question of the first, and both of the others.
  assert.equal(events('question-dropped').length, 5)
})

test('a member that is back before its run has ended gets that answer, and no second run', async () => {
  const { mesh, connect } = await setup({ limits: () => ({ maxUsdPerHour: 2 }) })
  const { started, handler } = runs()
  mesh.onAsk(handler)
  const key = randomBytes(32)
  const before = connect(key).join('Bob')
  before.deliver(ask(1))
  before.emit('close')
  await sleep(0)
  const after = connect(key).join('Bob')
  after.deliver(ask(1))
  started[0].finish(0.1)
  await sleep(0)
  assert.equal(started.length, 1)
  assert.deepEqual([reasons(before), reasons(after)], [[], ['answer']])
})

test('whether a run is stopped when its asker leaves depends on the limits it was started under', async () => {
  /** @type {number | null} */
  let limit = null
  const { mesh, connect } = await setup({ limits: () => ({ maxUsdPerHour: limit }) })
  const { started, handler } = runs()
  mesh.onAsk(handler)
  const [bob, carol] = [connect().join('Bob'), connect().join('Carol')]
  bob.deliver(ask(1))
  limit = 5
  carol.deliver(ask(1))
  limit = null
  carol.emit('close')
  limit = 5
  bob.emit('close')
  await sleep(0)
  assert.deepEqual(
    started.map(({ killed }) => killed),
    [true, false],
  )
})

test('each question is judged by one reading of the limits, whatever changes while it waits', async () => {
  /** @type {(import('../plugin/src/answer-limits.js').LimitFields | Error)[]} */
  const readings = []
  let reads = 0
  const { mesh, logs, connect } = await setup({
    limits: () => {
      const next = /** @type {any} */ (readings[reads++])
      if (next instanceof Error) throw next
      return next
    },
  })
  /** @type {any[]} */
  const given = []
  /** @type {((usd: number) => void)[]} */
  const finish = []
  mesh.onAsk((_peer, question, _id, { maxBudgetUsd, timeoutMs }) => {
    given.push([question, maxBudgetUsd, timeoutMs])
    return new Promise((resolve) => finish.push((usd) => resolve({ body: 'ok', meta: { usd } })))
  })
  const bob = connect().join('Bob')
  readings.push(
    { maxUsdPerHour: 1, maxAnswerSeconds: 7 },
    { maxUsdPerHour: 1, maxAnswerSeconds: 8 },
    new LimitError('maxUsdPerHour'),
    new Error('unreadable'),
    { maxUsdPerHour: 0.5 },
  )
  bob.deliver(...many(5, (n) => ask(n, `${n}`)))
  await sleep(0)
  assert.equal(reads, 5)
  assert.deepEqual(given, [['0', 1, 7000]])
  assert.deepEqual(reasons(bob), ['responder_error', 'responder_error'])
  assert.deepEqual(
    logs.filter(({ event }) => event !== 'question-declined'),
    [
      { event: 'limit-invalid', id: questionId(2), field: 'maxUsdPerHour' },
      { event: 'marker-unreadable', id: questionId(3), error: 'Error: unreadable' },
    ],
  )
  finish[0](0.6)
  await sleep(0)
  assert.deepEqual(given[1], ['1', 0.4, 8000])
  // The limit of the last one was lower, and is spent: declined, not given less than nothing.
  finish[1](0)
  await sleep(0)
  assert.equal(given.length, 2)
  assert.deepEqual(reasons(bob).slice(2).sort(), ['answer', 'answer', 'rate_limited'])
  assert.equal(reads, 5)
})

test('a cost that leaves the last hour in the middle of a decision gives no negative budget and no stuck queue', async () => {
  // How many readings of the clock after the end of the first run the old cost still counts.
  for (let readings = 0; readings < 12; readings++) {
    let now = 1_000_000
    /** @type {number | null} */
    let countdown = null
    const { mesh, connect } = await setup({
      limits: () => ({ maxUsdPerHour: 1 }),
      now: () => {
        if (countdown === null) return now
        return countdown-- > 0 ? now : now + 2
      },
    })
    const { started, handler } = runs()
    mesh.onAsk(handler)
    const bob = connect().join('Bob')
    bob.deliver(ask(1))
    started[0].finish(0.6)
    await sleep(0)
    now += HOUR_MS - 1
    bob.deliver(ask(2), ask(3), ask(4))
    // With the first cost, the limit is passed. Without it, there is some left.
    countdown = readings
    started[1].finish(0.55)
    await sleep(0)
    for (let i = 2; i < started.length; i++) {
      started[i].finish(0)
      await sleep(0)
    }
    const budgets = started.map(({ maxBudgetUsd }) => maxBudgetUsd)
    assert.ok(
      budgets.every((usd) => usd !== null && usd >= 0.01 && usd <= 1),
      `${readings}: ${budgets}`,
    )
    assert.equal(reasons(bob).length, 4, `${readings}: ${reasons(bob)}`)
  }
})

test('a question found to be over the limit gets no budget when a cost expires just then', async () => {
  for (let readings = 0; readings < 12; readings++) {
    let now = 1_000_000
    /** @type {number | null} */
    let countdown = null
    /** @type {number | null} */
    let limit = null
    const { mesh, connect } = await setup({
      limits: () => ({ maxUsdPerHour: limit }),
      now: () => {
        if (countdown === null) return now
        return countdown-- > 0 ? now : now + 2
      },
    })
    const { started, handler } = runs()
    mesh.onAsk(handler)
    const bob = connect().join('Bob')
    bob.deliver(ask(1))
    started[0].finish(0.6)
    await sleep(0)
    now += HOUR_MS - 1
    bob.deliver(ask(2))
    limit = 2
    // Holds 0.80 until the end of the test.
    bob.deliver(ask(3))
    limit = 0.7
    bob.deliver(ask(4))
    assert.equal(started.length, 3)
    countdown = readings
    started[1].finish(0.55)
    await sleep(0)
    // It waits or is declined, whichever cost still counts: there is never anything left for it.
    assert.equal(started.length, 3, `${readings}: ${started.at(-1)?.maxBudgetUsd}`)
  }
})

test('when a waiting question is dropped, the next one is looked at without waiting for anything else', async () => {
  /** @type {number | null} */
  let limit = null
  const { mesh, connect } = await setup({ limits: () => ({ maxConcurrentAnswers: limit }) })
  const { started, handler } = runs()
  mesh.onAsk(handler)
  const [bob, carol, dan] = ['Bob', 'Carol', 'Dan'].map((name) => connect().join(name))
  bob.deliver(ask(1, 'bob'))
  limit = 1
  carol.deliver(ask(1, 'carol 1'), ask(2, 'carol 2'))
  limit = null
  dan.deliver(ask(1, 'dan'))
  carol.emit('close')
  await sleep(0)
  assert.deepEqual(
    started.map(({ question, killed }) => [question, killed]),
    [
      ['bob', false],
      ['dan', false],
    ],
  )
})

test('a decline that reaches nobody is logged as not sent', async () => {
  const { mesh, logs, connect } = await setup({ limits: () => ({ maxUsdPerHour: 1 }) })
  /** @type {(() => void)[]} */
  const fail = []
  mesh.onAsk(() => new Promise((_, reject) => fail.push(() => reject(new Error('broken')))))
  const bob = connect().join('Bob')
  bob.deliver(ask(1))
  bob.emit('close')
  await sleep(0)
  fail[0]()
  await sleep(0)
  assert.deepEqual(
    logs.map(({ event }) => event),
    ['asker-left', 'handler-failed', 'decline-unsent'],
  )
})

test('a run that fails before it costs anything frees what was held for it', async () => {
  const { mesh, connect } = await setup({ limits: () => ({ maxUsdPerHour: 1 }) })
  /** @type {(number | null)[]} */
  const budgets = []
  mesh.onAsk(async (_peer, _question, _id, { maxBudgetUsd }) => {
    budgets.push(maxBudgetUsd)
    throw Object.assign(new Error('no claude'), { code: 'SPAWN_FAILED' })
  })
  const bob = connect().join('Bob')
  for (let n = 0; n < 3; n++) {
    bob.deliver(ask(n))
    await sleep(0)
  }
  assert.deepEqual(budgets, [1, 1, 1])
  assert.deepEqual(mesh.spend(), { usdLastHour: 0, estimated: false })
})

test('a question that is over is not sent again when a connection is replaced', async () => {
  const { mesh, connect } = await setup()
  const key = randomBytes(32)
  const older = connect(key).join('Bob')
  const answered = mesh.ask('one', { id: questionId(1) })
  older.deliver({ t: 'answer', id: questionId(1), body: 'yes' })
  await answered
  const controller = new AbortController()
  const { signal } = controller
  const abandoned = assert.rejects(mesh.ask('two', { id: questionId(2), signal }), { name: 'AbortError' })
  controller.abort()
  await abandoned
  await assert.rejects(mesh.ask('three', { signal }), { name: 'AbortError' })
  const open = mesh.ask('four', { id: questionId(4) })
  const newer = connect(key).join('Bob')
  // A reply to the one that was given up is ignored.
  newer.deliver({ t: 'answer', id: questionId(2), body: 'late' }, { t: 'answer', id: questionId(4), body: 'yes' })
  assert.equal((await open).results[0].status, 'answered')
  assert.deepEqual(
    newer.asked().map(({ id }) => id),
    [questionId(4)],
  )
})

test('ask leaves nothing listening to its signal', async () => {
  const { mesh, connect } = await setup()
  const bob = connect().join('Bob')
  const { signal } = new AbortController()
  const asking = mesh.ask('one', { id: questionId(1), signal })
  assert.equal(getEventListeners(signal, 'abort').length, 1)
  bob.deliver({ t: 'answer', id: questionId(1), body: 'yes' })
  await asking
  assert.equal(getEventListeners(signal, 'abort').length, 0)
})

test('the queue for the spending limit is bounded too, for all members together', async () => {
  const { mesh, connect } = await setup({ limits: () => ({ maxUsdPerHour: 1 }) })
  const { started, handler } = runs()
  mesh.onAsk(handler)
  const [bob, carol] = [connect().join('Bob'), connect().join('Carol')]
  bob.deliver(...many(51, (n) => ask(n)))
  carol.deliver(...many(RESPONDER_MAX_QUEUED - 50, (n) => ask(n)))
  await sleep(0)
  assert.deepEqual([reasons(bob), reasons(carol)], [[], []])
  carol.deliver(ask(99))
  await sleep(0)
  assert.deepEqual(reasons(carol), ['busy'])
  assert.equal(started.length, 1)
})

test('less than a cent left is nothing left', async () => {
  let limit = 1
  const { mesh, connect } = await setup({ limits: () => ({ maxUsdPerHour: limit }) })
  const { started, handler } = runs()
  mesh.onAsk(handler)
  const bob = connect().join('Bob')
  bob.deliver(ask(1))
  started[0].finish(0.991)
  await sleep(0)
  bob.deliver(ask(2))
  limit = 1.001
  bob.deliver(ask(3))
  await sleep(0)
  assert.deepEqual(reasons(bob), ['answer', 'rate_limited'])
  assert.equal(started[1].maxBudgetUsd, 0.01)
})

test('a run that began without a budget counts as an estimate while it runs, once there is a limit', async () => {
  /** @type {number | null} */
  let limit = null
  const { mesh, connect } = await setup({ limits: () => ({ maxUsdPerHour: limit }) })
  const { started, handler } = runs()
  mesh.onAsk(handler)
  const bob = connect().join('Bob')
  bob.deliver(ask(1), ask(2))
  limit = 2
  bob.deliver(ask(3))
  assert.deepEqual(
    started.map(({ maxBudgetUsd }) => maxBudgetUsd),
    [null, null, 0.8],
  )
})

test('a run whose cost is not known leaves the estimate in the place of its reservation', async () => {
  const { mesh, connect } = await setup({ limits: () => ({ maxUsdPerHour: 1 }) })
  /** @type {(number | null)[]} */
  const budgets = []
  mesh.onAsk(async (_peer, _question, _id, { maxBudgetUsd }) => {
    budgets.push(maxBudgetUsd)
    throw Object.assign(new Error('too slow'), { code: 'TIMEOUT', usd: null })
  })
  const bob = connect().join('Bob')
  bob.deliver(ask(1), ask(2))
  await sleep(0)
  assert.deepEqual(budgets, [1, 0.4])
  assert.deepEqual(mesh.spend(), { usdLastHour: 1.2, estimated: true })
})

test('a limit on questions counts those of the last hour, and lifts as soon as it is gone', async () => {
  /** @type {number | null} */
  let limit = null
  const { mesh, connect } = await setup({
    limits: () => ({ maxQuestionsPerMemberPerHour: limit }),
    refusalsBeforeDrop: 1,
  })
  mesh.onAsk(async () => ({ body: 'ok', meta: { usd: 0 } }))
  const bob = connect().join('Bob')
  for (const [n, next] of [null, null, 2, 3, null].entries()) {
    limit = next
    bob.deliver(ask(n))
    await sleep(0)
  }
  assert.deepEqual(reasons(bob), ['answer', 'answer', 'rate_limited', 'answer', 'answer'])
  limit = 1
  bob.deliver(ask(9))
  assert.equal(bob.ended, true)
})

test('a limit on answers at a time applies to the questions after it, and stops nothing', async () => {
  /** @type {number | null} */
  let limit = null
  const { mesh, connect } = await setup({ limits: () => ({ maxConcurrentAnswers: limit }) })
  const { started, handler } = runs()
  mesh.onAsk(handler)
  const bob = connect().join('Bob')
  bob.deliver(ask(1, '1'), ask(2, '2'), ask(3, '3'))
  limit = 2
  bob.deliver(...many(3, (n) => ask(4 + n, `${4 + n}`)))
  await sleep(0)
  assert.equal(started.length, 3)
  started[0].finish(0)
  await sleep(0)
  assert.equal(started.length, 3)
  started[1].finish(0)
  await sleep(0)
  assert.deepEqual(
    started.map(({ question }) => question),
    ['1', '2', '3', '4'],
  )
  assert.ok(started.every(({ killed }) => !killed))
  // Lifted: those that were waiting keep the limit they came under, and the new one waits behind them.
  limit = null
  bob.deliver(ask(9, '9'))
  await sleep(0)
  assert.equal(started.length, 4)
  started[2].finish(0)
  await sleep(0)
  started[3].finish(0)
  await sleep(0)
  assert.deepEqual(
    started.slice(4).map(({ question }) => question),
    ['5', '6', '9'],
  )
})

for (const how of ['closes', 'fails', 'says bye']) {
  test(`when the connection of a member ${how}, its runs are stopped and its waiting questions dropped`, async () => {
    const { mesh, logs, connect } = await setup({ limits: () => ({ maxConcurrentAnswers: 2 }) })
    const { started, handler } = runs()
    mesh.onAsk(handler)
    const [bob, carol] = [connect().join('Bob'), connect().join('Carol')]
    bob.deliver(ask(1, 'bob 1'))
    carol.deliver(ask(1, 'carol 1'))
    bob.deliver(ask(2, 'bob 2'), ask(3, 'bob 3'))
    carol.deliver(ask(2, 'carol 2'))
    if (how === 'closes') bob.emit('close')
    else if (how === 'fails') bob.emit('error', new Error('reset'))
    else bob.deliver({ t: 'bye' })
    await sleep(5)
    assert.deepEqual(
      started.map(({ question, killed }) => [question, killed]),
      [
        ['bob 1', true],
        ['carol 1', false],
        ['carol 2', false],
      ],
    )
    assert.deepEqual(bob.replies(), [])
    // Only the one that ran has a cost.
    assert.deepEqual(mesh.spend(), { usdLastHour: RESPONDER_ESTIMATED_COST_USD, estimated: true })
    assert.deepEqual(
      logs.filter(({ event }) => event === 'question-dropped').map(({ peer, id }) => [peer, id]),
      [1, 2, 3].map((n) => [fingerprint(bob.remotePublicKey), questionId(n)]),
    )
    assert.ok(!logs.some(({ event }) => event === 'handler-failed' || event === 'question-declined'))
    for (const run of started.slice(1)) run.finish(0)
    await sleep(0)
    assert.deepEqual(reasons(carol), ['answer', 'answer'])
  })
}

test('a connection that is replaced stops nothing', async () => {
  const { mesh, connect } = await setup()
  const { started, handler } = runs()
  mesh.onAsk(handler)
  const key = randomBytes(32)
  const older = connect(key).join('Bob')
  older.deliver(ask(1))
  const newer = connect(key)
  older.emit('close')
  await sleep(0)
  newer.join('Bob')
  assert.equal(started[0].killed, false)
  started[0].finish(0)
  await sleep(0)
  assert.deepEqual(reasons(newer), ['answer'])
})

test('a member that left and is back gets a reply to the question it repeats, even while the old run ends', async () => {
  const { mesh, connect } = await setup()
  /** @type {(() => void)[]} */
  const finish = []
  // Slow to stop: it ends when told to, whatever the signal says.
  mesh.onAsk((_peer, _question, _id) => {
    const n = finish.length + 1
    return new Promise((resolve) => finish.push(() => resolve({ body: `run ${n}` })))
  })
  const key = randomBytes(32)
  const before = connect(key).join('Bob')
  before.deliver(ask(1))
  before.emit('close')
  await sleep(0)
  const after = connect(key).join('Bob')
  after.deliver(ask(1))
  assert.equal(finish.length, 2)
  finish[0]()
  await sleep(0)
  assert.deepEqual(after.replies(), [])
  // The end of the old run did not make the node forget the new one.
  after.deliver(ask(1))
  assert.equal(finish.length, 2)
  finish[1]()
  await sleep(0)
  assert.deepEqual(
    after.replies().map(({ body }) => body),
    ['run 2'],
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
  assert.deepEqual(mesh.spend(), { usdLastHour: 0, estimated: false })
})

test('a question waits in the queue for as long as it takes', async () => {
  const { mesh, clock, connect } = await setup({ limits: () => ({ maxConcurrentAnswers: 1 }) })
  const { started, handler } = runs()
  mesh.onAsk(handler)
  const bob = connect().join('Bob')
  bob.deliver(ask(1), ask(2))
  await sleep(0)
  clock.now += 24 * HOUR_MS
  started[0].finish(0)
  await sleep(0)
  started[1].finish(0)
  await sleep(0)
  assert.deepEqual(reasons(bob), ['answer', 'answer'])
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
