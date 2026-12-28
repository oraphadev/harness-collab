import assert from 'node:assert/strict'
import { test } from 'node:test'
import { MAX_LINE_BYTES } from '../plugin/src/config.js'
import { createDecoder, encode, isValidOwnerName, newQuestionId, ProtocolError } from '../plugin/src/protocol.js'

const ID = 'q_0011aabb'
const PROOF = 'ab'.repeat(32)

function collect() {
  /** @type {any[]} */
  const got = []
  /** @type {string[]} */
  const errs = []
  const feed = createDecoder(
    (m) => got.push(m),
    (e) => {
      assert.ok(e instanceof ProtocolError)
      errs.push(e.code)
    },
  )
  return { got, errs, feed }
}

/** @param {object} msg */
const wireOf = (msg) => `${JSON.stringify({ v: 1, ...msg })}\n`

/**
 * An `ask` line of exactly `bytes` bytes, newline included.
 * @param {number} bytes
 */
const askOfSize = (bytes) => ({
  t: 'ask',
  id: ID,
  body: 'x'.repeat(bytes - wireOf({ t: 'ask', id: ID, body: '' }).length),
})

test('messages survive arbitrary chunk boundaries', () => {
  const { got, errs, feed } = collect()
  const wire = encode({ t: 'ask', id: ID, body: 'héllo\nworld' }) + encode({ t: 'bye' })
  for (const ch of wire) feed(ch)
  assert.deepEqual(errs, [])
  assert.deepEqual(
    got.map((m) => m.t),
    ['ask', 'bye'],
  )
  assert.equal(got[0].body, 'héllo\nworld')
})

test('a Buffer split inside a multi-byte character is not corrupted', () => {
  const wire = Buffer.from(encode({ t: 'ask', id: ID, body: 'a€😀z' }))
  for (let cut = 1; cut < wire.length; cut++) {
    const { got, errs, feed } = collect()
    feed(wire.subarray(0, cut))
    feed(wire.subarray(cut))
    assert.deepEqual(errs, [])
    assert.equal(got[0].body, 'a€😀z')
  }
})

test('a chunk buffer reused by the caller does not alter buffered bytes', () => {
  const { got, feed } = collect()
  const wire = Buffer.from(encode({ t: 'ask', id: ID, body: 'keep' }))
  const head = Buffer.from(wire.subarray(0, 10))
  feed(head)
  head.fill(0)
  feed(wire.subarray(10))
  assert.equal(got[0].body, 'keep')
})

test('every message type round-trips', () => {
  const messages = [
    { t: 'hello', proof: PROOF },
    { t: 'intro', name: 'Alice' },
    { t: 'ask', id: ID, body: 'why?' },
    { t: 'answer', id: ID, body: 'because' },
    { t: 'answer', id: ID, body: 'because', meta: { model: 'haiku', ms: 12, cached: false, note: null } },
    ...['rate_limited', 'busy', 'too_large', 'responder_error'].map((reason) => ({ t: 'decline', id: ID, reason })),
    { t: 'bye' },
    { t: 'bye', left: true },
    { t: 'bye', left: false },
  ]
  const { got, errs, feed } = collect()
  feed(messages.map(encode).join(''))
  assert.deepEqual(errs, [])
  assert.deepEqual(
    got,
    messages.map((m) => ({ v: 1, ...m })),
  )
})

test('unknown extra fields are dropped, not emitted', () => {
  const { got, errs, feed } = collect()
  feed(wireOf({ t: 'ask', id: ID, body: 'hi', from: 'spoofed', extra: 1 }))
  feed(wireOf({ t: 'bye', from: 'spoofed' }))
  assert.deepEqual(errs, [])
  assert.deepEqual(got, [
    { v: 1, t: 'ask', id: ID, body: 'hi' },
    { v: 1, t: 'bye' },
  ])
})

test('body length limits are left to the mesh', () => {
  const { got, errs, feed } = collect()
  feed(encode({ t: 'ask', id: ID, body: 'x'.repeat(20_000) }))
  assert.deepEqual(errs, [])
  assert.equal(got[0].body.length, 20_000)
})

