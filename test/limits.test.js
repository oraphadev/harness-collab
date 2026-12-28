import assert from 'node:assert/strict'
import { test } from 'node:test'
import { BusyError, JobQueue, RateLimiter, SpendLedger } from '../plugin/src/limits.js'

/** A job that ends when told to. */
function job() {
  const state = { started: false, finish: () => {} }
  const run = () => {
    state.started = true
    return new Promise((resolve) => {
      state.finish = () => resolve(undefined)
    })
  }
  return { state, run }
}

const settled = () => new Promise((resolve) => setImmediate(resolve))

test('RateLimiter allows max per window per key and recovers after the window', () => {
  let clock = 1000
  const limiter = new RateLimiter({ max: 2, windowMs: 100, now: () => clock })
  assert.equal(limiter.allow('a'), true)
  clock += 60
  assert.equal(limiter.allow('a'), true)
  assert.equal(limiter.allow('a'), false)
  assert.equal(limiter.allow('b'), true)
  clock += 39
  assert.equal(limiter.allow('a'), false)
  // The window slides: only the first use has expired.
  clock += 1
  assert.equal(limiter.allow('a'), true)
  assert.equal(limiter.allow('a'), false)
})

test('RateLimiter forgets keys whose window has expired and keeps the others', () => {
  let clock = 0
  const limiter = new RateLimiter({ max: 2, windowMs: 100, now: () => clock })
  limiter.allow('kept')
  for (let i = 0; i < 50; i++) limiter.allow(`key-${i}`)
  clock = 99
  limiter.allow('kept')
  assert.equal(limiter.size, 51)
  clock = 150
  limiter.allow('new')
  assert.equal(limiter.size, 2)
  assert.equal(limiter.allow('kept'), true)
  assert.equal(limiter.allow('kept'), false)
})

test('RateLimiter takes another limit for one call, and remembers no more than its own', () => {
  let clock = 0
  const limiter = new RateLimiter({ max: 3, windowMs: 100, now: () => clock })
  for (; clock < 10; clock++) assert.equal(limiter.allow('a', Number.POSITIVE_INFINITY), true)
  assert.equal(limiter.allow('a', 1), false)
  assert.equal(limiter.allow('a'), false)
  // The three it remembers are from 7, 8 and 9.
  clock = 107
  assert.equal(limiter.allow('a', 2), false)
  assert.equal(limiter.allow('a', 3), true)
})

test('JobQueue runs `concurrency` at a time, queues up to maxQueued, then rejects with BusyError', async () => {
  const queue = new JobQueue({ maxQueued: 1 })
  const two = { concurrency: 2 }
  const jobs = [job(), job(), job(), job()]
  const runs = jobs.slice(0, 3).map(({ run }) => queue.run(run, two))
  await assert.rejects(queue.run(jobs[3].run, two), BusyError)
  assert.deepEqual(
    jobs.map(({ state }) => state.started),
    [true, true, false, false],
  )
  jobs[0].state.finish()
  await runs[0]
  await settled()
  assert.equal(jobs[2].state.started, true)
  // Two running and none waiting: there is room for one more in the queue, not for two.
  const waiting = queue.run(async () => 'last', two)
  await assert.rejects(
    queue.run(async () => 'refused', two),
    BusyError,
  )
  jobs[1].state.finish()
  jobs[2].state.finish()
  assert.equal(await waiting, 'last')
})

test('JobQueue passes a failure on, sync or async, and frees the slot', async () => {
  const queue = new JobQueue({ maxQueued: 0 })
  const one = { concurrency: 1 }
  await assert.rejects(
    queue.run(() => {
      throw new Error('sync')
    }, one),
    /sync/,
  )
  await assert.rejects(
    queue.run(() => Promise.reject(new Error('async')), one),
    /async/,
  )
  assert.equal(await queue.run(async () => 42, one), 42)
})

