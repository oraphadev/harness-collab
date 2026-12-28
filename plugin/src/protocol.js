// The security boundary: the only place where bytes from another machine are parsed.
// Everything the decoder emits has a checked shape and carries only the fields listed below.
import { randomBytes } from 'node:crypto'
import { MAX_LINE_BYTES, PROTOCOL_VERSION } from './config.js'

/** @typedef {'rate_limited'|'busy'|'too_large'|'responder_error'} DeclineReason */
/** @typedef {Record<string, number | boolean | string | null>} Meta */
/**
 * There is no `from` field: the sender is the connection's authenticated public key. A `bye` with `left` says that the
 * sender is leaving the network, and not merely going offline. The owner name has a message of its own because it is only
 * for members: `hello` goes to whoever connects.
 * @typedef {{ v: number } & (
 *   | { t: 'hello', proof: string }
 *   | { t: 'intro', name: string }
 *   | { t: 'ask', id: string, body: string }
 *   | { t: 'answer', id: string, body: string, meta?: Meta }
 *   | { t: 'decline', id: string, reason: DeclineReason }
 *   | { t: 'bye', left?: boolean }
 * )} Message
 */
/** @typedef {'LINE_TOO_LONG'|'BAD_JSON'|'BAD_VERSION'|'BAD_SHAPE'|'HANDLER_FAILED'} ProtocolErrorCode */

const NEWLINE = 0x0a
const DECLINE_REASONS = ['rate_limited', 'busy', 'too_large', 'responder_error']
const QUESTION_ID = /^q_[0-9a-f]{8}$/
const PROOF = /^[0-9a-fA-F]{64}$/
// Combining marks cover decomposed forms and scripts that need them. One cannot lead: it would attach to the text before.
const OWNER_NAME = /^(?!\p{M})[\p{L}\p{M}\p{Nd} ._'-]{1,80}$/u
// Some letters and marks render as nothing (Hangul fillers, variation selectors, the grapheme joiner).
const INVISIBLE = /\p{Default_Ignorable_Code_Point}/u
const LETTER_OR_DIGIT = /[\p{L}\p{Nd}]/u
const META_MAX_KEYS = 16
const META_STRING_MAX_CHARS = 200
// Fatal: invalid bytes are an error, not replacement characters. A byte order mark is kept, so it fails as JSON.
const UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

export class ProtocolError extends Error {
  /** @param {ProtocolErrorCode} code */
  constructor(code) {
    // The message never quotes the input: it may end up in logs.
    super(`protocol error: ${code}`)
    this.name = 'ProtocolError'
    this.code = code
  }
}

/** @param {unknown} id @returns {id is string} */
export const isQuestionId = (id) => typeof id === 'string' && QUESTION_ID.test(id)

/** @param {unknown} reason @returns {reason is DeclineReason} */
export const isDeclineReason = (reason) => typeof reason === 'string' && DECLINE_REASONS.includes(reason)

/**
 * The name is shown inside model context, so it is limited to characters that cannot forge structure there.
 * @param {unknown} name
 * @returns {name is string}
 */
export function isValidOwnerName(name) {
  if (typeof name !== 'string' || name !== name.trim()) return false
  return OWNER_NAME.test(name) && !INVISIBLE.test(name) && LETTER_OR_DIGIT.test(name)
}

/**
 * @param {object} msg
 * @returns {string} one JSON line ending in a newline
 */
export function encode(msg) {
  const line = `${JSON.stringify({ ...msg, v: PROTOCOL_VERSION })}\n`
  if (Buffer.byteLength(line) > MAX_LINE_BYTES) throw new TypeError(`message exceeds ${MAX_LINE_BYTES} bytes`)
  return line
}

export function newQuestionId() {
  return `q_${randomBytes(4).toString('hex')}`
}

/**
 * Returns a feed function for one connection. The first error is reported once and ends the decoder.
 * A throw from `onMessage` counts as an error (`HANDLER_FAILED`) and is not rethrown.
 * A consumer that drops the connection must also stop feeding the decoder: it cannot know about the drop,
 * and would still deliver the messages that follow.
 * @param {(msg: Message) => void} onMessage
 * @param {(err: ProtocolError) => void} onError
 * @returns {(chunk: Buffer|string) => void}
 */
export function createDecoder(onMessage, onError) {
  /** @type {Buffer[]} */
  let pending = []
  let pendingBytes = 0
  let failed = false

  /** @param {ProtocolErrorCode} code */
  const fail = (code) => {
    failed = true
    pending = []
    onError(new ProtocolError(code))
  }

  return (chunk) => {
    // Lines are split on bytes and decoded whole, so a split multi-byte character stays intact.
    let rest = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
    while (!failed) {
      const end = rest.indexOf(NEWLINE)
      if (end === -1) break
      if (pendingBytes + end + 1 > MAX_LINE_BYTES) return fail('LINE_TOO_LONG')
      const line = Buffer.concat([...pending, rest.subarray(0, end)])
      pending = []
      pendingBytes = 0
      rest = rest.subarray(end + 1)
      const result = parseLine(line)
      if (typeof result === 'string') return fail(result)
      try {
        onMessage(result)
      } catch {
        return fail('HANDLER_FAILED')
      }
    }
    if (failed || rest.length === 0) return
    pendingBytes += rest.length
    if (pendingBytes > MAX_LINE_BYTES) return fail('LINE_TOO_LONG')
    // A copy: the caller may reuse its buffer.
    pending.push(Buffer.from(rest))
  }
}

/**
 * @param {Buffer} line
 * @returns {Message | ProtocolErrorCode}
 */
function parseLine(line) {
  /** @type {unknown} */
  let value
  try {
    value = JSON.parse(UTF8.decode(line))
  } catch {
    return 'BAD_JSON'
  }
  if (!isObject(value)) return 'BAD_SHAPE'
  if (value.v !== PROTOCOL_VERSION) return 'BAD_VERSION'
  return toMessage(value) ?? 'BAD_SHAPE'
}

/**
 * @param {Record<string, unknown>} value
 * @returns {Message | null} a fresh object with only the known fields
 */
function toMessage({ t, id, body, meta, reason, proof, name, left }) {
  const v = PROTOCOL_VERSION
  if (t === 'bye') {
    if (left === undefined) return { v, t }
    return typeof left === 'boolean' ? { v, t, left } : null
  }
  if (t === 'hello') {
    return typeof proof === 'string' && PROOF.test(proof) ? { v, t, proof } : null
  }
  if (t === 'intro') return isValidOwnerName(name) ? { v, t, name } : null
  if (!isQuestionId(id)) return null
  if (t === 'decline') {
    if (!isDeclineReason(reason)) return null
    return { v, t, id, reason }
  }
  if (typeof body !== 'string') return null
  if (t === 'ask') return { v, t, id, body }
  if (t !== 'answer') return null
  if (meta === undefined) return { v, t, id, body }
  return isMeta(meta) ? { v, t, id, body, meta } : null
}

/**
 * @param {unknown} meta
 * @returns {meta is Meta}
 */
function isMeta(meta) {
  if (!isObject(meta)) return false
  const values = Object.values(meta)
  return values.length <= META_MAX_KEYS && values.every(isMetaValue)
}

/** @param {unknown} value */
function isMetaValue(value) {
  if (typeof value === 'string') return value.length <= META_STRING_MAX_CHARS
  return value === null || typeof value === 'boolean' || Number.isFinite(value)
}

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
