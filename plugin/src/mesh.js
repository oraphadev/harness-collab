/**
 * The network as one harness sees it: which connections belong to members, and the questions and answers exchanged
 * with them. Everything received is hostile until its sender proves that it knows the invite secret.
 */
import { EventEmitter } from 'node:events'
import {
  ANSWER_CACHE_MS,
  FLOOD_MAX_MESSAGES,
  FLOOD_WINDOW_MS,
  HANDSHAKE_TIMEOUT_MS,
  MAX_PENDING_HANDSHAKES,
  QUESTION_MAX_CHARS,
  REFUSALS_BEFORE_DROP,
  TOUCH_INTERVAL_MS,
} from './config.js'
import { fingerprint } from './identity.js'
import { RateLimiter } from './limits.js'
import { Answering, pickMeta, truncateAnswer } from './mesh-answering.js'
import { PeerLink } from './mesh-peer.js'
import { isValidOwnerName, newQuestionId } from './protocol.js'

/** @typedef {import('./mesh-peer.js').PeerMessage} PeerMessage */
/** @typedef {import('./protocol.js').DeclineReason} DeclineReason */
/** @typedef {{ publicKey: string, name: string, fingerprint: string, label: string, newSince: string | null }} PeerInfo */
/** @typedef {import('./mesh-answering.js').AnswerMeta} AnswerMeta */
/** @typedef {import('./mesh-answering.js').AskHandler} AskHandler */
/**
 * @typedef {{ status: 'answered', body: string, meta: AnswerMeta }
 *   | { status: 'declined', reason: DeclineReason }
 *   | { status: 'left' }
 *   | { status: 'timeout' }} Outcome a peer that `left` had not replied when its connection closed
 */
/** @typedef {PeerInfo & Outcome} AskResult */

/** A member online, through its newest connection that is ready. @typedef {{ key: string, name: string, link: PeerLink }} Peer */
/**
 * A question of ours. `resend` and `settle` do nothing for a peer that was not asked or has already replied.
 * @typedef {{
 *   resend: (key: string, link: PeerLink) => void,
 *   settle: (key: string, outcome: Outcome) => void,
 *   abort: (reason: Error) => void,
 * }} Pending
 */

/** The least time between two log entries about connections refused for want of room. */
const REFUSED_LOG_INTERVAL_MS = 60_000

/** This node stopped while a question of ours was waiting for replies. */
export class MeshStoppedError extends Error {
  name = 'MeshStoppedError'
  code = 'MESH_STOPPED'

  constructor() {
    super('the mesh stopped before every peer replied')
  }
}

/** @param {string} a @param {string} b */
const compare = (a, b) => (a < b ? -1 : Number(a > b))

/**
 * Events: `peer-join` (PeerInfo, { isNew: boolean }) and `peer-leave` (PeerInfo).
 */
export class PeerMesh extends EventEmitter {
  #transport
  #authKey
  #ownerName
  #members
  #log
  #handshakeTimeoutMs
  #maxPendingHandshakes
  #flood
  #now
  #answering
  /** When a peer's registry entry may be refreshed: each time rewrites the file. */
  #touches
  #refusedLogs
  /** Open connections, ready or not, oldest first. @type {Set<PeerLink>} */
  #links = new Set()
  /** By public key. @type {Map<string, Peer>} */
  #peers = new Map()
  /** By question id. @type {Map<string, Pending>} */
  #pending = new Map()
  #started = false
  #stopped = false
  /** @type {Promise<void> | undefined} */
  #stopping

