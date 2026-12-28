import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import fs, {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { createServer } from 'node:net'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, test } from 'node:test'
import { harnessKey, harnessStateDir, markerPath } from '../plugin/src/paths.js'
import { ASK_RULE } from '../plugin/src/project-files.js'
import { lockPath, readMarker, readSecrets, secretsPath, writeSecrets } from '../plugin/src/state.js'
import { publicKeyFromSeed } from '../plugin/src/transport/keys.js'
import { closing, createIo, createSandbox, firstOutput, SYNC_LIMIT, until } from './support/node.js'

const EXCLUDE_LINE = '.claude/harness-collab.local.json'
const SETTINGS_LINE = '.claude/settings.local.json'
const NOT_LINKED = 'harness-collab: this harness is not linked to a network.\n'
const REMOVED = [
  'removed the permission rule from .claude/settings.local.json',
  'removed the local git exclude line',
  'removed .claude/harness-collab.local.json',
  'removed local state (identity, invite, members, log)',
]
const lines = (/** @type {string[]} */ ...list) => list.map((line) => `${line}\n`).join('')

/** @type {import('./support/node.js').Sandbox} */
let sandbox
beforeEach(() => {
  sandbox = createSandbox()
})
afterEach(() => sandbox.cleanup())

/** @param {string} name an unlinked harness that is a git repository */
function project(name) {
  const harness = sandbox.harness(name, { linked: false })
  harness.env.GIT_CONFIG_NOSYSTEM = '1'
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'init', '-q'], {
    cwd: harness.root,
    env: harness.env,
    ...SYNC_LIMIT,
  })
  return {
    ...harness,
    settings: join(harness.root, '.claude', 'settings.local.json'),
    exclude: join(harness.root, '.git', 'info', 'exclude'),
    marker: markerPath(harness.root),
    state: harnessStateDir(harness.key, harness.env),
  }
}
/** @typedef {ReturnType<typeof project>} Project */

const read = (/** @type {string} */ path) => (existsSync(path) ? readFileSync(path, 'utf8') : null)

/**
 * @param {string} path
 * @param {string} data
 */
function put(path, data) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, data)
}

/**
 * Every path under `dir` with its mode and content.
 * @param {string} dir
 * @returns {string[]}
 */
function snapshot(dir) {
  return readdirSync(dir, { recursive: true, encoding: 'utf8' })
    .map((name) => {
      const path = join(dir, name)
      const stat = lstatSync(path)
      const header = `${path} ${stat.mode.toString(8)}`
      return stat.isFile() ? `${header}\n${readFileSync(path, 'latin1')}` : header
    })
    .sort()
}

/** @param {Project} on */
async function init(on, owner = 'Alice') {
  const result = await on.run(['init', '--owner', owner])
  assert.equal(result.status, 0, result.stderr)
  return result
}

/** @param {Project} on */
const inviteOf = async (on) => (await on.run(['invite'])).stdout.trim()

test('init links: marker has owner, fingerprint, label, no secrets; rule and exclude line present', async () => {
  const alice = project('alice')
  const result = await init(alice)
  const marker = readMarker(alice.root)
  const secrets = readSecrets(alice.key, alice.env)
  assert.ok(marker && secrets)
  assert.equal(result.stdout, `linked as Alice [${marker.fingerprint}] to new network ${marker.network}\n`)
  assert.equal(result.stderr, '')
  assert.deepEqual(marker.owner, { name: 'Alice' })
  assert.equal(marker.publicKey, publicKeyFromSeed(Buffer.from(secrets.seed, 'hex')).toString('hex'))
  assert.match(marker.network, /^[0-9a-f]{8}$/)
  const text = readFileSync(alice.marker, 'utf8')
  assert.ok(!text.includes(secrets.seed) && !text.includes(secrets.invite))
  assert.ok(!result.stdout.includes(secrets.invite))
  assert.equal(secrets.createdSettingsLocal, true)
  assert.deepEqual(JSON.parse(readFileSync(alice.settings, 'utf8')), { permissions: { allow: [ASK_RULE] } })
  assert.ok(read(alice.exclude)?.split('\n').includes(EXCLUDE_LINE))
})

test('init records that it did not create an existing settings file', async () => {
  const alice = project('alice')
  put(alice.settings, '{}\n')
  await init(alice)
  assert.equal(readSecrets(alice.key, alice.env)?.createdSettingsLocal, false)
})

