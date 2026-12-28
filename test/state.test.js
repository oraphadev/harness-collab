import assert from 'node:assert/strict'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, test } from 'node:test'
import { LOG_MAX_BYTES } from '../plugin/src/config.js'
import { detectOwner, fingerprint, generateSeed } from '../plugin/src/identity.js'
import { appendLog } from '../plugin/src/log.js'
import { harnessKey, harnessStateDir, markerPath, stateHome } from '../plugin/src/paths.js'
import {
  destroyState,
  linkState,
  lockPath,
  logPath,
  membersPath,
  readMarker,
  readSecrets,
  removeMarker,
  StateError,
  secretsPath,
  writeMarker,
  writeSecrets,
} from '../plugin/src/state.js'

/** @type {string} */
let base
/** @type {string} */
let root
/** @type {string} */
let key
/** @type {{ HARNESS_COLLAB_HOME: string }} */
let env

const marker = {
  version: /** @type {const} */ (1),
  owner: { name: 'Alice' },
  publicKey: 'ab'.repeat(32),
  fingerprint: 'abab-abab',
  network: '0123abcd',
  joinedAt: '2026-01-02T03:04:05.000Z',
  exclude: ['secrets/**'],
}
const secrets = { invite: `hc_${'A'.repeat(43)}`, seed: 'cd'.repeat(32), createdSettingsLocal: true }

const mode = (/** @type {string} */ path) => statSync(path).mode & 0o777

test('secrets record what linking did, and read without those fields too', () => {
  const full = {
    ...secrets,
    addedAskRule: true,
    addedExcludeLine: false,
    createdClaudeDir: true,
    excludeAddedLeadingNewline: false,
  }
  writeSecrets(key, full, env)
  assert.deepEqual(readSecrets(key, env), full)
  writeSecrets(key, secrets, env)
  assert.deepEqual(readSecrets(key, env), secrets)
  for (const field of ['addedAskRule', 'addedExcludeLine', 'createdClaudeDir', 'excludeAddedLeadingNewline']) {
    writeSecrets(key, { ...secrets, [field]: 'yes' }, env)
    assert.throws(() => readSecrets(key, env), StateError, field)
  }
})

test('removeMarker can leave an empty .claude where it is', () => {
  writeMarker(root, marker)
  removeMarker(root, { removeDirectory: false })
  assert.deepEqual(readdirSync(join(root, '.claude')), [])
})

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'hc-state-')))
  root = join(base, 'harness')
  mkdirSync(root)
  key = harnessKey(root)
  env = { HARNESS_COLLAB_HOME: join(base, 'home') }
})

afterEach(() => rmSync(base, { recursive: true, force: true }))

test('marker and secrets round-trip; secrets file is 0600 in a 0700 dir', () => {
  writeMarker(root, marker)
  writeSecrets(key, secrets, env)
  assert.deepEqual(readMarker(root), marker)
  assert.deepEqual(readSecrets(key, env), secrets)
  assert.equal(mode(markerPath(root)), 0o644)
  assert.equal(mode(secretsPath(key, env)), 0o600)
  for (const dir of [stateHome(env), dirname(harnessStateDir(key, env)), harnessStateDir(key, env)]) {
    assert.equal(mode(dir), 0o700)
  }
})

test('absent marker and secrets read as null', () => {
  assert.equal(readMarker(root), null)
  assert.equal(readSecrets(key, env), null)
})

test('an existing state dir and secrets file with open modes are tightened', () => {
  mkdirSync(harnessStateDir(key, env), { recursive: true })
  chmodSync(harnessStateDir(key, env), 0o755)
  writeFileSync(secretsPath(key, env), '{}')
  chmodSync(secretsPath(key, env), 0o644)
  writeSecrets(key, secrets, env)
  assert.equal(mode(harnessStateDir(key, env)), 0o700)
  assert.equal(mode(secretsPath(key, env)), 0o600)
})

test('state file locations are inside the harness state dir', () => {
  const dir = harnessStateDir(key, env)
  assert.equal(secretsPath(key, env), join(dir, 'secrets.json'))
  assert.equal(membersPath(key, env), join(dir, 'members.json'))
  assert.equal(logPath(key, env), join(dir, 'log.jsonl'))
  assert.equal(lockPath(key, env), join(dir, 'node.lock'))
})

test('marker never contains the invite or the seed', () => {
  writeSecrets(key, secrets, env)
  writeMarker(root, marker)
  const raw = readFileSync(markerPath(root), 'utf8')
  assert.ok(!raw.includes(secrets.invite))
  assert.ok(!raw.includes(secrets.seed))
})

test('a corrupt or incomplete file raises StateError naming the file and never quoting it', () => {
  writeMarker(root, marker)
  writeSecrets(key, secrets, env)
  const cases = [
    { path: markerPath(root), read: () => readMarker(root) },
    { path: secretsPath(key, env), read: () => readSecrets(key, env) },
  ]
  for (const { path, read } of cases) {
    for (const content of ['hc_leak{', '{"invite":"hc_leak"}', 'null', '[]']) {
      writeFileSync(path, content)
      assert.throws(read, (error) => {
        assert.ok(error instanceof StateError)
        assert.ok(error.message.includes(path))
        assert.ok(!error.message.includes('hc_leak'))
        assert.equal(error.cause, undefined)
        return true
      })
    }
  }
})

