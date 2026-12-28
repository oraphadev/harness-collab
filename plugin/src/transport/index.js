// The transport contract, and the only way commands obtain a transport.

/**
 * One authenticated and encrypted stream to one peer. Data received before a `data` listener is attached is kept.
 * @typedef {object} Conn
 * @property {Buffer} remotePublicKey
 * @property {Buffer} handshakeHash equal on both ends, unique per connection
 * @property {(data: string) => void} write does nothing once the connection is closing
 * @property {() => void} end closes both ends after delivering what was written, cutting the connection if the peer
 *   does not cooperate. No `data` is emitted on this end once it is called
 * @property {(event: 'data'|'close'|'error', listener: (value?: any) => void) => unknown} on
 */

/**
 * @typedef {object} Transport
 * @property {Buffer} publicKey 32 bytes, determined by the seed
 * @property {() => Promise<void>} start resolves once announced on the topic, with no time bound of its own
 * @property {() => Promise<void>} destroy closes every connection; safe to call more than once
 * @property {(event: 'connection', listener: (conn: Conn) => void) => unknown} on
 */

/**
 * @typedef {object} TransportModule
 * @property {(options: { seed: Buffer, topic: Buffer, refreshMs?: number }) => Transport} createTransport opens
 *   nothing before `start`. `refreshMs` sets how often a network with no connection looks for peers again
 * @property {(seed: Buffer) => Buffer} publicKeyFromSeed
 */

export class DepsMissingError extends Error {
  name = 'DepsMissingError'
  code = 'DEPS_MISSING'

  /** @param {unknown} cause */
  constructor(cause) {
    super('Runtime dependencies are missing. Run: harness-collab setup', { cause })
  }
}

const MAX_REASON_CHARS = 200

/** The dependency is there and cannot be used, as when it has no build for this platform. `setup` may not help. */
export class DepsLoadError extends Error {
  name = 'DepsLoadError'
  code = 'DEPS_LOAD_FAILED'

  /** @param {unknown} cause */
  constructor(cause) {
    const { code, name, message } = /** @type {{ code?: unknown, name?: unknown, message?: unknown }} */ (cause ?? {})
    const [reason] = String(message || 'no message').split('\n')
    super(
      `harness-collab: the network library failed to load (${code ?? name ?? 'unknown'}): ${reason.slice(0, MAX_REASON_CHARS)}`,
      { cause },
    )
  }
}

/**
 * A package that is not installed, or only in part. Not a file of this plugin.
 * @param {unknown} error
 */
function isMissingPackage(error) {
  const { code, message } = /** @type {{ code?: unknown, message?: unknown }} */ (error ?? {})
  // From a `require` inside the library.
  if (code === 'MODULE_NOT_FOUND') return true
  return (
    code === 'ERR_MODULE_NOT_FOUND' && /^Cannot find (?:package |module '[^']*\/node_modules\/)/.test(String(message))
  )
}

/**
 * Adapters are imported on demand: the plugin must work far enough to run `setup` without its dependencies.
 * @param {'hyperswarm'|'memory'} name
 * @returns {Promise<TransportModule>}
 * @throws {DepsMissingError | DepsLoadError}
 */
export async function loadTransport(name) {
  if (name === 'memory') return (await import('./memory.js')).defaultHub
  try {
    return await import('./hyperswarm.js')
  } catch (error) {
    throw isMissingPackage(error) ? new DepsMissingError(error) : new DepsLoadError(error)
  }
}