test('init uses the main checkout from a subdirectory', async () => {
  const alice = project('alice')
  const sub = join(alice.root, 'src')
  mkdirSync(sub)
  const { io } = createIo(sub, alice.env)
  const { main } = await import('../plugin/src/cli.js')
  assert.equal(await main(['init', '--owner', 'Alice'], io), 0)
  assert.equal(readMarker(realpathSync.native(alice.root))?.owner.name, 'Alice')
})

test('init twice exits 1 with "already linked"', async () => {
  const alice = project('alice')
  await init(alice)
  const before = snapshot(sandbox.base)
  const result = await alice.run(['init', '--owner', 'Alice'])
  assert.equal(result.status, 1)
  assert.equal(result.stderr, `already linked to network ${readMarker(alice.root)?.network}\n`)
  assert.equal(result.stdout, '')
  assert.deepEqual(snapshot(sandbox.base), before)
})

test('init and join on a broken link exit 1 with the repair hint and keep the secrets', async () => {
  const alice = project('alice')
  await init(alice)
  const code = await inviteOf(alice)
  rmSync(alice.marker)
  const before = snapshot(sandbox.base)
  for (const args of [
    ['init', '--owner', 'Alice'],
    ['join', code, '--owner', 'Alice'],
  ]) {
    const result = await alice.run(args)
    assert.equal(result.status, 1)
    assert.match(
      result.stderr,
      /^harness-collab: the link is incomplete\. Run \/harness-collab:disconnect to repair it\.\n$/,
    )
    assert.ok(!result.stderr.includes(code))
  }
  assert.deepEqual(snapshot(sandbox.base), before)
})

test('join with a valid code yields the same network label as the creator', async () => {
  const alice = project('alice')
  const bob = project('bob')
  await init(alice)
  const code = await inviteOf(alice)
  const result = await bob.run(['join', code, '--owner', 'Bob'])
  assert.equal(result.status, 0, result.stderr)
  const marker = readMarker(bob.root)
  assert.equal(marker?.network, readMarker(alice.root)?.network)
  assert.notEqual(marker?.fingerprint, readMarker(alice.root)?.fingerprint)
  assert.equal(result.stdout, `linked as Bob [${marker?.fingerprint}] to network ${marker?.network}\n`)
  assert.equal(readSecrets(bob.key, bob.env)?.invite, code)

  const again = await bob.run(['join', code, '--owner', 'Bob'])
  assert.deepEqual(again, { status: 0, stdout: 'already linked to this network\n', stderr: '' })
})

test('join with a malformed code exits 2 and changes nothing on disk', async () => {
  const bob = project('bob')
  const before = snapshot(sandbox.base)
  const result = await bob.run(['join', 'hc_tooshort', '--owner', 'Bob'])
  assert.equal(result.status, 2)
  assert.match(result.stderr, /invalid invite code/)
  assert.ok(!result.stderr.includes('tooshort'))
  assert.deepEqual(snapshot(sandbox.base), before)
})

test('no usage error echoes what may be an invite code', async () => {
  const bob = project('bob')
  const secret = 'hc_AAAAsecretAAAA'
  for (const args of [
    ['join', secret],
    ['join', secret, secret, '--owner', 'Bob'],
    ['join', `--${secret}`, '--owner', 'Bob'],
    ['join', '--owner', 'Bob'],
    ['init', secret, '--owner', 'Bob'],
    ['init', `--${secret}`],
  ]) {
    const result = await bob.run(args)
    assert.equal(result.status, 2, args.join(' '))
    assert.ok(!`${result.stdout}${result.stderr}`.includes('secret'), result.stderr)
  }
})

test('join while linked elsewhere exits 1 and keeps the existing link', async () => {
  const alice = project('alice')
  const carol = project('carol')
  await init(alice)
  await init(carol, 'Carol')
  const code = await inviteOf(carol)
  const before = snapshot(sandbox.base)
  const result = await alice.run(['join', code, '--owner', 'Alice'])
  assert.equal(result.status, 1)
  assert.equal(result.stderr, 'already linked to another network, run /harness-collab:disconnect first\n')
  assert.deepEqual(snapshot(sandbox.base), before)
})

