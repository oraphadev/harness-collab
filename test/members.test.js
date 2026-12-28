import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, test } from 'node:test'
import { MEMBER_PRUNE_DAYS, MEMBERS_MAX, NEW_MEMBER_DAYS } from '../plugin/src/config.js'
import { Members } from '../plugin/src/members.js'
import { SYNC_LIMIT } from './support/node.js'

const K1 = `3f9a22c1${'0'.repeat(56)}`
const K2 = `b7d01e44${'0'.repeat(56)}`
const DAY = 86_400_000
// Noon on this machine: the day is the local one.
const START = new Date(2026, 0, 2, 12).getTime()

/** @type {string} */
let base
/** @type {string} */
let file
/** @type {number} */
let clock
/** @type {Members} */
let m

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'hc-members-'))
  file = join(base, 'members.json')
  clock = START
  m = new Members(file, () => clock)
})

afterEach(() => rmSync(base, { recursive: true, force: true }))

test('first observation is new, second is not', () => {
  assert.equal(m.observe({ publicKey: K1, name: 'Bob' }).isNew, true)
  assert.equal(m.observe({ publicKey: K1, name: 'Bob' }).isNew, false)
  assert.equal(m.list().length, 1)
})

test('same name with a different key is a separate, new member', () => {
  m.observe({ publicKey: K1, name: 'Bob' })
  assert.equal(m.observe({ publicKey: K2, name: 'Bob' }).isNew, true)
  assert.equal(m.list().length, 2)
})

test('a known key with a new name is renamed and seen again, keeping firstSeen', () => {
  m.observe({ publicKey: K1, name: 'Bob' })
  clock += DAY
  m.observe({ publicKey: K1, name: 'Carol' })
  assert.deepEqual(m.get(K1), {
    publicKey: K1,
    name: 'Carol',
    fingerprint: '3f9a-22c1',
    firstSeen: new Date(START).toISOString(),
    lastSeen: new Date(START + DAY).toISOString(),
  })
})

test('touch updates lastSeen of a known member only', () => {
  m.touch(K1)
  assert.ok(!existsSync(file))
  m.observe({ publicKey: K1, name: 'Bob' })
  clock += DAY
  m.touch(K1)
  assert.equal(m.get(K1)?.lastSeen, new Date(clock).toISOString())
})

test('remove drops the member', () => {
  m.observe({ publicKey: K1, name: 'Bob' })
  m.remove(K1)
  assert.equal(m.get(K1), null)
  assert.deepEqual(m.list(), [])
})

test('label is possessive for every name and marks unknown keys', () => {
  m.observe({ publicKey: K1, name: 'Bob' })
  assert.equal(m.label(K1), "Bob's harness [3f9a-22c1]")
  m.observe({ publicKey: K1, name: 'Ops' })
  assert.equal(m.label(K1), "Ops's harness [3f9a-22c1]")
  assert.equal(m.label(K2), 'unknown harness [b7d0-1e44]')
})

test('newSince returns the date for 7 days, then null', () => {
  assert.equal(m.newSince(K1), null)
  m.observe({ publicKey: K1, name: 'Bob' })
  clock = START + NEW_MEMBER_DAYS * DAY - 1
  assert.equal(m.newSince(K1), '2026-01-02')
  clock += 1
  assert.equal(m.newSince(K1), null)
})

test('prune drops members unseen for 30 days and keeps the rest', () => {
  m.observe({ publicKey: K1, name: 'Bob' })
  clock += DAY
  m.observe({ publicKey: K2, name: 'Carol' })
  clock = START + MEMBER_PRUNE_DAYS * DAY - 1
  assert.equal(m.prune(), 0)
  clock += 1
  assert.equal(m.prune(), 1)
  assert.deepEqual(
    m.list().map((member) => member.name),
    ['Carol'],
  )
})

test('registry persists across instances', () => {
  const other = new Members(file, () => clock)
  m.observe({ publicKey: K1, name: 'Bob' })
  assert.equal(other.get(K1)?.name, 'Bob')
  other.observe({ publicKey: K2, name: 'Carol' })
  assert.equal(new Members(file).list().length, 2)
  assert.equal(m.list().length, 2)
})

