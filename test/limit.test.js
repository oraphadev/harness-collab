import assert from 'node:assert/strict'
import { chmodSync, lstatSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, test } from 'node:test'
import {
  answerLimits,
  invalidLimits,
  LIMIT_FIELDS,
  LimitError,
  NO_LIMITS,
  usableLimits,
} from '../plugin/src/answer-limits.js'
import { markerPath } from '../plugin/src/paths.js'
import { readMarker, writeMarker } from '../plugin/src/state.js'
import { createSandbox } from './support/node.js'

const USAGE = 'usage: harness-collab limit [<usd-per-hour> | off]\n'
const NONE = 'no spending limit for answering\n'
/** What `limit` prints without an argument. @param {string} spending */
const all = (spending) => `maxUsdPerHour: ${spending}
maxQuestionsPerMemberPerHour: no limit
maxConcurrentAnswers: no limit
maxAnswerSeconds: no limit
`

/** @type {import('./support/node.js').Sandbox} */
let sandbox
/** @type {import('./support/node.js').Harness} */
let alice

beforeEach(() => {
  sandbox = createSandbox()
  alice = sandbox.harness('Alice')
})
afterEach(() => sandbox.cleanup())

const text = () => readFileSync(markerPath(alice.root), 'utf8')
const limit = (/** @type {string[]} */ ...args) => alice.run(['limit', ...args])
const prints = (/** @type {string} */ stdout) => ({ status: 0, stdout, stderr: '' })

test('limit sets, shows and removes the field, and leaves the rest of the marker as it was', async () => {
  const marker = /** @type {import('../plugin/src/state.js').Marker} */ (readMarker(alice.root))
  const before = { ...marker, exclude: ['a/**'], model: 'sonnet', note: 'mine' }
  writeMarker(alice.root, before)
  const original = text()
  assert.deepEqual(await limit(), prints(all('no limit')))
  assert.deepEqual(await limit('off'), prints(NONE))
  assert.equal(text(), original)

  for (const [given, shown, value] of /** @type {const} */ ([
    ['5', '5.00', 5],
    ['2.50', '2.50', 2.5],
    ['0.01', '0.01', 0.01],
    ['0.5', '0.50', 0.5],
    ['10000', '10000.00', 10_000],
  ])) {
    const line = `spending limit: ${shown} USD per hour for answering\n`
    assert.deepEqual(await limit(given), prints(line))
    assert.deepEqual(await limit(), prints(all(`${shown} USD per hour`)))
    assert.equal(text(), `${JSON.stringify({ ...before, maxUsdPerHour: value }, null, 2)}\n`)
  }
  assert.deepEqual(await limit('off'), prints(NONE))
  assert.equal(text(), original)
})

test('limit refuses anything that is not a plain amount, and changes nothing', async () => {
  const before = text()
  const amounts = [
    '0',
    '0.00',
    '0.001',
    '0.125',
    '5.000',
    '10000.01',
    '1e3',
    '0x10',
    'NaN',
    'Infinity',
    '$5',
    '5,00',
    '5.',
    '.5',
    ' 5',
    '',
    'OFF',
  ]
  for (const amount of amounts) {
    const { status, stdout, stderr } = await limit(amount)
    assert.deepEqual([status, stdout], [2, ''], amount)
    assert.equal(
      stderr,
      `the limit must be a plain number from 0.01 to 10000, with at most two decimals, or "off"\n${USAGE}`,
    )
  }
  for (const args of [['-5'], ['--nope'], ['5', '6'], ['off', 'off']]) {
    const { status, stdout, stderr } = await limit(...args)
    assert.deepEqual([status, stdout], [2, ''], args.join(' '))
    assert.ok(stderr.endsWith(`\n${USAGE}`), stderr)
  }
  assert.ok(!(await limit('hc_secret')).stderr.includes('secret'))
  assert.equal(text(), before)
})

test('limit reports a value that is not one, and can replace it or remove it', async () => {
  const marker = /** @type {import('../plugin/src/state.js').Marker} */ (readMarker(alice.root))
  for (const [fix, value] of /** @type {const} */ ([
    ['off', undefined],
    ['5', 5],
  ])) {
    writeMarker(alice.root, { ...marker, maxUsdPerHour: 'five' })
    const { status, stdout, stderr } = await limit()
    assert.deepEqual([status, stdout], [1, ''])
    assert.match(stderr, /^\S+\.json: maxUsdPerHour is not a number of at least 0.01; questions are being declined\n$/)
    assert.equal((await limit(fix)).status, 0)
    assert.equal(readMarker(alice.root)?.maxUsdPerHour, value)
  }
})

