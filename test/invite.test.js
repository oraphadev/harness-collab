import assert from 'node:assert/strict'
import { createHash, hkdfSync } from 'node:crypto'
import { test } from 'node:test'
import { deriveKeys, deriveProbeKeys, generateInvite, InviteError, parseInvite } from '../plugin/src/invite.js'

test('generated invite round-trips to 32 bytes', () => {
  const code = generateInvite()
  assert.match(code, /^hc_[A-Za-z0-9_-]{43}$/)
  assert.equal(parseInvite(code).length, 32)
  assert.notEqual(generateInvite(), code)
})

test('parse tolerates whitespace, newline and one pair of quotes', () => {
  const code = generateInvite()
  for (const v of [` ${code}\n`, `"${code}"`, `'${code}'`, ` "${code}"\n`])
    assert.deepEqual(parseInvite(v), parseInvite(code))
})

test('wrong prefix, truncated and non-base64 codes throw InviteError', () => {
  const code = generateInvite()
  const bad = ['', 'abc', code.slice(3), code.slice(0, 30), `${code}x`, 'hc_!!!']
  for (const v of [...bad, `""${code}""`, `"${code}'`, `"${code}`])
    assert.throws(
      () => parseInvite(v),
      (e) => e instanceof InviteError && e.code === 'INVITE_INVALID',
    )
})

test('the error states the expected shape and never echoes the code', () => {
  const code = generateInvite().slice(0, 30)
  assert.throws(
    () => parseInvite(code),
    (e) =>
      e instanceof InviteError &&
      e.message.includes('expected hc_ followed by 43 base64url characters') &&
      !e.message.includes(code.slice(3)),
  )
})

test('derived keys are deterministic, distinct and never equal the secret', () => {
  const s = parseInvite(generateInvite())
  const a = deriveKeys(s)
  const b = deriveKeys(s)
  assert.deepEqual(a.topic, b.topic)
  assert.notDeepEqual(a.topic, a.authKey)
  assert.notDeepEqual(a.topic, s)
  assert.notDeepEqual(a.authKey, s)
  assert.match(a.label, /^[0-9a-f]{8}$/)
})

test('derivation uses HKDF-SHA256 with the versioned info strings', () => {
  const s = Buffer.alloc(32, 7)
  const expand = (/** @type {string} */ info) => Buffer.from(hkdfSync('sha256', s, '', info, 32))
  const topic = expand('harness-collab/v1/topic')
  assert.deepEqual(deriveKeys(s), {
    topic,
    authKey: expand('harness-collab/v1/auth'),
    label: createHash('sha256').update(topic).digest('hex').slice(0, 8),
  })
})

test('a probe has a topic and an auth key of its own', () => {
  const s = Buffer.alloc(32, 7)
  const expand = (/** @type {string} */ info) => Buffer.from(hkdfSync('sha256', s, '', info, 32))
  assert.deepEqual(deriveProbeKeys(s), {
    topic: expand('harness-collab/v1/probe-topic'),
    authKey: expand('harness-collab/v1/probe-auth'),
  })
})
