// The Ed25519 public key of a 32-byte seed. Hyperswarm derives the same key from `new Hyperswarm({ seed })`,
// and node:crypto computes it without loading the network library or opening a socket.
import { createPrivateKey, createPublicKey } from 'node:crypto'

const SEED_BYTES = 32
/** DER header of a PKCS #8 Ed25519 private key: the seed follows it. */
const PKCS8_ED25519_HEADER = Buffer.from('302e020100300506032b657004220420', 'hex')

/**
 * @param {Buffer} seed
 * @returns {Buffer} 32 bytes
 */
export function publicKeyFromSeed(seed) {
  if (seed.length !== SEED_BYTES) throw new TypeError(`seed must be ${SEED_BYTES} bytes`)
  const key = Buffer.concat([PKCS8_ED25519_HEADER, seed])
  const privateKey = createPrivateKey({ key, format: 'der', type: 'pkcs8' })
  // The raw key is the last 32 bytes of the DER form.
  return createPublicKey(privateKey).export({ type: 'spki', format: 'der' }).subarray(-SEED_BYTES)
}
