// Answers one question before anything else is set up: can these two machines reach each other?
import { randomBytes } from 'node:crypto'
import { parseArgs } from 'node:util'
import { CONNECT_WAIT_MS, FLOOD_MAX_MESSAGES, FLOOD_WINDOW_MS, HANDSHAKE_TIMEOUT_MS } from '../config.js'
import { deriveProbeKeys, generateInvite, InviteError, parseInvite } from '../invite.js'
import { PeerLink } from '../mesh-peer.js'
import { newQuestionId } from '../protocol.js'
import { loadTransport } from '../transport/index.js'

export const summary = 'Test peer-to-peer connectivity between two machines'

export const usage = 'usage: harness-collab probe [code] [--timeout <ms>] [--json]'
/** @type {import('../cli.js').Command['parameters']} */
export const parameters = [
  ['[code]', 'The code that the other machine printed. Without it, print a new one'],
  ['--timeout <ms>', `How long to look for the other machine. Default: ${CONNECT_WAIT_MS}`],
  ['--json', 'Print one JSON object per event'],
]
const MAX_TIMER_MS = 2_147_483_647
/** How long to wait for the peer to confirm it has finished too. */
const LINGER_MS = 2000

/** @typedef {import('../transport/index.js').Conn} Conn */
/** @typedef {import('../transport/index.js').Transport} Transport */
/**
 * @typedef {{ status: 'connected', connectMs: number, roundTripMs: number }
 *   | { status: 'timeout', peerSeen: boolean }
 *   | { status: 'auth_failed' }} Outcome
 */

/**
 * @param {string[]} args
 * @returns {{ code: string | undefined, timeoutMs: number, json: boolean }}
 * @throws {TypeError} on bad usage
 */
function parse(args) {
  const { values, positionals } = parseArgs({
    args,
    options: { timeout: { type: 'string' }, json: { type: 'boolean', default: false } },
    allowPositionals: true,
  })
  if (positionals.length > 1) throw new TypeError('too many arguments')
  const timeout = values.timeout ?? String(CONNECT_WAIT_MS)
  if (!/^[1-9]\d*$/.test(timeout) || Number(timeout) > MAX_TIMER_MS) {
    throw new TypeError(`--timeout must be a positive integer of at most ${MAX_TIMER_MS}`)
  }
  return { code: positionals[0], timeoutMs: Number(timeout), json: values.json === true }
}

/**
 * Finds a peer, authenticates it as the mesh does and exchanges one ping in each direction.
 *
 * @param {Transport} transport not yet started
 * @param {Buffer} authKey
 * @param {number} timeoutMs
 * @returns {Promise<Outcome>}
 */
