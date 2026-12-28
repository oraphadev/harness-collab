/**
 * Says what is wrong with the installation and how to fix it. Safe to run at any time, a node online included: it
 * changes nothing, leaves nothing behind, and prints no secret.
 */
import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { accessSync, constants, lstatSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { parseArgs } from 'node:util'
import { MIN_CLAUDE_VERSION, SECRET_BYTES } from '../config.js'
import { isOlder, isSupported, MIN_NODE_23_VERSION, MIN_NODE_LABEL, NODE_REQUIREMENT } from '../node-version.js'

export const summary = 'Check the installation and report how to fix any problem'

export const usage = 'usage: harness-collab doctor [--json] [--skip-network]'
/** @type {import('../cli.js').Command['parameters']} */
export const parameters = [
  ['--json', 'Print one JSON object, for a bug report'],
  ['--skip-network', 'Leave out the network check'],
]
const CLAUDE_TIMEOUT_MS = 10_000
/** Finding the harness takes up to three git commands, all before the first check. */
const GIT_TIMEOUT_MS = 3000
const NETWORK_TIMEOUT_MS = 20_000
const NETWORK_STOP_MS = 8000
const NETWORK_POLL_MS = 100
/** The longest path a Unix socket can have on macOS, the stricter of the supported platforms. */
const SOCKET_PATH_MAX_BYTES = 103
const REQUIRED_FLAGS = ['--restricted', '--permission-prompts', '--tools', '--max-budget-usd']
const VERSION_PATTERN = /\d+\.\d+\.\d+/

const UPDATE_CLAUDE = 'update Claude Code (claude update)'
const INSTALL_CLAUDE = 'install Claude Code and make sure "claude" is on your PATH'
const SETUP = 'harness-collab setup'
const EXCLUDE_FIX =
  'edit "exclude" in .claude/harness-collab.local.json (entries are patterns relative to the harness, without parentheses, line breaks, "." or ".." segments, "//", "~" or a leading "/")'
const SPEND_LIMIT_FIX = 'harness-collab limit <usd-per-hour>, or harness-collab limit off'
const limitFix = (/** @type {string} */ field) =>
  `edit "${field}" in .claude/harness-collab.local.json, or remove it for no limit`
const UNREACHABLE = 'could not reach the discovery network; a restrictive firewall may block UDP'
const CRASH_FIX = 'run harness-collab doctor again, and report this output if it persists'

/** @typedef {{ status: 'ok' | 'warn' | 'fail', detail: string, fix: string | null }} Result */
/**
 * What a test may put in place of the machine.
 * @typedef {Omit<import('../cli.js').Io, 'exec'> & {
 *   nodeVersion?: string,
 *   exec?: (file: string, args: string[], options: { timeoutMs: number }) =>
 *     Promise<{ code: number, stdout: string, stderr: string }>,
 *   importDeps?: () => Promise<any>,
 * }} DoctorIo
 */
/**
 * @typedef {{
 *   io: DoctorIo,
 *   root: string | null,
 *   gitSilent: boolean,
 *   skipNetwork: boolean,
 *   claude: string | null,
 *   hung: boolean,
 * }} Context
 */

const ok = (/** @type {string} */ detail) => /** @type {Result} */ ({ status: 'ok', detail, fix: null })
const warn = (/** @type {string} */ detail, /** @type {string} */ fix) =>
  /** @type {Result} */ ({ status: 'warn', detail, fix })
const fail = (/** @type {string} */ detail, /** @type {string} */ fix) =>
  /** @type {Result} */ ({ status: 'fail', detail, fix })

const codeOf = (/** @type {unknown} */ error) => {
  const { code, name } = /** @type {{ code?: unknown, name?: unknown }} */ (error ?? {})
  return String(code ?? name ?? 'unknown')
}

/** As a shell takes it. */
const quoted = (/** @type {string} */ path) => (/^[\w./+@-]+$/.test(path) ? path : `'${path.replaceAll("'", "'\\''")}'`)

/**
 * @param {NodeJS.ProcessEnv} env
 * @returns {NonNullable<DoctorIo['exec']>} rejects when the program cannot be run or does not finish in time
 */
const processRunner =
  (env) =>
  (file, args, { timeoutMs }) =>
    new Promise((resolve, reject) => {
      // Run away from the harness, where nothing it might write matters.
      const options = { env, cwd: tmpdir(), timeout: timeoutMs, killSignal: /** @type {const} */ ('SIGKILL') }
      const child = execFile(file, args, options, (error, stdout, stderr) => {
        if (!error) return resolve({ code: 0, stdout, stderr })
        if (error.killed) return reject(Object.assign(new Error(`${file} timed out`), { code: 'ETIMEDOUT' }))
        if (typeof error.code === 'number') return resolve({ code: error.code, stdout, stderr })
        reject(error)
      })
      child.stdin?.end()
    })

/**
 * @param {Context} context
 * @param {string} flag
 * @param {(output: { code: number, stdout: string, stderr: string }) => Result} judge
 * @param {string} notFound detail when there is no `claude`
 * @returns {Promise<Result>}
 */
async function askClaude({ io }, flag, judge, notFound) {
  const exec = io.exec ?? processRunner(io.env)
  try {
    return judge(await exec('claude', [flag], { timeoutMs: CLAUDE_TIMEOUT_MS }))
  } catch (error) {
    if (codeOf(error) === 'ENOENT') return fail(notFound, INSTALL_CLAUDE)
    if (codeOf(error) !== 'ETIMEDOUT') throw error
    const detail = `claude ${flag} did not finish within ${CLAUDE_TIMEOUT_MS / 1000} s`
    return fail(detail, `run "claude ${flag}" yourself to see what stops it`)
  }
}

/** @param {Context} context */
function checkNode({ io }) {
  const version = io.nodeVersion ?? process.versions.node
  if (isSupported(version)) return ok(`v${version}`)
  const on23 = `${MIN_NODE_23_VERSION.replace(/\.0$/, '')} on the 23 line`
  const least = version.startsWith('23.') ? on23 : MIN_NODE_LABEL
  return fail(`v${version} is older than ${least}`, `install Node.js ${NODE_REQUIREMENT}`)
}

/** @param {Context} context */
function checkClaude(context) {
  return askClaude(
    context,
    '--version',
    ({ stdout, stderr }) => {
      const version = VERSION_PATTERN.exec(stdout)?.[0]
      if (!version) {
        const [line] = (stdout || stderr).split('\n')
        // Nothing in it may pass for a line of this report.
        const printable = line.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, '')
        return fail([...printable].slice(0, 80).join('') || 'no output', UPDATE_CLAUDE)
      }
      context.claude = version
      if (!isOlder(version, MIN_CLAUDE_VERSION)) return ok(version)
      return fail(`${version} is older than ${MIN_CLAUDE_VERSION}`, UPDATE_CLAUDE)
    },
    'not found on PATH',
  )
}

