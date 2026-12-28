/** Who this harness is: the owner's name and the key material. */
import { randomBytes } from 'node:crypto'
import { runGit } from './paths.js'
import { isValidOwnerName } from './protocol.js'

const SEED_BYTES = 32

/**
 * @param {string} cwd
 * @param {NodeJS.ProcessEnv} [env] environment used to run git
 * @returns {string | null} git's `user.name`, or null when there is none that peers would accept
 */
export function detectOwner(cwd, env = process.env) {
  try {
    const name = runGit(cwd, ['config', 'user.name'], env).trim()
    return isValidOwnerName(name) ? name : null
  } catch {
    return null
  }
}

/** @returns {Buffer} */
export function generateSeed() {
  return randomBytes(SEED_BYTES)
}

/**
 * @param {Buffer | string} publicKey bytes or hex
 * @returns {string} `xxxx-xxxx`
 */
export function fingerprint(publicKey) {
  const hex = typeof publicKey === 'string' ? publicKey.toLowerCase() : publicKey.toString('hex')
  return `${hex.slice(0, 4)}-${hex.slice(4, 8)}`
}
