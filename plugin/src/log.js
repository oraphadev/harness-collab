/** The harness's activity log: one JSON object per line, one rotated predecessor. */
import { appendFileSync, existsSync, renameSync, statSync } from 'node:fs'
import { ASK_GIT_TIMEOUT_MS, LOG_MAX_BYTES } from './config.js'
import { harnessKey, harnessStateDir, resolveHarnessRoot } from './paths.js'
import { logPath } from './state.js'

/**
 * Never throws. Does nothing when the harness has no state directory, so a late hook cannot recreate what
 * `disconnect` removed.
 *
 * @param {string} key
 * @param {{ event: string, [field: string]: unknown }} entry never include secrets
 * @param {NodeJS.ProcessEnv} [env]
 */
export function appendLog(key, entry, env = process.env) {
  try {
    if (!existsSync(harnessStateDir(key, env))) return
    const path = logPath(key, env)
    const line = `${JSON.stringify({ ...entry, ts: new Date().toISOString() })}\n`
    const size = statSync(path, { throwIfNoEntry: false })?.size ?? 0
    if (size > 0 && size + Buffer.byteLength(line) > LOG_MAX_BYTES) {
      renameSync(path, path.replace(/\.jsonl$/, '.1.jsonl'))
    }
    appendFileSync(path, line, { mode: 0o600 })
  } catch {
    // A log that cannot be written must not break the session.
  }
}

/** A hook has less time than `ask` to wait for a git that hangs. */
const HOOK_GIT_TIMEOUT_MS = 400

/**
 * For the commands that never fail in front of the session. Never throws.
 *
 * @param {string} command
 * @param {unknown} error
 * @param {{ cwd: string, env: NodeJS.ProcessEnv }} io
 */
export function logCommandFailure(command, error, { cwd, env }) {
  try {
    const gitTimeoutMs = command === 'hook' ? HOOK_GIT_TIMEOUT_MS : ASK_GIT_TIMEOUT_MS
    const key = harnessKey(resolveHarnessRoot(cwd, env, { gitTimeoutMs }))
    appendLog(key, { event: 'command-failed', command, error: String(error) }, env)
  } catch {
    // There is no harness to log to, for example because the directory is gone.
  }
}
