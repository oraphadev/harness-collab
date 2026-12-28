/** One node per harness: a file that names the process, and the session, responsible for it. */
import { readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { lockPath } from '../state.js'
import { isAlive } from './ancestors.js'
import { IpcError, ipcRequest } from './ipc.js'

/**
 * `ancestors` are the processes above the node when it started, the nearest first. Only for people who look.
 * @typedef {{ pid: number, sessionId: string, socketPath: string, startedAt: string, ancestors?: number[] }} LockInfo
 */

/** How long a node may hold the lock before it answers on its socket. */
const STARTUP_MS = 10_000
const ANSWER_TIMEOUT_MS = 1000
/** The guard is held for a few file operations. One this old was left by a process killed in the middle of them. */
const GUARD_STALE_MS = 2000
const GUARD_RETRY_MS = 5

export class AlreadyRunningError extends Error {
  name = 'AlreadyRunningError'

  /** @param {LockInfo} info the live holder */
  constructor(info) {
    super(`already online in session ${info.sessionId}`)
    this.info = info
  }
}

/** @param {string} path */
function readText(path) {
  try {
    return readFileSync(path, 'utf8')
  } catch {
    return null
  }
}

/**
 * @param {string | null} text the content of a lock file
 * @returns {LockInfo | null}
 */
function parse(text) {
  try {
    const info = /** @type {LockInfo | null} */ (JSON.parse(text ?? ''))
    // Zero and negative numbers name process groups, not a process.
    if (!info || !Number.isInteger(info.pid) || info.pid <= 0) return null
    const { pid, sessionId, socketPath, startedAt, ancestors } = info
    if (![sessionId, socketPath, startedAt].every((field) => typeof field === 'string')) return null
    const known = Array.isArray(ancestors) && ancestors.every(Number.isInteger)
    return { pid, sessionId, socketPath, startedAt, ...(known && { ancestors }) }
  } catch {
    return null
  }
}

/**
 * A pid proves little: after a crash or a reboot it may belong to an unrelated process. So the node is asked. One
 * that accepts the connection is there, even if it is too busy to answer.
 * @param {string | null} text the content of a lock file
 * @returns {Promise<LockInfo | null>} null when it is absent, unreadable or stale
 */
async function findHolder(text) {
  const info = parse(text)
  if (!info || !isAlive(info.pid)) return null
  try {
    const response = await ipcRequest(info.socketPath, { op: 'status' }, { timeoutMs: ANSWER_TIMEOUT_MS })
    const { pid } = response ?? {}
    return pid === undefined || pid === info.pid ? info : null
  } catch (error) {
    if (!(error instanceof IpcError && error.absent)) return info
  }
  // An age in the future means that the clock was changed.
  return Math.abs(Date.now() - Date.parse(info.startedAt)) <= STARTUP_MS ? info : null
}

/**
 * Runs `operation` while no other process runs one on the same path. Without this, a process that has just seen a
 * stale lock could delete the live one that another process put in its place.
 * @template T
 * @param {string} path
 * @param {() => T} operation synchronous and quick
 * @returns {T}
 */
function withGuard(path, operation) {
  const guard = `${path}.guard`
  for (;;) {
    try {
      writeFileSync(guard, '', { flag: 'wx', mode: 0o600 })
      break
    } catch (error) {
      if (/** @type {NodeJS.ErrnoException} */ (error).code !== 'EEXIST') throw error
    }
    const since = statSync(guard, { throwIfNoEntry: false })?.mtimeMs
    if (since !== undefined && Math.abs(Date.now() - since) > GUARD_STALE_MS) rmSync(guard, { force: true })
    else Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, GUARD_RETRY_MS)
  }
  try {
    return operation()
  } finally {
    rmSync(guard, { force: true })
  }
}

/**
 * @param {string} key
 * @param {LockInfo} info
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {Promise<() => void>} releases the lock, if it is still ours
 * @throws {AlreadyRunningError}
 */
export async function acquireLock(key, info, env = process.env) {
  const path = lockPath(key, env)
  /** The content of the lock found to be stale: only that one may be replaced. @type {string | null} */
  let stale = null
  for (;;) {
    const found = withGuard(path, () => {
      const text = readText(path)
      if (text !== null && text !== stale) return text
      rmSync(path, { force: true })
      writeFileSync(path, `${JSON.stringify(info)}\n`, { flag: 'wx', mode: 0o600 })
      return null
    })
    if (found === null) break
    // Asked outside the guard, which nobody may hold for that long.
    const holder = await findHolder(found)
    if (holder) throw new AlreadyRunningError(holder)
    stale = found
  }
  return () => {
    try {
      withGuard(path, () => {
        if (parse(readText(path))?.pid === info.pid) rmSync(path, { force: true })
      })
    } catch (error) {
      // The state directory is gone, and the lock with it.
      if (/** @type {NodeJS.ErrnoException} */ (error).code !== 'ENOENT') throw error
    }
  }
}

/**
 * @param {string} key
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {Promise<LockInfo | null>} the live holder
 */
export function readLock(key, env = process.env) {
  return findHolder(readText(lockPath(key, env)))
}