/** @param {Context} context */
function checkClaudeFlags(context) {
  return askClaude(
    context,
    '--help',
    ({ stdout }) => {
      const missing = REQUIRED_FLAGS.filter((flag) => !new RegExp(`(?<![\\w-])${flag}(?![\\w-])`).test(stdout))
      if (missing.length === 0) return ok('every required flag is available')
      return fail(`missing: ${missing.join(', ')}`, UPDATE_CLAUDE)
    },
    'skipped: claude not found',
  )
}

/** @param {DoctorIo} io */
function importDeps(io) {
  // @ts-expect-error hyperswarm ships no type declarations
  return io.importDeps ? io.importDeps() : import('hyperswarm')
}

/** @param {Context} context */
async function checkDeps({ io }) {
  try {
    await importDeps(io)
  } catch (error) {
    return fail(`hyperswarm cannot be imported (${codeOf(error)})`, SETUP)
  }
  return ok('hyperswarm is installed')
}

/**
 * @param {string} path
 * @returns {import('node:fs').Stats | null} null when nothing is there
 */
function statIfPresent(path) {
  try {
    return statSync(path)
  } catch (error) {
    if (['ENOENT', 'ENOTDIR'].includes(codeOf(error))) return null
    throw error
  }
}

/** @param {string} path */
function isWritable(path) {
  try {
    accessSync(path, constants.W_OK | constants.X_OK)
    return true
  } catch {
    return false
  }
}

