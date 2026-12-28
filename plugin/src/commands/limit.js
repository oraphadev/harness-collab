import { parseArgs } from 'node:util'

export const summary = 'Show, set or remove the limit on what answering may cost per hour'

export const usage = 'usage: harness-collab limit [<usd-per-hour> | off]'
/** @type {import('../cli.js').Command['parameters']} */
export const parameters = [
  ['<usd-per-hour>', 'The most that answering may cost in any 60 minutes, in USD, such as 5 or 2.50'],
  ['off', 'Remove the limit'],
]
/** More than anyone means to allow: probably a slip of the keyboard. */
const MAX_USD_PER_HOUR = 10_000
/** The least that a run can be given. */
const MIN_USD_PER_HOUR = 0.01
const RULE = `the limit must be a plain number from ${MIN_USD_PER_HOUR} to ${MAX_USD_PER_HOUR}, with at most two decimals, or "off"`

/**
 * @param {string} text
 * @returns {number | null} null when it is not a limit
 */
function parseAmount(text) {
  const usd = /^\d+(?:\.\d{1,2})?$/.test(text) ? Number(text) : 0
  return usd >= MIN_USD_PER_HOUR && usd <= MAX_USD_PER_HOUR ? usd : null
}

/**
 * Only edits the marker, which the node reads again for each question. So it does not matter whether one is online.
 *
 * @param {string[]} args
 * @param {import('../cli.js').Io} io
 * @returns {Promise<number>}
 */
export async function run(args, io) {
  /** @param {string} message */
  const misuse = (message) => {
    io.stderr.write(`${message}\n${usage}\n`)
    return 2
  }
  let positionals
  try {
    ;({ positionals } = parseArgs({ args, options: {}, allowPositionals: true }))
  } catch {
    // Never the parser's message: it quotes the arguments, and one of them may be an invite code.
    return misuse('harness-collab limit: invalid arguments')
  }
  if (positionals.length > 1) return misuse('limit takes at most one argument')
  const [wanted] = positionals
  const usd = wanted === undefined || wanted === 'off' ? null : parseAmount(wanted)
  if (usd === null && wanted !== undefined && wanted !== 'off') return misuse(RULE)

  const [{ BROKEN_LINK, NOT_LINKED }, paths, state, { hasInvalidLimit, spendLimit }, { rewrite }, { displayUsd }] =
    await Promise.all([
      import('../link.js'),
      import('../paths.js'),
      import('../state.js'),
      import('../responder/command.js'),
      import('../project-files.js'),
      import('../display.js'),
    ])
  /** @param {number | null} limit */
  const report = (limit) =>
    limit === null
      ? 'no spending limit for answering\n'
      : `spending limit: ${displayUsd(limit)} USD per hour for answering\n`
  const { env } = io
  const root = paths.findHarnessRoot(io.cwd, env)
  if (root === null) {
    io.stderr.write(`${paths.NO_DIRECTORY}\n`)
    return 1
  }
  const link = state.linkState(root, env)
  const marker = link === 'linked' ? state.readMarker(root) : null
  if (!marker) {
    io.stderr.write(`${link === 'broken' ? BROKEN_LINK : NOT_LINKED}\n`)
    return 1
  }
  if (wanted === undefined) {
    if (hasInvalidLimit(marker)) {
      io.stderr.write(
        `maxUsdPerHour in .claude/harness-collab.local.json is not a number greater than 0; questions are being declined\n`,
      )
      return 1
    }
    io.stdout.write(report(spendLimit(marker)))
    return 0
  }
  const { maxUsdPerHour, ...rest } = marker
  // Not `writeMarker`: the user may have given the file another mode, or put a link in its place.
  const save = (/** @type {object} */ next) => rewrite(paths.markerPath(root), `${JSON.stringify(next, null, 2)}\n`)
  try {
    if (usd !== null) save({ ...marker, maxUsdPerHour: usd })
    else if (maxUsdPerHour !== undefined) save(rest)
  } catch (error) {
    const reason = /** @type {Error} */ (error).message.replace(/\s+/g, ' ')
    io.stderr.write(`harness-collab: could not save the limit: ${reason}\n`)
    return 1
  }
  io.stdout.write(report(usd))
  return 0
}
