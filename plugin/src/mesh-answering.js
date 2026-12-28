/**
 * The answering side of the mesh: which questions reach the handler, what the others are told, and when a peer that
 * keeps being refused is dropped. It knows peers only by public key.
 */
import { LimitError, MIN_BUDGET_USD, NO_LIMITS, QUESTIONS_REMEMBERED } from './answer-limits.js'
import {
  ANSWER_CACHE_MAX_PER_PEER,
  ANSWER_MAX_CHARS,
  QUESTION_MAX_CHARS,
  RESPONDER_ESTIMATED_COST_USD,
  RESPONDER_MAX_QUEUED,
} from './config.js'
import { fingerprint } from './identity.js'
import { BusyError, JobQueue, RateLimiter, SpendLedger } from './limits.js'

/** @typedef {import('./protocol.js').DeclineReason} DeclineReason */
/** @typedef {import('./mesh.js').PeerInfo} PeerInfo */
/** @typedef {{ ms?: number | null, usd?: number | null, turns?: number | null, redactions?: number | null }} AnswerMeta */
/** @typedef {import('./answer-limits.js').AnswerLimits} AnswerLimits */
/**
 * What a run may cost and how long it may take, where null is no limit, and the signal that it must stop. `isAwaited`
 * says whether the asker is online: a run may outlive it.
 * @typedef {{
 *   maxBudgetUsd: number | null,
 *   timeoutMs: number | null,
 *   signal: AbortSignal,
 *   isAwaited: () => boolean,
 * }} RunOptions
 */
/**
 * An error with a `usd`, a number or null when it is not known, is a run that failed after it began to cost.
 * @typedef {(peer: PeerInfo, question: string, id: string, run: RunOptions) =>
 *   Promise<{ body: string, meta?: object }>} AskHandler
 */

/**
 * @typedef {object} AnsweringOptions
 * @property {() => Partial<AnswerLimits>} limits asked for once per question, which keeps them. One that is absent or
 *   null is no limit. When it throws, nobody knows the limits, and the question is declined. Spending is for all peers
 *   together, whatever they are called: identities are cheap
 * @property {number} refusalsBeforeDrop questions too long or too many, per peer in an hour, when there is a limit on them
 * @property {number} answerCacheMs
 * @property {() => number} now
 * @property {(key: string) => PeerInfo | null} findPeer null when it is not online
 * @property {(key: string, msg: object) => boolean} send false when the peer is not online
 * @property {(key: string) => void} drop closes the peer's connection
 * @property {(entry: { event: string, [field: string]: unknown }) => void} record
 */

/** The least time between two log entries about the spend limit. */
const SPEND_LOG_INTERVAL_MS = 600_000
const HOUR_MS = 3_600_000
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

/**
 * Rounded down, so that a run never gets more than what is left. The small addition keeps a fraction such as 57.999999
 * from losing a cent.
 * @param {number} usd
 */
const wholeCents = (usd) => Math.floor(usd * 100 + 1e-6) / 100

/** Too little is left of what answering may cost in an hour. */
class SpendLimitError extends Error {
  name = 'SpendLimitError'
}

/**
 * What there is to spend at one moment. `unspentUsd` is the limit minus what was spent, and `leftUsd` also counts what
 * the runs that have not ended may cost. Null is no limit.
 * @typedef {{ usdLastHour: number, unspentUsd: number, leftUsd: number } | null} Funds
 */
/**
 * A question that is waiting or with the handler, the limits that were set when it came, and the funds by which it left
 * the queue.
 * @typedef {{
 *   key: string,
 *   id: string,
 *   limits: AnswerLimits,
 *   controller: AbortController,
 *   running: boolean,
 *   funds: Funds,
 * }} Job
 */

export class Answering {
  #peers
  #limits
  #questions
  #refusals
  #queue
  #ledger
  #spendLogs
  #replies
  /** @type {AskHandler | undefined} */
  #handler
  /** By peer and question id. Outlives a connection that is replaced, as the reply cache does. @type {Map<string, Job>} */
  #inFlight = new Map()

  /** @param {AnsweringOptions} options */
  constructor({ limits, refusalsBeforeDrop, answerCacheMs, now, ...peers }) {
    this.#peers = peers
    this.#limits = limits
    this.#questions = new RateLimiter({ max: QUESTIONS_REMEMBERED, windowMs: HOUR_MS, now })
    this.#refusals = new RateLimiter({ max: refusalsBeforeDrop, windowMs: HOUR_MS, now })
    this.#queue = new JobQueue({ maxQueued: RESPONDER_MAX_QUEUED })
    this.#ledger = new SpendLedger({ windowMs: HOUR_MS, now })
    this.#spendLogs = new RateLimiter({ max: 1, windowMs: SPEND_LOG_INTERVAL_MS, now })
    this.#replies = new ReplyCache(answerCacheMs, now)
  }

