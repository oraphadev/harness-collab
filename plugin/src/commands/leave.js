import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { parseArgs } from 'node:util'

export const summary = 'Unlink this harness and remove its local collaboration state'

export const usage = 'usage: harness-collab leave'
/** @type {import('../cli.js').Command['parameters']} */
export const parameters = []
const POLL_INTERVAL_MS = 100
const STOP_TIMEOUT_MS = 2000
const STOP_WAIT_MS = 6000
const SIGTERM_WAIT_MS = 2000

/** A step that could not even tell whether there was something to remove. */
class CheckError extends Error {}

/** @param {string} path */
function readBytes(path) {
  try {
    return readFileSync(path, 'latin1')
  } catch {
    return null
  }
}

/**
 * @param {string} path
 * @param {string} text
 * @throws when the text is not something a rule could be removed from
 */
function checkSettings(path, text) {
  let allow
  try {
    allow = JSON.parse(text)?.permissions?.allow
  } catch {
    // The parser's message quotes the file.
    throw new Error(`${path} is not valid JSON`)
  }
  if (allow !== undefined && !Array.isArray(allow)) throw new Error(`${path} has an unexpected structure`)
}

/**
 * @param {string} path the lock file
 * @returns {number | null} the process it names
 */
function lockedPid(path) {
  try {
    const { pid } = JSON.parse(readFileSync(path, 'utf8'))
    // Zero and negative numbers name process groups.
    return Number.isInteger(pid) && pid > 0 ? pid : null
  } catch {
    return null
  }
}

/**
 * @param {string} path the lock file
 * @param {number} pid
 * @returns {boolean} whether that process is alive and still named by the lock
 */
function holdsLock(path, pid) {
  try {
    if (JSON.parse(readFileSync(path, 'utf8')).pid !== pid) return false
    process.kill(pid, 0)
    return true
  } catch (error) {
    // EPERM means that the process exists. Everything else: no lock, or no process.
    return /** @type {NodeJS.ErrnoException} */ (error).code === 'EPERM'
  }
}

/**
 * @param {() => boolean} condition
 * @param {number} ms
 * @returns {Promise<boolean>} whether it became true in time
 */
async function waitFor(condition, ms) {
  const deadline = performance.now() + ms
  while (!condition()) {
    if (performance.now() >= deadline) return false
    await sleep(POLL_INTERVAL_MS)
  }
  return true
}

/**
 * Asks the node to stop and to tell its peers that it is leaving for good, and signals it if it does not stop. Only the
 * process named by this harness's lock is signalled.
 *
 * @param {string} key
 * @param {NodeJS.ProcessEnv} env
 * @returns {Promise<boolean>} false when there was no node
 * @throws when the node could not be confirmed stopped
 */
async function stopNode(key, env) {
  const [{ readLock }, { ipcRequest }, { lockPath }] = await Promise.all([
    import('../node/lock.js'),
    import('../node/ipc.js'),
    import('../state.js'),
  ])
  const lock = lockPath(key, env)
  const holder = await readLock(key, env)
  if (!holder) {
    // A live process that does not answer may be a stuck node, or an unrelated one that got its pid: no signal.
    const pid = lockedPid(lock)
    if (pid !== null && holdsLock(lock, pid)) throw new Error(`process ${pid}, named by the lock, is still running`)
    return false
  }
  const { pid, socketPath } = holder
  const released = () => !holdsLock(lock, pid)
  try {
    await ipcRequest(socketPath, { op: 'stop', leaving: true }, { timeoutMs: STOP_TIMEOUT_MS })
  } catch {
    // It may still be starting, or be stuck. The lock tells whether it stopped.
  }
  if (await waitFor(released, STOP_WAIT_MS)) return true
  try {
    process.kill(pid, 'SIGTERM')
  } catch {
    // Gone in the meantime, or not ours to signal. The wait below tells which.
  }
  if (await waitFor(released, SIGTERM_WAIT_MS)) return true
  throw new Error(`process ${pid} still holds the lock`)
}

/**
 * @param {string[]} args
 * @param {import('../cli.js').Io} io
 * @returns {Promise<number>}
 */
