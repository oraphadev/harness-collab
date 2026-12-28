/** Answers one remote question with a headless, read-only `claude`, and filters what it says. */
import { spawn } from 'node:child_process'
import { RESPONDER_MODEL, RESPONDER_TIMEOUT_MS } from '../config.js'
import { redact } from '../redact.js'
import { autoMemoryDir, buildResponderArgs, buildResponderSettings, remainingBudget } from './command.js'
import { buildResponderPrompt } from './prompt.js'

const MAX_STDOUT_BYTES = 1024 * 1024
const MAX_DETAIL_CHARS = 1000
const KILL_GRACE_MS = 2000

/** @typedef {'SPAWN_FAILED'|'TIMEOUT'|'BAD_OUTPUT'|'CLAUDE_ERROR'} ResponderErrorCode */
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
 * @param {{
 *   root: string,
 *   question: string,
 *   askerName: string,
 *   marker: import('../state.js').Marker,
 *   spentUsd?: number,
 *   spawnFn?: typeof spawn,
 *   timeoutMs?: number,
 *   addDirs?: string[],
 *   env?: NodeJS.ProcessEnv,
 * }} options `spentUsd` is what answering has cost in the last hour, for the limit in the marker. `addDirs` defaults to
 *   the auto memory directory of `root`, when there is one
 * @returns {Promise<{ body: string, meta: ResponderMeta, redactedKinds: string[], denials?: string[] }>} `denials` names
 *   the tool of each denied call, never its input. It is for this machine, so it is not part of `meta`.
 * @throws {ResponderError | import('./command.js').ExcludeError | import('./command.js').LimitError}
 */
export async function runResponder({
  root,
  question,
  askerName,
  marker,
  spentUsd = 0,
  spawnFn = spawn,
  timeoutMs = RESPONDER_TIMEOUT_MS,
  addDirs,
  env = process.env,
}) {
  const memory = autoMemoryDir(root, env)
  const args = buildResponderArgs({
    prompt: buildResponderPrompt({ question, askerName }),
    model: marker.model ?? RESPONDER_MODEL,
    settings: buildResponderSettings(marker),
    addDirs: addDirs ?? (memory ? [memory] : []),
    maxBudgetUsd: remainingBudget(marker, spentUsd),
  })
  const started = Date.now()
  const stdout = await runClaude(spawnFn, args, { cwd: root, env, timeoutMs })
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
 * @param {{ cwd: string, env: NodeJS.ProcessEnv, timeoutMs: number }} options
 * @returns {Promise<string>} stdout of a run that exited with 0
 */
function runClaude(spawnFn, args, { cwd, env, timeoutMs }) {
  return new Promise((resolve, reject) => {
    let child
    try {
      child = spawnFn('claude', args, {
        cwd,
        env: { ...env, HARNESS_COLLAB_RESPONDER: '1' },
        stdio: ['ignore', 'pipe', 'pipe'],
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

    // A process the child started may hold its pipes open: after a failure, do not wait for them.
    const abandon = (/** @type {ResponderError} */ error) => {
      child.stdout?.destroy()
      child.stderr?.destroy()
      reject(error)
    }
    const stop = (/** @type {ResponderError} */ error) => {
      if (failure) return
      failure = error
      clearTimeout(timer)
      if (exited) return abandon(error)
      child.kill('SIGTERM')
      killTimer = setTimeout(() => child.kill('SIGKILL'), KILL_GRACE_MS)
    }
    const timer = setTimeout(() => stop(new ResponderError('TIMEOUT', stderr, null)), timeoutMs)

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
      clearTimeout(timer)
      clearTimeout(killTimer)
      abandon(failure ?? new ResponderError('SPAWN_FAILED'))
    })
    child.on('exit', () => {
      exited = true
      clearTimeout(killTimer)
      if (failure) abandon(failure)
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      if (failure) return reject(failure)
      const stdout = Buffer.concat(chunks).toString('utf8')
      if (code === 0) return resolve(stdout)
      // A run that stopped at its budget may still report what it cost.
      reject(new ResponderError('CLAUDE_ERROR', stderr, numberOrNull(parseResult(stdout)?.total_cost_usd)))
    })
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
