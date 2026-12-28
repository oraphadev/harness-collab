/** Linked harnesses in a temporary directory, and nodes started on them in this process or as real CLI processes. */
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { main } from '../../plugin/src/cli.js'
import { fingerprint, generateSeed } from '../../plugin/src/identity.js'
import { deriveKeys, generateInvite, parseInvite } from '../../plugin/src/invite.js'
import { harnessKey, socketPath } from '../../plugin/src/paths.js'
import { lockPath, logPath, writeMarker, writeSecrets } from '../../plugin/src/state.js'
import { publicKeyFromSeed } from '../../plugin/src/transport/keys.js'

export const BIN = fileURLToPath(new URL('../../plugin/bin/harness-collab', import.meta.url))

/** @typedef {import('../../plugin/src/cli.js').Io} Io */
/** @typedef {ReturnType<typeof createSandbox>} Sandbox */
/** @typedef {ReturnType<Sandbox['harness']>} Harness */

/** It only decides how long a failure takes: generous, because a loaded machine starts processes slowly. */
const LIMIT_MS = 30_000

/** For `spawnSync` and `execFileSync`: nothing else in the process, not even a timer of the test, runs meanwhile. */
export const SYNC_LIMIT = { timeout: LIMIT_MS, killSignal: /** @type {const} */ ('SIGKILL') }

/** @param {() => unknown} condition */
export async function until(condition, timeoutMs = LIMIT_MS) {
  const deadline = Date.now() + timeoutMs
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error(`condition not met: ${condition}`)
    await sleep(5)
  }
}

/**
 * Replaces the global timers until the end of the test: time only passes with `tick`. Written while Node.js 20 was
 * supported, where the `clearTimeout` of `t.mock.timers` could remove another timer.
 * @param {import('node:test').TestContext} t
 */
export function fakeTimers(t) {
  /** @typedef {{ at: number, every: number | null, run: () => void, ref: () => Timer, unref: () => Timer }} Timer */
  /** @type {Set<Timer>} */
  const timers = new Set()
  let now = 0
  const create =
    (/** @type {boolean} */ repeats) =>
    (/** @type {(...args: any[]) => void} */ callback, ms = 1, /** @type {any[]} */ ...args) => {
      const delay = Math.max(1, ms)
      /** @type {Timer} */
      const timer = {
        at: now + delay,
        every: repeats ? delay : null,
        run: () => callback(...args),
        ref: () => timer,
        unref: () => timer,
      }
      timers.add(timer)
      return timer
    }
  const { clearTimeout: clearReal } = globalThis
  // It may be one from before.
  const clear = (/** @type {any} */ timer) => {
    if (!timers.delete(timer)) clearReal(timer)
  }
  t.mock.method(globalThis, 'setTimeout', /** @type {any} */ (create(false)))
  t.mock.method(globalThis, 'setInterval', /** @type {any} */ (create(true)))
  t.mock.method(globalThis, 'clearTimeout', clear)
  t.mock.method(globalThis, 'clearInterval', clear)
  return {
    /** Runs what is due within `ms`, in order. */
    tick(/** @type {number} */ ms) {
      const end = now + ms
      for (;;) {
        const [next] = [...timers].filter(({ at }) => at <= end).sort((a, b) => a.at - b.at)
        if (!next) break
        now = next.at
        if (next.every === null) timers.delete(next)
        else next.at += next.every
        next.run()
      }
      now = end
    },
  }
}

/**
 * Waits for an event of a child process, which is killed when it takes too long.
 * @param {import('node:child_process').ChildProcess} child
 * @param {Promise<any[]>} event
 * @param {string} what it should have done
 * @returns {Promise<any[]>}
 */
