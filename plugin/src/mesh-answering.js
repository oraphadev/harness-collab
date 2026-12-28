/**
 * The answering side of the mesh: which questions reach the handler, what the others are told, and when a peer that
 * keeps being refused is dropped. It knows peers only by public key.
 */
import {
  ANSWER_CACHE_MAX_PER_PEER,
  ANSWER_MAX_CHARS,
  ASK_TIMEOUT_MS,
  QUESTION_MAX_CHARS,
  RESPONDER_ESTIMATED_COST_USD,
} from './config.js'
import { fingerprint } from './identity.js'
import { BusyError, JobQueue, RateLimiter, SpendLedger } from './limits.js'

/** @typedef {import('./protocol.js').DeclineReason} DeclineReason */
/** @typedef {import('./mesh.js').PeerInfo} PeerInfo */
/** @typedef {{ ms?: number | null, usd?: number | null, turns?: number | null, redactions?: number | null }} AnswerMeta */
/**
 * An error with a `usd`, a number or null when it is not known, is a run that failed after it began to cost. `spentUsd`
 * is what answering has cost in the last hour.
 * @typedef {(peer: PeerInfo, question: string, id: string, spentUsd: number) =>
 *   Promise<{ body: string, meta?: object }>} AskHandler
 */

/**
 * @typedef {object} AnsweringOptions
 * @property {{ max: number, windowMs: number }} rateLimit per peer
 * @property {number} refusalsBeforeDrop questions over a limit, per peer, within the window of the rate limit
 * @property {{ concurrency: number, maxQueued: number }} queue
 * @property {{ maxUsd: () => number | null, windowMs: number }} spend for all peers together, whatever they are called:
 *   identities are cheap. The limit is asked for each time, and null is none
 * @property {number} answerCacheMs
 * @property {() => number} now
 * @property {(key: string) => PeerInfo | null} findPeer null when it is not online
 * @property {(key: string, msg: object) => boolean} send false when the peer is not online
 * @property {(key: string) => void} drop closes the peer's connection
 * @property {(entry: { event: string, [field: string]: unknown }) => void} record
 */

/** The least time between two log entries about the spend limit. */
const SPEND_LOG_INTERVAL_MS = 600_000
const TRUNCATED = '\n[truncated]'
const META_KEYS = /** @type {const} */ (['ms', 'usd', 'turns', 'redactions'])

/** @param {string} body */
export function truncateAnswer(body) {
  if (body.length <= ANSWER_MAX_CHARS) return body
  return body.slice(0, ANSWER_MAX_CHARS - TRUNCATED.length) + TRUNCATED
}

/**
 * @param {object} [meta] its keys may be text from another machine: only the known ones are read
 * @returns {AnswerMeta}
 */
export function pickMeta(meta = {}) {
  /** @type {AnswerMeta} */
  const picked = {}
  for (const key of META_KEYS) {
    const value = /** @type {Record<string, unknown> | null} */ (meta)?.[key]
    if (value === null || (typeof value === 'number' && Number.isFinite(value))) picked[key] = value
  }
  return picked
}

/**
 * `resentOn` is the last connection it was sent again on.
 * @typedef {{ msg: object, at: number, resentOn?: object }} Reply
 */

/** Recent replies per peer, for a peer that repeats a question because its connection was replaced. */
class ReplyCache {
  #ttlMs
  #now
  /** By public key, then question id, oldest first. @type {Map<string, Map<string, Reply>>} */
  #replies = new Map()

  /**
   * @param {number} ttlMs
   * @param {() => number} now
   */
  constructor(ttlMs, now) {
    this.#ttlMs = ttlMs
    this.#now = now
  }

  /**
   * @param {string} key
   * @param {string} id
   * @returns {Reply | undefined}
   */
  get(key, id) {
    const reply = this.#replies.get(key)?.get(id)
    return reply && this.#now() - reply.at < this.#ttlMs ? reply : undefined
  }

