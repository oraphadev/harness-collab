/** Answers one remote question with a headless, read-only `claude`, and filters what it says. */
import { spawn } from 'node:child_process'
import { RESPONDER_MODEL } from '../config.js'
import { redact } from '../redact.js'
import { autoMemoryDir, buildResponderArgs, buildResponderSettings } from './command.js'
import { buildResponderPrompt } from './prompt.js'

const MAX_STDOUT_BYTES = 1024 * 1024
const MAX_DETAIL_CHARS = 1000
const KILL_GRACE_MS = 2000
/** How long the output of a process that has exited may stay open: something that left its process group can hold it. */
const OUTPUT_GRACE_MS = 1000

/** @typedef {'SPAWN_FAILED'|'TIMEOUT'|'ABORTED'|'BAD_OUTPUT'|'CLAUDE_ERROR'} ResponderErrorCode */
/** @typedef {{ ms: number, usd: number | null, turns: number | null, redactions: number }} ResponderMeta */

export class ResponderError extends Error {
  /**
   * @param {ResponderErrorCode} code
   * @param {string} [detail] the start of stderr, for the local log only
   * @param {number | null} [usd] what the run cost, null when it is not known. Absent when nothing ran
   */
  constructor(code, detail, usd) {
    // The message never quotes the question or the output.
    super(`responder failed: ${code}`)
    this.name = 'ResponderError'
    this.code = code
    this.detail = detail?.slice(0, MAX_DETAIL_CHARS)
    this.usd = usd
  }
}

/**
 * Signals a child that leads a process group of its own, and everything it started: `claude` may be a script that
 * starts the real one.
 * @param {Pick<import('node:child_process').ChildProcess, 'pid'>} child
 * @param {NodeJS.Signals} signal
 */
export function killGroup({ pid }, signal) {
  if (pid === undefined) return
  try {
    process.kill(-pid, signal)
  } catch {
    // It is gone. macOS says EPERM instead of ESRCH while its processes wait to be reaped.
  }
}

/**
 * @param {{
 *   root: string,
 *   question: string,
 *   askerName: string,
 *   marker: import('../state.js').Marker,
 *   maxBudgetUsd?: number | null,
 *   signal?: AbortSignal,
 *   spawnFn?: typeof spawn,
 *   killFn?: typeof killGroup,
 *   timeoutMs?: number | null,
 *   addDirs?: string[],
 *   env?: NodeJS.ProcessEnv,
 * }} options `maxBudgetUsd` is what the run may cost and `timeoutMs` how long it may take, and null is no limit: those
 *   of the marker are not looked at. `signal` ends the run. `addDirs` defaults to the auto memory directory of `root`,
 *   when there is one
 * @returns {Promise<{ body: string, meta: ResponderMeta, redactedKinds: string[], denials?: string[] }>} `denials` names
 *   the tool of each denied call, never its input. It is for this machine, so it is not part of `meta`.
 * @throws {ResponderError | import('./command.js').ExcludeError}
 */
export async function runResponder({
  root,
  question,
  askerName,
  marker,
  maxBudgetUsd = null,
  signal,
  spawnFn = spawn,
  killFn = killGroup,
  timeoutMs = null,
  addDirs,
  env = process.env,
}) {
  const memory = autoMemoryDir(root, env)
  const args = buildResponderArgs({
    prompt: buildResponderPrompt({ question, askerName }),
    model: marker.model ?? RESPONDER_MODEL,
    settings: buildResponderSettings(marker),
    addDirs: addDirs ?? (memory ? [memory] : []),
    maxBudgetUsd,
  })
  const started = Date.now()
  const stdout = await runClaude(spawnFn, args, { cwd: root, env, signal, killFn, timeoutMs })
  const ms = Date.now() - started

  const result = parseResult(stdout)
  if (!result) throw new ResponderError('BAD_OUTPUT', undefined, null)
  const usd = numberOrNull(result.total_cost_usd)
  if (result.is_error === true || result.subtype !== 'success') throw new ResponderError('CLAUDE_ERROR', undefined, usd)
  if (typeof result.result !== 'string') throw new ResponderError('BAD_OUTPUT', undefined, usd)
  const redacted = redact(result.result)
  const body = redacted.text.trim()
  if (!body) throw new ResponderError('BAD_OUTPUT', undefined, usd)
  const meta = {
    ms,
    usd,
    turns: numberOrNull(result.num_turns),
    redactions: redacted.count,
  }
  const denied = Array.isArray(result.permission_denials) ? result.permission_denials : []
  const denials = denied.map((denial) => String(denial?.tool_name))
  return { body, meta, redactedKinds: redacted.kinds, denials }
}

