import { VERSION } from './config.js'

/**
 * @typedef {object} Io
 * @property {NodeJS.WritableStream} stdout
 * @property {NodeJS.WritableStream} stderr
 * @property {NodeJS.ReadableStream} stdin
 * @property {NodeJS.ProcessEnv} env
 * @property {string} cwd empty when the working directory no longer exists
 * @property {(code: number) => void} [exit] ends the process at once, whatever is still open. Absent in tests
 * @property {import('./transport/index.js').TransportModule} [transport] used instead of `loadTransport`, for tests
 * @property {(file: string, args: string[], options: { cwd: string }) => Promise<unknown>} [exec] used instead of
 *   the promisified `execFile`, for tests
 * @property {Responder} [responder] used instead of `runResponder`, for tests
 * @property {typeof import('./node/lock.js').readLock} [readLock] used by the hooks instead of `readLock`, for tests
 * @property {number} [hookDeadlineMs] how long a hook may take, instead of its default, for tests
 */

/** @typedef {typeof import('./responder/run.js').runResponder} Responder */

/**
 * @typedef {object} Command
 * @property {string} summary
 * @property {string} usage one line
 * @property {[name: string, explanation: string][]} parameters arguments and options, besides `--help`
 * @property {(args: string[], io: Io) => Promise<number>} run
 * @property {(args: string[]) => boolean} [asksForHelp] other ways of this command to ask for its help
 */

/** @type {Record<string, () => Promise<Command>>} */
const COMMANDS = {
  init: () => import('./commands/init.js'),
  join: () => import('./commands/join.js'),
  leave: () => import('./commands/leave.js'),
  up: () => import('./commands/up.js'),
  ask: () => import('./commands/ask.js'),
  status: () => import('./commands/status.js'),
  invite: () => import('./commands/invite.js'),
  limit: () => import('./commands/limit.js'),
  whoami: () => import('./commands/whoami.js'),
  doctor: () => import('./commands/doctor.js'),
  probe: () => import('./commands/probe.js'),
  setup: () => import('./commands/setup.js'),
  context: () => import('./commands/context.js'),
  hook: () => import('./commands/hook.js'),
}

/** Commands that only Claude Code and the skills use, so they are not advertised to people. */
const HIDDEN = new Set(['context', 'hook'])

/** Commands that run inside a session and must never look broken there: whatever fails, they exit with 0. */
const QUIET = new Set(['ask', 'context', 'hook'])

async function help() {
  const names = Object.keys(COMMANDS).filter((name) => !HIDDEN.has(name))
  const width = Math.max(...names.map((name) => name.length))
  const lines = await Promise.all(
    names.map(async (name) => `  ${name.padEnd(width)}  ${(await COMMANDS[name]()).summary}`),
  )
  return [
    'Usage: harness-collab <command> [options]',
    '',
    'Commands:',
    ...lines,
    '',
    'Options:',
    '  -h, --help     Show this help',
    '  -v, --version  Show the version',
    '',
    'Run harness-collab <command> --help for the options of a command.',
    '',
  ].join('\n')
}

/** What comes after `--` is never an option. @param {string[]} args */
function asksForHelp(args) {
  const end = args.indexOf('--')
  return (end < 0 ? args : args.slice(0, end)).some((arg) => arg === '--help' || arg === '-h')
}

/** @param {Command} command */
function commandHelp({ summary, usage, parameters }) {
  /** @type {Command['parameters']} */
  const rows = [...parameters, ['-h, --help', 'Show this help']]
  const width = Math.max(...rows.map(([name]) => name.length))
  const lines = rows.map(([name, explanation]) => `  ${name.padEnd(width)}  ${explanation}`)
  return [usage, '', `${summary}.`, '', 'Options:', ...lines, ''].join('\n')
}

/**
 * Help is handled here for every command, before any of its code runs.
 *
 * @param {() => Promise<Command>} load
 * @param {string[]} args
 * @param {Io} io
 */
async function runCommand(load, args, io) {
  const command = await load()
  if (!asksForHelp(args) && !command.asksForHelp?.(args)) return command.run(args, io)
  io.stdout.write(commandHelp(command))
  return 0
}

/** @returns {Io} */
function processIo() {
  const { stdout, stderr, stdin, env } = process
  // Whoever was reading may be gone, as when the session ends before its node. That is no reason to crash.
  for (const stream of [stdout, stderr]) stream.on('error', () => {})
  const exit = (/** @type {number} */ code) => process.exit(code)
  return { stdout, stderr, stdin, env, exit, cwd: workingDirectory() }
}

function workingDirectory() {
  try {
    return process.cwd()
  } catch {
    // It was deleted. Each command decides what that means.
    return ''
  }
}

/**
 * @param {string} name
 * @param {() => Promise<Command>} load
 * @param {string[]} args
 * @param {Io} io
 * @returns {Promise<number>}
 */
async function runQuietly(name, load, args, io) {
  try {
    return await runCommand(load, args, io)
  } catch (error) {
    try {
      const { logCommandFailure } = await import('./log.js')
      logCommandFailure(name, error, io)
    } catch {
      // Nothing works, not even the log. The session goes on regardless.
    }
    return 0
  }
}

/**
 * Runs one CLI invocation and resolves to its exit code. Never exits the process.
 *
 * @param {string[]} argv arguments after the executable name
 * @param {Io} [io]
 * @param {Record<string, () => Promise<Command>>} [commands] for tests
 * @returns {Promise<number>}
 */
export async function main(argv, io = processIo(), commands = COMMANDS) {
  const [name, ...args] = argv
  if (name === '--version' || name === '-v') {
    io.stdout.write(`${VERSION}\n`)
    return 0
  }
  if (name === undefined || name === '--help' || name === '-h') {
    io.stdout.write(await help())
    return 0
  }
  if (!Object.hasOwn(commands, name)) {
    io.stderr.write(`unknown command: ${name}\nRun harness-collab --help to list commands.\n`)
    return 2
  }
  return QUIET.has(name) ? runQuietly(name, commands[name], args, io) : runCommand(commands[name], args, io)
}