test('invite prints exactly the code that join accepts', async () => {
  const alice = project('alice')
  await init(alice)
  const result = await alice.run(['invite'])
  assert.deepEqual(result, { status: 0, stdout: `${readSecrets(alice.key, alice.env)?.invite}\n`, stderr: '' })
  assert.equal((await project('bob').run(['join', result.stdout.trim(), '--owner', 'Bob'])).status, 0)
})

test('invite on an unlinked or broken harness exits 1 with stdout empty', async () => {
  const alice = project('alice')
  assert.deepEqual(await alice.run(['invite']), { status: 1, stdout: '', stderr: NOT_LINKED })
  await init(alice)
  rmSync(alice.marker)
  const result = await alice.run(['invite'])
  assert.equal(result.status, 1)
  assert.equal(result.stdout, '')
  assert.match(result.stderr, /^harness-collab: the link is incomplete\. .*\n$/)
})

test('whoami prints the owner label, and fails when not linked', async () => {
  const alice = project('alice')
  assert.deepEqual(await alice.run(['whoami']), { status: 1, stdout: '', stderr: NOT_LINKED })
  await init(alice)
  const label = `Alice [${readMarker(alice.root)?.fingerprint}]\n`
  assert.deepEqual(await alice.run(['whoami']), { status: 0, stdout: label, stderr: '' })
  rmSync(secretsPath(alice.key, alice.env))
  const broken = await alice.run(['whoami'])
  assert.equal(broken.status, 1)
  assert.match(broken.stderr, /^harness-collab: the link is incomplete\. /)
})

test('whoami --detect prints the git user name, or an empty line', async () => {
  const alice = project('alice')
  assert.deepEqual(await alice.run(['whoami', '--detect']), { status: 0, stdout: '\n', stderr: '' })
  execFileSync('git', ['config', 'user.name', 'Alice'], { cwd: alice.root, env: alice.env, ...SYNC_LIMIT })
  assert.deepEqual(await alice.run(['whoami', '--detect']), { status: 0, stdout: 'Alice\n', stderr: '' })
})

