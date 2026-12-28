// An in-process transport with the behavior of the real one, for tests.
import { randomBytes } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { publicKeyFromSeed } from './keys.js'

/** @typedef {import('./index.js').TransportModule} TransportModule */

const HANDSHAKE_HASH_BYTES = 64

/** One end of a connection. Delivery is always asynchronous and in order. */
class MemoryConn extends EventEmitter {
  /** @type {Buffer[]} */
  #inbox = []
  /** Nothing more can be written. */
  #ending = false
  #closed = false
  /** @type {MemoryConn} */
  peer = this

  /**
   * @param {Buffer} remotePublicKey
   * @param {Buffer} handshakeHash
   */
  constructor(remotePublicKey, handshakeHash) {
    super()
    this.remotePublicKey = remotePublicKey
    this.handshakeHash = handshakeHash
    this.on('newListener', (event) => {
      if (event === 'data') setImmediate(() => this.#flush())
    })
  }

  /** @param {string} data */
  write(data) {
    if (this.#ending || this.#closed) return
    const chunk = Buffer.from(data)
    setImmediate(() => this.peer.#receive(chunk))
  }

  end() {
    if (this.#ending || this.#closed) return
    this.#ending = true
    // Queued after the pending writes, so they arrive first.
    setImmediate(() => {
      this.peer.#close()
      this.#close()
    })
  }

  /** @param {Buffer} chunk */
  #receive(chunk) {
    if (this.#ending || this.#closed) return
    this.#inbox.push(chunk)
    this.#flush()
  }

  #flush() {
    while (!this.#ending && this.#inbox.length > 0 && this.listenerCount('data') > 0)
      this.emit('data', this.#inbox.shift())
  }

  #close() {
    if (this.#closed) return
    this.#closed = true
    this.emit('close')
  }
}

/**
 * @typedef {object} Node
 * @property {Buffer} publicKey
 * @property {string} topic
 * @property {(conn: MemoryConn) => void} accept
 */

/**
 * An isolated network: its transports only find each other.
 * @param {{ duplicateConnections?: boolean }} [options] two connections per pair, as Hyperswarm can do
 * @returns {TransportModule}
 */
export function createMemoryHub({ duplicateConnections = false } = {}) {
  /** @type {Set<Node>} */
  const announced = new Set()

  /**
   * @param {Node} a
   * @param {Node} b
   */
  function connect(a, b) {
    const hash = randomBytes(HANDSHAKE_HASH_BYTES)
    const atA = new MemoryConn(b.publicKey, hash)
    const atB = new MemoryConn(a.publicKey, hash)
    atA.peer = atB
    atB.peer = atA
    setImmediate(() => {
      a.accept(atA)
      b.accept(atB)
    })
  }

  return {
    publicKeyFromSeed,
    createTransport({ seed, topic }) {
      const events = new EventEmitter()
      /** @type {Set<MemoryConn>} */
      const conns = new Set()
      /** @type {Promise<void> | undefined} */
      let destroyed
      /** @type {Node} */
      const node = {
        publicKey: publicKeyFromSeed(seed),
        topic: topic.toString('hex'),
        accept(conn) {
          if (destroyed) return conn.end()
          conns.add(conn)
          conn.on('close', () => conns.delete(conn))
          events.emit('connection', conn)
        },
      }

      return {
        publicKey: node.publicKey,
        on: (event, listener) => events.on(event, listener),
        async start() {
          if (destroyed || announced.has(node)) return
          for (const other of announced) {
            if (other.topic !== node.topic || other.publicKey.equals(node.publicKey)) continue
            for (let i = 0; i < (duplicateConnections ? 2 : 1); i++) connect(node, other)
          }
          announced.add(node)
        },
        destroy() {
          destroyed ??= (async () => {
            announced.delete(node)
            await Promise.all(
              [...conns].map(
                (conn) =>
                  new Promise((resolve) => {
                    conn.once('close', resolve)
                    conn.end()
                  }),
              ),
            )
          })()
          return destroyed
        },
      }
    },
  }
}

/** The hub behind `loadTransport('memory')`: one per process. */
export const defaultHub = createMemoryHub()