async function within(child, event, what) {
  /** @type {NodeJS.Timeout | undefined} */
  let timer
  const limit = new Promise((_, reject) => {
    timer = setTimeout(() => {
      child.kill('SIGKILL')
      reject(new Error(`process ${child.pid} did not ${what} within ${LIMIT_MS} ms, and was killed`))
    }, LIMIT_MS)
  })
  try {
    return await Promise.race([event, limit])
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Listens from now on, so call it right after the spawn. The limit counts from each call of the function it returns.
 * @param {import('node:child_process').ChildProcess} child
 * @returns {() => Promise<any[]>} waits for the end of the process and of its output: the exit code and the signal
 */
export function closing(child) {
  const closed = once(child, 'close')
  return () => within(child, closed, 'end')
}

/** @param {import('node:child_process').ChildProcess & { stdout: import('node:stream').Readable }} child */
export const firstOutput = (child) => within(child, once(child.stdout, 'data'), 'print anything')

/**
 * @param {string} cwd
 * @param {NodeJS.ProcessEnv} env
 * @param {Partial<Io>} [extra]
 */
export function createIo(cwd, env, extra = {}) {
  const output = { stdout: '', stderr: '' }
  /** @param {'stdout'|'stderr'} name */
  const sink = (name) =>
    /** @type {NodeJS.WritableStream} */ (
      /** @type {unknown} */ ({
        write: (/** @type {string} */ text) => {
          output[name] += text
          return true
        },
      })
    )
  /** @type {Io} */
  const io = { stdout: sink('stdout'), stderr: sink('stderr'), stdin: process.stdin, env, cwd, ...extra }
  return { io, output }
}

/** Everything a test creates: `cleanup` stops the nodes and processes, then deletes the files. */
export function createSandbox() {
  // Short, and not resolved, which would make it longer: a socket path has room for about 100 bytes.
  const base = mkdtempSync(join(tmpdir(), 'hc-'))
  /** @type {(() => Promise<unknown>)[]} */
  const cleanups = []
  const invite = generateInvite()

  /**
   * Each harness has a state home of its own, as if it were on another machine, unless `home` names one to share.
   * @param {string} name
   * @param {{ linked?: boolean, home?: string }} [options]
   */
  function harness(name, { linked = true, home = join(base, name, 'h') } = {}) {
    mkdirSync(join(base, name, 'p'), { recursive: true })
    const root = realpathSync.native(join(base, name, 'p'))
    /** @type {NodeJS.ProcessEnv} */
    const env = { PATH: process.env.PATH, HOME: join(base, name), HARNESS_COLLAB_HOME: home }
    const key = harnessKey(root)
    const seed = generateSeed()
    const publicKey = publicKeyFromSeed(seed).toString('hex')
    const network = deriveKeys(parseInvite(invite)).label
    if (linked) {
      writeSecrets(key, { invite, seed: seed.toString('hex'), createdSettingsLocal: false }, env)
      writeMarker(root, {
        version: 1,
        owner: { name },
        publicKey,
        fingerprint: fingerprint(publicKey),
        network,
        joinedAt: new Date().toISOString(),
        exclude: [],
      })
    }
    const socket = socketPath(key, env)
    if (!socket.startsWith(base)) throw new Error('the temporary directory is too deep for a socket')
    return {
      name,
      root,
      env,
      key,
      publicKey,
      network,
      socket,
      lock: lockPath(key, env),
      label: `${name}'s harness [${fingerprint(publicKey)}]`,
      logText: () => (existsSync(logPath(key, env)) ? readFileSync(logPath(key, env), 'utf8') : ''),
      /** @returns {any[]} */
      logs() {
        return this.logText()
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line))
      },
      /**
       * Runs a command in this process.
       * @param {string[]} args
       * @param {Partial<Io>} [extra]
       */
      async run(args, extra) {
        const { io, output } = createIo(root, env, extra)
        const status = await main(args, io)
        return { status, ...output }
      },
    }
  }

  /**
   * Runs the real CLI. The memory transport connects nodes of one process only, so the node stays alone.
   * @param {Harness} on
   * @param {string[]} args
   */
  function cli(on, args) {
    const child = spawn(process.execPath, [BIN, ...args], {
      cwd: on.root,
      env: { ...on.env, HARNESS_COLLAB_TRANSPORT: 'memory' },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const output = { stdout: '', stderr: '' }
    child.stdout.setEncoding('utf8').on('data', (text) => {
      output.stdout += text
    })
    child.stderr.setEncoding('utf8').on('data', (text) => {
      output.stderr += text
    })
    const ended = closing(child)
    const closed = async () => /** @type {number | null} */ ((await ended())[0])
    cleanups.push(async () => {
      child.kill('SIGKILL')
      await closed()
    })
    return { child, output, closed }
  }

  return {
    base,
    harness,
    cli,
    /** @param {() => Promise<unknown>} cleanup */
    defer: (cleanup) => cleanups.push(cleanup),
    async cleanup() {
      await Promise.allSettled(cleanups.map((run) => run()))
      rmSync(base, { recursive: true, force: true })
    },
  }
}
