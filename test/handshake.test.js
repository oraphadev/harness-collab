import assert from 'node:assert/strict'
import { createHmac, randomBytes } from 'node:crypto'
import { test } from 'node:test'
import { makeProof, verifyProof } from '../plugin/src/handshake.js'

test('proof is HMAC-SHA256 of the handshake hash followed by the public key', () => {
  const [k, h, pk] = [randomBytes(32), randomBytes(64), randomBytes(32)]
  const expected = createHmac('sha256', k)
    .update(Buffer.concat([h, pk]))
    .digest()
  assert.deepEqual(makeProof(k, h, pk), expected)
})

test('proof verifies only with the same key, hash and public key', () => {
  const [k, h, pk] = [randomBytes(32), randomBytes(64), randomBytes(32)]
  const p = makeProof(k, h, pk).toString('hex')
  assert.ok(verifyProof(k, h, pk, p))
  assert.ok(!verifyProof(randomBytes(32), h, pk, p))
  assert.ok(!verifyProof(k, randomBytes(64), pk, p))
  assert.ok(!verifyProof(k, h, randomBytes(32), p))
  assert.ok(!verifyProof(k, h, pk, 'zz'))
})

test('malformed proofs return false without throwing', () => {
  const [k, h, pk] = [randomBytes(32), randomBytes(64), randomBytes(32)]
  const p = makeProof(k, h, pk).toString('hex')
  for (const bad of ['', p.slice(0, 62), `${p}00`, `${p}zz`, `${p.slice(0, 62)}zz`, 'z'.repeat(64)])
    assert.equal(verifyProof(k, h, pk, bad), false, bad)
  for (const bad of [undefined, null, 1, [p]]) assert.equal(verifyProof(k, h, pk, /** @type {any} */ (bad)), false)
})
