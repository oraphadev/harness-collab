/**
 * The processes above the node. The Bash tool of Claude Code runs a command through a shell that waits for it, so the
 * direct parent of a node outlives a Claude Code that is killed: the whole chain has to be watched.
 */
import { execFileSync } from 'node:child_process'

const PS_TIMEOUT_MS = 2000

/** @param {number} pid */
export function isAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    // Anything else, such as EPERM, means that the process exists.
    return /** @type {NodeJS.ErrnoException} */ (error).code !== 'ESRCH'
  }
}

/**
 * @param {NodeJS.ProcessEnv} env
 * @returns {Map<number, number>} the parent of every process, by pid
 * @throws when `ps` is missing, fails or takes too long
 */
function readParents(env) {
  const text = execFileSync('ps', ['-A', '-o', 'pid=', '-o', 'ppid='], {
    env,
    encoding: 'utf8',
    timeout: PS_TIMEOUT_MS,
    killSignal: 'SIGKILL',
    maxBuffer: Number.POSITIVE_INFINITY,
    stdio: ['ignore', 'pipe', 'ignore'],
  })
  return new Map(Array.from(text.matchAll(/^\s*(\d+)\s+(\d+)\s*$/gm), ([, pid, ppid]) => [Number(pid), Number(ppid)]))
}

/**
 * @param {NodeJS.ProcessEnv} env
 * @returns {{ pids: number[], complete: boolean }} the pids above this process, the nearest first and without pid 1.
 *   Only the direct parent, and not `complete`, when the others cannot be found out
 */
export function readAncestors(env) {
  const parent = process.ppid
  /** @type {Map<number, number>} */
  let parents
  try {
    parents = readParents(env)
  } catch {
    parents = new Map()
  }
  /** @type {number[]} */
  const pids = []
  // Zero is a parent outside the container that this process runs in.
  for (let pid = parent; pid > 1 && !pids.includes(pid); pid = parents.get(pid) ?? 0) pids.push(pid)
  return { pids, complete: pids.every((pid) => parents.has(pid)) }
}