test('empty or 81-char owner exits 2', async () => {
  const alice = project('alice')
  const before = snapshot(sandbox.base)
  for (const owner of ['', '   ', 'a'.repeat(81), 'Alice\nBob', '<Alice>']) {
    const result = await alice.run(['init', '--owner', owner])
    assert.equal(result.status, 2, JSON.stringify(owner))
    assert.match(result.stderr, /1 to 80 characters; letters, digits, spaces and \. _ ' -/)
  }
  assert.equal((await alice.run(['init'])).status, 2)
  assert.deepEqual(snapshot(sandbox.base), before)
})

test('the owner name is trimmed and NFC-normalized', async () => {
  const alice = project('alice')
  await init(alice, `  Zoe\u0308 ${'a'.repeat(3)}  `)
  assert.equal(readMarker(alice.root)?.owner.name, 'Zo\u00eb aaa')
})

test('unknown flags and extra arguments exit 2', async () => {
  const alice = project('alice')
  for (const args of [
    ['init', '--owner', 'Alice', '--nope'],
    ['leave', '--nope'],
    ['leave', 'now'],
    ['invite', 'now'],
    ['whoami', '--nope'],
    ['whoami', 'now'],
  ]) {
    const result = await alice.run(args)
    assert.equal(result.status, 2, args.join(' '))
    assert.match(result.stderr, /usage: harness-collab/)
  }
})

describe('a failed init or join leaves the disk exactly as before', () => {
  /**
   * @param {Project} on
   * @param {RegExp} message
   */
  async function assertRolledBack(on, message) {
    const before = snapshot(sandbox.base)
    const result = await on.run(['init', '--owner', 'Alice'])
    assert.equal(result.status, 1)
    assert.equal(result.stdout, '')
    assert.match(result.stderr, message)
    assert.equal(result.stderr.trimEnd().split('\n').length, 1)
    assert.deepEqual(snapshot(sandbox.base), before)
  }

  test('invalid JSON in settings.local.json', async () => {
    const alice = project('alice')
    put(alice.settings, '{ not json')
    await assertRolledBack(alice, /permission rule.*settings\.local\.json is not valid JSON/)
    assert.equal(existsSync(alice.marker), false)
    assert.equal(existsSync(alice.state), false)
    assert.ok(!read(alice.exclude)?.includes(EXCLUDE_LINE))
    assert.equal(read(alice.settings), '{ not json')
  })

  test('the exclude line cannot be written: the settings keep their own formatting', async () => {
    const alice = project('alice')
    put(alice.settings, '{"permissions":{"allow":["Bash(ls)"]}}')
    rmSync(alice.exclude, { force: true })
    mkdirSync(alice.exclude, { recursive: true })
    await assertRolledBack(alice, /git exclude line/)
  })

  test('the marker cannot be written', { skip: process.getuid?.() === 0 }, async () => {
    const alice = project('alice')
    put(alice.settings, `{"permissions":{"allow":[${JSON.stringify(ASK_RULE)}]}}`)
    put(alice.exclude, 'no-final-newline')
    chmodSync(dirname(alice.settings), 0o500)
    try {
      await assertRolledBack(alice, /marker/)
    } finally {
      chmodSync(dirname(alice.settings), 0o700)
    }
  })

  test('a settings file that is a dangling symlink stays', async () => {
    const alice = project('alice')
    mkdirSync(dirname(alice.settings), { recursive: true })
    symlinkSync('nowhere.json', alice.settings)
    const result = await alice.run(['init', '--owner', 'Alice'])
    assert.equal(result.status, 1)
    assert.equal(readlinkSync(alice.settings), 'nowhere.json')
  })

  test('what was already in the state directory stays', async () => {
    const alice = project('alice')
    put(join(alice.state, 'log.jsonl'), '{}\n')
    put(alice.settings, '{ not json')
    await assertRolledBack(alice, /permission rule/)
  })

  test('a read-only settings file is restored like any other', async () => {
    const alice = project('alice')
    put(alice.settings, '{"permissions":{"allow":["Bash(ls)"]}}')
    chmodSync(alice.settings, 0o444)
    rmSync(alice.exclude, { force: true })
    mkdirSync(alice.exclude, { recursive: true })
    await assertRolledBack(alice, /git exclude line/)
  })

  test('state directories that init had to create are removed again', async () => {
    const alice = project('alice')
    alice.env.HARNESS_COLLAB_HOME = join(sandbox.base, 'alice', 'config', 'nested', 'state')
    put(alice.settings, '{ not json')
    await assertRolledBack(alice, /permission rule/)
  })

  test('a state home that was there keeps its mode', async () => {
    const alice = project('alice')
    const home = join(sandbox.base, 'alice', 'h')
    mkdirSync(join(home, 'harnesses'), { recursive: true })
    chmodSync(home, 0o755)
    chmodSync(join(home, 'harnesses'), 0o750)
    put(alice.settings, '{ not json')
    await assertRolledBack(alice, /permission rule/)
  })

  test('join', async () => {
    const alice = project('alice')
    const bob = project('bob')
    await init(alice)
    const code = await inviteOf(alice)
    put(bob.settings, '[]')
    const before = snapshot(sandbox.base)
    const result = await bob.run(['join', code, '--owner', 'Bob'])
    assert.equal(result.status, 1)
    assert.ok(!result.stderr.includes(code))
    assert.deepEqual(snapshot(sandbox.base), before)
  })
})

test('when a project file cannot be restored, the secrets stay so that leave can finish', async (t) => {
  const alice = project('alice')
  const settings = `${JSON.stringify({ permissions: { allow: ['Bash(ls)'] } }, null, 2)}\n`
  put(alice.settings, settings)
  rmSync(alice.exclude, { force: true })
  mkdirSync(alice.exclude, { recursive: true })
  // The rule goes in, and from then on the settings file cannot be replaced.
  const rename = fs.renameSync
  let replaced = 0
  t.mock.method(fs, 'renameSync', (/** @type {string} */ from, /** @type {string} */ to) => {
    if (to === alice.settings && replaced++ > 0) throw new Error('no space left on device')
    rename(from, to)
  })
  syncBuiltinESMExports()
  t.after(() => {
    t.mock.restoreAll()
    syncBuiltinESMExports()
  })
  const result = await alice.run(['init', '--owner', 'Alice'])
  t.mock.restoreAll()
  syncBuiltinESMExports()

  assert.equal(result.status, 1)
  assert.match(result.stderr, / \(not everything could be undone\. Run \/harness-collab:disconnect to repair it\.\)\n$/)
  assert.ok(read(alice.settings)?.includes(ASK_RULE))
  assert.equal(readSecrets(alice.key, alice.env)?.addedAskRule, true)
  const left = await alice.run(['leave'])
  assert.deepEqual(left, { status: 0, stdout: lines(REMOVED[0], REMOVED[3]), stderr: '' })
  assert.equal(read(alice.settings), settings)
  assert.equal(existsSync(alice.state), false)
})

test('leave warns, and signals nothing, when the lock names a live process that does not answer', async () => {
  const alice = project('alice')
  await init(alice)
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
  const exited = closing(child)
  sandbox.defer(async () => {
    child.kill('SIGKILL')
    await exited()
  })
  const startedAt = new Date(Date.now() - 60_000).toISOString()
  writeFileSync(
    lockPath(alice.key, alice.env),
    JSON.stringify({ pid: child.pid, sessionId: 's1', socketPath: alice.socket, startedAt }),
  )
  const result = await alice.run(['leave'])
  assert.equal(result.status, 1)
  assert.equal(result.stdout, lines(...REMOVED))
  assert.match(result.stderr, /^harness-collab: warning: could not confirm that the node stopped.*\n$/)
  assert.equal(child.exitCode, null)
  assert.equal(child.signalCode, null)
  assert.ok(process.kill(/** @type {number} */ (child.pid), 0))
})

test('leave says so when git cannot run to check the exclude file', async () => {
  const alice = project('alice')
  await init(alice)
  alice.env.PATH = join(sandbox.base, 'no-programs')
  const result = await alice.run(['leave'])
  assert.equal(result.status, 1)
  assert.equal(result.stdout, lines(REMOVED[0], REMOVED[2], REMOVED[3]))
  assert.match(result.stderr, /^harness-collab: warning: could not check the local git exclude file.*\n$/)
  assert.ok(read(alice.exclude)?.includes(EXCLUDE_LINE))
})

test('leave has nothing to check in a harness that is not a git repository', async () => {
  const alice = sandbox.harness('alice', { linked: false })
  assert.equal((await alice.run(['init', '--owner', 'Alice'])).status, 0)
  rmSync(harnessStateDir(alice.key, alice.env), { recursive: true })
  const result = await alice.run(['leave'])
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stderr, '')
})