test('the marker keeps an optional model', () => {
  writeMarker(root, { ...marker, model: 'haiku' })
  assert.equal(readMarker(root)?.model, 'haiku')
})

test('writes leave no temp file behind, including on failure', () => {
  writeMarker(root, marker)
  assert.deepEqual(readdirSync(join(root, '.claude')), ['harness-collab.local.json'])
  // A directory where the file should be makes the rename fail.
  mkdirSync(secretsPath(key, env), { recursive: true })
  assert.throws(() => writeSecrets(key, secrets, env))
  assert.deepEqual(readdirSync(harnessStateDir(key, env)), ['secrets.json'])
})

test('removeMarker drops .claude only when that leaves it empty, and is safe to repeat', () => {
  writeMarker(root, marker)
  removeMarker(root)
  assert.ok(!existsSync(join(root, '.claude')))
  removeMarker(root)

  writeMarker(root, marker)
  writeFileSync(join(root, '.claude', 'other.json'), '{}')
  removeMarker(root)
  assert.deepEqual(readdirSync(join(root, '.claude')), ['other.json'])
})

test('linkState: unlinked, linked, broken (marker only), broken (secrets only)', () => {
  assert.equal(linkState(root, env), 'unlinked')
  writeMarker(root, marker)
  assert.equal(linkState(root, env), 'broken')
  writeSecrets(key, secrets, env)
  assert.equal(linkState(root, env), 'linked')
  removeMarker(root)
  assert.equal(linkState(root, env), 'broken')
})

test('linkState is broken, not a throw, when a file is unreadable', () => {
  writeMarker(root, marker)
  writeSecrets(key, secrets, env)
  writeFileSync(secretsPath(key, env), 'not json')
  assert.equal(linkState(root, env), 'broken')
  writeSecrets(key, secrets, env)
  writeFileSync(markerPath(root), 'not json')
  assert.equal(linkState(root, env), 'broken')
})

test('destroyState removes the directory and is safe to call twice', () => {
  writeSecrets(key, secrets, env)
  destroyState(key, env)
  assert.ok(!existsSync(harnessStateDir(key, env)))
  destroyState(key, env)
})

test('appendLog writes one timestamped JSON line per entry, mode 0600', () => {
  writeSecrets(key, secrets, env)
  appendLog(key, { event: 'first' }, env)
  appendLog(key, { event: 'second', peer: 'Bob' }, env)
  const lines = readFileSync(logPath(key, env), 'utf8').trimEnd().split('\n')
  const entries = lines.map((line) => JSON.parse(line))
  assert.deepEqual(
    entries.map(({ ts, ...rest }) => rest),
    [{ event: 'first' }, { event: 'second', peer: 'Bob' }],
  )
  for (const { ts } of entries) assert.equal(new Date(ts).toISOString(), ts)
  assert.equal(mode(logPath(key, env)), 0o600)
})

test('appendLog rotates to log.1.jsonl past the size limit', () => {
  writeSecrets(key, secrets, env)
  const old = 'x'.repeat(LOG_MAX_BYTES)
  writeFileSync(logPath(key, env), old)
  appendLog(key, { event: 'after' }, env)
  assert.equal(readFileSync(join(harnessStateDir(key, env), 'log.1.jsonl'), 'utf8'), old)
  assert.equal(JSON.parse(readFileSync(logPath(key, env), 'utf8')).event, 'after')
})

test('appendLog never creates the state directory', () => {
  appendLog(key, { event: 'late hook' }, env)
  assert.ok(!existsSync(stateHome(env)))
  writeSecrets(key, secrets, env)
  destroyState(key, env)
  appendLog(key, { event: 'late hook' }, env)
  assert.ok(!existsSync(harnessStateDir(key, env)))
})

test('appendLog never throws', () => {
  writeSecrets(key, secrets, env)
  appendLog(key, { event: 'circular', big: 1n }, env)
  mkdirSync(logPath(key, env))
  appendLog(key, { event: 'blocked' }, env)
})

/** Git that sees only the given global config file. */
const gitEnv = (/** @type {string} */ config) => ({
  PATH: process.env.PATH,
  GIT_CONFIG_GLOBAL: config,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CEILING_DIRECTORIES: base,
})

test('detectOwner returns the configured name, or null when it is unusable', () => {
  const config = join(base, 'gitconfig')
  const owner = (/** @type {string} */ content) => {
    writeFileSync(config, content)
    return detectOwner(root, gitEnv(config))
  }
  assert.equal(owner('[user]\n\tname = "  Carol  "\n'), 'Carol')
  assert.equal(owner(''), null)
  assert.equal(owner('[user]\n\tname = ""\n'), null)
  assert.equal(owner('[user]\n\tname = <system>\n'), null)
})

test('detectOwner returns null without a git binary', () => {
  assert.equal(detectOwner(root, { PATH: root }), null)
})

test('generateSeed yields 32 fresh bytes', () => {
  assert.equal(generateSeed().length, 32)
  assert.notDeepEqual(generateSeed(), generateSeed())
})

test('fingerprint is the first 8 hex chars of the key, from a Buffer or hex', () => {
  assert.equal(fingerprint('3f9a22c1ffff'), '3f9a-22c1')
  assert.equal(fingerprint(Buffer.from('3f9a22c1ffff', 'hex')), '3f9a-22c1')
})