function meet(transport, authKey, timeoutMs) {
  return new Promise((resolve, reject) => {
    const startedAt = performance.now()
    /** Connections in progress, each with its time limit once its handshake is over. @type {Map<PeerLink, NodeJS.Timeout | undefined>} */
    const live = new Map()
    let authenticated = false
    let expired = false
    let peerSeen = false
    let settled = false
    // The deadline bounds the search. A connection already in progress has its own limits.
    const deadline = setTimeout(() => {
      expired = true
      if (live.size === 0) settle({ status: 'timeout', peerSeen })
    }, timeoutMs)

    const stop = () => {
      settled = true
      clearTimeout(deadline)
      const links = [...live.keys()]
      for (const timer of live.values()) clearTimeout(timer)
      live.clear()
      for (const link of links) link.close()
    }
    /** @param {Outcome} outcome */
    const settle = (outcome) => {
      if (settled) return
      stop()
      resolve(outcome)
    }
    /** @param {Conn} conn */
    function greet(conn) {
      if (settled) return conn.end()
      peerSeen = true
      const pingId = newQuestionId()
      let connectMs = 0
      let pingedAt = 0
      /** @type {number | undefined} */
      let roundTripMs
      let answered = false
      let saidBye = false

      const link = new PeerLink({
        conn,
        publicKey: transport.publicKey,
        authKey,
        ownerName: 'probe',
        handshakeTimeoutMs: HANDSHAKE_TIMEOUT_MS,
        flood: { max: FLOOD_MAX_MESSAGES, windowMs: FLOOD_WINDOW_MS },
        now: Date.now,
        onReady() {
          authenticated = true
          connectMs = Math.round(performance.now() - startedAt)
          limit(HANDSHAKE_TIMEOUT_MS)
          pingedAt = performance.now()
          link.send({ t: 'ask', id: pingId, body: 'ping' })
        },
        onMessage(_link, message) {
          if (message.t === 'bye' && saidBye) return link.close()
          if (message.t === 'ask' && message.body === 'ping') {
            link.send({ t: 'answer', id: message.id, body: 'pong' })
            answered = true
          } else if (message.t === 'answer' && message.id === pingId && message.body === 'pong') {
            roundTripMs ??= Math.round(performance.now() - pingedAt)
          }
          // Leave only after the peer confirms, or our answer to its ping could be lost with the connection.
          if (answered && roundTripMs !== undefined && !saidBye) {
            saidBye = true
            link.send({ t: 'bye' })
            limit(LINGER_MS)
          }
        },
        onClose(_link, reason) {
          if (!live.has(link)) return
          clearTimeout(live.get(link))
          live.delete(link)
          // It is a success if our ping came back on this connection.
          if (roundTripMs !== undefined) return settle({ status: 'connected', connectMs, roundTripMs })
          if (!link.ready && isRefusal(reason)) return settle({ status: 'auth_failed' })
          if (expired && live.size === 0) settle({ status: 'timeout', peerSeen })
        },
      })
      /** @param {number} ms */
      const limit = (ms) => {
        clearTimeout(live.get(link))
        live.set(
          link,
          setTimeout(() => link.close(), ms),
        )
      }
      live.set(link, undefined)
      link.start()
    }
    /**
     * Whether a handshake that ended for this reason means that the peer is not who we look for.
     * @param {string} [reason]
     */
    function isRefusal(reason) {
      // Nobody's fault.
      if (reason === undefined || reason === 'transport_error') return false
      // A second connection to an authenticated peer may stay silent.
      return !(reason === 'handshake_timeout' && authenticated)
    }

    transport.on('connection', greet)
    transport.start().catch((error) => {
      if (settled) return
      stop()
      reject(error)
    })
  })
}

/**
 * @param {string[]} args
 * @param {import('../cli.js').Io} io
 * @returns {Promise<number>}
 */
export async function run(args, io) {
  // The timeout covers the whole command, including the time to load the network library.
  const startedAt = performance.now()
  let options
  let secret
  let code
  try {
    options = parse(args)
    code = options.code ?? generateInvite()
    secret = parseInvite(code)
  } catch (error) {
    const { message } = /** @type {Error} */ (error)
    io.stderr.write(error instanceof InviteError ? `${message}\n` : `${message}\n${usage}\n`)
    return 2
  }
  const { timeoutMs, json } = options

  /** @param {object} event */
  const emit = (event) => io.stdout.write(`${JSON.stringify(event)}\n`)
  const printInvite = () => {
    if (json) emit({ event: 'invite', code })
    else io.stdout.write(`${code}\nOn the other machine run: harness-collab probe ${code}\n`)
  }

  let transport
  try {
    const { createTransport } = io.transport ?? (await loadTransport('hyperswarm'))
    const { topic, authKey } = deriveProbeKeys(secret)
    // A throwaway identity: probe reads and writes no state.
    transport = createTransport({ seed: randomBytes(32), topic })
    // Printed before announcing, which can be slow: the code can be sent to the other person meanwhile.
    if (options.code === undefined) printInvite()
    const remainingMs = Math.max(0, timeoutMs - (performance.now() - startedAt))
    const outcome = await meet(transport, authKey, remainingMs)

    if (outcome.status === 'connected') {
      const { connectMs, roundTripMs } = outcome
      if (json) emit({ event: 'connected', connectMs, roundTripMs })
      else io.stdout.write(`connected in ${connectMs} ms, round trip ${roundTripMs} ms\n`)
      return 0
    }
    if (outcome.status === 'timeout') {
      const { peerSeen } = outcome
      if (json) emit({ event: 'timeout', timeoutMs, peerSeen })
      const what = peerSeen ? 'peer found but the round trip did not complete' : 'no peer found'
      io.stderr.write(`${what} within ${timeoutMs} ms\n`)
    } else {
      if (json) emit({ event: 'auth_failed' })
      io.stderr.write('peer failed authentication\n')
    }
    return 1
  } catch (error) {
    const { name, message } = /** @type {Error} */ (error)
    io.stderr.write(
      name === 'DepsMissingError' || name === 'DepsLoadError' ? `${message}\n` : `probe failed: ${message}\n`,
    )
    return 1
  } finally {
    await transport?.destroy()
  }
}