test('no command quotes its arguments in a usage error', async () => {
  const alice = project('alice')
  const code = 'hc_AAAAsecretAAAA'
  for (const command of ['init', 'join', 'leave', 'invite', 'whoami']) {
    for (const args of [[code], [`--${code}`], [code, code]]) {
      // One code is what join takes.
      if (command === 'join' && args.length === 1 && args[0] === code) continue
      const result = await alice.run([command, ...args])
      assert.equal(result.status, 2, `${command} ${args}`)
      assert.ok(!`${result.stdout}${result.stderr}`.includes('secret'), result.stderr)
    }
  }
  for (const command of ['leave', 'invite', 'whoami']) {
    const { stderr } = await alice.run([command, code])
    assert.equal(stderr.split('\n')[0], `harness-collab ${command}: invalid arguments`)
  }
})

/** @param {Project} on */
async function startInProcess(on) {
  const { startNode } = await import('../plugin/src/node/daemon.js')
  const { io } = createIo(on.root, on.env)
  const node = await startNode({ root: on.root, sessionId: 's1', transportName: 'memory', io })
  sandbox.defer(() => node.stop('test over'))
  return node
}

test('leave removes marker, state dir, rule and exclude line, and stops a running node', async () => {
  const alice = project('alice')
  const harnessBefore = snapshot(alice.root)
  await init(alice)
  const node = await startInProcess(alice)
  const result = await alice.run(['leave'])
  assert.deepEqual(result, { status: 0, stdout: lines('stopped the node', ...REMOVED), stderr: '' })
  assert.equal(node.reason, 'stopped')
  assert.equal(existsSync(alice.state), false)
  assert.equal(existsSync(dirname(alice.marker)), false)
  assert.deepEqual(snapshot(alice.root), harnessBefore)
  assert.deepEqual(await alice.run(['leave']), { status: 0, stdout: 'nothing to remove\n', stderr: '' })
})

test('leave stops a node running as its own process', async () => {
  const alice = project('alice')
  await init(alice)
  const node = sandbox.cli(alice, ['up', '--session', 's1'])
  await until(() => existsSync(alice.socket) && existsSync(alice.lock))
  const result = await alice.run(['leave'])
  assert.equal(result.stdout, lines('stopped the node', ...REMOVED))
  assert.equal(await node.closed(), 0)
  assert.equal(existsSync(alice.state), false)
})

