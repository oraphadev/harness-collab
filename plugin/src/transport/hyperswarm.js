// The Hyperswarm adapter: the only file that imports the network library.
import { EventEmitter } from 'node:events'
import { createRequire } from 'node:module'
import { publicKeyFromSeed } from './keys.js'

export { publicKeyFromSeed }

// Not `import`: on Node.js 20, an error thrown while that loads a CommonJS package reaches the caller, and then also
// ends the process as an unhandled rejection.
const Hyperswarm = createRequire(import.meta.url)('hyperswarm')

/** How long an ended connection may take to close cleanly before it is cut. */
const CLOSE_GRACE_MS = 1000
/** How often to look for peers again while there are none. Hyperswarm alone waits about 10 minutes. */
const REFRESH_MS = 15_000

const ignore = () => {}

/**
 * @param {any} socket a Hyperswarm connection (an encrypted duplex stream)
 * @returns {import('./index.js').Conn}
 */
function toConn(socket) {
  let ended = false
  const end = () => {
    if (ended || socket.destroying || socket.destroyed) return
    ended = true
    // The peer may never end its side: cut the connection then.
    const timer = setTimeout(() => socket.destroy(), CLOSE_GRACE_MS)
    socket.once('close', () => clearTimeout(timer))
    socket.end()
    // Keep reading, or the peer's end would never be seen by a connection with no `data` listener.
    socket.resume()
  }
  // The other side finished: finish too, so that both ends close.
  socket.on('end', end)
  // Without a listener, a socket error would end the process. A failed socket is of no further use.
  socket.on('error', () => socket.destroy())
  return {
    remotePublicKey: Buffer.from(socket.remotePublicKey),
    handshakeHash: Buffer.from(socket.handshakeHash),
    write(data) {
      if (!ended && !socket.destroying && !socket.destroyed) socket.write(data)
    },
    end,
    on(event, listener) {
      if (event !== 'data') return socket.on(event, listener)
      // After `end`, nothing more from this peer reaches the consumer.
      return socket.on('data', (/** @type {Buffer} */ chunk) => {
        if (!ended) listener(chunk)
      })
    },
  }
}

/**
 * @param {object} options
 * @param {Buffer} options.seed
 * @param {Buffer} options.topic
 * @param {number} [options.refreshMs] interval between lookups while there is no connection
 * @param {(options: { seed: Buffer }) => any} [options.createSwarm] replaces Hyperswarm, for tests
 * @returns {import('./index.js').Transport}
 */
export function createTransport({
  seed,
  topic,
  refreshMs = REFRESH_MS,
  createSwarm = (options) => new Hyperswarm(options),
}) {
  const events = new EventEmitter()
  /** @type {Map<any, import('./index.js').Conn>} */
  const open = new Map()
  /** @type {any} */
  let swarm
  /** The handle returned by `swarm.join`. @type {any} */
  let discovery
  /** @type {NodeJS.Timeout | undefined} */
  let refreshTimer
  /** @type {Promise<void> | undefined} */
  let started
  /** @type {Promise<void> | undefined} */
  let destroyed

  function stopRefreshing() {
    clearInterval(refreshTimer)
    refreshTimer = undefined
  }

  /** Repeats discovery while there is no connection: the first lookup can miss a peer that arrives just then. */
  function refreshWhileAlone() {
    if (destroyed || open.size > 0) return
    refreshTimer ??= setInterval(() => {
      // A failed lookup is retried on the next tick.
      discovery.refresh({ client: true, server: true }).catch(ignore)
    }, refreshMs)
  }

  async function announce() {
    swarm = createSwarm({ seed })
    swarm.on('connection', (/** @type {any} */ socket) => {
      if (destroyed) {
        socket.on('error', ignore)
        return socket.destroy()
      }
      const conn = toConn(socket)
      open.set(socket, conn)
      stopRefreshing()
      socket.on('close', () => {
        open.delete(socket)
        refreshWhileAlone()
      })
      events.emit('connection', conn)
    })
    try {
      discovery = swarm.join(topic, { server: true, client: true })
      refreshWhileAlone()
      await swarm.flush()
    } catch (error) {
      // Destroying during the announcement makes it fail, which is expected.
      if (destroyed) return
      stopRefreshing()
      throw error
    }
  }

  async function closeConnections() {
    const closing = [...open].map(
      ([socket, conn]) =>
        new Promise((resolve) => {
          socket.once('close', resolve)
          conn.end()
        }),
    )
    await Promise.all(closing)
  }

  async function shutDown() {
    stopRefreshing()
    if (!swarm) return
    await closeConnections()
    try {
      await swarm.destroy()
    } catch {
      // A DHT query in flight rejects with "Node was destroyed". Force the rest closed so the process can exit.
      await swarm.destroy({ force: true }).catch(ignore)
    }
  }

  return {
    publicKey: publicKeyFromSeed(seed),
    on: (event, listener) => events.on(event, listener),
    start() {
      if (destroyed) return Promise.resolve()
      started ??= announce()
      return started
    },
    destroy() {
      // Deferred so that `destroyed` is already set when connections close: none may restart the refresh timer.
      destroyed ??= Promise.resolve().then(shutDown)
      return destroyed
    },
  }
}