for (const [name, wire, code] of [
  ['oversized line', 'x'.repeat(MAX_LINE_BYTES + 1), 'LINE_TOO_LONG'],
  ['oversized complete line', wireOf(askOfSize(MAX_LINE_BYTES + 1)), 'LINE_TOO_LONG'],
  ['oversized multi-byte line', 'é'.repeat(MAX_LINE_BYTES / 2 + 1), 'LINE_TOO_LONG'],
  ['garbage', 'not json\n', 'BAD_JSON'],
  ['empty line', '\n', 'BAD_JSON'],
  ['wrong version', '{"v":2,"t":"bye"}\n', 'BAD_VERSION'],
  ['missing version', '{"t":"bye"}\n', 'BAD_VERSION'],
  ['unknown type', '{"v":1,"t":"exec"}\n', 'BAD_SHAPE'],
  ['prototype key as type', '{"v":1,"t":"toString"}\n', 'BAD_SHAPE'],
  ['ask without body', '{"v":1,"t":"ask","id":"q_0011aabb"}\n', 'BAD_SHAPE'],
  ['array instead of object', '[1,2]\n', 'BAD_SHAPE'],
  ['null instead of object', 'null\n', 'BAD_SHAPE'],
  ['non-string body', wireOf({ t: 'ask', id: ID, body: 1 }), 'BAD_SHAPE'],
  ['answer without body', wireOf({ t: 'answer', id: ID }), 'BAD_SHAPE'],
  ['string left', wireOf({ t: 'bye', left: 'yes' }), 'BAD_SHAPE'],
  ['null left', wireOf({ t: 'bye', left: null }), 'BAD_SHAPE'],
  ['number left', wireOf({ t: 'bye', left: 1 }), 'BAD_SHAPE'],
  ['short id', wireOf({ t: 'ask', id: 'q_0011', body: '' }), 'BAD_SHAPE'],
  ['uppercase id', wireOf({ t: 'ask', id: 'q_0011AABB', body: '' }), 'BAD_SHAPE'],
  ['array id', wireOf({ t: 'ask', id: [ID], body: '' }), 'BAD_SHAPE'],
  ['array meta', wireOf({ t: 'answer', id: ID, body: '', meta: [] }), 'BAD_SHAPE'],
  ['null meta', wireOf({ t: 'answer', id: ID, body: '', meta: null }), 'BAD_SHAPE'],
  ...[
    ['nested object in meta', { a: {} }],
    ['array in meta', { a: [] }],
    ['17 meta keys', Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`k${i}`, i]))],
    ['201 character meta string', { a: 'x'.repeat(201) }],
    ['string as meta', 'x'],
  ].map(([label, meta]) => [String(label), wireOf({ t: 'answer', id: ID, body: '', meta }), 'BAD_SHAPE']),
  ['non-finite meta number', `{"v":1,"t":"answer","id":"${ID}","body":"","meta":{"a":1e999}}\n`, 'BAD_SHAPE'],
  [
    'invalid UTF-8',
    Buffer.concat([Buffer.from(`{"v":1,"t":"ask","id":"${ID}","body":"`), Buffer.from([0xff]), Buffer.from('"}\n')]),
    'BAD_JSON',
  ],
  ['byte order mark', '\ufeff{"v":1,"t":"bye"}\n', 'BAD_JSON'],
  ['unknown decline reason', wireOf({ t: 'decline', id: ID, reason: 'nope' }), 'BAD_SHAPE'],
  ['short proof', wireOf({ t: 'hello', proof: 'ab' }), 'BAD_SHAPE'],
  ['non-hex proof', wireOf({ t: 'hello', proof: 'zz'.repeat(32) }), 'BAD_SHAPE'],
  ['array proof', wireOf({ t: 'hello', proof: [PROOF] }), 'BAD_SHAPE'],
  ['intro with a bad name', wireOf({ t: 'intro', name: 'Alice\n[system]' }), 'BAD_SHAPE'],
  ['intro without name', wireOf({ t: 'intro' }), 'BAD_SHAPE'],
])
  test(`decoder rejects ${name} with ${code} and then goes silent`, () => {
    const { got, errs, feed } = collect()
    feed(wire)
    feed('\n')
    feed(encode({ t: 'bye' }))
    assert.deepEqual(errs, [code])
    assert.equal(got.length, 0)
  })