test('limit shows every limit in the file, and every one that is not a limit', async () => {
  const marker = /** @type {import('../plugin/src/state.js').Marker} */ (readMarker(alice.root))
  const others = { maxQuestionsPerMemberPerHour: 1, maxConcurrentAnswers: 100, maxAnswerSeconds: 86_400 }
  writeMarker(alice.root, { ...marker, ...others })
  const shown = `maxQuestionsPerMemberPerHour: 1 question per member per hour
maxConcurrentAnswers: 100 answers at a time
maxAnswerSeconds: 86400 seconds per answer
`
  assert.deepEqual(await limit(), prints(`maxUsdPerHour: no limit\n${shown}`))
  // Setting or removing the one on spending leaves the others alone.
  assert.equal((await limit('5')).status, 0)
  assert.deepEqual(await limit(), prints(`maxUsdPerHour: 5.00 USD per hour\n${shown}`))
  assert.equal((await limit('off')).status, 0)
  assert.deepEqual(readMarker(alice.root), { ...marker, ...others })

  writeMarker(alice.root, { ...marker, maxConcurrentAnswers: 101, maxAnswerSeconds: null })
  assert.deepEqual(await limit(), {
    status: 1,
    stdout: '',
    stderr: `.claude/harness-collab.local.json: maxConcurrentAnswers is not a whole number from 1 to 100; questions are being declined
.claude/harness-collab.local.json: maxAnswerSeconds is not a whole number from 1 to 86400; questions are being declined
`,
  })
})

test('a limit is judged by its value, and an absent one is none', () => {
  assert.deepEqual(answerLimits({}), NO_LIMITS)
  const invalid = [0, -1, '5', null, true, [], {}, Number.NaN, Number.POSITIVE_INFINITY]
  for (const field of LIMIT_FIELDS) {
    for (const value of field === 'maxUsdPerHour' ? invalid : [...invalid, 1.5, 100_000]) {
      assert.deepEqual(invalidLimits({ [field]: value }), [field], `${field} ${value}`)
      assert.throws(() => answerLimits({ [field]: value }), LimitError)
      assert.deepEqual(usableLimits({ [field]: value, maxAnswerSeconds: value }), NO_LIMITS)
    }
    for (const value of field === 'maxUsdPerHour' ? [0.01, 5] : [1, 100]) {
      assert.deepEqual(answerLimits({ [field]: value }), { ...NO_LIMITS, [field]: value })
    }
  }
})

test('limit keeps the mode of the file', async () => {
  const mode = () => statSync(markerPath(alice.root)).mode & 0o777
  for (const wanted of [0o600, 0o640]) {
    chmodSync(markerPath(alice.root), wanted)
    for (const change of ['5', 'off']) {
      assert.equal((await limit(change)).status, 0)
      assert.equal(mode(), wanted)
    }
  }
})

test('limit writes through a symbolic link, which stays one', async () => {
  const path = markerPath(alice.root)
  const target = join(sandbox.base, 'shared.json')
  renameSync(path, target)
  symlinkSync(target, path)
  for (const [change, value] of /** @type {const} */ ([
    ['7', 7],
    ['off', undefined],
  ])) {
    assert.equal((await limit(change)).status, 0)
    assert.ok(lstatSync(path).isSymbolicLink())
    assert.equal(JSON.parse(readFileSync(target, 'utf8')).maxUsdPerHour, value)
  }
})

test('limit shows an amount with more decimals, written by hand, as it is', async () => {
  const marker = /** @type {import('../plugin/src/state.js').Marker} */ (readMarker(alice.root))
  writeMarker(alice.root, { ...marker, maxUsdPerHour: 0.015 })
  assert.deepEqual(await limit(), prints(all('0.015 USD per hour')))
})

test('limit needs a linked harness', async () => {
  const carol = sandbox.harness('Carol', { linked: false })
  writeFileSync(markerPath(alice.root), '{')
  for (const args of [[], ['5'], ['off']]) {
    assert.deepEqual(await carol.run(['limit', ...args]), {
      status: 1,
      stdout: '',
      stderr: 'harness-collab: this harness is not linked to a network.\n',
    })
    assert.deepEqual(await limit(...args), {
      status: 1,
      stdout: '',
      stderr: 'harness-collab: the link is incomplete. Run /harness-collab:disconnect to repair it.\n',
    })
  }
  rmSync(markerPath(alice.root))
  assert.equal((await limit('5')).status, 1)
})
