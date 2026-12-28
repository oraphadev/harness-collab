/** How the commands of this machine talk to its node: one JSON line each way over a Unix socket. */
import { chmodSync, existsSync, lstatSync, mkdirSync, renameSync, rmSync } from 'node:fs'
import { connect, createServer } from 'node:net'
import { dirname } from 'node:path'
import { setImmediate as tick } from 'node:timers/promises'
import { MAX_LINE_BYTES } from '../config.js'

/** @typedef {'OFFLINE' | 'TIMEOUT' | 'BAD_RESPONSE' | 'IN_USE' | 'UNSAFE_DIR' | 'LISTEN_FAILED'} IpcErrorCode */
/**
 * Returns the response, or a promise of it. `signal` says that the client is gone, and nobody will read it.
 * @typedef {(request: Record<string, unknown>, signal: AbortSignal) => unknown} Handler
 */
/** @typedef {(op: string, error: string) => void} OnFailure receives the code or the name of the error, never its message */

const NEWLINE = 0x0a
/** How long a closing server waits for its clients to read their responses. */
const CLOSE_GRACE_MS = 250
/** What a connection attempt fails with when nothing listens at the path. */
const NOBODY_LISTENS = ['ENOENT', 'ENOTDIR', 'ECONNREFUSED', 'ENOTSOCK']

export class IpcError extends Error {
  name = 'IpcError'

  /**
   * @param {IpcErrorCode} code
   * @param {string} message
   * @param {{ absent?: boolean }} [details] `absent` when it is certain that nothing listens at the path
   */
  constructor(code, message, { absent = false } = {}) {
    super(message)
    this.code = code
    this.absent = absent
  }
}

const codeOf = (/** @type {unknown} */ error) => String(/** @type {NodeJS.ErrnoException} */ (error)?.code)

/**
 * The directory may be in /tmp, where another user could have created it first.
 * @param {string} dir
 */
function secureDirectory(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const stats = lstatSync(dir)
  if (!stats.isDirectory() || stats.uid !== process.getuid?.()) {
    throw new IpcError('UNSAFE_DIR', `${dir} is not a private directory of this user. Remove it and try again.`)
  }
  if (stats.mode & 0o077) chmodSync(dir, 0o700)
}

/**
 * @param {string} path
 * @param {unknown} error
 */
const listenFailed = (path, error) =>
  new IpcError('LISTEN_FAILED', `harness-collab: cannot open the local socket ${path} (${codeOf(error)})`)

/**
 * Removes what a crashed node left at `path`, but never a socket that something is listening on.
 * @param {string} path
 * @returns {Promise<void>}
 */
function clearStale(path) {
  return new Promise((resolve, reject) => {
    const socket = connect(path)
    socket.on('connect', () => {
      socket.destroy()
      reject(new IpcError('IN_USE', `another process is listening on ${path}`))
    })
    socket.on('error', (/** @type {NodeJS.ErrnoException} */ error) => {
      if (error.code === 'ENOENT') return resolve()
      if (error.code !== 'ECONNREFUSED' && error.code !== 'ENOTSOCK') return reject(error)
      try {
        rmSync(path, { force: true })
        resolve()
      } catch (failure) {
        reject(failure)
      }
    })
  })
}

/**
 * @param {Buffer} line
 * @param {Record<string, Handler>} handlers
 * @param {OnFailure} onFailure
 * @param {AbortSignal} signal
 * @returns {Promise<string>} the response, as JSON. Never rejects
 */
async function respond(line, handlers, onFailure, signal) {
  const failure = (/** @type {string} */ error) => JSON.stringify({ ok: false, error })
  let request
  try {
    request = JSON.parse(line.toString('utf8'))
  } catch {
    return failure('bad_request')
  }
  if (typeof request !== 'object' || request === null || Array.isArray(request)) return failure('bad_request')
  if (typeof request.op !== 'string' || !Object.hasOwn(handlers, request.op)) return failure('unknown_op')
  try {
    return JSON.stringify(await handlers[request.op](request, signal))
  } catch (error) {
    const { code, name } = /** @type {{ code?: unknown, name?: unknown }} */ (error ?? {})
    onFailure(request.op, String(code ?? name ?? 'unknown'))
    return failure('internal')
  }
}

/**
 * @param {string} path
 * @param {Record<string, Handler>} handlers by `op`
 * @param {OnFailure} [onFailure] called when a handler fails
 * @returns {Promise<{ close: () => Promise<void> }>} `close` removes the socket file before it returns its promise,
 *   which settles within 1 s. Calling it again does nothing more
 * @throws {IpcError}
 */
