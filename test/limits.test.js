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

test('JobQueue runs `concurrency` at a time, queues up to maxQueued, then rejects with BusyError', async () => {
  const queue = new JobQueue({ concurrency: 2, maxQueued: 1 })
  const jobs = [job(), job(), job(), job()]
  const runs = jobs.slice(0, 3).map(({ run }) => queue.run(run))
  await assert.rejects(queue.run(jobs[3].run), BusyError)
  assert.deepEqual(
    jobs.map(({ state }) => state.started),
    [true, true, false, false],
  )
  jobs[0].state.finish()
  await runs[0]
  await settled()
  assert.equal(jobs[2].state.started, true)
  // Two running and none waiting: there is room for one more in the queue, not for two.
  const waiting = queue.run(async () => 'last')
  await assert.rejects(
    queue.run(async () => 'refused'),
    BusyError,
  )
  jobs[1].state.finish()
  jobs[2].state.finish()
  assert.equal(await waiting, 'last')
})

test('JobQueue passes a failure on, sync or async, and frees the slot', async () => {
  const queue = new JobQueue({ concurrency: 1, maxQueued: 0 })
  await assert.rejects(
    queue.run(() => {
      throw new Error('sync')
    }),
    /sync/,
  )
  await assert.rejects(
    queue.run(() => Promise.reject(new Error('async'))),
    /async/,
  )
  assert.equal(await queue.run(async () => 42), 42)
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