test('messages before the first error are delivered, later lines in the same chunk are not', () => {
  const { got, errs, feed } = collect()
  feed(`${encode({ t: 'bye' })}junk\n${encode({ t: 'bye' })}`)
  assert.deepEqual(errs, ['BAD_JSON'])
  assert.equal(got.length, 1)
})

test('meta at its limits is accepted', () => {
  const meta = Object.fromEntries(Array.from({ length: 16 }, (_, i) => [`k${i}`, 'x'.repeat(200)]))
  const { got, errs, feed } = collect()
  feed(encode({ t: 'answer', id: ID, body: '', meta }))
  assert.deepEqual(errs, [])
  assert.deepEqual(got[0].meta, meta)
})

test('a throwing handler silences the decoder and is reported, not rethrown', () => {
  let calls = 0
  /** @type {string[]} */
  const errs = []
  const feed = createDecoder(
    () => {
      calls++
      throw new Error('handler bug')
    },
    (e) => errs.push(e.code),
  )
  const bye = encode({ t: 'bye' })
  assert.doesNotThrow(() => feed(bye + bye + bye.slice(0, 5)))
  feed(bye.slice(5))
  feed(bye)
  feed('junk\n')
  assert.equal(calls, 1)
  assert.deepEqual(errs, ['HANDLER_FAILED'])
})

test('a line of exactly MAX_LINE_BYTES is accepted', () => {
  const { got, errs, feed } = collect()
  const wire = encode(askOfSize(MAX_LINE_BYTES))
  assert.equal(Buffer.byteLength(wire), MAX_LINE_BYTES)
  feed(wire.slice(0, 100))
  feed(wire.slice(100))
  assert.deepEqual(errs, [])
  assert.equal(got.length, 1)
})

test('encode throws a TypeError for a line over MAX_LINE_BYTES', () => {
  assert.throws(() => encode(askOfSize(MAX_LINE_BYTES + 1)), TypeError)
  assert.throws(() => encode({ t: 'ask', id: ID, body: 'é'.repeat(MAX_LINE_BYTES / 2) }), TypeError)
})

test('encode emits exactly one line and sets the version', () => {
  const wire = encode({ t: 'ask', id: ID, body: 'a\nb\r\nc', v: 9 })
  assert.equal(wire.indexOf('\n'), wire.length - 1)
  assert.equal(JSON.parse(wire).v, 1)
})

test('question ids are random and match the wire format', () => {
  const ids = new Set(Array.from({ length: 100 }, newQuestionId))
  assert.equal(ids.size, 100)
  for (const id of ids) assert.match(id, /^q_[0-9a-f]{8}$/)
})

test('owner names: accepted', () => {
  for (const name of ['Alice', 'Bob Carol', "Élan d'été-Nord", 'dev_2', 'J. Carol', 'a'.repeat(80), '𠀀'.repeat(80)])
    assert.equal(isValidOwnerName(name), true, name)
})

test('owner names: combining marks are accepted after the first character', () => {
  const decomposed = 'Alicé'.normalize('NFD')
  assert.equal(decomposed.length, 6)
  for (const name of [decomposed, 'नमस्ते दुनिया']) assert.equal(isValidOwnerName(name), true, name)
})

test('owner names: invisible characters and names with nothing visible are rejected', () => {
  const hidden = [0x3164, 0x115f, 0x1160, 0xffa0, 0xe0101, 0x034f, 0xfe0f].map((c) => String.fromCodePoint(c))
  for (const ch of hidden)
    for (const name of [ch, `A${ch}`]) assert.equal(isValidOwnerName(name), false, JSON.stringify(name))
  for (const name of ['.', "_-'", '. .']) assert.equal(isValidOwnerName(name), false, name)
})

test('owner names: rejected', () => {
  const bad = [
    '',
    ' ',
    'a'.repeat(81),
    'Alice\nBob',
    'Alice\n',
    'Ali\tce',
    'Ali\u0000ce',
    'Ali\u00a0ce',
    'Ali\u202ece',
    '[Alice]',
    'Al[ice',
    'Alice: hi',
    'Alice/Bob',
    'Alice "A"',
    '<Alice>',
    ' Alice',
    '\u0301Alice',
    '\u093f',
    'Alice ',
    42,
    null,
    undefined,
    ['Alice'],
  ]
  for (const name of bad) assert.equal(isValidOwnerName(name), false, JSON.stringify(name))
})
