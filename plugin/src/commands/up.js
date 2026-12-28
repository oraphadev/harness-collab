import { parseArgs } from 'node:util'

export const summary = 'Keep this harness online while the current session is open'

export const usage = 'usage: harness-collab up --session <id>'
/** @type {import('../cli.js').Command['parameters']} */
export const parameters = [['--session <id>', 'The Claude Code session that is responsible for the node']]
const SESSION_ID = /^\P{Cc}{1,200}$/u

/**
 * @param {string[]} args
 * @param {import('../cli.js').Io} io
 * @returns {Promise<number>}
 */
export async function run(args, io) {
  let session
  try {
    session = parseArgs({ args, options: { session: { type: 'string' } } }).values.session ?? ''
    if (!SESSION_ID.test(session)) throw new TypeError('--session must be 1 to 200 characters of plain text')
  } catch (error) {
    io.stderr.write(`${/** @type {Error} */ (error).message}\n${usage}\n`)
    return 2
  }
  const [{ runNode }, { findHarnessRoot, NO_DIRECTORY }] = await Promise.all([
    import('../node/daemon.js'),
    import('../paths.js'),
  ])
  const root = findHarnessRoot(io.cwd, io.env)
  if (root === null) {
    io.stderr.write(`${NO_DIRECTORY}\n`)
    return 1
  }
  return runNode({
    root,
    sessionId: session,
    // For tests only: the memory transport reaches no other process.
    transportName: io.env.HARNESS_COLLAB_TRANSPORT === 'memory' ? 'memory' : 'hyperswarm',
    io,
  })
}