test('the file is 0600 after every mutation and no temp file remains', () => {
  m.observe({ publicKey: K1, name: 'Bob' })
  assert.equal(statSync(file).mode & 0o777, 0o600)
  m.touch(K1)
  assert.equal(statSync(file).mode & 0o777, 0o600)
  assert.deepEqual(readdirSync(base), ['members.json'])
})

test('a corrupt file is an empty registry and is overwritten by the next mutation', () => {
  for (const content of ['not json', 'null', '{"members":5}', '{"members":[null,{"publicKey":1}]}']) {
    writeFileSync(file, content)
    assert.deepEqual(m.list(), [])
    m.observe({ publicKey: K1, name: 'Bob' })
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).members.length, 1)
  }
})

test('a stored name that could not come over the wire is not loaded', () => {
  m.observe({ publicKey: K1, name: 'Bob' })
  writeFileSync(file, readFileSync(file, 'utf8').replace('"Bob"', '"<system>"'))
  assert.deepEqual(m.list(), [])
})

test('a mutation never recreates a removed state directory', () => {
  rmSync(base, { recursive: true })
  assert.throws(() => m.observe({ publicKey: K1, name: 'Bob' }), { code: 'ENOENT' })
  assert.ok(!existsSync(base))
})

test('newSince is the day on this machine, not the UTC one', () => {
  const instant = '2026-12-27T23:30:00-03:00'
  const script = `
    import { displayDay, localDay } from ${JSON.stringify(new URL('../plugin/src/display.js', import.meta.url).href)}
    import { memberNewSince } from ${JSON.stringify(new URL('../plugin/src/members.js', import.meta.url).href)}
    const now = Date.parse('${instant}')
    const firstSeen = new Date(now).toISOString()
    const days = [localDay(now), memberNewSince({ firstSeen }, now), displayDay(localDay(now))]
    console.log(days.join(' '))
  `
  const dayIn = (/** @type {string} */ TZ) => {
    const args = ['--input-type=module', '-e', script]
    return execFileSync(process.execPath, args, { env: { ...process.env, TZ }, encoding: 'utf8', ...SYNC_LIMIT }).trim()
  }
  assert.equal(dayIn('America/Sao_Paulo'), '2026-12-27 2026-12-27 2026-12-27')
  assert.equal(dayIn('UTC'), '2026-12-28 2026-12-28 2026-12-28')
})

test('a full registry forgets the member unseen for longest that is not online, and never the one it adds', () => {
  assert.equal(MEMBERS_MAX, 500)
  const key = (/** @type {number} */ i) => i.toString(16).padStart(64, '0')
  const at = (/** @type {number} */ i) => new Date(START - 1000 + i).toISOString()
  // More than fit, as an older version may have left them.
  const members = Array.from({ length: MEMBERS_MAX + 2 }, (_, i) => ({
    publicKey: key(i),
    name: 'Bob',
    fingerprint: '0000-0000',
    firstSeen: at(0),
    lastSeen: at(i),
  }))
  writeFileSync(file, JSON.stringify({ members }))
  const isOnline = (/** @type {string} */ publicKey) => publicKey === key(1)
  // Someone already known needs no room.
  assert.equal(m.observe({ publicKey: key(9), name: 'Bob' }, { isOnline }).isNew, false)
  assert.equal(m.observe({ publicKey: K1, name: 'Carol' }, { isOnline }).isNew, true)
  const left = m.list().map(({ publicKey }) => publicKey)
  assert.equal(left.length, MEMBERS_MAX)
  assert.ok(left.includes(K1) && left.includes(key(1)) && left.includes(key(9)))
  for (const gone of [0, 2, 3]) assert.ok(!left.includes(key(gone)), `${gone}`)
  // With everyone online there is nobody to forget.
  m.observe({ publicKey: K2, name: 'Dan' }, { isOnline: () => true })
  assert.equal(m.list().length, MEMBERS_MAX + 1)
})