test('the last leave removes the directories that harnesses share, and an earlier one keeps them', async () => {
  const alice = project('alice')
  const carol = project('carol')
  const home = /** @type {string} */ (alice.env.HARNESS_COLLAB_HOME)
  carol.env.HARNESS_COLLAB_HOME = home
  await init(alice)
  await init(carol, 'Carol')
  await startInProcess(alice)
  assert.equal((await alice.run(['leave'])).status, 0)
  assert.deepEqual(readdirSync(home).sort(), ['harnesses', 'run'])
  assert.equal((await carol.run(['leave'])).status, 0)
  assert.equal(existsSync(home), false)

  // What is not ours keeps the directories it is in.
  await init(alice)
  mkdirSync(join(home, 'run'))
  writeFileSync(join(home, 'run', 'other'), '')
  writeFileSync(join(home, 'notes.txt'), '')
  assert.deepEqual(await alice.run(['leave']), { status: 0, stdout: lines(...REMOVED), stderr: '' })
  assert.deepEqual(readdirSync(home).sort(), ['notes.txt', 'run'])
})

/** @param {Project} on */
const untracked = (on) =>
  execFileSync('git', ['status', '--porcelain', '--untracked-files=all'], {
    cwd: on.root,
    env: on.env,
    encoding: 'utf8',
    ...SYNC_LIMIT,
  })

test('a settings file that linking created does not show up as untracked, until leave', async () => {
  const alice = project('alice')
  put(alice.exclude, '# mine\n*.log')
  await init(alice)
  assert.equal(untracked(alice), '')
  assert.equal(read(alice.exclude), `# mine\n*.log\n${EXCLUDE_LINE}\n${SETTINGS_LINE}\n`)
  assert.equal(readSecrets(alice.key, alice.env)?.addedSettingsExcludeLine, true)
  await alice.run(['leave'])
  assert.equal(read(alice.exclude), '# mine\n*.log')
})

test('the settings file and the exclude line of the user are left as they were', async () => {
  const alice = project('alice')
  const settings = '{ "model": "x" }\n'
  put(alice.settings, settings)
  put(alice.exclude, '')
  await init(alice)
  assert.equal(readSecrets(alice.key, alice.env)?.addedSettingsExcludeLine, false)
  assert.equal(read(alice.exclude), `${EXCLUDE_LINE}\n`)
  await alice.run(['leave'])

  // The line was there before, and so was the one for the marker.
  rmSync(alice.settings)
  put(alice.exclude, `${EXCLUDE_LINE}\n${SETTINGS_LINE}`)
  await init(alice)
  assert.equal(readSecrets(alice.key, alice.env)?.addedSettingsExcludeLine, false)
  await alice.run(['leave'])
  assert.equal(read(alice.exclude), `${EXCLUDE_LINE}\n${SETTINGS_LINE}`)

  // Only the one for the marker was.
  put(alice.exclude, EXCLUDE_LINE)
  await init(alice)
  assert.equal(readSecrets(alice.key, alice.env)?.addedExcludeLine, false)
  assert.equal(read(alice.exclude), `${EXCLUDE_LINE}\n${SETTINGS_LINE}\n`)
  const result = await alice.run(['leave'])
  assert.equal(result.stdout, lines(...REMOVED))
  assert.equal(read(alice.exclude), EXCLUDE_LINE)
})

test('leave on a harness that never linked removes nothing', async () => {
  const alice = project('alice')
  const before = snapshot(sandbox.base)
  assert.deepEqual(await alice.run(['leave']), { status: 0, stdout: 'nothing to remove\n', stderr: '' })
  assert.deepEqual(snapshot(sandbox.base), before)
})

test('leave keeps unrelated rules in settings.local.json', async () => {
  const alice = project('alice')
  const carol = project('carol')
  // One state home for both, as for two harnesses on one machine.
  carol.env.HARNESS_COLLAB_HOME = alice.env.HARNESS_COLLAB_HOME
  const settings = `${JSON.stringify({ permissions: { allow: ['Bash(ls)'] }, model: 'x' }, null, 2)}\n`
  put(alice.settings, settings)
  put(alice.exclude, 'notes.txt\r\n*.tmp\n')
  await init(alice)
  await init(carol, 'Carol')
  const otherState = harnessStateDir(carol.key, carol.env)
  const other = snapshot(otherState)
  const result = await alice.run(['leave'])
  assert.equal(result.stdout, lines(...REMOVED))
  assert.equal(read(alice.settings), settings)
  assert.equal(read(alice.exclude), 'notes.txt\r\n*.tmp\n')
  assert.deepEqual(snapshot(otherState), other)
  assert.equal(readMarker(carol.root)?.owner.name, 'Carol')
})