/**
 * @param {typeof spawn} spawnFn
 * @param {string[]} args
 * @param {{
 *   cwd: string,
 *   env: NodeJS.ProcessEnv,
 *   signal?: AbortSignal,
 *   killFn: typeof killGroup,
 *   timeoutMs: number | null,
 * }} options
 * @returns {Promise<string>} stdout of a run that exited with 0
 */
function runClaude(spawnFn, args, { cwd, env, signal, killFn, timeoutMs }) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new ResponderError('ABORTED'))
    let child
    try {
      child = spawnFn('claude', args, {
        cwd,
        env: { ...env, HARNESS_COLLAB_RESPONDER: '1' },
        stdio: ['ignore', 'pipe', 'pipe'],
        // The leader of a process group, so that everything it starts can be killed with it.
        detached: true,
      })
    } catch {
      reject(new ResponderError('SPAWN_FAILED'))
      return
    }
    /** @type {Buffer[]} */
    const chunks = []
    let bytes = 0
    let stderr = ''
    let exited = false
    /** @type {ResponderError | null} */
    let failure = null
    /** @type {NodeJS.Timeout | undefined} */
    let killTimer
    /** @type {NodeJS.Timeout | undefined} */
    let outputTimer

    // A process the child started may hold its pipes open: after a failure, do not wait for them.
    const closeOutput = () => {
      clearTimeout(outputTimer)
      child.stdout?.destroy()
      child.stderr?.destroy()
    }
    const abandon = (/** @type {ResponderError} */ error) => {
      closeOutput()
      reject(error)
    }
    const stop = (/** @type {ResponderError} */ error) => {
      if (failure) return
      failure = error
      release()
      if (exited) return abandon(error)
      killFn(child, 'SIGTERM')
      killTimer = setTimeout(() => killFn(child, 'SIGKILL'), KILL_GRACE_MS)
    }
    const onAbort = () => stop(new ResponderError('ABORTED', stderr, null))
    signal?.addEventListener('abort', onAbort, { once: true })
    const timer =
      timeoutMs === null ? undefined : setTimeout(() => stop(new ResponderError('TIMEOUT', stderr, null)), timeoutMs)
    const release = () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
    }

    child.stdout?.on('data', (/** @type {Buffer} */ chunk) => {
      if (failure) return
      bytes += chunk.length
      if (bytes > MAX_STDOUT_BYTES) stop(new ResponderError('BAD_OUTPUT', stderr, null))
      else chunks.push(chunk)
    })
    child.stderr?.on('data', (/** @type {Buffer} */ chunk) => {
      if (stderr.length < MAX_DETAIL_CHARS) stderr += chunk.toString()
    })
    child.on('error', () => {
      // Without a process there is no exit to wait for.
      release()
      clearTimeout(killTimer)
      abandon(failure ?? new ResponderError('SPAWN_FAILED'))
    })
    const finish = (/** @type {number | null} */ code) => {
      clearTimeout(outputTimer)
      if (failure) return reject(failure)
      const stdout = Buffer.concat(chunks).toString('utf8')
      if (code === 0) return resolve(stdout)
      // A run that stopped at its budget may still report what it cost.
      reject(new ResponderError('CLAUDE_ERROR', stderr, numberOrNull(parseResult(stdout)?.total_cost_usd)))
    }
    child.on('exit', (code) => {
      exited = true
      // The run is over: it is too late to stop it.
      release()
      clearTimeout(killTimer)
      // What it started and left running, such as the real `claude` when a wrapper dies, would go on uncounted.
      killFn(child, 'SIGKILL')
      if (failure) return abandon(failure)
      outputTimer = setTimeout(() => {
        closeOutput()
        finish(code)
      }, OUTPUT_GRACE_MS)
    })
    child.on('close', finish)
  })
}

/**
 * `claude` prints the result object, or an array of events that includes it.
 * @param {string} stdout
 * @returns {Record<string, unknown> | null} null when there is no result in it
 */
function parseResult(stdout) {
  let value
  try {
    value = JSON.parse(stdout)
  } catch {
    return null
  }
  const items = Array.isArray(value) ? [...value].reverse() : [value]
  return items.find((item) => item?.type === 'result') ?? null
}

/** @param {unknown} value */
function numberOrNull(value) {
  return typeof value === 'number' ? value : null
}
