import assert from 'node:assert/strict'
import { chmodSync, lstatSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, test } from 'node:test'
import { markerPath } from '../plugin/src/paths.js'
import { readMarker, writeMarker } from '../plugin/src/state.js'
import { createSandbox } from './support/node.js'

const USAGE = 'usage: harness-collab limit [<usd-per-hour> | off]\n'
const NONE = 'no spending limit for answering\n'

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
  assert.deepEqual(await limit(), prints(NONE))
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
    assert.deepEqual(await limit(), prints(line))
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
    assert.match(stderr, /^maxUsdPerHour in .+ is not a number greater than 0; questions are being declined\n$/)
    assert.equal((await limit(fix)).status, 0)
    assert.equal(readMarker(alice.root)?.maxUsdPerHour, value)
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

test('limit shows a small amount written by hand as it is', async () => {
  const marker = /** @type {import('../plugin/src/state.js').Marker} */ (readMarker(alice.root))
  writeMarker(alice.root, { ...marker, maxUsdPerHour: 0.001 })
  assert.deepEqual(await limit(), prints('spending limit: 0.001 USD per hour for answering\n'))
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
