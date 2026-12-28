import { parseArgs } from 'node:util'

export const summary = 'Link this harness to an existing network with an invite code'

export const usage = 'usage: harness-collab join <code> --owner <name>'
/** @type {import('../cli.js').Command['parameters']} */
export const parameters = [
  ['<code>', 'The invite code of the network'],
  ['--owner <name>', 'The name your teammates will see'],
]

/**
 * Nothing written here may quote the arguments: one of them is the invite code, which is a secret.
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
  let parsed
  try {
    parsed = parseArgs({ args, options: { owner: { type: 'string' } }, allowPositionals: true })
  } catch {
    return misuse('harness-collab join: invalid arguments')
  }
  if (parsed.positionals.length !== 1) return misuse('join takes exactly one invite code')
  if (parsed.values.owner === undefined) return misuse('--owner is required')

  const [{ BROKEN_LINK, linkHarness, OWNER_RULE, ownerName }, invites, paths, state] = await Promise.all([
    import('../link.js'),
    import('../invite.js'),
    import('../paths.js'),
    import('../state.js'),
  ])
  const owner = ownerName(parsed.values.owner)
  if (owner === null) return misuse(OWNER_RULE)

  let secret
  try {
    secret = invites.parseInvite(parsed.positionals[0])
  } catch (error) {
    if (!(error instanceof invites.InviteError)) throw error
    return misuse(error.message)
  }

  const { env } = io
  const root = paths.findHarnessRoot(io.cwd, env)
  if (root === null) {
    io.stderr.write(`${paths.NO_DIRECTORY}\n`)
    return 1
  }
  const link = state.linkState(root, env)
  if (link === 'broken') {
    io.stderr.write(`${BROKEN_LINK}\n`)
    return 1
  }
  if (link === 'linked') {
    if (state.readMarker(root)?.network === invites.deriveKeys(secret).label) {
      io.stdout.write('already linked to this network\n')
      return 0
    }
    io.stderr.write('already linked to another network, run /harness-collab:disconnect first\n')
    return 1
  }
  try {
    // Kept in its canonical form: the code may have come quoted or with spaces around it.
    const invite = invites.formatInvite(secret)
    const { fingerprint, network } = linkHarness({ root, env, invite, owner })
    io.stdout.write(`linked as ${owner} [${fingerprint}] to network ${network}\n`)
    return 0
  } catch (error) {
    io.stderr.write(`${/** @type {Error} */ (error).message}\n`)
    return 1
  }
}
