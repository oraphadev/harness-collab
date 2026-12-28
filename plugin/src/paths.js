/** Which directory is "the harness", and where its state lives. */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'

export const NO_DIRECTORY = 'harness-collab: the working directory does not exist or cannot be read.'

/**
 * Runs git with the repository chosen by `dir` alone, discarding stderr.
 *
 * @param {string} dir
 * @param {string[]} args
 * @param {NodeJS.ProcessEnv} [env]
 * @param {number} [timeoutMs] how long git may take. No limit by default
 * @returns {string} stdout without its final newline
 * @throws when git is missing, exits with a failure or runs out of time
 */
export function runGit(dir, args, env = process.env, timeoutMs = undefined) {
  // Git hooks export these, and they would override the repository that `dir` belongs to.
  const { GIT_DIR, GIT_COMMON_DIR, GIT_WORK_TREE, ...gitEnv } = env
  const options = { cwd: dir, env: gitEnv, encoding: /** @type {const} */ ('utf8') }
  const limit = { timeout: timeoutMs, killSignal: /** @type {const} */ ('SIGKILL') }
  return execFileSync('git', args, { ...options, ...limit, stdio: ['ignore', 'pipe', 'ignore'] }).replace(/\n$/, '')
}

/**
 * The working directory of the main checkout when `cwd` is inside a git repository (linked worktrees and
 * subdirectories included), else `cwd`. A submodule is its own repository. Falls back to `cwd` whenever git cannot
 * name a working directory (bare repository, git missing or failing).
 *
 * @param {string} cwd
 * @param {NodeJS.ProcessEnv} [env] environment used to run git
 * @param {{ gitTimeoutMs?: number, onGitError?: (error: unknown) => void }} [options] how long each git command may
 *   take, and who is told why `cwd` was fallen back to
 * @returns {string} absolute, realpath-resolved
 */
export function resolveHarnessRoot(cwd, env = process.env, { gitTimeoutMs, onGitError } = {}) {
  const real = realpathSync.native(cwd)
  const git = (/** @type {string} */ dir, /** @type {string[]} */ ...args) => runGit(dir, args, env, gitTimeoutMs)
  try {
    const [gitDir, commonDir] = git(real, 'rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir').split(
      '\n',
    )
    // Git older than 2.31 echoes the unknown flag back instead of failing.
    if (!isAbsolute(gitDir)) return real
    let checkout = real
    if (gitDir !== commonDir) {
      // A linked worktree. The first entry is the main one.
      const [first] = git(real, 'worktree', 'list', '--porcelain').split('\n')
      checkout = first.slice('worktree '.length)
    }
    // For submodules and separate git dirs the listed "worktree" is the git dir itself, so ask git from there.
    // It names the submodule's working directory, and fails when it knows of none.
    const root = git(checkout, 'rev-parse', '--show-toplevel')
    return isAbsolute(root) ? realpathSync.native(root) : real
  } catch (error) {
    onGitError?.(error)
    return real
  }
}

/**
 * @param {string} cwd
 * @param {NodeJS.ProcessEnv} [env]
 * @param {{ gitTimeoutMs?: number, onGitError?: (error: unknown) => void }} [options]
 * @returns {string | null} null when the working directory does not exist or cannot be read
 */
export function findHarnessRoot(cwd, env = process.env, options = {}) {
  try {
    return resolveHarnessRoot(cwd, env, options)
  } catch {
    return null
  }
}

/**
 * @param {string} root
 * @returns {string} 16 hex chars
 */
export function harnessKey(root) {
  return createHash('sha256').update(root).digest('hex').slice(0, 16)
}

/**
 * A variable that does not hold an absolute path counts as unset: it would name another place in each working directory,
 * and could put the keys inside a repository.
 *
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string}
 */
export function stateHome(env = process.env) {
  const { HARNESS_COLLAB_HOME: own = '', XDG_CONFIG_HOME: xdg = '' } = env
  if (isAbsolute(own)) return own
  return join(isAbsolute(xdg) ? xdg : join(env.HOME || homedir(), '.config'), 'harness-collab')
}

/**
 * @param {NodeJS.ProcessEnv} env
 * @returns {string | null} the name of the variable that `stateHome` had to ignore
 */
export function ignoredStateVariable({ HARNESS_COLLAB_HOME: own = '', XDG_CONFIG_HOME: xdg = '' }) {
  if (isAbsolute(own)) return null
  if (own !== '') return 'HARNESS_COLLAB_HOME'
  return xdg === '' || isAbsolute(xdg) ? null : 'XDG_CONFIG_HOME'
}

/** The parent of every harness's state directory. */
export const harnessesDir = (env = process.env) => join(stateHome(env), 'harnesses')

/**
 * @param {string} key
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string}
 */
export function harnessStateDir(key, env = process.env) {
  return join(harnessesDir(env), key)
}

/**
 * @param {string} root
 * @returns {string}
 */
export function markerPath(root) {
  return join(root, '.claude', 'harness-collab.local.json')
}

/**
 * Never derived from TMPDIR: processes with different temp dirs must agree on the path. Falls back to /tmp when the
 * path would reach 100 bytes, because Unix socket paths are limited to about that. Nothing is created here.
 *
 * @param {string} key
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string}
 */
export function socketPath(key, env = process.env) {
  const path = join(stateHome(env), 'run', `${key}.sock`)
  if (Buffer.byteLength(path) < 100) return path
  // getuid exists on every supported platform (macOS and Linux).
  return join('/tmp', `harness-collab-${process.getuid?.()}`, `${key}.sock`)
}
