/** What limits are kept with: how often a peer asked, what was spent, and how many jobs run at once. */

export class BusyError extends Error {
  name = 'BusyError'

  constructor() {
    super('too many jobs are already waiting')
  }
}

/** A sliding window per key. Refused calls do not count. */
export class RateLimiter {
  #max
  #windowMs
  #now
  /** Recent use times. The key used longest ago comes first. @type {Map<string, number[]>} */
  #uses = new Map()

  /** @param {{ max: number, windowMs: number, now?: () => number }} options `max` is also how many uses are remembered */
  constructor({ max, windowMs, now = Date.now }) {
    this.#max = max
    this.#windowMs = windowMs
    this.#now = now
  }

  /** How many keys are remembered. */
  get size() {
    return this.#uses.size
  }

  /**
   * @param {string} key
   * @param {number} [max] in place of the one of the limiter, for this call. Above it, uses are allowed but forgotten
   * @returns {boolean}
   */
  allow(key, max = this.#max) {
    const now = this.#now()
    const isRecent = (/** @type {number} */ time) => now - time < this.#windowMs
    for (const [stale, times] of this.#uses) {
      if (times.some(isRecent)) break
      this.#uses.delete(stale)
    }
    const recent = (this.#uses.get(key) ?? []).filter(isRecent)
    if (recent.length >= max) return false
    // Deleted first, so that the key moves to the end.
    this.#uses.delete(key)
    this.#uses.set(key, [...recent, now].slice(-this.#max))
    return true
  }
}

/**
 * To the millionth: a sum of fractions must not end just below a limit it has reached.
 * @param {{ usd: number }[]} amounts
 */
const sumUsd = (amounts) => Math.round(amounts.reduce((sum, { usd }) => sum + usd, 0) * 1e6) / 1e6

/** What was spent within a sliding window, and what is set aside for runs that have not ended. */
export class SpendLedger {
  #windowMs
  #now
  /** Oldest first. @type {{ at: number, usd: number, estimated: boolean }[]} */
  #entries = []
  /** @type {Set<{ usd: number }>} */
  #reservations = new Set()

  /** @param {{ windowMs: number, now?: () => number }} options */
  constructor({ windowMs, now = Date.now }) {
    this.#windowMs = windowMs
    this.#now = now
  }

  /**
   * @param {number} usd
   * @param {boolean} [estimated] whether nobody reported this cost
   */
  add(usd, estimated = false) {
    this.#entries.push({ at: this.#now(), usd, estimated })
  }

  /**
   * Sets an amount aside for a run.
   * @param {number} usd
   * @returns {(cost?: [usd: number, estimated: boolean]) => void} puts the cost of the run, if it had one, in its place
   */
  reserve(usd) {
    const reservation = { usd }
    this.#reservations.add(reservation)
    return (cost) => {
      if (this.#reservations.delete(reservation) && cost) this.add(...cost)
    }
  }

  /** @returns {number} in USD, without what is reserved */
  total() {
    return sumUsd(this.#recent())
  }

  /** @returns {number} in USD */
  reserved() {
    return sumUsd([...this.#reservations])
  }

  /** @returns {boolean} whether the total rests on any estimate */
  hasEstimates() {
    return this.#recent().some(({ estimated }) => estimated)
  }

  #recent() {
    const now = this.#now()
    this.#entries = this.#entries.filter(({ at }) => now - at < this.#windowMs)
    return this.#entries
  }
}

/** What a job waits for. @typedef {{ concurrency: number, hasRoom?: () => boolean }} JobLimits */

/**
 * Runs jobs in the order they came, and refuses more than it can keep waiting. The first one waits while as many as it
 * allows are running, or while there is no room for it, and those behind it wait too. That is looked at again when a job
 * comes, ends or leaves the queue.
 */
export class JobQueue {
  #maxQueued
  #running = 0
  /** @type {({ start: () => void } & JobLimits)[]} */
  #waiting = []

  /** @param {{ maxQueued: number }} options */
  constructor({ maxQueued }) {
    this.#maxQueued = maxQueued
  }

  /**
   * @template T
   * @param {() => Promise<T>} fn
   * @param {JobLimits & { signal?: AbortSignal }} options `concurrency` is how many may run at a time, this one
   *   included. `hasRoom` must be true when nothing is running, or the jobs would wait for ever. `signal` takes a job
   *   that is waiting out of the queue, and does nothing to one that runs
   * @returns {Promise<T>}
   * @throws {BusyError} or the reason of the signal
   */
  run(fn, { concurrency, hasRoom, signal }) {
    return new Promise((resolve, reject) => {
      const leave = () => {
        this.#waiting.splice(this.#waiting.indexOf(job), 1)
        reject(signal?.reason)
        // Those behind it may allow what it did not.
        this.#startWaiting()
      }
      const start = () => {
        signal?.removeEventListener('abort', leave)
        // At once, not in a later turn: whether there is room for the next one depends on what this one takes.
        this.#work(fn).then(resolve, reject)
      }
      const job = { start, concurrency, hasRoom }
      this.#waiting.push(job)
      this.#startWaiting()
      if (!this.#waiting.includes(job)) return
      if (this.#waiting.length > this.#maxQueued) {
        this.#waiting.pop()
        return reject(new BusyError())
      }
      signal?.addEventListener('abort', leave, { once: true })
    })
  }

  /**
   * @template T
   * @param {() => Promise<T>} fn
   * @returns {Promise<T>}
   */
  async #work(fn) {
    this.#running++
    try {
      return await fn()
    } finally {
      this.#running--
      this.#startWaiting()
    }
  }

  #startWaiting() {
    for (;;) {
      const [next] = this.#waiting
      if (!next || this.#running >= next.concurrency || next.hasRoom?.() === false) return
      this.#waiting.shift()
      next.start()
    }
  }
}