  /** @param {AskHandler} handler */
  onAsk(handler) {
    this.#handler = handler
  }

  spend() {
    return { usdLastHour: this.#ledger.total(), estimated: this.#ledger.hasEstimates() }
  }

  /**
   * Handles one question. Never rejects.
   * @param {string} key the asker
   * @param {string} id
   * @param {string} question
   * @param {object} connection identifies the connection it came on
   */
  async receive(key, id, question, connection) {
    const jobName = `${key} ${id}`
    if (this.#inFlight.has(jobName)) return
    const earlier = this.#replies.get(key, id)
    if (earlier) {
      // Once is enough for a peer whose connection was replaced. More would let it fill the buffer without reading.
      if (earlier.resentOn === connection) return
      earlier.resentOn = connection
      this.#peers.send(key, earlier.msg)
      return
    }
    const limits = this.#limitsFor(id)
    if (!limits) return this.#decline(key, id, 'responder_error')
    const { maxUsdPerHour, maxQuestionsPerMemberPerHour, maxConcurrentAnswers } = limits
    // Counted without a limit too, so that one set later knows about the last hour.
    const allowed = this.#questions.allow(key, maxQuestionsPerMemberPerHour ?? Number.POSITIVE_INFINITY)
    const refusalsCount = maxQuestionsPerMemberPerHour !== null
    if (question.length > QUESTION_MAX_CHARS) return this.#refuse(key, id, 'too_large', refusalsCount)
    if (!allowed) return this.#refuse(key, id, 'rate_limited', refusalsCount)
    // Not a refusal: the limit is shared, so reaching it is not this peer's fault alone.
    if (this.#isSpent(maxUsdPerHour, this.#funds(maxUsdPerHour))) return this.#decline(key, id, 'rate_limited')
    /** @type {Job} */
    const job = { key, id, limits, controller: new AbortController(), running: false, funds: null }
    const { signal } = job.controller
    this.#inFlight.set(jobName, job)
    try {
      const concurrency = maxConcurrentAnswers ?? Number.POSITIVE_INFINITY
      const hasRoom = () => this.#hasRoom(job)
      const answer = await this.#queue.run(() => this.#run(job, question), { concurrency, hasRoom, signal })
      if (answer && !signal.aborted) this.#reply(key, id, answer)
    } catch (error) {
      // Its asker is gone. If it is back, it has asked again, and that question gets a reply of its own.
      if (signal.aborted) return
      if (error instanceof BusyError) return this.#decline(key, id, 'busy')
      if (error instanceof SpendLimitError) return this.#decline(key, id, 'rate_limited')
      // Not the message: it may quote the question or the harness.
      const { code, name } = /** @type {{ code?: unknown, name?: unknown }} */ (error ?? {})
      this.#peers.record({ event: 'handler-failed', id, error: String(code ?? name ?? 'unknown') })
      this.#decline(key, id, 'responder_error')
    } finally {
      if (this.#inFlight.get(jobName) === job) this.#inFlight.delete(jobName)
    }
  }

  /**
   * Reads the limits, once for each question: a change in between must not get it past one of them.
   * @param {string} id
   * @returns {AnswerLimits | null} null when they cannot be told, which is logged
   */
  #limitsFor(id) {
    try {
      return { ...NO_LIMITS, ...this.#limits() }
    } catch (error) {
      if (error instanceof LimitError) this.#peers.record({ event: 'limit-invalid', id, field: error.field })
      else this.#peers.record({ event: 'marker-unreadable', id, error: String(error) })
      return null
    }
  }

  /**
   * Drops the questions of a peer that left: those waiting never run, and the handler is told to stop the others, whose
   * answers would reach nobody. With a spending limit a run goes on instead, within its budget: what a stopped one has
   * cost is not known, so a peer could get past the limit by leaving again and again.
   * @param {string} key
   */
  abandon(key) {
    for (const [jobName, job] of this.#inFlight) {
      if (job.key !== key) continue
      const { running, limits } = job
      if (running && limits.maxUsdPerHour !== null) {
        this.#peers.record({ event: 'asker-left', peer: fingerprint(key), id: job.id })
        continue
      }
      // At once: a peer that comes back may ask the same again, and must not be ignored.
      this.#inFlight.delete(jobName)
      this.#peers.record({ event: 'question-dropped', peer: fingerprint(key), id: job.id })
      job.controller.abort()
    }
  }

  /**
   * @param {Job} job
   * @param {string} question
   */
  async #run(job, question) {
    const { key, id, limits, controller, funds } = job
    const { maxUsdPerHour, maxAnswerSeconds } = limits
    const asker = this.#peers.findPeer(key)
    // The mesh has stopped, or the peer has just left and its questions are being dropped.
    if (!asker) return null
    // The answers before it in the queue may have reached the limit.
    if (this.#isSpent(maxUsdPerHour, funds)) throw new SpendLimitError()
    if (!this.#handler) throw Object.assign(new Error('no handler registered'), { code: 'NO_HANDLER' })
    const maxBudgetUsd = funds?.leftUsd ?? null
    // A run without a budget holds what it would count as if it were stopped, for a limit that is set while it runs.
    const settle = this.#ledger.reserve(maxBudgetUsd ?? RESPONDER_ESTIMATED_COST_USD)
    const timeoutMs = maxAnswerSeconds === null ? null : maxAnswerSeconds * 1000
    const { signal } = controller
    job.running = true
    /** @type {ReturnType<typeof costOf> | undefined} */
    let cost
    try {
      const { body, meta } = await this.#handler(asker, question, id, {
        maxBudgetUsd,
        timeoutMs,
        signal,
        isAwaited: () => this.#peers.findPeer(key) !== null,
      })
      cost = costOf(pickMeta(meta).usd)
      if (typeof body !== 'string') throw new TypeError('the answer body is not a string')
      return { t: 'answer', id, body: truncateAnswer(body), meta: pickMeta(meta) }
    } catch (error) {
      // A failed run costs money too, or a question made to fail would get around the limit.
      const { usd } = /** @type {{ usd?: unknown }} */ (error ?? {})
      if (usd !== undefined) cost ??= costOf(usd)
      throw error
    } finally {
      settle(cost)
    }
  }

  /**
   * Whether the next question can leave the queue: to run, or to be declined because the limit is spent. It waits while
   * the runs that have not ended hold what is left of the limit, since they may cost less.
   * The funds it goes by are kept with the job: a cost that leaves the last hour before it runs must not change the
   * decision halfway.
   * @param {Job} job
   */
  #hasRoom(job) {
    const funds = this.#funds(job.limits.maxUsdPerHour)
    job.funds = funds
    return funds === null || funds.leftUsd >= MIN_BUDGET_USD || funds.unspentUsd < MIN_BUDGET_USD
  }

  /**
   * Reads the clock once.
   * @param {number | null} limitUsd
   * @returns {Funds}
   */
  #funds(limitUsd) {
    if (limitUsd === null) return null
    const usdLastHour = this.#ledger.total()
    const atLeastNothing = (/** @type {number} */ usd) => Math.max(0, wholeCents(usd))
    return {
      usdLastHour,
      unspentUsd: atLeastNothing(limitUsd - usdLastHour),
      leftUsd: atLeastNothing(limitUsd - usdLastHour - this.#ledger.reserved()),
    }
  }

  /**
   * Whether there is a limit on what answering may cost, and what was spent leaves less of it than a run can be given.
   * @param {number | null} limitUsd
   * @param {Funds} funds
   */
  #isSpent(limitUsd, funds) {
    if (funds === null || funds.unspentUsd >= MIN_BUDGET_USD) return false
    const { usdLastHour } = funds
    if (this.#spendLogs.allow('')) this.#peers.record({ event: 'spend-limit', usdLastHour, limitUsd })
    return true
  }

  /**
   * Declines a question that is too long or one too many. A peer that keeps doing so is dropped, when refusals
   * count.
   * @param {string} key
   * @param {string} id
   * @param {'too_large' | 'rate_limited'} reason
   * @param {boolean} count
   */
  #refuse(key, id, reason, count) {
    // Silent, or a peer that never reads would fill its connection's buffer and the log.
    if (count && !this.#refusals.allow(key)) return this.#peers.drop(key)
    this.#decline(key, id, reason)
  }

  /**
   * @param {string} key
   * @param {string} id
   * @param {DeclineReason} reason
   */
  #decline(key, id, reason) {
    const isSent = this.#reply(key, id, { t: 'decline', id, reason })
    this.#peers.record({ event: isSent ? 'question-declined' : 'decline-unsent', peer: fingerprint(key), id, reason })
  }

  /**
   * @param {string} key
   * @param {string} id
   * @param {object} msg
   * @returns {boolean} false when the peer is not online
   */
  #reply(key, id, msg) {
    const isSent = this.#peers.send(key, msg)
    if (isSent) this.#replies.add(key, id, msg)
    return isSent
  }
}