test('init and leave give a rule and an exclude line that were already there back untouched', async () => {
  const alice = project('alice')
  const settings = JSON.stringify({ permissions: { allow: [ASK_RULE] } })
  put(alice.settings, settings)
  put(alice.exclude, `# mine\n${EXCLUDE_LINE}\n*.log\n`)
  await init(alice)
  const result = await alice.run(['leave'])
  assert.equal(result.stdout, lines(...REMOVED.slice(2)))
  assert.equal(read(alice.settings), settings)
  assert.equal(read(alice.exclude), `# mine\n${EXCLUDE_LINE}\n*.log\n`)

  // Nothing is linked any more, so another leave has nothing of its own to undo.
  assert.equal((await alice.run(['leave'])).stdout, 'nothing to remove\n')
  assert.equal(read(alice.settings), settings)
})

test('leave on a harness that never linked keeps a rule and a line of the user', async () => {
  const alice = project('alice')
  put(alice.settings, JSON.stringify({ permissions: { allow: [ASK_RULE] } }))
  put(alice.exclude, `${EXCLUDE_LINE}\n`)
  const before = snapshot(sandbox.base)
  assert.deepEqual(await alice.run(['leave']), { status: 0, stdout: 'nothing to remove\n', stderr: '' })
  assert.deepEqual(snapshot(sandbox.base), before)
})

test('init and leave keep the formatting of the settings file', async () => {
  const alice = project('alice')
  const settings = JSON.stringify({ permissions: { allow: ['Bash(ls)'], deny: ['Read(.env)'] } }, null, 4)
  put(alice.settings, settings)
  await init(alice)
  assert.equal((await alice.run(['leave'])).status, 0)
  assert.equal(read(alice.settings), settings)
})

test('init and leave give back an exclude file without a final newline', async () => {
  const alice = project('alice')
  put(alice.exclude, '# mine\n*.log')
  await init(alice)
  await alice.run(['leave'])
  assert.equal(read(alice.exclude), '# mine\n*.log')
})

test('an empty .claude that was there before survives leave, and one that init created does not', async () => {
  const alice = project('alice')
  const directory = dirname(alice.settings)
  await init(alice)
  assert.equal(readSecrets(alice.key, alice.env)?.createdClaudeDir, true)
  await alice.run(['leave'])
  assert.equal(existsSync(directory), false)

  mkdirSync(directory)
  await init(alice)
  assert.equal(readSecrets(alice.key, alice.env)?.createdClaudeDir, false)
  await alice.run(['leave'])
  assert.deepEqual(readdirSync(directory), [])
})

test('a broken link, or secrets from before these records, lose the rule and the line but keep .claude', async () => {
  const alice = project('alice')
  await init(alice)
  rmSync(alice.state, { recursive: true })
  await alice.run(['leave'])
  assert.ok(!read(alice.settings)?.includes(ASK_RULE))
  assert.ok(!read(alice.exclude)?.includes(EXCLUDE_LINE))

  rmSync(dirname(alice.settings), { recursive: true })
  await init(alice)
  const { invite, seed } = /** @type {import('../plugin/src/state.js').Secrets} */ (readSecrets(alice.key, alice.env))
  writeSecrets(alice.key, { invite, seed, createdSettingsLocal: true }, alice.env)
  const result = await alice.run(['leave'])
  assert.equal(result.stdout, lines(...REMOVED))
  assert.deepEqual(readdirSync(dirname(alice.settings)), [])
})

