import { parseArgs } from 'node:util'

export const summary = 'Create a new team network and link this harness to it'

export const usage = 'usage: harness-collab init --owner <name>'
/** @type {import('../cli.js').Command['parameters']} */
export const parameters = [['--owner <name>', 'The name your teammates will see']]

/**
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
  let parsed
  try {
    parsed = parseArgs({ args, options: { owner: { type: 'string' } }, allowPositionals: true })
  } catch {
    // The parser quotes the arguments, and one of them may be an invite code.
    return misuse('harness-collab init: invalid arguments')
  }
  if (parsed.positionals.length > 0) return misuse('init takes no arguments besides --owner')
  if (parsed.values.owner === undefined) return misuse('--owner is required')

  const [{ BROKEN_LINK, linkHarness, OWNER_RULE, ownerName }, { generateInvite }, paths, state] = await Promise.all([
    import('../link.js'),
    import('../invite.js'),
    import('../paths.js'),
    import('../state.js'),
  ])
  const owner = ownerName(parsed.values.owner)
  if (owner === null) return misuse(OWNER_RULE)

  const { env } = io
  const root = paths.findHarnessRoot(io.cwd, env)
  if (root === null) {
    io.stderr.write(`${paths.NO_DIRECTORY}\n`)
    return 1
  }
  const link = state.linkState(root, env)
  if (link !== 'unlinked') {
    const message = link === 'broken' ? BROKEN_LINK : `already linked to network ${state.readMarker(root)?.network}`
    io.stderr.write(`${message}\n`)
    return 1
  }
  try {
    const { fingerprint, network } = linkHarness({ root, env, invite: generateInvite(), owner })
    io.stdout.write(`linked as ${owner} [${fingerprint}] to new network ${network}\n`)
    return 0
  } catch (error) {
    io.stderr.write(`${/** @type {Error} */ (error).message}\n`)
    return 1
  }
}
