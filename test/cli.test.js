import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readdirSync, readFileSync } from 'node:fs'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { createSandbox, SYNC_LIMIT } from './support/node.js'

const BIN = fileURLToPath(new URL('../plugin/bin/harness-collab', import.meta.url))
const MANIFEST = new URL('../plugin/.claude-plugin/plugin.json', import.meta.url)
/** @param {string[]} args */
const run = (...args) => execFileSync(BIN, args, { encoding: 'utf8', stdio: 'pipe', ...SYNC_LIMIT })

test('--version prints the manifest version', () => {
  const { version } = JSON.parse(readFileSync(MANIFEST, 'utf8'))
  assert.equal(run('--version').trim(), version)
})

test('--help lists every command with a summary', () => {
  const out = run('--help')
  for (const c of [
    'init',
    'join',
    'leave',
    'up',
    'ask',
    'status',
    'invite',
    'limit',
    'whoami',
    'doctor',
    'probe',
    'setup',
  ])
    assert.match(out, new RegExp(`^\\s+${c}\\s+\\S`, 'm'))
  assert.doesNotMatch(out, /^\s+(?:hook|context)\s/m)
  assert.doesNotMatch(out, /project/)
})

test('--help ends by naming the help of each command', () => {
  assert.ok(run('--help').endsWith('\n\nRun harness-collab <command> --help for the options of a command.\n'))
})

const COMMANDS = readdirSync(new URL('../plugin/src/commands/', import.meta.url)).map((file) => file.slice(0, -3))

test('every command answers --help and -h, wherever they are, and does nothing else', async () => {
  const sandbox = createSandbox()
  try {
    const alice = sandbox.harness('Alice')
    const files = () => readdirSync(sandbox.base, { recursive: true, encoding: 'utf8' }).sort()
    const before = files()
    for (const name of COMMANDS) {
      const { usage, summary, parameters } = await import(`../plugin/src/commands/${name}.js`)
      const { status, stdout, stderr } = await alice.run([name, '--help'])
      assert.deepEqual({ status, stderr }, { status: 0, stderr: '' }, name)
      const lines = stdout.split('\n')
      assert.deepEqual(lines.slice(0, 5), [usage, '', `${summary}.`, '', 'Options:'], name)
      assert.ok(usage.startsWith(`usage: harness-collab ${name}`), usage)
      // Every flag of the usage is explained, and nothing else is.
      const explained = parameters
        .map((/** @type {string[]} */ [flag]) => flag)
        .filter((/** @type {string} */ f) => f.startsWith('--'))
      assert.deepEqual(
        explained.map((/** @type {string} */ f) => f.split(' ')[0]),
        usage.match(/--[a-z-]+/g) ?? [],
        name,
      )
      for (const [parameter, explanation] of parameters) {
        assert.ok(
          lines.some((line) => line.startsWith(`  ${parameter} `) && line.endsWith(`  ${explanation}`)),
          name,
        )
      }
      for (const args of [['-h'], ['hc_code', '-h'], ['--owner', '--help'], ['--nonsense', '--help', 'x']]) {
        assert.deepEqual(await alice.run([name, ...args]), { status, stdout, stderr }, `${name} ${args}`)
      }
    }
    assert.deepEqual(files(), before)
  } finally {
    await sandbox.cleanup()
  }
})

test('the executable answers the help of a command', () => {
  assert.match(run('leave', '--help'), /^usage: harness-collab leave\n/)
  assert.match(run('ask', '--help'), /^usage: harness-collab ask /)
})

test('unknown command exits 2 and names the command on stderr', () => {
  assert.throws(
    () => run('nope'),
    (error) => {
      const e = /** @type {{ status: number, stderr: string }} */ (error)
      return e.status === 2 && /unknown command: nope/.test(e.stderr)
    },
  )
})
