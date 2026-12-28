/**
 * The node: the long-lived process that keeps a harness online while a Claude Code session is open. It is a guest of
 * that session, so it is silent on stdout and always leaves nothing behind.
 */
import { spawn } from 'node:child_process'
import { answerLimits, NO_LIMITS, usableLimits } from '../answer-limits.js'
import { deriveKeys, parseInvite } from '../invite.js'
import { BROKEN_LINK, NOT_LINKED } from '../link.js'
import { appendLog } from '../log.js'
import { Members } from '../members.js'
import { PeerMesh } from '../mesh.js'
import { harnessKey, socketPath } from '../paths.js'
import { killGroup, runResponder } from '../responder/run.js'
import { linkState, membersPath, readMarker, readSecrets } from '../state.js'
import { loadTransport } from '../transport/index.js'
import { isAlive, readAncestors } from './ancestors.js'
import { createAnswerer, createAskHandler } from './handlers.js'
import { startIpcServer } from './ipc.js'
import { acquireLock } from './lock.js'

/** From the request to stop. Then the node cleans up what it can at once, and exits. */
const SHUTDOWN_LIMIT_MS = 5000
/** How long the network may take to close. With the rest of the shutdown, it stays under the limit. */
const MESH_STOP_LIMIT_MS = 3000
/** How long `claude` has to end after SIGTERM. What it started is killed as soon as it has ended, or after this. */
const CHILD_GRACE_MS = 1000
/** How long anything left open may keep the process alive after an orderly shutdown. */
const EXIT_GRACE_MS = 250
const WATCHDOG_INTERVAL_MS = 2000
const START_FAILED = 'start failed'
const INTERNAL_ERROR = 'internal error'
const MAX_ERROR_CHARS = 2000

/**
 * `started` resolves once the network is loaded, the lock is held and IPC answers, and rejects when the harness is not
 * linked, is already online, or cannot start: `stop` is then still needed. `stop` never rejects, and may be called at
 * any time. Only the first call counts: with `leaving`, the peers forget this harness. `forceStop` cleans up
 * synchronously. `done` resolves to the exit code once the node has stopped, and `reason` says why, or is empty while
 * nobody has asked it to stop.
 * @typedef {{
 *   started: Promise<void>,
 *   stop: (reason: string, options?: { leaving?: boolean }) => Promise<void>,
 *   forceStop: () => void,
 *   done: Promise<number>,
 *   readonly reason: string,
 *   readonly forced: boolean,
 * }} NodeHandle
 */
/**
 * @typedef {object} NodeOptions
 * @property {string} root
 * @property {string} sessionId the session responsible for the node
 * @property {'hyperswarm' | 'memory'} [transportName]
 * @property {import('../cli.js').Io} io
 * @property {ReturnType<typeof readAncestors>} [ancestors] the processes above the node, when it is one of its own
 */

/**
 * @param {string} root
 * @param {string} key
 * @param {NodeJS.ProcessEnv} env
 */
function loadLink(root, key, env) {
  if (linkState(root, env) === 'broken') {
    throw new Error(BROKEN_LINK)
  }
  const marker = readMarker(root)
  const secrets = readSecrets(key, env)
  if (!marker || !secrets) throw new Error(NOT_LINKED)
  return { marker, seed: Buffer.from(secrets.seed, 'hex'), ...deriveKeys(parseInvite(secrets.invite)) }
}

/**
 * The limits as they are on disk now, so that a change applies to the next question.
 * @param {string} root
 * @throws {Error | import('../answer-limits.js').LimitError} when they cannot be told
 */
function currentLimits(root) {
  const marker = readMarker(root)
  if (!marker) throw new Error('the marker is missing')
  return answerLimits(marker)
}

/** The spending limit to show, or null when there is none that can be used. @param {string} root */
function shownSpendLimit(root) {
  try {
    return usableLimits(readMarker(root) ?? NO_LIMITS).maxUsdPerHour
  } catch {
    return null
  }
}

/**
 * Spawns processes, each in a process group of its own, and can end the ones still running with all they started: the
 * responder's would outlive the node.
 */
function createSpawner() {
  /** @type {Set<import('node:child_process').ChildProcess>} */
  const running = new Set()
  let ending = false
  const spawnFn = /** @type {typeof spawn} */ (
    (
      /** @type {string} */ command,
      /** @type {string[]} */ args,
      /** @type {import('node:child_process').SpawnOptions} */ options,
    ) => {
      if (ending) throw new Error('the node is stopping')
      const child = spawn(command, args, { ...options, detached: true })
      running.add(child)
      const forget = () => {
        // After the first signal, what it started may still be there for the second.
        if (!ending) running.delete(child)
      }
      child.once('error', forget)
      child.once('exit', forget)
      return child
    }
  )
  const killAll = (/** @type {NodeJS.Signals} */ signal) => {
    ending = true
    for (const child of running) killGroup(child, signal)
  }
  return {
    spawnFn,
    killAll,
    async endAll() {
      killAll('SIGTERM')
      const exits = [...running].map((child) => new Promise((resolve) => child.once('exit', resolve)))
      await settleWithin(Promise.all(exits), CHILD_GRACE_MS)
      killAll('SIGKILL')
    },
  }
}

