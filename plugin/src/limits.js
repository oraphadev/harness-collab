/** The limits that protect a harness from its peers: how often they may ask, and how many jobs run at once. */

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

  /** @param {{ max: number, windowMs: number, now?: () => number }} options */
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
   * @returns {boolean}
   */
  allow(key) {
    const now = this.#now()
    const isRecent = (/** @type {number} */ time) => now - time < this.#windowMs
    for (const [stale, times] of this.#uses) {
      if (times.some(isRecent)) break
      this.#uses.delete(stale)
    }
    const recent = (this.#uses.get(key) ?? []).filter(isRecent)
    if (recent.length >= this.#max) return false
    // Deleted first, so that the key moves to the end.
    this.#uses.delete(key)
    this.#uses.set(key, [...recent, now])
    return true
  }
}

/** What was spent within a sliding window. */
export class SpendLedger {
  #windowMs
  #now
  /** Oldest first. @type {{ at: number, usd: number, estimated: boolean }[]} */
  #entries = []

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

  /** @returns {number} in USD, to the millionth: a sum of fractions must not end just below a limit it has reached */
  total() {
    return Math.round(this.#recent().reduce((sum, { usd }) => sum + usd, 0) * 1e6) / 1e6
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

/** Runs a few jobs at a time, in order, and refuses more than it can keep waiting. */
export class JobQueue {
  #concurrency
  #maxQueued
  #running = 0
  /** @type {(() => void)[]} */
  #waiting = []

  /** @param {{ concurrency: number, maxQueued: number }} options */
  constructor({ concurrency, maxQueued }) {
    this.#concurrency = concurrency
    this.#maxQueued = maxQueued
  }

  /**
   * @template T
   * @param {() => Promise<T>} fn
   * @returns {Promise<T>}
   * @throws {BusyError}
   */
  async run(fn) {
    if (this.#running < this.#concurrency) {
      this.#running++
    } else {
      if (this.#waiting.length >= this.#maxQueued) throw new BusyError()
      await new Promise((resolve) => this.#waiting.push(() => resolve(undefined)))
    }
    try {
      return await fn()
    } finally {
      // The slot goes straight to the next job, so nothing can take it in between.
      const next = this.#waiting.shift()
      if (next) next()
      else this.#running--
    }
  }
}
