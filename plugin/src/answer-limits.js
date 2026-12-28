/**
 * The limits that the owner of a harness may set on answering, as fields of the marker. None is set by default. The
 * marker keeps them as the user wrote them, and they are judged here.
 */

/** The least that a run can be given, in USD. */
export const MIN_BUDGET_USD = 0.01
const MAX_QUESTIONS = 10_000
const MAX_CONCURRENT = 100
/** One day. */
const MAX_SECONDS = 86_400

/** @typedef {'maxUsdPerHour' | 'maxQuestionsPerMemberPerHour' | 'maxConcurrentAnswers' | 'maxAnswerSeconds'} LimitField */
/** What applies, where null is no limit. @typedef {Record<LimitField, number | null>} AnswerLimits */
/** @typedef {{ [field in LimitField]?: unknown }} LimitFields */

/** @param {number} max */
const wholeNumber = (max) => ({
  rule: `a whole number from 1 to ${max}`,
  isValid: (/** @type {number} */ value) => Number.isInteger(value) && value >= 1 && value <= max,
})

/** @type {Record<LimitField, { rule: string, isValid: (value: number) => boolean }>} */
const RULES = {
  // Less could not be given to any run.
  maxUsdPerHour: {
    rule: `a number of at least ${MIN_BUDGET_USD}`,
    isValid: (value) => Number.isFinite(value) && value >= MIN_BUDGET_USD,
  },
  maxQuestionsPerMemberPerHour: wholeNumber(MAX_QUESTIONS),
  maxConcurrentAnswers: wholeNumber(MAX_CONCURRENT),
  maxAnswerSeconds: wholeNumber(MAX_SECONDS),
}
export const LIMIT_FIELDS = /** @type {LimitField[]} */ (Object.keys(RULES))

/** @type {AnswerLimits} */
export const NO_LIMITS = {
  maxUsdPerHour: null,
  maxQuestionsPerMemberPerHour: null,
  maxConcurrentAnswers: null,
  maxAnswerSeconds: null,
}

/** How many questions of a member there is any use in remembering. */
export const QUESTIONS_REMEMBERED = MAX_QUESTIONS

/** A field that is there but is not a limit, so nobody knows how much its owner meant to allow. */
export class LimitError extends Error {
  name = 'LimitError'
  code = 'LIMIT_INVALID'

  /** @param {LimitField} field */
  constructor(field) {
    super(invalidLimitMessage(field))
    this.field = field
  }
}

/** @param {LimitField} field */
export const invalidLimitMessage = (field) => `${field} is not ${RULES[field].rule}`

/**
 * @param {LimitFields} marker
 * @returns {LimitField[]} the fields that are there but are not limits
 */
export const invalidLimits = (marker) =>
  LIMIT_FIELDS.filter((field) => {
    const value = marker[field]
    return value !== undefined && !(typeof value === 'number' && RULES[field].isValid(value))
  })

/**
 * @param {LimitFields} marker
 * @returns {AnswerLimits} the limits that can be used. One that is invalid is null here: whoever answers must refuse to
 */
export function usableLimits(marker) {
  const invalid = invalidLimits(marker)
  const limits = { ...NO_LIMITS }
  for (const field of LIMIT_FIELDS) {
    if (!invalid.includes(field)) limits[field] = /** @type {number | undefined} */ (marker[field]) ?? null
  }
  return limits
}

/**
 * @param {LimitFields} marker
 * @returns {AnswerLimits}
 * @throws {LimitError}
 */
export function answerLimits(marker) {
  const [invalid] = invalidLimits(marker)
  if (invalid !== undefined) throw new LimitError(invalid)
  return usableLimits(marker)
}

const counted = (/** @type {number} */ count, /** @type {string} */ noun) => `${count} ${noun}${count === 1 ? '' : 's'}`

/**
 * What a limit that is set allows, for people.
 * @type {Record<Exclude<LimitField, 'maxUsdPerHour'>, (value: number) => string>}
 */
export const describeLimit = {
  maxQuestionsPerMemberPerHour: (value) => `${counted(value, 'question')} per member per hour`,
  maxConcurrentAnswers: (value) => `${counted(value, 'answer')} at a time`,
  maxAnswerSeconds: (value) => `${counted(value, 'second')} per answer`,
}
