/**
 * Simulated machines for the opt-in suites: a copy of the fixture as the harness, a state home of its own, and the
 * real CLI and the real `claude` run on it as processes.
 */
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { harnessKey } from '../../../plugin/src/paths.js'
import { logPath } from '../../../plugin/src/state.js'
import { claudeConfigDir } from './score.js'

export const PLUGIN = fileURLToPath(new URL('../../../plugin', import.meta.url))
const BIN = join(PLUGIN, 'bin', 'harness-collab')
const FAKE_PEER = fileURLToPath(new URL('fake-peer.js', import.meta.url))
const FIXTURE = fileURLToPath(new URL('../../fixtures/harness', import.meta.url))

const COMMAND_TIMEOUT_MS = 150_000
const DISCOVERY_WAIT_MS = 60_000
const DISCOVERY_ATTEMPTS = 2
const FAKE_PEER_START_MS = 60_000
/** More than a node takes to stop by itself. */
const KILL_GRACE_MS = 8000

/**
 * What a Claude Code session sets for its children. A suite started from inside one must measure a session of its
 * own, not a child of that one. The credentials and the configuration stay.
 */
const SESSION_VARIABLES = new Set([
  'CLAUDECODE',
  'CLAUDE_CODE_CHILD_NOTES_DIR',
  'CLAUDE_CODE_CHILD_SESSION',
  'CLAUDE_CODE_ENTRYPOINT',
  'CLAUDE_CODE_EXECPATH',
  'CLAUDE_CODE_MESSAGING_SOCKET',
  'CLAUDE_CODE_MESSAGING_TOKEN',
  'CLAUDE_CODE_SESSION_ATTENDED',
  'CLAUDE_CODE_SESSION_ID',
  'CLAUDE_CODE_STARTER_READS_FOLDER_SETTINGS',
  'CLAUDE_EFFORT',
  'CLAUDE_PID',
  'HARNESS_COLLAB_RESPONDER',
  'HARNESS_COLLAB_TRANSPORT',
])

/** What the test runner and npm set: names that would tell an agent, or the node it talks to, that it is being tried. */
const RUNNER_PREFIXES = ['HC_E2E', 'NODE_TEST', 'npm_']
/** `NODE_OPTIONS` is how a runner hands flags down. The others hold the directory or the command of the suite. */
const RUNNER_VARIABLES = new Set(['NODE_OPTIONS', 'INIT_CWD', 'OLDPWD', 'PWD', '_'])
/** The directories that `npm run` puts at the front of PATH. */
const NPM_PATH_ENTRY = /[\\/]node_modules[\\/](\.bin$|@npmcli[\\/]run-script[\\/])/

/**
 * The environment of the processes of a simulated machine: `source` without the parent session and the runner.
 * @param {NodeJS.ProcessEnv} source
 * @returns {NodeJS.ProcessEnv}
 */
export function agentEnv(source) {
  const env = Object.fromEntries(
    Object.entries(source).filter(
      ([name]) =>
        !SESSION_VARIABLES.has(name) &&
        !RUNNER_VARIABLES.has(name) &&
        !RUNNER_PREFIXES.some((prefix) => name.startsWith(prefix)),
    ),
  )
  if (source.npm_lifecycle_event && env.PATH) {
    env.PATH = env.PATH.split(delimiter)
      .filter((entry) => !NPM_PATH_ENTRY.test(entry))
      .join(delimiter)
  }
  return env
}

/** @typedef {ReturnType<typeof createStage>} Stage */
/** @typedef {ReturnType<Stage['machine']>} Machine */
/** @typedef {{ stdout: string, stderr: string, code: number | null, ms: number, timedOut: boolean }} Finished */

/** The result object in what `claude --output-format json` printed, or null. @param {string} stdout */
export function claudeResult(stdout) {
  try {
    const parsed = JSON.parse(stdout)
    return Array.isArray(parsed) ? parsed.filter((item) => item.type === 'result').at(-1) : parsed
  } catch {
    return null
  }
}

/**
 * What the `claude` of this environment brings into a run, so that two samples can be compared. A run that passes no
 * `--setting-sources` loads the user's settings.
 * @param {NodeJS.ProcessEnv} env
 */
export function claudeSetup(env) {
  const path = join(claudeConfigDir(env), 'settings.json')
  const settings = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : null
  return {
    cliVersion: execFileSync('claude', ['--version'], { env, encoding: 'utf8' }).trim(),
    userSettingsLoaded: settings !== null,
    enabledPlugins: Object.entries(settings?.enabledPlugins ?? {})
      .filter(([, enabled]) => enabled)
      .map(([name]) => name),
  }
}

