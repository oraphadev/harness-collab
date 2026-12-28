/**
 * One connection to a peer: the handshake, and the guarantee that nothing the other side sends is seen before that is
 * complete or after the connection ended. Each side first proves that it knows the invite secret (`hello`), and says its
 * name (`intro`) only to a peer that has proved it.
 */
import { makeProof, verifyProof } from './handshake.js'
import { RateLimiter } from './limits.js'
import { createDecoder, encode } from './protocol.js'

/** @typedef {import('./protocol.js').Message} Message */
/** @typedef {Exclude<Message, { t: 'hello' | 'intro' }>} PeerMessage */

/**
 * @typedef {object} LinkOptions
 * @property {import('./transport/index.js').Conn} conn
 * @property {Buffer} publicKey ours
 * @property {Buffer} authKey
 * @property {string} ownerName
 * @property {number} handshakeTimeoutMs
 * @property {{ max: number, windowMs: number }} flood messages of any type
 * @property {() => number} now
 * @property {(link: PeerLink, name: string) => void} onReady once the handshake is complete
 * @property {(link: PeerLink, msg: PeerMessage) => void} onMessage only once ready
 * @property {(link: PeerLink, reason?: string) => void} onClose once, whichever side ended the connection. There is a
 *   reason when it failed or broke the rules
 */

export class PeerLink {
  #options
  #flood
  /** @type {NodeJS.Timeout | undefined} */
  #timer
  /** The other side has proved that it is a member. It is still nameless. */
  #verified = false
  /** The handshake is complete: whoever uses the link needs to know no more about it. */
  ready = false
  /** False as soon as either side ends the connection: from then on whatever still arrives is ignored. */
  open = true

  /** @param {LinkOptions} options */
  constructor(options) {
    this.#options = options
    this.#flood = new RateLimiter({ ...options.flood, now: options.now })
    /** The other side's public key, which the transport has verified. */
    this.key = options.conn.remotePublicKey.toString('hex')
  }

  /** Says hello and starts listening. Separate from the constructor because it may close the link at once. */
  start() {
    const { conn, publicKey, authKey, handshakeTimeoutMs } = this.#options
    conn.on('close', () => this.close())
    conn.on('error', () => this.close('transport_error'))
    if (conn.remotePublicKey.equals(publicKey)) return this.close('own_key')

    this.#timer = setTimeout(() => this.close('handshake_timeout'), handshakeTimeoutMs)
    const decode = createDecoder(
      (msg) => {
        // The rest of a chunk still arrives here after a message in it closed the connection.
        if (!this.open) return
        if (!this.#flood.allow(this.key)) return this.close('flood')
        this.#receive(msg)
      },
      (error) => this.close(error.code),
    )
    conn.on('data', (chunk) => {
      if (this.open) decode(chunk)
    })
    const proof = makeProof(authKey, conn.handshakeHash, publicKey).toString('hex')
    // Whoever finds the topic can connect and receive this, so it says nothing about who we are.
    this.send({ t: 'hello', proof })
  }

  /** @param {object} msg dropped when the connection has ended */
  send(msg) {
    if (this.open) this.#options.conn.write(encode(msg))
  }

  /** @param {string} [reason] */
  close(reason) {
    if (!this.open) return
    this.open = false
    clearTimeout(this.#timer)
    this.#options.conn.end()
    this.#options.onClose(this, reason)
  }

  /** @param {Message} msg */
  #receive(msg) {
    if (msg.t === 'hello') return this.#verify(msg.proof)
    if (!this.#verified) return this.close('not_authenticated')
    if (msg.t === 'intro') {
      if (this.ready) return this.close('repeated_intro')
      this.ready = true
      clearTimeout(this.#timer)
      return this.#options.onReady(this, msg.name)
    }
    if (!this.ready) return this.close('not_introduced')
    this.#options.onMessage(this, msg)
  }

  /** @param {string} proof */
  #verify(proof) {
    if (this.#verified) return this.close('repeated_hello')
    const { conn, authKey, ownerName } = this.#options
    if (!verifyProof(authKey, conn.handshakeHash, conn.remotePublicKey, proof)) return this.close('bad_proof')
    this.#verified = true
    this.send({ t: 'intro', name: ownerName })
  }
}
