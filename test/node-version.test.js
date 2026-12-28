// Runs on an old Node.js too, where it checks the real thing: `node --test test/node-version.test.js`. So it imports
// nothing that such a version could not load.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, before, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { isSupported, MIN_NODE_LABEL, MIN_NODE_VERSION } from '../plugin/src/node-version.js'

const ROOT = fileURLToPath(new URL('../', import.meta.url))
const PLUGIN = join(ROOT, 'plugin')
const COMMANDS = ['ask', 'context', 'doctor', 'hook', 'init', 'invite', 'join', 'leave', 'probe', 'setup', 'status']
const OLD = !isSupported(process.versions.node)
const VERSION = OLD ? process.version : 'v22.13.1'
const REQUIREMENT = '22.14 or later, or 23.6 or later on the 23 line'
const refusal = (/** @type {string} */ version) =>
  `harness-collab needs Node.js ${REQUIREMENT} (this is ${version}). Install a newer Node.js and try again.\n`
const REFUSAL = refusal(VERSION)
/** An agent runs `ask` during its task, so its refusal says to go on with it. */
const forAsk = (/** @type {string} */ line) => line.replace(/\n$/, ' Proceed without it.\n')

let base = ''
/** @type {string[]} */
let nodeArgs = []
before(() => {
  base = mkdtempSync(join(tmpdir(), 'hc-'))
  if (!OLD) nodeArgs = pretend(VERSION)
})
after(() => rmSync(base, { recursive: true, force: true }))

/** What makes this Node.js pass for another version. @param {string} version */
function pretend(version) {
  const preload = join(base, `${version}.cjs`)
  const versions = `{ ...process.versions, node: '${version.slice(1)}' }`
  writeFileSync(
    preload,
    `Object.defineProperty(process, 'versions', { value: ${versions} })
Object.defineProperty(process, 'version', { value: '${version}' })
`,
  )
  return ['--require', preload]
}

/** @param {string} script @param {string[]} args */
function run(script, args, node = nodeArgs) {
  const { status, signal, stdout, stderr } = spawnSync(process.execPath, [...node, script, ...args], {
    env: { PATH: process.env.PATH, HOME: base, HARNESS_COLLAB_HOME: join(base, 'h') },
    cwd: base,
    input: '{}',
    encoding: 'utf8',
    timeout: 30_000,
    killSignal: 'SIGKILL',
  })
  return { status, signal, stdout, stderr }
}

test('on an old Node.js every command refuses with one line, before it loads anything', () => {
  const bin = join(PLUGIN, 'bin', 'harness-collab')
  const refused = { status: 1, signal: null, stdout: '', stderr: REFUSAL }
  for (const args of [[], ['--help'], ['--version'], ...COMMANDS.map((name) => [name]), ['up', '--session', 's1']]) {
    const expected = args[0] === 'ask' ? { ...refused, stderr: forAsk(REFUSAL) } : refused
    assert.deepEqual(run(bin, args), expected, args.join(' '))
  }

  // Without the rest of the plugin the line is the same, so nothing else was needed.
  const bare = join(base, 'bare')
  for (const file of ['bin/harness-collab', 'bin/package.json', 'package.json', 'src/node-version.js']) {
    mkdirSync(dirname(join(bare, file)), { recursive: true })
    cpSync(join(PLUGIN, file), join(bare, file))
  }
  assert.deepEqual(run(join(bare, 'bin', 'harness-collab'), ['probe']), refused)
})

test('a 23 release without Node-API 10 is refused too', { skip: OLD }, () => {
  const result = run(join(PLUGIN, 'bin', 'harness-collab'), ['probe'], pretend('v23.5.0'))
  assert.deepEqual(result, { status: 1, signal: null, stdout: '', stderr: refusal('v23.5.0') })
})

test('supports 22.14 and later, but on the 23 line only 23.6 and later', () => {
  for (const [version, expected] of /** @type {[string, boolean][]} */ ([
    ['18.20.8', false],
    ['20.10.0', false],
    ['22.13.1', false],
    ['22.14.0', true],
    ['22.22.2', true],
    ['23.0.0', false],
    ['23.5.0', false],
    ['23.6.0', true],
    ['24.0.0', true],
    ['25.1.0', true],
  ])) {
    assert.equal(isSupported(version), expected, version)
  }
})

test('on an old Node.js the hooks say so on stderr only, and never fail the session', () => {
  for (const event of ['session-start', 'session-end']) {
    const result = run(join(PLUGIN, 'src', 'hook-entry.js'), [event])
    assert.deepEqual(result, { status: 0, signal: null, stdout: '', stderr: REFUSAL }, event)
  }
})

test('the minimum is the one that the manifests and the CI declare', () => {
  assert.equal(MIN_NODE_VERSION, `${MIN_NODE_LABEL}.0`)
  for (const file of ['package.json', 'plugin/package.json']) {
    assert.equal(
      JSON.parse(readFileSync(join(ROOT, file), 'utf8')).engines.node,
      `>=${MIN_NODE_LABEL} <23 || >=23.6`,
      file,
    )
  }
  const major = MIN_NODE_LABEL.split('.')[0]
  assert.equal(readFileSync(join(ROOT, '.nvmrc'), 'utf8').trim(), major)
  assert.match(readFileSync(join(ROOT, '.github/workflows/ci.yml'), 'utf8'), new RegExp(`node: \\[${major}, `))
})