  /**
   * @param {object} options
   * @param {import('./transport/index.js').Transport} options.transport not started; the mesh owns it from here on
   * @param {Buffer} options.authKey
   * @param {string} options.ownerName
   * @param {import('./members.js').Members} options.members
   * @param {(entry: { event: string, [field: string]: unknown }) => void} [options.log]
   * @param {number} [options.handshakeTimeoutMs]
   * @param {() => Partial<import('./answer-limits.js').AnswerLimits>} [options.limits] on answering. Asked for each
   *   time, and by default there are none
   * @param {number} [options.refusalsBeforeDrop] questions too long or too many, per peer in an hour, when there is a
   *   limit on them
   * @param {{ max: number, windowMs: number }} [options.flood] messages per connection
   * @param {number} [options.maxPendingHandshakes]
   * @param {number} [options.touchIntervalMs]
   * @param {number} [options.answerCacheMs]
   * @param {() => number} [options.now] epoch milliseconds, for every limit above except the handshake timeout
   */
  constructor({
    transport,
    authKey,
    ownerName,
    members,
    log = () => {},
    handshakeTimeoutMs = HANDSHAKE_TIMEOUT_MS,
    limits = () => ({}),
    refusalsBeforeDrop = REFUSALS_BEFORE_DROP,
    flood = { max: FLOOD_MAX_MESSAGES, windowMs: FLOOD_WINDOW_MS },
    maxPendingHandshakes = MAX_PENDING_HANDSHAKES,
    touchIntervalMs = TOUCH_INTERVAL_MS,
    answerCacheMs = ANSWER_CACHE_MS,
    now = Date.now,
  }) {
    super()
    // Every peer would drop the connection, with nothing here to explain it.
    if (!isValidOwnerName(ownerName)) throw new TypeError('invalid owner name')
    this.#transport = transport
    this.#authKey = authKey
    this.#ownerName = ownerName
    this.#members = members
    this.#log = log
    this.#handshakeTimeoutMs = handshakeTimeoutMs
    this.#maxPendingHandshakes = maxPendingHandshakes
    this.#flood = flood
    this.#now = now
    this.#touches = new RateLimiter({ max: 1, windowMs: touchIntervalMs, now })
    this.#refusedLogs = new RateLimiter({ max: 1, windowMs: REFUSED_LOG_INTERVAL_MS, now })
    this.#answering = new Answering({
      limits,
      refusalsBeforeDrop,
      answerCacheMs,
      now,
      findPeer: (key) => {
        const peer = this.#peers.get(key)
        return peer ? this.#info(peer) : null
      },
      send: (key, msg) => {
        const peer = this.#peers.get(key)
        peer?.link.send(msg)
        return peer !== undefined
      },
      drop: (key) => this.#peers.get(key)?.link.close('too_many_refusals'),
      record: (entry) => this.#record(entry),
    })
  }

  async start() {
    if (this.#stopped) throw new Error('mesh is stopped')
    if (this.#started) throw new Error('mesh is already started')
    this.#started = true
    this.#transport.on('connection', (conn) => this.#accept(conn))
    await this.#transport.start()
  }

  /**
   * Says bye to every peer and gives up the questions in flight. No event is emitted from the moment it is called.
   * @param {{ leaving?: boolean }} [options] `leaving` the network for good: the peers forget this harness. Only the
   *   first call counts
   */
  stop({ leaving = false } = {}) {
    this.#stopping ??= this.#shutDown(leaving)
    return this.#stopping
  }

  /** @param {boolean} leaving */
  async #shutDown(leaving) {
    this.#stopped = true
    const bye = leaving ? { t: 'bye', left: true } : { t: 'bye' }
    for (const { link } of this.#peers.values()) link.send(bye)
    this.#peers.clear()
    for (const question of [...this.#pending.values()]) question.abort(new MeshStoppedError())
    for (const link of [...this.#links]) link.close()
    await this.#transport.destroy()
  }

  /** @returns {PeerInfo[]} */
  peers() {
    return [...this.#peers.values()].map((peer) => this.#info(peer))
  }

  /** What answering has cost in the last hour, and whether that rests on any estimate. */
  spend() {
    return this.#answering.spend()
  }

  /** @param {AskHandler} handler */
  onAsk(handler) {
    this.#answering.onAsk(handler)
  }

  /**
   * Asks every peer online and resolves when each has replied or left, or at `timeoutMs` if there is one.
   * When `signal` says that nobody waits for the answers any more, it rejects with the reason, and the question is not
   * sent again.
   * @param {string} question
   * @param {{ id?: string, timeoutMs?: number, signal?: AbortSignal }} [options] `id` for a caller that must know it beforehand
   * @returns {Promise<{ id: string, results: AskResult[] }>} results ordered by name, then fingerprint
   * @throws {RangeError | TypeError | MeshStoppedError}
   */
  async ask(question, { id = newQuestionId(), timeoutMs, signal } = {}) {
    if (typeof question !== 'string' || question === '') throw new TypeError('the question must be a non-empty string')
    if (question.length > QUESTION_MAX_CHARS) {
      throw new RangeError(`the question is longer than ${QUESTION_MAX_CHARS} characters`)
    }
    const asked = this.peers().sort((a, b) => compare(a.name, b.name) || compare(a.fingerprint, b.fingerprint))
    if (asked.length === 0) return { id, results: [] }

    const waiting = new Set(asked.map(({ publicKey }) => publicKey))
    /** @type {Map<string, Outcome>} */
    const outcomes = new Map()
    const message = { t: 'ask', id, body: question }
    signal?.throwIfAborted()
    /** @type {NodeJS.Timeout | undefined} */
    let timer
    /** @type {() => void} */
    let giveUp = () => {}
    const settled = new Promise((resolve, reject) => {
      if (timeoutMs !== undefined) timer = setTimeout(resolve, timeoutMs)
      giveUp = () => reject(signal?.reason)
      signal?.addEventListener('abort', giveUp, { once: true })
      this.#pending.set(id, {
        abort: reject,
        resend(key, link) {
          if (waiting.has(key)) link.send(message)
        },
        settle(key, outcome) {
          if (!waiting.delete(key)) return
          outcomes.set(key, outcome)
          if (waiting.size === 0) resolve(undefined)
        },
      })
      for (const key of waiting) this.#peers.get(key)?.link.send(message)
    })
    try {
      await settled
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener('abort', giveUp)
      this.#pending.delete(id)
    }
    /** @returns {Outcome} */
    const outcomeOf = (/** @type {string} */ key) => outcomes.get(key) ?? { status: 'timeout' }
    return { id, results: asked.map((info) => ({ ...info, ...outcomeOf(info.publicKey) })) }
  }

  // Connections

  /** @param {import('./transport/index.js').Conn} conn */
  #accept(conn) {
    if (this.#stopped || !this.#hasRoomForHandshake()) {
      conn.on('error', () => {})
      return conn.end()
    }
    const link = new PeerLink({
      conn,
      publicKey: this.#transport.publicKey,
      authKey: this.#authKey,
      ownerName: this.#ownerName,
      handshakeTimeoutMs: this.#handshakeTimeoutMs,
      flood: this.#flood,
      now: this.#now,
      onReady: (link, name) => this.#joined(link, name),
      onMessage: (link, msg) => this.#receive(link, msg),
      onClose: (link, reason) => this.#closed(link, reason),
    })
    this.#links.add(link)
    link.start()
  }

  #hasRoomForHandshake() {
    const pending = [...this.#links].filter(({ ready }) => !ready).length
    if (pending < this.#maxPendingHandshakes) return true
    if (this.#refusedLogs.allow('')) this.#record({ event: 'connection-refused', reason: 'too_many_handshakes' })
    return false
  }

  /**
   * @param {PeerLink} link
   * @param {string} [reason]
   */
  #closed(link, reason) {
    this.#links.delete(link)
    if (reason) this.#record({ event: 'connection-closed', peer: fingerprint(link.key), reason })
    // Deferred: Hyperswarm hands over the replacement of a connection while that one is emitting `close`.
    queueMicrotask(() => this.#leaveIfUnreachable(link.key))
  }

  /**
   * A peer with another connection still authenticating stays, for at most the handshake timeout: that connection is
   * the replacement of the one that closed.
   * @param {string} key
   */
  #leaveIfUnreachable(key) {
    const peer = this.#peers.get(key)
    if (!peer || peer.link.open) return
    for (const link of this.#links) if (link.key === key) return
    this.#leave(peer)
  }

  /**
   * @param {PeerLink} link the current one of its peer: any other is closed
   * @param {PeerMessage} msg
   */
  #receive(link, msg) {
    const peer = this.#peers.get(link.key)
    if (!peer) return
    if (msg.t === 'bye') {
      // A session that ended is no reason to forget who this is: it would come back as somebody new.
      this.#leave(peer, { forget: msg.left === true })
      return link.close()
    }
    if (this.#touches.allow(peer.key)) this.#registry(() => this.#members.touch(peer.key), undefined)
    if (msg.t === 'ask') {
      this.#answering.receive(peer.key, msg.id, msg.body, link)
    } else if (msg.t === 'answer') {
      const outcome = {
        status: /** @type {const} */ ('answered'),
        body: truncateAnswer(msg.body),
        meta: pickMeta(msg.meta),
      }
      this.#pending.get(msg.id)?.settle(peer.key, outcome)
    } else {
      this.#pending.get(msg.id)?.settle(peer.key, { status: 'declined', reason: msg.reason })
    }
  }

  // Membership

  /**
   * @param {PeerLink} link
   * @param {string} name
   */
  #joined(link, name) {
    const { key } = link
    const known = this.#peers.get(key)
    // The transport keeps the newest connection, whatever order they become ready in.
    const links = [...this.#links]
    if (known && links.indexOf(known.link) > links.indexOf(link)) return link.close()
    // A peer that cannot be looked up is announced as new, which is the cautious side.
    const isOnline = (/** @type {string} */ other) => this.#peers.has(other)
    const observe = () => this.#members.observe({ publicKey: key, name }, { isOnline })
    const { isNew } = this.#registry(observe, { isNew: true })
    if (!known) {
      const peer = { key, name, link }
      this.#peers.set(key, peer)
      this.#announce('peer-join', this.#info(peer), { isNew })
      return
    }
    const replaced = known.link
    known.link = link
    known.name = name
    replaced.close()
    // Whatever was in transit on the old connection is lost. The peer does not run a question twice.
    for (const question of this.#pending.values()) question.resend(key, link)
  }

  /**
   * @param {Peer} peer
   * @param {{ forget?: boolean }} [options] `forget` also removes it from the registry
   */
  #leave(peer, { forget = false } = {}) {
    const info = this.#info(peer)
    this.#peers.delete(peer.key)
    if (forget) this.#registry(() => this.#members.remove(peer.key), undefined)
    for (const question of [...this.#pending.values()]) question.settle(peer.key, { status: 'left' })
    this.#answering.abandon(peer.key)
    this.#announce('peer-leave', info)
  }

  /**
   * @param {Peer} peer
   * @returns {PeerInfo}
   */
  #info({ key, name }) {
    const print = fingerprint(key)
    return {
      publicKey: key,
      name,
      fingerprint: print,
      // As `Members.label`, but right even when the registry could not be written.
      label: `${name}'s harness [${print}]`,
      newSince: this.#registry(() => this.#members.newSince(key), null),
    }
  }

  // Failures that must stay outside the mesh

  /**
   * The registry is a file that may be gone (a disconnect removes it) or unwritable.
   * @template T
   * @param {() => T} operation
   * @param {T} fallback
   * @returns {T}
   */
  #registry(operation, fallback) {
    try {
      return operation()
    } catch (error) {
      this.#record({ event: 'registry-failed', error: String(error) })
      return fallback
    }
  }

  /**
   * @param {'peer-join' | 'peer-leave'} event
   * @param {unknown[]} args
   */
  #announce(event, ...args) {
    if (this.#stopped) return
    try {
      this.emit(event, ...args)
    } catch (error) {
      // Not the peer's fault: thrown further, it would close the connection.
      this.#record({ event: 'listener-failed', error: String(error) })
    }
  }

  /** @param {{ event: string, [field: string]: unknown }} entry */
  async #record(entry) {
    try {
      await this.#log(entry)
    } catch {
      // A log that cannot be written must not take the network down.
    }
  }
}