  /**
   * @param {string} key
   * @param {string} id
   * @param {object} msg
   */
  add(key, id, msg) {
    this.#dropExpired()
    const own = this.#replies.get(key) ?? new Map()
    own.delete(id)
    own.set(id, { msg, at: this.#now() })
    if (own.size > ANSWER_CACHE_MAX_PER_PEER) own.delete(own.keys().next().value)
    this.#replies.set(key, own)
  }

  #dropExpired() {
    const now = this.#now()
    for (const [key, own] of this.#replies) {
      for (const [id, { at }] of own) if (now - at >= this.#ttlMs) own.delete(id)
      if (own.size === 0) this.#replies.delete(key)
    }
  }
}

/**
 * @param {unknown} usd what a run reported. Anything but a cost counts as an estimate
 * @returns {[usd: number, estimated: boolean]}
 */
const costOf = (usd) =>
  typeof usd === 'number' && Number.isFinite(usd) && usd >= 0 ? [usd, false] : [RESPONDER_ESTIMATED_COST_USD, true]

/** The answers of the last hour have cost as much as they may. */
class SpendLimitError extends Error {
  name = 'SpendLimitError'
}

export class Answering {
  #peers
  #now
  #limiter
  #refusals
  #queue
  #ledger
  #maxUsd
  #spendLogs
  #replies
  /** @type {AskHandler | undefined} */
  #handler
  /** Questions waiting or with the handler. Outlives connections, as the reply cache does. @type {Set<string>} */
  #inFlight = new Set()

  /** @param {AnsweringOptions} options */
  constructor({ rateLimit, refusalsBeforeDrop, queue, spend, answerCacheMs, now, ...peers }) {
    this.#peers = peers
    this.#now = now
    this.#limiter = new RateLimiter({ ...rateLimit, now })
    this.#refusals = new RateLimiter({ max: refusalsBeforeDrop, windowMs: rateLimit.windowMs, now })
    this.#queue = new JobQueue(queue)
    this.#ledger = new SpendLedger({ windowMs: spend.windowMs, now })
    this.#maxUsd = spend.maxUsd
    this.#spendLogs = new RateLimiter({ max: 1, windowMs: SPEND_LOG_INTERVAL_MS, now })
    this.#replies = new ReplyCache(answerCacheMs, now)
  }

  /** @param {AskHandler} handler */
  onAsk(handler) {
    this.#handler = handler
  }

  spend() {
    const estimated = this.#ledger.hasEstimates()
    return { usdLastHour: this.#ledger.total(), limitUsd: this.#maxUsd(), estimated }
  }

  /**
   * Handles one question. Never rejects.
   * @param {string} key the asker
   * @param {string} id
   * @param {string} question
   * @param {object} connection identifies the connection it came on
   */
  async receive(key, id, question, connection) {
    const job = `${key} ${id}`
    if (this.#inFlight.has(job)) return
    const earlier = this.#replies.get(key, id)
    if (earlier) {
      // Once is enough for a peer whose connection was replaced. More would let it fill the buffer without reading.
      if (earlier.resentOn === connection) return
      earlier.resentOn = connection
      this.#peers.send(key, earlier.msg)
      return
    }
    const allowed = this.#limiter.allow(key)
    if (question.length > QUESTION_MAX_CHARS) return this.#refuse(key, id, 'too_large')
    if (!allowed) return this.#refuse(key, id, 'rate_limited')
    // Not a refusal: the limit is shared, so reaching it is not this peer's fault alone.
    if (this.#isSpent()) return this.#decline(key, id, 'rate_limited')
    this.#inFlight.add(job)
    const askedAt = this.#now()
    try {
      const answer = await this.#queue.run(() => this.#run(key, id, question, askedAt))
      if (answer) this.#reply(key, id, answer)
    } catch (error) {
      if (error instanceof BusyError) return this.#decline(key, id, 'busy')
      if (error instanceof SpendLimitError) return this.#decline(key, id, 'rate_limited')
      // Not the message: it may quote the question or the harness.
      const { code, name } = /** @type {{ code?: unknown, name?: unknown }} */ (error ?? {})
      this.#peers.record({ event: 'handler-failed', id, error: String(code ?? name ?? 'unknown') })
      this.#decline(key, id, 'responder_error')
    } finally {
      this.#inFlight.delete(job)
    }
  }

  /**
   * @param {string} key
   * @param {string} id
   * @param {string} question
   * @param {number} askedAt
   */
  async #run(key, id, question, askedAt) {
    const asker = this.#peers.findPeer(key)
    // It left while the question was waiting: an answer would cost money and reach nobody.
    if (!asker) return null
    // So did an asker that waited as long as anyone does.
    if (this.#now() - askedAt > ASK_TIMEOUT_MS) throw new BusyError()
    // The answers before it in the queue may have reached the limit.
    if (this.#isSpent()) throw new SpendLimitError()
    if (!this.#handler) throw Object.assign(new Error('no handler registered'), { code: 'NO_HANDLER' })
    let answer
    try {
      answer = await this.#handler(asker, question, id, this.#ledger.total())
    } catch (error) {
      // A failed run costs money too, or a question made to fail would get around the limit.
      const { usd } = /** @type {{ usd?: unknown }} */ (error ?? {})
      if (usd !== undefined) this.#ledger.add(...costOf(usd))
      throw error
    }
    const { body, meta } = answer
    this.#ledger.add(...costOf(pickMeta(meta).usd))
    if (typeof body !== 'string') throw new TypeError('the answer body is not a string')
    return { t: 'answer', id, body: truncateAnswer(body), meta: pickMeta(meta) }
  }

  /** Whether there is a limit on what answering may cost, and it is reached. */
  #isSpent() {
    const { usdLastHour, limitUsd } = this.spend()
    if (limitUsd === null || usdLastHour < limitUsd) return false
    if (this.#spendLogs.allow('')) this.#peers.record({ event: 'spend-limit', usdLastHour, limitUsd })
    return true
  }

  /**
   * Declines a question that broke a limit. A peer that keeps doing so is dropped.
   * @param {string} key
   * @param {string} id
   * @param {'too_large' | 'rate_limited'} reason
   */
  #refuse(key, id, reason) {
    // Silent, or a peer that never reads would fill its connection's buffer and the log.
    if (!this.#refusals.allow(key)) return this.#peers.drop(key)
    this.#decline(key, id, reason)
  }

  /**
   * @param {string} key
   * @param {string} id
   * @param {DeclineReason} reason
   */
  #decline(key, id, reason) {
    this.#peers.record({ event: 'question-declined', peer: fingerprint(key), id, reason })
    this.#reply(key, id, { t: 'decline', id, reason })
  }

  /**
   * @param {string} key
   * @param {string} id
   * @param {object} msg
   */
  #reply(key, id, msg) {
    if (this.#peers.send(key, msg)) this.#replies.add(key, id, msg)
  }
}