/** Everything a suite starts and writes. `cleanup` stops the processes, the newest first, then deletes the files. */
export function createStage() {
  // The agent sees this path, so its name must not tell that this is a test. Short, for the socket paths.
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'hc-')))
  /** @type {(() => Promise<unknown>)[]} */
  const stops = []
  let closing = false
  /** After cleanup began, a new process or directory would outlive it, and a new agent would still be paid for. */
  function assertOpen() {
    if (closing) throw new Error('the stage is cleaning up: nothing more may start')
  }

  /**
   * @param {string} command
   * @param {string[]} args
   * @param {{ cwd: string, env: NodeJS.ProcessEnv, input?: string, timeoutMs?: number }} options
   */
  function start(command, args, { cwd, env, input, timeoutMs }) {
    assertOpen()
    const began = performance.now()
    const child = spawn(command, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] })
    const output = { stdout: '', stderr: '' }
    child.stdout.setEncoding('utf8').on('data', (text) => {
      output.stdout += text
    })
    child.stderr.setEncoding('utf8').on('data', (text) => {
      output.stderr += text
    })
    child.stdin.on('error', () => {})
    // Left open, it tells the fake peer that this process is alive.
    if (input !== undefined) child.stdin.end(input)
    let timedOut = false
    // `finally`: a command that cannot be spawned rejects, and its timer must not keep this process alive.
    const closed = once(child, 'close')
      .then(([code]) => {
        return /** @type {Finished} */ ({ ...output, code, ms: Math.round(performance.now() - began), timedOut })
      })
      .finally(() => clearTimeout(timer))
    async function stop() {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM')
      const force = setTimeout(() => child.kill('SIGKILL'), KILL_GRACE_MS)
      try {
        return await closed
      } finally {
        clearTimeout(force)
      }
    }
    const timer = setTimeout(() => {
      timedOut = true
      stop().catch(() => {})
    }, timeoutMs ?? 2_147_483_647)
    stops.push(stop)
    return { output, closed, stop }
  }

  /**
   * @param {string} name also the directory, so it must not tell the agent anything
   */
  function machine(name) {
    assertOpen()
    const root = join(base, name, 'project')
    /** @type {NodeJS.ProcessEnv} */
    const env = { ...agentEnv(process.env), HARNESS_COLLAB_HOME: join(base, name, 'h'), PWD: root }
    mkdirSync(join(base, name), { recursive: true })
    cpSync(FIXTURE, root, { recursive: true })
    execFileSync('git', ['init', '-q'], { cwd: root, env })
    const key = harnessKey(root)

    const cli = (/** @type {string[]} */ ...args) =>
      start(process.execPath, [BIN, ...args], { cwd: root, env, input: '', timeoutMs: COMMAND_TIMEOUT_MS }).closed

    return {
      root,
      env,
      key,
      cli,
      /** Runs a command that must succeed. @param {string[]} args */
      async must(...args) {
        const done = await cli(...args)
        // Without the arguments: one of them may be an invite code.
        if (done.code !== 0) throw new Error(`harness-collab ${args[0]} exited with ${done.code}: ${done.stderr}`)
        return done.stdout
      },
      /** @returns {Promise<import('../../../plugin/src/commands/status.js').Status>} */
      async status(/** @type {string[]} */ ...args) {
        return JSON.parse((await cli('status', '--json', ...args)).stdout)
      },
      /** Starts the node. @param {string} session */
      up: (session) => start(process.execPath, [BIN, 'up', '--session', session], { cwd: root, env }),
      /**
       * Waits for a peer, and once more when there is none.
       * @returns {Promise<{ peers: string[], ms: number }>} the names of the peers online, and how long it took
       */
      async discover() {
        const began = performance.now()
        /** @type {string[]} */
        let peers = []
        for (let attempt = 0; attempt < DISCOVERY_ATTEMPTS && peers.length === 0; attempt++) {
          const status = await this.status('--wait-online', '15000', '--wait-peers', String(DISCOVERY_WAIT_MS))
          peers = status.peers.map((peer) => peer.name)
        }
        return { peers, ms: Math.round(performance.now() - began) }
      },
      /** What a SessionStart hook prints for a session in this harness. */
      sessionStart() {
        const input = { cwd: root, session_id: 'e2e', hook_event_name: 'SessionStart', source: 'startup' }
        const args = [join(PLUGIN, 'src', 'hook-entry.js'), 'session-start']
        return start(process.execPath, args, { cwd: root, env, input: JSON.stringify(input), timeoutMs: 15_000 }).closed
      },
      /**
       * @param {string[]} args
       * @param {number} timeoutMs
       */
      claude: (args, timeoutMs) => start('claude', args, { cwd: root, env, input: '', timeoutMs }).closed,
      /** @returns {{ event: string, [field: string]: unknown }[]} the node's log */
      logs() {
        const path = logPath(key, env)
        if (!existsSync(path)) return []
        return readFileSync(path, 'utf8')
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line))
      },
    }
  }

  return {
    base,
    machine,
    /**
     * Starts a peer that gives the same answer to every question, on a network of its own.
     * @param {string} name of its directory
     * @param {{ owner: string, answer: string }} options
     * @returns {Promise<string>} the invite code
     */
    async fakePeer(name, { owner, answer }) {
      assertOpen()
      const home = join(base, name)
      mkdirSync(home, { recursive: true })
      const env = { ...process.env, HARNESS_COLLAB_HOME: home }
      const peer = start(process.execPath, [FAKE_PEER, owner, answer], { cwd: home, env })
      let ended = false
      const markEnded = () => {
        ended = true
      }
      peer.closed.then(markEnded, markEnded)
      const deadline = Date.now() + FAKE_PEER_START_MS
      while (!peer.output.stdout.includes('\n')) {
        if (ended || Date.now() > deadline) throw new Error(`the fake peer did not start: ${peer.output.stderr}`)
        await new Promise((resolve) => setTimeout(resolve, 50))
      }
      return peer.output.stdout.trim()
    },
    async cleanup() {
      closing = true
      await Promise.allSettled(stops.reverse().map((stop) => stop()))
      rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
    },
  }
}
