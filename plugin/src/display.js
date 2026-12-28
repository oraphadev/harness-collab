/**
 * What the commands print from the responses of a node. Those carry text from other machines, and nothing in it may
 * pass for a part of the output around it.
 */

const LABEL_MAX_CHARS = 120
/** Control and invisible formatting characters, and the separators that some readers treat as line breaks. */
const UNPRINTABLE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu
const DAY = /^\d{4}-\d{2}-\d{2}$/
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/

/**
 * @param {unknown} value
 * @param {number} [maxChars]
 * @returns {string} one line
 */
export function displayText(value, maxChars = LABEL_MAX_CHARS) {
  if (typeof value !== 'string') return 'unknown'
  return [...value.replace(UNPRINTABLE, '')].slice(0, maxChars).join('')
}

/**
 * With cents, and with whatever else the amount has: a small one must not read as zero.
 * @param {number} usd
 */
export const displayUsd = (usd) => (Number(usd.toFixed(2)) === usd ? usd.toFixed(2) : String(usd))

/**
 * @param {RegExp} shape
 * @returns {(value: unknown) => string | null} null unless the value has the shape and names a real point in time
 */
const dateLike = (shape) => (value) =>
  typeof value === 'string' && shape.test(value) && !Number.isNaN(Date.parse(value)) ? value : null

/**
 * @param {number | string} instant epoch milliseconds, or a timestamp
 * @returns {string} its date on this machine, `YYYY-MM-DD`. The UTC one would be tomorrow's in a western evening
 */
export function localDay(instant) {
  const date = new Date(instant)
  const pad = (/** @type {number} */ value, /** @type {number} */ digits) => String(value).padStart(digits, '0')
  return [pad(date.getFullYear(), 4), pad(date.getMonth() + 1, 2), pad(date.getDate(), 2)].join('-')
}

/** `YYYY-MM-DD`, or null. */
export const displayDay = dateLike(DAY)
/** As `Date.toISOString` prints it, or null. */
export const displayTimestamp = dateLike(TIMESTAMP)