/** @param {Context} context */
async function checkStateDir({ io }) {
  const { ignoredStateVariable, stateHome } = await import('../paths.js')
  const home = stateHome(io.env)
  const ignored = ignoredStateVariable(io.env)
  const result = judgeStateDir(home)
  if (ignored === null || result.status !== 'ok') return result
  const detail = `${ignored} is not an absolute path, so it is ignored; using ${home}`
  return warn(detail, `set ${ignored} to an absolute path, or unset it`)
}

/** @param {string} home */
function judgeStateDir(home) {
  const elsewhere = 'set HARNESS_COLLAB_HOME to a directory of your own'
  let path = home
  let stats = statIfPresent(path)
  // The root directory always exists.
  while (stats === null && dirname(path) !== path) {
    path = dirname(path)
    stats = statIfPresent(path)
  }
  if (!stats?.isDirectory()) return fail(`${path} is not a directory`, `remove ${quoted(path)}, or ${elsewhere}`)
  if (path !== home) {
    if (isWritable(path)) return ok('will be created on first use')
    return fail(`${home} cannot be created: ${path} is not writable`, elsewhere)
  }
  if (stats.uid !== process.getuid?.()) return fail(`${home} belongs to another user`, elsewhere)
  if (!isWritable(home)) return fail(`${home} is not writable`, `chmod 700 ${quoted(home)}`)
  if (stats.mode & 0o077) return warn(`${home} is accessible to other users`, `chmod 700 ${quoted(home)}`)
  return ok(home)
}

/**
 * Listens on a socket and closes it again.
 * @param {string} path
 * @returns {Promise<void>}
 */
function tryListen(path) {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(path, () => server.close(() => resolve()))
  })
}

/** @param {Context} context */
async function checkSocket({ io, root }) {
  const [{ harnessKey, socketPath }, { readLock }] = await Promise.all([
    import('../paths.js'),
    import('../node/lock.js'),
  ])
  const key = harnessKey(root ?? io.cwd)
  const holder = await readLock(key, io.env)
  if (holder) return ok(`node online (pid ${holder.pid})`)

  const path = socketPath(key, io.env)
  const shorter = 'set HARNESS_COLLAB_HOME to a shorter path'
  if (Buffer.byteLength(path) > SOCKET_PATH_MAX_BYTES) return fail(`${path} is too long for a socket`, shorter)
  const dir = dirname(path)
  // The node refuses such a directory. In /tmp, another user may have created it first.
  const existing = lstatSync(dir, { throwIfNoEntry: false })
  if (existing && !(existing.isDirectory() && existing.uid === process.getuid?.())) {
    return fail(`${dir} is not a private directory of this user`, `remove ${quoted(dir)}`)
  }
  if (existing && !isWritable(dir)) return fail(`${dir} is not writable`, `chmod 700 ${quoted(dir)}`)

  const parent = statIfPresent(dirname(dir))?.isDirectory() ? dirname(dir) : tmpdir()
  let throwaway
  try {
    throwaway = mkdtempSync(join(parent, '.doctor-'))
    await tryListen(join(throwaway, randomBytes(2).toString('hex')))
  } catch (error) {
    const detail = `cannot create a Unix socket in ${parent} (${codeOf(error)})`
    return fail(detail, `make sure ${quoted(parent)} is a writable directory on a local disk`)
  } finally {
    if (throwaway) rmSync(throwaway, { recursive: true, force: true })
  }
  return ok(path)
}

/** @param {Context} context */
async function checkLink({ io, root, gitSilent }) {
  if (root === null) return fail('the working directory cannot be read', 'run doctor from your project directory')
  const [{ linkState, readMarker }, { invalidExcludes }, { invalidLimitMessage, invalidLimits }, { REPAIR_HINT }] =
    await Promise.all([
      import('../state.js'),
      import('../responder/command.js'),
      import('../answer-limits.js'),
      import('../link.js'),
    ])
  const state = linkState(root, io.env)
  const note = gitSilent ? ' (git did not answer; using the current directory)' : ''
  if (state === 'broken') {
    return fail(
      `the link is incomplete${note}`,
      `${REPAIR_HINT} Then run /harness-collab:start or /harness-collab:connect.`,
    )
  }
  const marker = state === 'linked' ? readMarker(root) : null
  const [invalid] = invalidExcludes(marker?.exclude ?? [])
  if (invalid !== undefined) return fail(`exclude entry ${invalid} cannot be applied`, EXCLUDE_FIX)
  const [limit] = invalidLimits(marker ?? {})
  if (limit !== undefined) {
    return fail(invalidLimitMessage(limit), limit === 'maxUsdPerHour' ? SPEND_LIMIT_FIX : limitFix(limit))
  }
  return ok(`${state}${note}`)
}

