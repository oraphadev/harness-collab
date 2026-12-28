import { parseArgs } from 'node:util'

export const summary = 'Print the invite code for this network'

export const usage = 'usage: harness-collab invite'
/** @type {import('../cli.js').Command['parameters']} */
export const parameters = []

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
    io.stderr.write(`harness-collab invite: invalid arguments\n${usage}\n`)
    return 2
  }
  const [{ BROKEN_LINK, NOT_LINKED }, paths, state] = await Promise.all([
    import('../link.js'),
    import('../paths.js'),
    import('../state.js'),
  ])
  const { env } = io
  const root = paths.findHarnessRoot(io.cwd, env)
  if (root === null) {
    io.stderr.write(`${paths.NO_DIRECTORY}\n`)
    return 1
  }
  const link = state.linkState(root, env)
  const secrets = link === 'linked' ? state.readSecrets(paths.harnessKey(root), env) : null
  if (!secrets) {
    io.stderr.write(`${link === 'broken' ? BROKEN_LINK : NOT_LINKED}\n`)
    return 1
  }
  io.stdout.write(`${secrets.invite}\n`)
  return 0
}