/**
 * @param {Promise<unknown>} promise
 * @param {number} ms
 */
async function settleWithin(promise, ms) {
  /** @type {NodeJS.Timeout | undefined} */
  let timer
  const limit = new Promise((resolve) => {
    timer = setTimeout(resolve, ms)
  })
  await Promise.race([promise, limit]).finally(() => clearTimeout(timer))
}

/**
 * Begins to bring the harness online, with no effect on the process itself. Peers appear later.
 * @param {NodeOptions} options
 * @returns {NodeHandle}
 */
function createNode({ root, sessionId, transportName = 'hyperswarm', io, ancestors }) {
  const { env } = io
  const key = harnessKey(root)
  /** @type {import('./handlers.js').Log} */
  const log = (entry) => appendLog(key, entry, env)
  const children = createSpawner()
  /** Set while the lock is held. Without it, the log and the socket belong to another node. @type {(() => void) | undefined} */
  let release
  /** @type {PeerMesh | undefined} */
  let mesh
  /** @type {Awaited<ReturnType<typeof startIpcServer>> | undefined} */
  let ipc
  let reason = ''
  let leaving = false
  let forced = false
  let finished = false
  /** @type {NodeJS.Timeout | undefined} */
  let deadline
  /** @type {(code: number) => void} */
  let resolveDone
  const done = new Promise((/** @type {(code: number) => void} */ resolve) => {
    resolveDone = resolve
  })

  async function start() {
    const { marker, seed, topic, authKey, label: network } = loadLink(root, key, env)
    // Before the lock and the socket: a node without its dependencies must never look online.
    const { createTransport } = await (io.transport ?? loadTransport(transportName))
    // It may have been told to stop while the network was loading.
    if (reason) return
    const path = socketPath(key, env)
    const { pid } = process
    const startedAt = new Date().toISOString()
    const info = { pid, sessionId, socketPath: path, startedAt, ...(ancestors && { ancestors: ancestors.pids }) }
    release = await acquireLock(key, info, env)
    if (reason) return

    /** @type {Record<string, import('./ipc.js').Handler>} */
    const handlers = {
      ask: createAskHandler({ mesh: () => mesh, log }),
      status: () => ({
        ok: true,
        pid,
        sessionId,
        startedAt,
        network,
        owner: marker.owner.name,
        peers: mesh?.peers() ?? [],
        spend: { usdLastHour: 0, estimated: false, ...mesh?.spend(), limitUsd: shownSpendLimit(root) },
      }),
      stop(request) {
        // After the response.
        setImmediate(stop, 'stopped', { leaving: request.leaving === true })
        return { ok: true }
      },
    }
    ipc = await startIpcServer(path, handlers, (op, error) => log({ event: 'ipc-failed', op, error }))
    log({ event: 'node-start', pid, sessionId })
    if (ancestors && !ancestors.complete) log({ event: 'ancestors-unknown' })

    const members = new Members(membersPath(key, env))
    try {
      members.prune()
    } catch (error) {
      log({ event: 'registry-failed', error: String(error) })
    }

    // It may have been told to stop while the socket was opening.
    if (reason) return
    mesh = new PeerMesh({
      transport: createTransport({ seed, topic }),
      authKey,
      ownerName: marker.owner.name,
      members,
      limits: () => currentLimits(root),
      log: (entry) => log(entry.event === 'question-declined' ? { ...entry, event: 'decline-out' } : entry),
    })
    mesh.on('peer-join', (peer, { isNew }) => log({ event: 'peer-join', peer: peer.label, isNew }))
    mesh.on('peer-leave', (peer) => log({ event: 'peer-leave', peer: peer.label }))
    const responder = io.responder ?? runResponder
    mesh.onAsk(createAnswerer({ root, env, responder, spawnFn: children.spawnFn, log }))
    // Announcing can take long, or fail without a network. The harness is online on this machine either way.
    mesh.start().catch((error) => log({ event: 'network-failed', error: String(error) }))
  }

  // The remaining steps of a shutdown matter more than one that fails.
  const logFailure = (/** @type {unknown} */ error) => log({ event: 'shutdown-failed', error: String(error) })

  function finish() {
    if (finished) return
    finished = true
    clearTimeout(deadline)
    if (release) log({ event: 'node-stop', reason })
    resolveDone(reason === INTERNAL_ERROR || reason === START_FAILED ? 1 : 0)
  }

  async function shutDown() {
    // What is still starting could not be closed.
    await started.catch(() => {})
    const childrenEnded = children.endAll()
    const steps = [
      () => mesh && settleWithin(mesh.stop({ leaving }), MESH_STOP_LIMIT_MS),
      () => ipc?.close(),
      () => childrenEnded,
      () => release?.(),
    ]
    for (const step of steps) {
      try {
        await step()
      } catch (error) {
        logFailure(error)
      }
    }
    finish()
  }

  function forceStop() {
    if (finished) return
    forced = true
    const steps = [
      () => children.killAll('SIGKILL'),
      // Removes the socket at once. Nobody waits for the clients.
      () => void ipc?.close().catch(logFailure),
      () => release?.(),
    ]
    for (const step of steps) {
      try {
        step()
      } catch (error) {
        logFailure(error)
      }
    }
    finish()
  }

  async function stop(/** @type {string} */ why, { leaving: forGood = false } = {}) {
    if (!reason) {
      reason = why
      leaving = forGood
      deadline = setTimeout(forceStop, SHUTDOWN_LIMIT_MS)
      shutDown()
    }
    await done
  }

  const started = start()
  return {
    started,
    stop,
    forceStop,
    done,
    get reason() {
      return reason
    },
    get forced() {
      return forced
    },
  }
}