/** @param {Context} context */
async function checkPermissionRule({ io, root }) {
  const [{ linkState }, { ASK_RULE, settingsPath }] = await Promise.all([
    import('../state.js'),
    import('../project-files.js'),
  ])
  if (root === null || linkState(root, io.env) !== 'linked') return ok('not linked')
  const fix = `add "${ASK_RULE}" to permissions.allow in .claude/settings.local.json`
  let allow
  try {
    allow = JSON.parse(readFileSync(settingsPath(root), 'utf8'))?.permissions?.allow
  } catch (error) {
    // The parser's message quotes the file, so only the code or the name of the error is kept.
    if (codeOf(error) !== 'ENOENT') return warn(`cannot read .claude/settings.local.json (${codeOf(error)})`, fix)
  }
  if (Array.isArray(allow) && allow.includes(ASK_RULE)) return ok('the ask rule is present')
  return warn('the ask rule is missing', fix)
}

/**
 * @param {Promise<unknown>} promise
 * @param {number} ms
 * @returns {Promise<boolean>} whether it settled in time
 */
function settlesWithin(promise, ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), ms)
    const settled = () => {
      clearTimeout(timer)
      resolve(true)
    }
    promise.then(settled, settled)
  })
}

/**
 * `start` also resolves when nothing answered, so the DHT of the swarm is asked whether any node replied. A transport
 * that builds no swarm can only be judged by `start`.
 *
 * @param {import('../transport/index.js').Transport} transport not yet started
 * @param {() => any} swarm the swarm of the transport, once it has one
 * @returns {Promise<Result>}
 */
function probeNetwork(transport, swarm) {
  const reached = ok('reached the discovery network')
  const silent = warn(UNREACHABLE, 'allow outbound UDP, or try another network')
  return new Promise((resolve) => {
    /** @param {Result} result */
    const settle = (result) => {
      clearTimeout(deadline)
      clearInterval(poll)
      resolve(result)
    }
    /**
     * Runs in timers, where a throw would end the process: the shape read here is internal to the library.
     * @param {Result | null} otherwise the result when no node has replied, or null to go on waiting
     */
    const look = (otherwise) => {
      try {
        const current = swarm()
        if (current && current.dht.toArray({ limit: 1 }).length > 0) return settle(reached)
        if (otherwise) settle(otherwise)
      } catch {
        const fix = `${SETUP}, which restores the version of the library that this plugin expects`
        settle(warn('could not read the discovery state (library changed)', fix))
      }
    }
    const deadline = setTimeout(() => look(silent), NETWORK_TIMEOUT_MS)
    const poll = setInterval(() => look(null), NETWORK_POLL_MS)
    // Called at once, and a throw counts as a rejection.
    const started = (async () => transport.start())()
    started.then(
      () => look(swarm() ? silent : reached),
      (error) => settle(warn(`the network transport failed to start (${codeOf(error)})`, SETUP)),
    )
  })
}

/** @param {Context} context */
async function checkNetwork(context) {
  const { io, skipNetwork } = context
  if (skipNetwork) return ok('skipped')
  const [{ loadTransport }, { deriveKeys }] = await Promise.all([
    import('../transport/index.js'),
    import('../invite.js'),
  ])
  /** @type {any} */
  let swarm
  let transport
  try {
    const { createTransport } = io.transport ?? (await loadTransport('hyperswarm'))
    const Swarm = await importDeps(io).then(
      (library) => library?.default,
      () => undefined,
    )
    // A secret and an identity made for this check: the ones of the harness are not touched.
    const options = {
      seed: randomBytes(32),
      topic: deriveKeys(randomBytes(SECRET_BYTES)).topic,
      createSwarm: Swarm && ((/** @type {object} */ settings) => (swarm = new Swarm(settings))),
    }
    transport = createTransport(options)
    return await probeNetwork(transport, () => swarm)
  } catch (error) {
    if (codeOf(error) === 'DEPS_MISSING') return warn('skipped: dependencies missing', SETUP)
    if (codeOf(error) === 'DEPS_LOAD_FAILED') {
      const { cause } = /** @type {Error} */ (error)
      return warn(`skipped: the network library failed to load (${codeOf(cause)})`, SETUP)
    }
    throw error
  } finally {
    if (transport) context.hung = !(await settlesWithin(transport.destroy(), NETWORK_STOP_MS))
  }
}

