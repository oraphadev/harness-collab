/**
 * What Claude Code runs when a session starts and ends, in every project of whoever installed the plugin: quick,
 * silent where there is nothing to say, and never a failure.
 */
import { isAbsolute } from 'node:path'

export const summary = 'Handle Claude Code session start and session end events'

export const usage = 'usage: harness-collab hook <event>'
/** @type {import('../cli.js').Command['parameters']} */
export const parameters = [
  ['<event>', 'session-start or session-end. Its details, as JSON, come from the standard input'],
]

const DEADLINE_MS = 5000
/** How long to wait for the hook JSON, and for each git command: git runs synchronously, where no timer of ours can
 * interrupt it. */
const START_LIMITS = { stdinMs: 2000, gitMs: 1000 }
/*
 * Claude Code gives all SessionEnd hooks about 1.5 s together, and the timeout that a plugin declares does not raise
 * that. A hook that is cut off leaves the node to its own watchdog, which stops it within about 2 s of the end of the
 * Claude Code process, or of any other process above the node.
 */
const END_LIMITS = { stdinMs: 300 }
/** The sessions that the user sees begin. The others go on from one that was already told. */
const NOTIFIED_SOURCES = new Set(['startup', 'resume'])
/** After `/clear` and `/resume` the Claude Code process goes on, and stopping its node would leave the user offline. */
const REASONS_THAT_KEEP_THE_NODE = new Set(['clear', 'resume'])

/** @typedef {import('../cli.js').Io} Io */
/** @typedef {Record<string, unknown> & { cwd: string }} HookInput */

/**
 * @param {NodeJS.ReadableStream} stream
 * @param {number} timeoutMs
 * @returns {Promise<string>} empty when the stream fails or does not end in time
 */
function readStdin(stream, timeoutMs) {
  return new Promise((resolve) => {
    let text = ''
    const settle = (/** @type {string} */ result) => {
      clearTimeout(timer)
      // An open stdin would keep the process alive.
      if ('destroy' in stream) /** @type {import('node:stream').Readable} */ (stream).destroy()
      resolve(result)
    }
    const timer = setTimeout(settle, timeoutMs, '')
    // A character may be split between two chunks.
    stream.setEncoding('utf8')
    stream.on('data', (chunk) => {
      text += chunk
    })
    stream.on('end', () => settle(text))
    stream.on('error', () => settle(''))
  })
}

/**
 * @param {string} text
 * @returns {HookInput | null} null unless it is a JSON object with the directory of the session
 */
function parseInput(text) {
  try {
    const input = JSON.parse(text)
    return typeof input?.cwd === 'string' && isAbsolute(input.cwd) ? input : null
  } catch {
    return null
  }
}

/** @param {Io} io */
async function lockReader(io) {
  return io.readLock ?? (await import('../node/lock.js')).readLock
}

/**
 * @param {HookInput} input
 * @param {Io} io
 * @returns {Promise<string>} what to print
 */
async function sessionStart(input, io) {
  const { env } = io
  // The responder's own session must not be told to consult the network.
  if (env.HARNESS_COLLAB_RESPONDER === '1') return ''
  const { findHarnessRoot } = await import('../paths.js')
  const { linkState } = await import('../state.js')
  const root = findHarnessRoot(input.cwd, env, { gitTimeoutMs: START_LIMITS.gitMs })
  if (root === null || linkState(root, env) !== 'linked') return ''
  const [readLock, { loadSessionContext, OFFLINE_NOTICE }] = await Promise.all([
    lockReader(io),
    import('../context.js'),
  ])
  const { text: additionalContext, online } = await loadSessionContext(root, env, readLock)
  const notify = !online && NOTIFIED_SOURCES.has(String(input.source))
  return `${JSON.stringify({
    hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext },
    ...(notify && { systemMessage: OFFLINE_NOTICE }),
  })}\n`
}

/**
 * Stops the node that the ending session is responsible for. Its lock names the session, so there is no need to find
 * out which harness this is, which takes git and depends on where the session was when it ended.
 *
 * @param {HookInput} input
 * @param {Io} io
 * @returns {Promise<string>} nothing to print
 */
async function sessionEnd({ session_id: sessionId, reason }, io) {
  if (REASONS_THAT_KEEP_THE_NODE.has(String(reason)) || typeof sessionId !== 'string') return ''
  const { keysLockedBy } = await import('../state.js')
  const keys = keysLockedBy(sessionId, io.env)
  if (keys.length === 0) return ''
  const readLock = await lockReader(io)
  const holders = await Promise.all(keys.map((key) => readLock(key, io.env)))
  for (const holder of holders) if (holder?.sessionId === sessionId) process.kill(holder.pid, 'SIGTERM')
  return ''
}

const EVENTS = new Map([
  ['session-start', { handler: sessionStart, stdinMs: START_LIMITS.stdinMs }],
  ['session-end', { handler: sessionEnd, stdinMs: END_LIMITS.stdinMs }],
])

/**
 * @param {string | undefined} event
 * @param {Io} io
 * @returns {Promise<string>} what to print
 */
async function handle(event, io) {
  const known = EVENTS.get(event ?? '')
  // An unknown event still has its input read, so that whoever writes it does not fail.
  const input = parseInput(await readStdin(io.stdin, known?.stdinMs ?? END_LIMITS.stdinMs))
  if (!input || !known) return ''
  try {
    return await known.handler(input, io)
  } catch (error) {
    const { logCommandFailure } = await import('../log.js')
    logCommandFailure('hook', error, { cwd: input.cwd, env: io.env })
    return ''
  }
}

/**
 * @param {string[]} args
 * @param {Io} io
 * @returns {Promise<number>}
 */
export async function run([event], io) {
  /** @type {NodeJS.Timeout | undefined} */
  let timer
  /** @type {Promise<null>} */
  const limit = new Promise((resolve) => {
    timer = setTimeout(resolve, io.hookDeadlineMs ?? DEADLINE_MS, null)
  })
  const output = await Promise.race([handle(event, io), limit]).finally(() => clearTimeout(timer))
  // Out of time: whatever is still open must not hold the session.
  if (output === null) io.exit?.(0)
  else if (output) io.stdout.write(output)
  return 0
}