export async function run(args, io) {
  try {
    parseArgs({ args, options: {} })
  } catch {
    // Never the parser's message: it quotes the arguments, and one of them may be an invite code.
    io.stderr.write(`harness-collab leave: invalid arguments\n${usage}\n`)
    return 2
  }
  const [paths, state, files] = await Promise.all([
    import('../paths.js'),
    import('../state.js'),
    import('../project-files.js'),
  ])
  const { env } = io
  const root = paths.findHarnessRoot(io.cwd, env)
  if (root === null) {
    io.stderr.write(`${paths.NO_DIRECTORY}\n`)
    return 1
  }
  const key = paths.harnessKey(root)

  // Read before the state goes away: what linking did is what gets undone.
  const link = state.linkState(root, env)
  /** @type {import('../state.js').Secrets | null} */
  let secrets = null
  try {
    secrets = state.readSecrets(key, env)
  } catch {
    // A broken link.
  }
  // Where there is no record, the rule and the line of a link are taken to be ours. Without a link nothing is.
  const removeRule = link !== 'unlinked' && secrets?.addedAskRule !== false
  const removeLine = link !== 'unlinked' && secrets?.addedExcludeLine !== false
  // The other way round for the rest: only a record allows removing it.
  const removeSettingsLine = secrets?.addedSettingsExcludeLine === true
  const deleteIfCreated = secrets?.createdSettingsLocal === true
  const removeDirectory = secrets?.createdClaudeDir === true
  const dropLeadingNewline = secrets?.excludeAddedLeadingNewline === true

  /**
   * Each resolves to whether there was something to remove.
   * @type {{ done: string, failed: string, unchecked?: string, remove: () => boolean | Promise<boolean> }[]}
   */
  const steps = [
    { done: 'stopped the node', failed: 'could not confirm that the node stopped', remove: () => stopNode(key, env) },
    {
      done: 'removed the permission rule from .claude/settings.local.json',
      failed: 'could not remove the permission rule from .claude/settings.local.json',
      remove() {
        if (!removeRule) return false
        const path = files.settingsPath(root)
        const before = readBytes(path)
        files.removeAskPermission(root, { deleteIfCreated })
        const after = readBytes(path)
        if (after !== before) return true
        // A file that cannot be understood is left alone. That is no success if the rule is in it.
        if (after?.includes(files.ASK_RULE)) checkSettings(path, after)
        return false
      },
    },
    {
      done: 'removed the local git exclude line',
      failed: 'could not remove the local git exclude line',
      unchecked: 'could not check the local git exclude file',
      remove() {
        if (!removeLine && !removeSettingsLine) return false
        const path = files.excludePath(root, env)
        if (path === null) {
          // Outside a repository there is no such file. Inside one, git should have named it.
          if (!existsSync(join(root, '.git'))) return false
          throw new CheckError('git cannot read this repository, look for .claude/harness-collab.local.json in it')
        }
        const before = readBytes(path)
        files.removeExclude(root, env, {
          marker: removeLine,
          settings: removeSettingsLine,
          dropLeadingNewline,
        })
        return readBytes(path) !== before
      },
    },
    {
      done: 'removed .claude/harness-collab.local.json',
      failed: 'could not remove .claude/harness-collab.local.json',
      remove() {
        const present = existsSync(paths.markerPath(root))
        state.removeMarker(root, { removeDirectory })
        return present
      },
    },
    {
      done: 'removed local state (identity, invite, members, log)',
      failed: 'could not remove the local state',
      remove() {
        const present = existsSync(paths.harnessStateDir(key, env))
        state.destroyState(key, env)
        return present
      },
    },
  ]

  let removed = 0
  let failures = 0
  // Every step is attempted, whatever happened to the ones before it.
  for (const { done, failed, unchecked, remove } of steps) {
    try {
      if (!(await remove())) continue
      removed++
      io.stdout.write(`${done}\n`)
    } catch (error) {
      failures++
      const reason = /** @type {Error} */ (error).message.replace(/\s+/g, ' ')
      const what = error instanceof CheckError ? unchecked : failed
      io.stderr.write(`harness-collab: warning: ${what}: ${reason}\n`)
    }
  }
  if (removed === 0 && failures === 0) io.stdout.write('nothing to remove\n')
  return failures === 0 ? 0 : 1
}