/** In the order of the report. @type {[string, (context: Context) => Result | Promise<Result>][]} */
const CHECKS = [
  ['node', checkNode],
  ['claude', checkClaude],
  ['claude-flags', checkClaudeFlags],
  ['deps', checkDeps],
  ['state-dir', checkStateDir],
  ['socket', checkSocket],
  ['link', checkLink],
  ['permission-rule', checkPermissionRule],
  ['network', checkNetwork],
]

/** @param {(Result & { name: string })[]} checks */
function format(checks) {
  const lines = checks.flatMap(({ name, status, detail, fix }) => [
    `  ${status.padEnd(4)}  ${name.padEnd(16)}  ${detail}`,
    ...(fix === null ? [] : [`        fix: ${fix}`]),
  ])
  const count = (/** @type {Result['status']} */ wanted) => checks.filter(({ status }) => status === wanted).length
  const [failed, warnings, passed] = [count('fail'), count('warn'), count('ok')]
  const totals = [
    failed > 0 && `${failed} failed`,
    warnings > 0 && `${warnings} warning${warnings === 1 ? '' : 's'}`,
    passed > 0 && `${passed} ok`,
  ]
  const last = passed === checks.length ? 'all checks passed' : totals.filter(Boolean).join(', ')
  return `${['harness-collab doctor', ...lines, last].join('\n')}\n`
}

/**
 * @param {string[]} args
 * @param {import('../cli.js').Io} given
 * @returns {Promise<number>}
 */
export async function run(args, given) {
  // `exec` means something else to this command than to the others, so `Io` cannot describe both.
  const io = /** @type {DoctorIo} */ (/** @type {unknown} */ (given))
  let values
  try {
    ;({ values } = parseArgs({
      args,
      options: {
        json: { type: 'boolean', default: false },
        'skip-network': { type: 'boolean', default: false },
      },
    }))
  } catch {
    // The parser's message quotes the argument, which could be an invite code.
    io.stderr.write(`${usage}\n`)
    return 2
  }
  const { findHarnessRoot } = await import('../paths.js')
  let gitSilent = false
  const root = findHarnessRoot(io.cwd, io.env, {
    gitTimeoutMs: GIT_TIMEOUT_MS,
    // An exit status is an answer, such as "not a repository", and no git at all is one too.
    onGitError: (error) => {
      const { status, code } = /** @type {{ status?: unknown, code?: unknown }} */ (error)
      gitSilent = typeof status !== 'number' && code !== 'ENOENT'
    },
  })
  /** @type {Context} */
  const context = {
    io,
    root,
    gitSilent,
    skipNetwork: values['skip-network'] === true,
    claude: null,
    hung: false,
  }
  // Together, so that the whole run takes as long as its slowest check and not as long as their sum.
  const checks = await Promise.all(
    CHECKS.map(async ([name, check]) => {
      try {
        return { name, ...(await check(context)) }
      } catch (error) {
        return { name, ...fail(`check crashed: ${codeOf(error)}`, CRASH_FIX) }
      }
    }),
  )

  const passed = checks.every(({ status }) => status !== 'fail')
  const { platform, arch } = process
  const env = { platform, arch, node: io.nodeVersion ?? process.versions.node, claude: context.claude }
  const output = values.json ? `${JSON.stringify({ ok: passed, checks, env })}\n` : format(checks)
  const code = passed ? 0 : 1
  // A transport that would not stop must not keep the process alive.
  const exit = context.hung ? io.exit : undefined
  if (exit) io.stdout.write(output, () => exit(code))
  else io.stdout.write(output)
  return code
}