test('leave repairs a broken link (marker without secrets, and the reverse)', async () => {
  const alice = project('alice')
  await init(alice)
  rmSync(alice.state, { recursive: true })
  const noSecrets = await alice.run(['leave'])
  assert.equal(noSecrets.status, 0, noSecrets.stderr)
  assert.equal(noSecrets.stdout, lines(...REMOVED.slice(0, 3)))
  // Without the secrets nothing says that the plugin created the file, so it stays.
  assert.equal(read(alice.settings), '{}\n')
  rmSync(alice.settings)

  await init(alice)
  rmSync(alice.marker)
  const noMarker = await alice.run(['leave'])
  assert.equal(noMarker.status, 0, noMarker.stderr)
  assert.equal(noMarker.stdout, lines(REMOVED[0], REMOVED[1], REMOVED[3]))
  assert.equal(existsSync(alice.settings), false)

  await init(alice)
  writeFileSync(secretsPath(alice.key, alice.env), 'garbage')
  writeFileSync(alice.marker, 'garbage')
  assert.equal((await alice.run(['leave'])).status, 0)
  await init(alice)
})

test('leave goes on after a step that fails, and exits 1', async () => {
  const alice = project('alice')
  await init(alice)
  rmSync(alice.marker)
  mkdirSync(alice.marker)
  const result = await alice.run(['leave'])
  assert.equal(result.status, 1)
  assert.equal(result.stdout, lines(REMOVED[0], REMOVED[1], REMOVED[3]))
  assert.match(result.stderr, /^harness-collab: warning: could not remove \.claude\/harness-collab\.local\.json.*\n$/)
  assert.equal(existsSync(alice.state), false)
})

test('leave warns about a rule that it cannot remove from an unreadable settings file', async () => {
  const alice = project('alice')
  await init(alice)
  const broken = `{ "permissions": { "allow": [${JSON.stringify(ASK_RULE)},] } }`
  writeFileSync(alice.settings, broken)
  const result = await alice.run(['leave'])
  assert.equal(result.status, 1)
  assert.match(result.stderr, /warning: could not remove the permission rule.*not valid JSON/)
  assert.equal(result.stdout, lines(...REMOVED.slice(1)))
  assert.equal(read(alice.settings), broken)
})

test('after leave, init creates a different fingerprint and a different network', async () => {
  const alice = project('alice')
  await init(alice)
  const first = readMarker(alice.root)
  await alice.run(['leave'])
  await init(alice)
  const second = readMarker(alice.root)
  assert.notEqual(second?.fingerprint, first?.fingerprint)
  assert.notEqual(second?.network, first?.network)
})

describe('leave with a node that does not stop when asked', () => {
  /**
   * A lock held by a separate process, whose socket answers as a node would but ignores `stop`.
   * @param {Project} on
   * @param {string} script
   */
  async function stubbornNode(on, script) {
    const child = spawn(process.execPath, ['-e', `${script};console.log('up');setInterval(() => {}, 1000)`], {
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    const exited = closing(child)
    await firstOutput(child)
    /** @type {string[]} */
    const ops = []
    const server = createServer((socket) => {
      socket.on('error', () => {})
      socket.once('data', (data) => {
        ops.push(JSON.parse(data.toString()).op)
        socket.end(`${JSON.stringify({ ok: true, pid: child.pid })}\n`)
      })
    })
    mkdirSync(dirname(on.socket), { recursive: true })
    await new Promise((resolve) => server.listen(on.socket, () => resolve(undefined)))
    sandbox.defer(async () => {
      server.close()
      child.kill('SIGKILL')
      await exited()
    })
    const info = { pid: child.pid, sessionId: 's1', socketPath: on.socket, startedAt: new Date().toISOString() }
    writeFileSync(lockPath(on.key, on.env), JSON.stringify(info))
    return { child, ops, exited }
  }

  test('it gets SIGTERM', async () => {
    const alice = project('alice')
    await init(alice)
    const node = await stubbornNode(alice, '')
    const result = await alice.run(['leave'])
    assert.deepEqual(result, { status: 0, stdout: lines('stopped the node', ...REMOVED), stderr: '' })
    assert.ok(node.ops.includes('stop'))
    assert.deepEqual(await node.exited(), [null, 'SIGTERM'])
  })

  test('one that survives it gets a warning, and the rest is removed', async () => {
    const bob = project('bob')
    await init(bob, 'Bob')
    await stubbornNode(bob, "process.on('SIGTERM', () => {})")
    const result = await bob.run(['leave'])
    assert.equal(result.status, 1)
    assert.equal(result.stdout, lines(...REMOVED))
    assert.match(result.stderr, /^harness-collab: warning: could not confirm that the node stopped.*\n$/)
    assert.equal(existsSync(harnessStateDir(harnessKey(bob.root), bob.env)), false)
  })
})