test('JobQueue goes by what each job allows, and nothing overtakes', async () => {
  const queue = new JobQueue({ maxQueued: 5 })
  const jobs = Array.from({ length: 5 }, job)
  const started = () => jobs.map(({ state }) => Number(state.started)).join('')
  let room = false
  const none = { concurrency: Number.POSITIVE_INFINITY }
  const runs = [none, { concurrency: 1 }, { concurrency: 3 }, { ...none, hasRoom: () => room }, none].map((limits, i) =>
    queue.run(jobs[i].run, limits),
  )
  // The third could run beside the first, and the last beside anything, but the second is before them.
  assert.equal(started(), '10000')
  jobs[0].state.finish()
  await settled()
  assert.equal(started(), '11100')
  jobs[1].state.finish()
  await settled()
  assert.equal(started(), '11100')
  room = true
  jobs[2].state.finish()
  await settled()
  assert.equal(started(), '11111')
  for (const { state } of jobs) state.finish()
  await Promise.all(runs)
})

test('JobQueue takes a job that is waiting out of the queue when its signal says so', async () => {
  const queue = new JobQueue({ maxQueued: 1 })
  const [first, dropped, next] = [job(), job(), job()]
  const controller = new AbortController()
  const running = queue.run(first.run, { concurrency: 1, signal: controller.signal })
  const waiting = queue.run(dropped.run, { concurrency: 1, signal: controller.signal })
  controller.abort()
  await assert.rejects(waiting, { name: 'AbortError' })
  // Its place is free, and the job that runs keeps its own.
  const last = queue.run(next.run, { concurrency: 1 })
  await settled()
  assert.deepEqual([dropped.state.started, next.state.started], [false, false])
  first.state.finish()
  await running
  await settled()
  assert.equal(next.state.started, true)
  next.state.finish()
  await last
})

test('JobQueue looks at the next job when the one before it leaves the queue', async () => {
  const queue = new JobQueue({ maxQueued: 2 })
  const [running, first, next] = [job(), job(), job()]
  const controller = new AbortController()
  const none = { concurrency: Number.POSITIVE_INFINITY }
  const runs = [queue.run(running.run, none)]
  const leaves = assert.rejects(queue.run(first.run, { concurrency: 1, signal: controller.signal }))
  runs.push(queue.run(next.run, none))
  assert.equal(next.state.started, false)
  controller.abort()
  assert.equal(next.state.started, true)
  await leaves
  assert.equal(first.state.started, false)
  running.state.finish()
  next.state.finish()
  await Promise.all(runs)
})

test('SpendLedger puts the cost of a run in the place of what was reserved for it', () => {
  const ledger = new SpendLedger({ windowMs: 100, now: () => 0 })
  const settle = [ledger.reserve(0.1), ledger.reserve(0.2), ledger.reserve(1)]
  assert.deepEqual([ledger.total(), ledger.reserved()], [0, 1.3])
  settle[2]([0.6, true])
  assert.deepEqual([ledger.total(), ledger.reserved(), ledger.hasEstimates()], [0.6, 0.3, true])
  settle[2]([0.6, true])
  // Nothing ran.
  settle[0]()
  assert.deepEqual([ledger.total(), ledger.reserved()], [0.6, 0.2])
})

test('SpendLedger adds up what was spent within the window', () => {
  let clock = 1000
  const ledger = new SpendLedger({ windowMs: 100, now: () => clock })
  assert.equal(ledger.total(), 0)
  ledger.add(0.1)
  clock += 60
  ledger.add(0.2)
  // Not 0.30000000000000004.
  assert.equal(ledger.total(), 0.3)
  clock += 40
  assert.equal(ledger.total(), 0.2)
  clock += 60
  assert.equal(ledger.total(), 0)
})

test('SpendLedger says whether anything within the window is an estimate', () => {
  let clock = 1000
  const ledger = new SpendLedger({ windowMs: 100, now: () => clock })
  assert.equal(ledger.hasEstimates(), false)
  ledger.add(0.6, true)
  clock += 60
  ledger.add(0.2)
  assert.equal(ledger.hasEstimates(), true)
  clock += 40
  assert.equal(ledger.hasEstimates(), false)
})
