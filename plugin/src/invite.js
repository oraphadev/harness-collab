/** The shared network secret: invite codes and the keys derived from them. */
import { createHash, hkdfSync, randomBytes } from 'node:crypto'
import { INVITE_PREFIX, SECRET_BYTES } from './config.js'

const ENCODED_CHARS = Math.ceil((SECRET_BYTES * 4) / 3)
const INVITE_PATTERN = new RegExp(`^${INVITE_PREFIX}([A-Za-z0-9_-]{${ENCODED_CHARS}})$`)

export class InviteError extends Error {
  name = 'InviteError'
  code = 'INVITE_INVALID'
}

/**
 * @param {Buffer} secret
 * @returns {string} the invite code
 */
export const formatInvite = (secret) => INVITE_PREFIX + secret.toString('base64url')

/** @returns {string} */
export function generateInvite() {
  return formatInvite(randomBytes(SECRET_BYTES))
}

/**
 * @param {string} code
 * @returns {Buffer} the secret
 * @throws {InviteError} never includes the code, which is a secret
 */
export function parseInvite(code) {
  const unquoted = code.trim().replace(/^(["'])(.*)\1$/, '$2')
  const match = INVITE_PATTERN.exec(unquoted)
  if (!match) {
    throw new InviteError(
      `invalid invite code: expected ${INVITE_PREFIX} followed by ${ENCODED_CHARS} base64url characters`,
    )
  }
  return Buffer.from(match[1], 'base64url')
}

/**
 * @param {Buffer} secret
 * @param {string} purpose each gives an independent key
 */
const derive = (secret, purpose) => Buffer.from(hkdfSync('sha256', secret, '', `harness-collab/v1/${purpose}`, 32))

/**
 * @param {Buffer} secret
 * @returns {{ topic: Buffer, authKey: Buffer, label: string }}
 */
export function deriveKeys(secret) {
  const topic = derive(secret, 'topic')
  const label = createHash('sha256').update(topic).digest('hex').slice(0, 8)
  return { topic, authKey: derive(secret, 'auth'), label }
}

/**
 * Not the keys of the network: a probe must not join it, even when it is given the invite of one.
 * @param {Buffer} secret
 * @returns {{ topic: Buffer, authKey: Buffer }}
 */
export const deriveProbeKeys = (secret) => ({
  topic: derive(secret, 'probe-topic'),
  authKey: derive(secret, 'probe-auth'),
})
