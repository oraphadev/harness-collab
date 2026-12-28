// Proof that a peer knows the invite secret. It is bound to one connection (the handshake hash)
// and to one sender (the public key), so it cannot be replayed or reflected.
import { createHmac, timingSafeEqual } from 'node:crypto'

const PROOF_HEX = /^[0-9a-fA-F]{64}$/

/**
 * @param {Buffer} authKey
 * @param {Buffer} handshakeHash
 * @param {Buffer} publicKey the prover's public key
 * @returns {Buffer}
 */
export function makeProof(authKey, handshakeHash, publicKey) {
  return createHmac('sha256', authKey).update(handshakeHash).update(publicKey).digest()
}

/**
 * @param {Buffer} authKey
 * @param {Buffer} handshakeHash
 * @param {Buffer} remotePublicKey
 * @param {string} proofHex as received from the peer
 * @returns {boolean}
 */
export function verifyProof(authKey, handshakeHash, remotePublicKey, proofHex) {
  if (typeof proofHex !== 'string' || !PROOF_HEX.test(proofHex)) return false
  return timingSafeEqual(Buffer.from(proofHex, 'hex'), makeProof(authKey, handshakeHash, remotePublicKey))
}