/**
 * Brings the harness online, with no effect on the process itself. Resolves once the network is loaded, the lock is
 * held and IPC answers. Peers appear later.
 *
 * @param {NodeOptions} options
 * @returns {Promise<NodeHandle>}
 * @throws when the harness is not linked, is already online, or cannot start. Nothing is left behind
 */
export async function startNode(options) {
  const node = createNode(options)
  try {
    await node.started
  } catch (error) {
    await node.stop(START_FAILED)
    throw error
  }
  return node
}

/**
 * Runs a node as this process: stops it on a signal, a crash or the end of any process above it, then prints the one
 * line of its life on stdout and makes sure that the process exits. A signal during the shutdown ends it at once.
 *
 * @param {NodeOptions} options
 * @returns {Promise<number>} the exit code
 */
export async function runNode({ root, sessionId, transportName, io }) {
  const parent = process.ppid
  const ancestors = readAncestors(io.env)
  const node = createNode({ root, sessionId, transportName, io, ancestors })
  const onSignal = (/** @type {string} */ reason) => (node.reason ? node.forceStop() : node.stop(reason))
  const onSigterm = () => onSignal('sigterm')
  const onSigint = () => onSignal('sigint')
  const onSighup = () => onSignal('sighup')
  const onCrash = (/** @type {unknown} */ error) => {
    const text = String((error instanceof Error && error.stack) || error).slice(0, MAX_ERROR_CHARS)
    appendLog(harnessKey(root), { event: 'internal-error', error: text }, io.env)
    node.stop(INTERNAL_ERROR)
  }
  process.on('SIGTERM', onSigterm)
  process.on('SIGINT', onSigint)
  process.on('SIGHUP', onSighup)
  process.on('uncaughtException', onCrash)
  process.on('unhandledRejection', onCrash)
  // A parent that exited but was not reaped still counts as alive, so the change of parent is checked too.
  const isOrphan = () => process.ppid === 1 || process.ppid !== parent || !ancestors.pids.every(isAlive)
  const watch = () => {
    if (!node.reason && isOrphan()) node.stop('parent exited')
  }
  const watchdog = setInterval(watch, WATCHDOG_INTERVAL_MS)
  watchdog.unref()
  // Before the node can take the lock: whoever started it may be gone already.
  watch()

  /** @type {string} */
  let failure = ''
  try {
    // A start that hangs ends with the deadline of a stop.
    await Promise.race([node.started, node.done])
  } catch (error) {
    failure = /** @type {Error} */ (error).message
    node.stop(START_FAILED)
  }
  const stopped = await node.done
  const code = failure ? 1 : stopped
  clearInterval(watchdog)
  if (failure) {
    process.off('SIGTERM', onSigterm)
    process.off('SIGINT', onSigint)
    process.off('SIGHUP', onSighup)
    process.off('uncaughtException', onCrash)
    process.off('unhandledRejection', onCrash)
    io.stderr.write(`${failure}\n`)
  } else {
    // The listeners stay: until the process exits, a late error or a second signal must not spoil a clean stop.
    io.stdout.write(`harness-collab node stopped (${node.reason})\n`)
  }
  if (node.forced) io.exit?.(code)
  else setTimeout(() => io.exit?.(code), EXIT_GRACE_MS).unref()
  return code
}