export async function startIpcServer(path, handlers, onFailure = () => {}) {
  secureDirectory(dirname(path))
  await clearStale(path)

  /** @type {Set<import('node:net').Socket>} */
  const clients = new Set()
  const server = createServer((socket) => {
    clients.add(socket)
    const gone = new AbortController()
    socket.on('close', () => {
      clients.delete(socket)
      gone.abort()
    })
    // The client left. There is nobody to tell.
    socket.on('error', () => {})
    /** @type {Buffer[]} */
    const chunks = []
    let bytes = 0
    let complete = false
    socket.on('data', async (chunk) => {
      if (complete) return
      const end = chunk.indexOf(NEWLINE)
      const part = end === -1 ? chunk : chunk.subarray(0, end)
      bytes += part.length
      if (bytes >= MAX_LINE_BYTES) return socket.destroy()
      chunks.push(part)
      if (end === -1) return
      complete = true
      socket.end(`${await respond(Buffer.concat(chunks), handlers, onFailure, gone.signal)}\n`)
    })
  })
  await new Promise((resolve, reject) => {
    server.once('error', (error) => reject(listenFailed(path, error)))
    server.listen(path, () => resolve(undefined))
  })
  // A failure to accept one connection must not end the node.
  server.on('error', () => {})

  /** Identifies the socket file of this server. @type {import('node:fs').BigIntStats | undefined} */
  let own
  const isOwn = () => {
    const current = lstatSync(path, { bigint: true, throwIfNoEntry: false })
    return current?.dev === own?.dev && current?.ino === own?.ino
  }
  /** Synchronous: later, the path may belong to the next node. @returns {Promise<void>} settles without clients */
  const stopListening = () => {
    // Closing deletes whatever is at the path. If that is the socket of another node, it is moved out of the way.
    const aside = own && existsSync(path) && !isOwn() ? `${path}.${process.pid}` : null
    if (aside) renameSync(path, aside)
    /** @type {Promise<void>} */
    const closed = new Promise((resolve) => server.close(() => resolve()))
    if (aside) renameSync(aside, path)
    else if (own && isOwn()) rmSync(path, { force: true })
    return closed
  }
  const shutDown = async () => {
    const closed = stopListening()
    // Handlers that have just finished get to send their responses.
    await tick()
    for (const socket of clients) socket.destroySoon()
    const grace = setTimeout(() => {
      for (const socket of clients) socket.destroy()
    }, CLOSE_GRACE_MS)
    await closed
    clearTimeout(grace)
  }
  /** @type {Promise<void> | undefined} */
  let closing
  const close = () => {
    closing ??= shutDown()
    return closing
  }

  try {
    own = lstatSync(path, { bigint: true })
    chmodSync(path, 0o600)
  } catch (error) {
    await close()
    throw listenFailed(path, error)
  }
  return { close }
}

/**
 * Whether only this user can have put the socket there. The path may be in /tmp, where any user can create it first.
 * @param {string} path
 * @throws when there is nothing at the path
 */
function isPrivate(path) {
  const uid = process.getuid?.()
  const dir = lstatSync(dirname(path))
  return dir.isDirectory() && dir.uid === uid && (dir.mode & 0o022) === 0 && lstatSync(path).uid === uid
}

/**
 * Sends one request. Settles when the node responds or closes the connection, and within `timeoutMs` if there is one.
 * @param {string} path
 * @param {object} request
 * @param {{ timeoutMs: number | null }} options null is no limit
 * @returns {Promise<Record<string, unknown>>}
 * @throws {IpcError} `OFFLINE` when no node of this user is there to respond, `TIMEOUT`, or `BAD_RESPONSE`
 */
export function ipcRequest(path, request, { timeoutMs }) {
  const offline = (/** @type {boolean} */ absent) => new IpcError('OFFLINE', 'the node is offline', { absent })
  return new Promise((resolve, reject) => {
    try {
      if (!isPrivate(path)) return reject(offline(false))
    } catch (error) {
      return reject(offline(NOBODY_LISTENS.includes(codeOf(error))))
    }
    /** @type {Buffer[]} */
    const chunks = []
    const socket = connect(path)
    /** @param {() => void} settle */
    const finish = (settle) => {
      clearTimeout(timer)
      socket.destroy()
      settle()
    }
    const giveUp = () => finish(() => reject(new IpcError('TIMEOUT', `no response within ${timeoutMs} ms`)))
    const timer = timeoutMs === null ? undefined : setTimeout(giveUp, timeoutMs)
    socket.on('connect', () => socket.write(`${JSON.stringify(request)}\n`))
    socket.on('error', (error) => finish(() => reject(offline(NOBODY_LISTENS.includes(codeOf(error))))))
    // After a response or an error this does nothing: the promise is already settled.
    socket.on('close', () => finish(() => reject(offline(false))))
    socket.on('data', (chunk) => {
      chunks.push(chunk)
      if (!chunk.includes(NEWLINE)) return
      finish(() => {
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')))
        } catch {
          reject(new IpcError('BAD_RESPONSE', 'the node sent an invalid response'))
        }
      })
    })
  })
}
