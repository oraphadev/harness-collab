export const summary = 'Print the instruction that a session of a linked harness starts with'

export const usage = 'usage: harness-collab context'
/** @type {import('../cli.js').Command['parameters']} */
export const parameters = []

/**
 * For the session that goes online: it started before that, so what its hook told it, if anything, is out of date.
 * Prints nothing where there is no link.
 *
 * @param {string[]} _args
 * @param {import('../cli.js').Io} io
 * @returns {Promise<number>}
 */
export async function run(_args, io) {
  const [{ findHarnessRoot }, { linkState }, { loadSessionContext }, { readLock }] = await Promise.all([
    import('../paths.js'),
    import('../state.js'),
    import('../context.js'),
    import('../node/lock.js'),
  ])
  const root = findHarnessRoot(io.cwd, io.env)
  if (root === null || linkState(root, io.env) !== 'linked') return 0
  const { text } = await loadSessionContext(root, io.env, readLock)
  io.stdout.write(`${text}\n`)
  return 0
}
