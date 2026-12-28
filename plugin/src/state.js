/**
 * What a linked harness keeps on disk: a non-secret marker inside the harness, and secrets and runtime files in a
 * private state directory. Also the atomic write that every other module uses.
 */
import { randomBytes } from 'node:crypto'
import { chmodSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { harnessesDir, harnessKey, harnessStateDir, markerPath, stateHome } from './paths.js'

/**
 * @typedef {{
 *   version: 1,
 *   owner: { name: string },
 *   publicKey: string,
 *   fingerprint: string,
 *   network: string,
 *   joinedAt: string,
 *   exclude: string[],
 *   model?: string,
 * } & import('./answer-limits.js').LimitFields} Marker the limits are as the user wrote them: `answerLimits` judges them
 */
/**
 * The booleans record what linking did, so that leaving undoes that and nothing else. A missing one is unknown.
 *
 * @typedef {{
 *   invite: string,
 *   seed: string,
 *   createdSettingsLocal: boolean,
 *   addedAskRule?: boolean,
 *   addedExcludeLine?: boolean,
 *   addedSettingsExcludeLine?: boolean,
 *   createdClaudeDir?: boolean,
 *   excludeAddedLeadingNewline?: boolean,
 * }} Secrets
 */

export class StateError extends Error {
  name = 'StateError'
}

const HEX = /^[0-9a-f]+$/i
const SEED = /^[0-9a-f]{64}$/i
const OPTIONAL_FLAGS = /** @type {const} */ ([
  'addedAskRule',
  'addedExcludeLine',
  'addedSettingsExcludeLine',
  'createdClaudeDir',
  'excludeAddedLeadingNewline',
])

export const secretsPath = (/** @type {string} */ key, env = process.env) =>
  join(harnessStateDir(key, env), 'secrets.json')
export const membersPath = (/** @type {string} */ key, env = process.env) =>
  join(harnessStateDir(key, env), 'members.json')
export const logPath = (/** @type {string} */ key, env = process.env) => join(harnessStateDir(key, env), 'log.jsonl')
export const lockPath = (/** @type {string} */ key, env = process.env) => join(harnessStateDir(key, env), 'node.lock')

/**
 * Replaces `path` in one step, so readers see the old content or the new. The parent directory must exist.
 *
 * @param {string} path
 * @param {string | Buffer} data
 * @param {number} mode exact, regardless of the umask
 */
export function writeFileAtomic(path, data, mode) {
  const temp = `${path}.${randomBytes(6).toString('hex')}.tmp`
  try {
    writeFileSync(temp, data, { mode, flag: 'wx' })
    chmodSync(temp, mode)
    renameSync(temp, path)
  } catch (error) {
    rmSync(temp, { force: true })
    throw error
  }
}

/**
 * @param {string} path
 * @returns {Record<string, unknown> | null} null when the file is absent
 * @throws {StateError}
 */
function readObject(path) {
  let text
  try {
    text = readFileSync(path, 'utf8')
  } catch (error) {
    const { code } = /** @type {NodeJS.ErrnoException} */ (error)
    if (code === 'ENOENT' || code === 'ENOTDIR') return null
    throw new StateError(`cannot read ${path} (${code})`)
  }
  let value
  try {
    value = JSON.parse(text)
  } catch {
    // The parser's message quotes the file, which may hold secrets.
    throw new StateError(`${path} is not valid JSON`)
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new StateError(`${path} does not hold a JSON object`)
  }
  return value
}

/**
 * @param {string} root
 * @returns {Marker | null}
 * @throws {StateError}
 */
export function readMarker(root) {
  const path = markerPath(root)
  const marker = /** @type {Marker | null} */ (readObject(path))
  if (marker === null) return null
  const valid =
    marker.version === 1 &&
    typeof marker.owner?.name === 'string' &&
    typeof marker.publicKey === 'string' &&
    HEX.test(marker.publicKey) &&
    typeof marker.fingerprint === 'string' &&
    typeof marker.network === 'string' &&
    typeof marker.joinedAt === 'string' &&
    Array.isArray(marker.exclude) &&
    marker.exclude.every((entry) => typeof entry === 'string') &&
    (marker.model === undefined || typeof marker.model === 'string')
  if (!valid) throw new StateError(`${path} lacks required fields`)
  return marker
}

/**
 * @param {string} root
 * @param {Marker} marker
 */
export function writeMarker(root, marker) {
  const path = markerPath(root)
  mkdirSync(dirname(path), { recursive: true })
  writeFileAtomic(path, `${JSON.stringify(marker, null, 2)}\n`, 0o644)
}

/**
 * Also removes `.claude/` when the marker was the only thing in it, unless told to keep it.
 * @param {string} root
 * @param {{ removeDirectory?: boolean }} [options]
 */
export function removeMarker(root, { removeDirectory = true } = {}) {
  const path = markerPath(root)
  rmSync(path, { force: true })
  if (!removeDirectory) return
  try {
    rmdirSync(dirname(path))
  } catch (error) {
    const { code = '' } = /** @type {NodeJS.ErrnoException} */ (error)
    if (!['ENOTEMPTY', 'EEXIST', 'ENOENT', 'ENOTDIR'].includes(code)) throw error
  }
}

/**
 * @param {string} key
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {Secrets | null}
 * @throws {StateError}
 */
export function readSecrets(key, env = process.env) {
  const path = secretsPath(key, env)
  const secrets = /** @type {Secrets | null} */ (readObject(path))
  if (secrets === null) return null
  const valid =
    typeof secrets.invite === 'string' &&
    typeof secrets.seed === 'string' &&
    SEED.test(secrets.seed) &&
    typeof secrets.createdSettingsLocal === 'boolean' &&
    OPTIONAL_FLAGS.every((flag) => secrets[flag] === undefined || typeof secrets[flag] === 'boolean')
  if (!valid) throw new StateError(`${path} lacks required fields`)
  return secrets
}

/**
 * Creates the state directory. Nothing else does, so that nothing recreates it after `destroyState`.
 *
 * @param {string} key
 * @param {Secrets} secrets
 * @param {NodeJS.ProcessEnv} [env]
 */
export function writeSecrets(key, secrets, env = process.env) {
  const dir = harnessStateDir(key, env)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  // mkdir leaves existing directories as they are.
  for (const path of [stateHome(env), dirname(dir), dir]) chmodSync(path, 0o700)
  writeFileAtomic(secretsPath(key, env), `${JSON.stringify(secrets, null, 2)}\n`, 0o600)
}

/**
 * Also removes the directories that the harnesses of this machine share, once there is no other harness.
 *
 * @param {string} key
 * @param {NodeJS.ProcessEnv} [env]
 */
export function destroyState(key, env = process.env) {
  rmSync(harnessStateDir(key, env), { recursive: true, force: true })
  try {
    rmdirSync(harnessesDir(env))
  } catch {
    // Another harness is linked.
    return
  }
  for (const path of [join(stateHome(env), 'run'), stateHome(env)]) {
    try {
      rmdirSync(path)
    } catch {
      // Absent, or something else is in it. An empty directory that stays is no failure either.
    }
  }
}

/**
 * @param {string} sessionId
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string[]} the keys of the harnesses with a lock that names the session. It may be stale
 */
export function keysLockedBy(sessionId, env = process.env) {
  let keys
  try {
    keys = readdirSync(harnessesDir(env))
  } catch {
    // Nothing was ever linked on this machine.
    return []
  }
  return keys.filter((key) => {
    try {
      return readObject(lockPath(key, env))?.sessionId === sessionId
    } catch {
      return false
    }
  })
}

/**
 * @param {string} root
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {'unlinked' | 'linked' | 'broken'}
 */
export function linkState(root, env = process.env) {
  try {
    const marker = readMarker(root)
    const secrets = readSecrets(harnessKey(root), env)
    if (marker && secrets) return 'linked'
    return marker || secrets ? 'broken' : 'unlinked'
  } catch (error) {
    if (error instanceof StateError) return 'broken'
    throw error
  }
}
