import { parseArgs } from 'node:util'

export const summary = 'Show the owner name and identity fingerprint of this harness'

export const usage = 'usage: harness-collab whoami [--detect]'
/** @type {import('../cli.js').Command['parameters']} */
export const parameters = [['--detect', 'Suggest an owner name from git instead, without needing a link']]

/**
 * @param {string[]} args
 * @param {import('../cli.js').Io} io
 * @returns {Promise<number>}
 */
export async function run(args, io) {
  let detect
  try {
    detect = parseArgs({ args, options: { detect: { type: 'boolean', default: false } } }).values.detect
  } catch {
    // Never the parser's message: it quotes the arguments, and one of them may be an invite code.
    io.stderr.write(`harness-collab whoami: invalid arguments\n${usage}\n`)
    return 2
  }
  const { env } = io
  if (detect) {
    const { detectOwner } = await import('../identity.js')
    io.stdout.write(`${detectOwner(io.cwd, env) ?? ''}\n`)
    return 0
  }
  const [{ BROKEN_LINK, NOT_LINKED }, paths, state] = await Promise.all([
    import('../link.js'),
    import('../paths.js'),
    import('../state.js'),
  ])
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
  io.stdout.write(`${marker.owner.name} [${marker.fingerprint}]\n`)
  return 0
}
