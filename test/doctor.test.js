import assert from 'node:assert/strict'
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, test } from 'node:test'
import { deriveKeys, parseInvite } from '../plugin/src/invite.js'
import { startNode } from '../plugin/src/node/daemon.js'
import { ipcRequest } from '../plugin/src/node/ipc.js'
import { ASK_RULE, settingsPath } from '../plugin/src/project-files.js'
import { readMarker, readSecrets, secretsPath, writeMarker } from '../plugin/src/state.js'
import { createMemoryHub } from '../plugin/src/transport/memory.js'
import { createIo, createSandbox, fakeTimers } from './support/node.js'

/** @typedef {import('./support/node.js').Harness} Harness */
/** @typedef {import('../plugin/src/transport/index.js').TransportModule} TransportModule */
/** @typedef {{ name: string, status: string, detail: string, fix: string | null }} Check */

const NAMES = ['node', 'claude', 'claude-flags', 'deps', 'state-dir', 'socket', 'link', 'permission-rule', 'network']
const HELP = [
  '  --restricted',
  '  --permission-prompts <target>',
  '  --tools <tools...>',
  '  --max-budget-usd <amount>',
].join('\n')
const UNREACHABLE = 'could not reach the discovery network; a restrictive firewall may block UDP'

/** @type {import('./support/node.js').Sandbox} */
let sandbox
beforeEach(() => {
  sandbox = createSandbox()
})
afterEach(() => sandbox.cleanup())

/**
 * @param {{ version?: string, help?: string }} [options]
 * @returns {(file: string, args: string[]) => Promise<{ code: number, stdout: string, stderr: string }>}
 */
const fakeClaude =
  ({ version = '2.1.358 (Claude Code)\n', help = HELP } = {}) =>
  async (file, args) => {
    assert.equal(file, 'claude')
    return { code: 0, stdout: args[0] === '--version' ? version : help, stderr: '' }
  }

/** A linked harness whose project has the ask rule. */
function linked(name = 'Alice') {
  const harness = sandbox.harness(name)
  writeFileSync(settingsPath(harness.root), JSON.stringify({ permissions: { allow: [ASK_RULE] } }))
  return harness
}

/**
 * @param {Harness} harness
 * @param {string[]} [args]
 * @param {Record<string, unknown>} [extra] on top of a healthy machine
 */
async function doctor(harness, args = [], extra = {}) {
  /** @type {any} what only `doctor` reads is not part of `Io` */
  const machine = {
    nodeVersion: '22.14.0',
    exec: fakeClaude(),
    importDeps: async () => ({}),
    transport: createMemoryHub(),
    ...extra,
  }
  return harness.run(['doctor', ...args], machine)
}

/**
 * @param {Harness} harness
 * @param {Record<string, unknown>} [extra]
 * @returns {Promise<{ status: number, ok: boolean, env: any, checks: Record<string, Check> }>}
 */
async function report(harness, extra, args = ['--json']) {
  const { status, stdout, stderr } = await doctor(harness, args, extra)
  assert.equal(stderr, '')
  const { ok, env, checks } = JSON.parse(stdout)
  assert.deepEqual(
    checks.map((/** @type {Check} */ check) => check.name),
    NAMES,
  )
  return {
    status,
    ok,
    env,
    checks: Object.fromEntries(checks.map((/** @type {Check} */ check) => [check.name, check])),
  }
}

/**
 * A transport module whose transports start and stop as told, and that records what happened.
 * @param {{ start?: () => Promise<void>, dht?: boolean }} [options] `dht` builds the swarm as the real adapter does
 */
function fakeTransport({ start = async () => {}, dht = false } = {}) {
  const calls = { created: 0, destroyed: 0 }
  const module = {
    publicKeyFromSeed: createMemoryHub().publicKeyFromSeed,
    createTransport(/** @type {any} */ options) {
      calls.created++
      return {
        publicKey: Buffer.alloc(32),
        on() {},
        start() {
          if (dht) options.createSwarm({ seed: options.seed })
          return start()
        },
        async destroy() {
          calls.destroyed++
        },
      }
    },
  }
  return { calls, module: /** @type {TransportModule} */ (module) }
}

/** @param {number} nodes how many DHT nodes replied */
const fakeSwarm = (nodes) => async () => ({
  default: class {
    dht = { toArray: () => Array.from({ length: nodes }, () => ({})) }
  },
})

/** @param {string} dir */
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

describe('doctor', () => {
  test('all green exits 0 and prints nine ok lines', async () => {
    const alice = linked()
    const { status, stdout, stderr } = await doctor(alice)
    assert.equal(stderr, '')
    assert.equal(status, 0, stdout)
    const lines = stdout.trimEnd().split('\n')
    assert.equal(lines.length, 11)
    assert.equal(lines[0], 'harness-collab doctor')
    assert.equal(lines[1], '  ok    node              v22.14.0')
    assert.deepEqual(
      lines.slice(1, 10).map((line) => line.split(/\s+/).slice(1, 3)),
      NAMES.map((name) => ['ok', name]),
    )
    assert.equal(lines[10], 'all checks passed')
  })

  test('old node, old claude, missing flag, missing deps each produce fail with its fix and exit 1', async () => {
    const alice = linked()
    const extra = {
      nodeVersion: '18.20.0',
      exec: fakeClaude({ version: '2.1.300 (Claude Code)', help: HELP.replace('--tools', '--allowedTools') }),
      importDeps: async () => {
        throw Object.assign(new Error('Cannot find package'), { code: 'ERR_MODULE_NOT_FOUND' })
      },
    }
    const { status, stdout } = await doctor(alice, [], extra)
    assert.equal(status, 1)
    assert.ok(
      stdout.includes(
        '  fail  claude            2.1.300 is older than 2.1.358\n        fix: update Claude Code (claude update)\n',
      ),
      stdout,
    )
    assert.ok(stdout.endsWith('4 failed, 5 ok\n'), stdout)

    const { ok, checks } = await report(alice, extra)
    assert.equal(ok, false)
    assert.equal(checks.node.status, 'fail')
    assert.equal(checks.node.fix, 'install Node.js 22.14 or later, or 23.6 or later on the 23 line')
    assert.equal(checks['claude-flags'].status, 'fail')
    assert.equal(checks['claude-flags'].detail, 'missing: --tools')
    assert.equal(checks['claude-flags'].fix, 'update Claude Code (claude update)')
    assert.equal(checks.deps.status, 'fail')
    assert.equal(checks.deps.fix, 'harness-collab setup')
  })

  test('the node check compares the full version', async () => {
    const alice = linked()
    for (const [nodeVersion, expected] of [
      ['20.20.2', 'fail'],
      ['22.13.1', 'fail'],
      ['22.14.0', 'ok'],
      ['22.22.2', 'ok'],
      ['23.5.0', 'fail'],
      ['23.6.0', 'ok'],
      ['24.0.0', 'ok'],
    ]) {
      const { node } = (await report(alice, { nodeVersion })).checks
      assert.equal(node.status, expected, nodeVersion)
      const least = nodeVersion.startsWith('23.') ? '23.6 on the 23 line' : '22.14'
      if (expected === 'fail') assert.equal(node.detail, `v${nodeVersion} is older than ${least}`)
    }
  })

  test('versions are compared field by field, and unparseable output is quoted briefly', async () => {
    const alice = linked()
    for (const [version, expected] of [
      ['2.1.1000', 'ok'],
      ['2.10.0', 'ok'],
      ['10.0.0', 'ok'],
      ['2.0.999', 'fail'],
      ['1.9.999', 'fail'],
    ]) {
      const { checks, env } = await report(alice, { exec: fakeClaude({ version }) })
      assert.equal(checks.claude.status, expected, version)
      assert.equal(env.claude, version)
    }
    const { checks, env } = await report(alice, { exec: fakeClaude({ version: `${'x'.repeat(200)}\nsecond` }) })
    assert.equal(checks.claude.status, 'fail')
    assert.equal(checks.claude.detail, 'x'.repeat(80))
    assert.equal(env.claude, null)
  })

  test('claude missing from PATH fails both claude checks', async () => {
    const exec = async () => {
      throw Object.assign(new Error('spawn claude ENOENT'), { code: 'ENOENT' })
    }
    const { status, checks, env } = await report(linked(), { exec })
    assert.equal(status, 1)
    assert.equal(checks.claude.status, 'fail')
    assert.equal(checks.claude.fix, 'install Claude Code and make sure "claude" is on your PATH')
    assert.equal(checks['claude-flags'].status, 'fail')
    assert.equal(checks['claude-flags'].detail, 'skipped: claude not found')
    assert.equal(env.claude, null)
  })

  test('claude is run with a 10 second timeout', async () => {
    /** @type {unknown[]} */
    const calls = []
    const answer = fakeClaude()
    await report(linked(), {
      exec: (/** @type {string} */ file, /** @type {string[]} */ args, /** @type {unknown} */ options) => {
        calls.push([args, options])
        return answer(file, args)
      },
    })
    assert.deepEqual(calls.sort(), [
      [['--help'], { timeoutMs: 10_000 }],
      [['--version'], { timeoutMs: 10_000 }],
    ])
  })

  test('the real process runner reports a claude that is not on PATH', async () => {
    const alice = linked()
    alice.env.PATH = sandbox.base
    const { checks } = await report(alice, { exec: undefined })
    assert.equal(checks.claude.fix, 'install Claude Code and make sure "claude" is on your PATH')
  })

  test('the real process runner reads the output of the claude on PATH', async () => {
    const alice = linked()
    writeFileSync(join(sandbox.base, 'claude'), '#!/bin/sh\necho "9.8.7 (Claude Code)"\n', { mode: 0o755 })
    alice.env.PATH = sandbox.base
    const { env } = await report(alice, { exec: undefined })
    assert.equal(env.claude, '9.8.7')
  })

  test('broken link fails with the disconnect fix', async () => {
    const alice = linked()
    writeFileSync(secretsPath(alice.key, alice.env), 'not json')
    const { status, checks } = await report(alice)
    assert.equal(status, 1)
    assert.equal(checks.link.status, 'fail')
    assert.equal(
      checks.link.fix,
      'Run /harness-collab:disconnect to repair it. Then run /harness-collab:start or /harness-collab:connect.',
    )
  })

  test('an exclude entry that cannot be applied fails the link check', async () => {
    const alice = linked()
    const marker = /** @type {import('../plugin/src/state.js').Marker} */ (readMarker(alice.root))
    writeMarker(alice.root, { ...marker, exclude: ['notes/**', 'a)'] })
    const { status, checks } = await report(alice)
    assert.equal(status, 1)
    assert.deepEqual(checks.link, {
      name: 'link',
      status: 'fail',
      detail: 'exclude entry 2 cannot be applied',
      fix: 'edit "exclude" in .claude/harness-collab.local.json (entries are patterns relative to the harness, without parentheses, line breaks, "." or ".." segments, "//", "~" or a leading "/")',
    })
  })

  test('a limit that is not a number of at least 0.01 fails the link check', async () => {
    const alice = linked()
    const marker = /** @type {import('../plugin/src/state.js').Marker} */ (readMarker(alice.root))
    writeMarker(alice.root, { ...marker, maxUsdPerHour: '5' })
    const { status, checks } = await report(alice)
    assert.equal(status, 1)
    assert.deepEqual(checks.link, {
      name: 'link',
      status: 'fail',
      detail: 'maxUsdPerHour is not a number of at least 0.01',
      fix: 'harness-collab limit <usd-per-hour>, or harness-collab limit off',
    })
    writeMarker(alice.root, { ...marker, maxUsdPerHour: 5 })
    assert.equal((await report(alice)).checks.link.status, 'ok')
  })

  test('any other limit that is not one fails the link check too, and the fix is to edit it', async () => {
    const alice = linked()
    const marker = /** @type {import('../plugin/src/state.js').Marker} */ (readMarker(alice.root))
    for (const [field, rule] of [
      ['maxQuestionsPerMemberPerHour', 'a whole number from 1 to 10000'],
      ['maxConcurrentAnswers', 'a whole number from 1 to 100'],
      ['maxAnswerSeconds', 'a whole number from 1 to 86400'],
    ]) {
      writeMarker(alice.root, { ...marker, [field]: '5' })
      const { status, checks } = await report(alice)
      assert.equal(status, 1)
      assert.deepEqual(checks.link, {
        name: 'link',
        status: 'fail',
        detail: `${field} is not ${rule}`,
        fix: `edit "${field}" in .claude/harness-collab.local.json, or remove it for no limit`,
      })
      writeMarker(alice.root, { ...marker, [field]: 5 })
      assert.equal((await report(alice)).checks.link.status, 'ok')
    }
  })

  test('an unlinked harness is ok', async () => {
    const alice = sandbox.harness('Alice', { linked: false })
    const { status, checks } = await report(alice)
    assert.equal(status, 0)
    assert.equal(checks.link.detail, 'unlinked')
    assert.deepEqual([checks['permission-rule'].status, checks['permission-rule'].detail], ['ok', 'not linked'])
  })

  test('a missing or unreadable permission rule is a warn', async () => {
    const alice = linked()
    for (const content of ['{}', '{"permissions":{"allow":"nope"}}', 'not json']) {
      writeFileSync(settingsPath(alice.root), content)
      const { status, checks } = await report(alice)
      assert.equal(status, 0)
      assert.equal(checks['permission-rule'].status, 'warn', content)
      assert.equal(
        checks['permission-rule'].fix,
        `add "${ASK_RULE}" to permissions.allow in .claude/settings.local.json`,
      )
      assert.equal(readFileSync(settingsPath(alice.root), 'utf8'), content)
    }
  })

  test('unreachable network is a warn and does not change the exit code', async () => {
    const alice = linked()
    const transport = fakeTransport({ dht: true })
    const extra = { transport: transport.module, importDeps: fakeSwarm(0) }
    const { status, stdout } = await doctor(alice, [], extra)
    assert.equal(status, 0)
    assert.ok(
      stdout.includes(
        `  warn  network           ${UNREACHABLE}\n        fix: allow outbound UDP, or try another network\n`,
      ),
      stdout,
    )
    assert.ok(stdout.endsWith('1 warning, 8 ok\n'), stdout)
    assert.deepEqual(transport.calls, { created: 1, destroyed: 1 })
  })

  test('a network that does not answer in 20 s is a warn, and the transport is stopped', async (t) => {
    const alice = linked()
    let started = () => {}
    const starting = new Promise((resolve) => {
      started = () => resolve(undefined)
    })
    const transport = fakeTransport({
      start: () => {
        started()
        return new Promise(() => {})
      },
    })
    const timers = fakeTimers(t)
    const running = report(alice, { transport: transport.module })
    await starting
    timers.tick(20_000)
    const { checks } = await running
    assert.equal(checks.network.status, 'warn')
    assert.equal(transport.calls.destroyed, 1)
  })

  test('a DHT node that replies means reachable, even while still announcing', async () => {
    const transport = fakeTransport({ start: () => new Promise(() => {}), dht: true })
    const { checks } = await report(linked(), { transport: transport.module, importDeps: fakeSwarm(1) })
    assert.deepEqual([checks.network.status, checks.network.detail], ['ok', 'reached the discovery network'])
    assert.equal(transport.calls.destroyed, 1)
  })

  test('start() resolving with no reply from any DHT node is unreachable', async () => {
    const transport = fakeTransport({ dht: true })
    const { checks } = await report(linked(), { transport: transport.module, importDeps: fakeSwarm(0) })
    assert.deepEqual([checks.network.status, checks.network.detail], ['warn', UNREACHABLE])
  })

  test('a transport that fails to start is a warn that names the error, not a firewall', async () => {
    const alice = linked()
    for (const [failure, shown] of [
      [Object.assign(new Error('bind'), { code: 'EADDRINUSE' }), 'EADDRINUSE'],
      [new TypeError('native module'), 'TypeError'],
    ]) {
      const transport = fakeTransport({
        start: async () => {
          throw failure
        },
      })
      const { status, checks } = await report(alice, { transport: transport.module })
      assert.equal(status, 0)
      assert.deepEqual(
        [checks.network.status, checks.network.detail],
        ['warn', `the network transport failed to start (${shown})`],
      )
      assert.equal(transport.calls.destroyed, 1)
    }
  })

  test('a swarm whose discovery state cannot be read is a warn, and the transport is stopped', async () => {
    const importDeps = async () => ({
      default: class {
        dht = {}
      },
    })
    const alice = linked()
    for (const start of [async () => {}, () => new Promise(() => {})]) {
      const transport = fakeTransport({ start, dht: true })
      const { status, checks } = await report(alice, {
        transport: transport.module,
        importDeps,
      })
      assert.equal(status, 0)
      assert.deepEqual(
        [checks.network.status, checks.network.detail],
        ['warn', 'could not read the discovery state (library changed)'],
      )
      assert.equal(transport.calls.destroyed, 1)
    }
  })

  test('a transport that never stops still gets the report written, then the process ended', async (t) => {
    const alice = linked()
    let destroying = () => {}
    const stopping = new Promise((resolve) => {
      destroying = () => resolve(undefined)
    })
    const transport = {
      createTransport: () => ({
        publicKey: Buffer.alloc(32),
        on() {},
        start: async () => {},
        destroy() {
          destroying()
          return new Promise(() => {})
        },
      }),
    }
    /** @type {string[]} */
    const events = []
    const stdout = {
      write(/** @type {string} */ text, /** @type {(() => void) | undefined} */ written) {
        events.push(text.startsWith('harness-collab doctor\n') ? 'report' : text)
        written?.()
        return true
      },
    }
    const exit = (/** @type {number} */ code) => events.push(`exit ${code}`)
    const timers = fakeTimers(t)
    const running = doctor(alice, [], { transport, stdout, exit })
    await stopping
    timers.tick(8000)
    assert.equal((await running).status, 0)
    assert.deepEqual(events, ['report', 'exit 0'])
  })

  test("the network check uses a secret and an identity of its own, never the harness's", async () => {
    const alice = linked()
    const hub = createMemoryHub()
    /** @type {{ seed: Buffer, topic: Buffer }[]} */
    const received = []
    const transport = {
      ...hub,
      createTransport(/** @type {{ seed: Buffer, topic: Buffer }} */ options) {
        received.push(options)
        return hub.createTransport(options)
      },
    }
    await report(alice, { transport })
    await report(alice, { transport })
    const secrets = /** @type {import('../plugin/src/state.js').Secrets} */ (readSecrets(alice.key, alice.env))
    const { topic } = deriveKeys(parseInvite(secrets.invite))
    assert.equal(received.length, 2)
    for (const options of received) {
      assert.notEqual(options.seed.toString('hex'), secrets.seed)
      assert.notEqual(options.topic.toString('hex'), topic.toString('hex'))
    }
    assert.notDeepEqual(received[0], received[1])
  })

  test('--skip-network creates no transport', async () => {
    const transport = fakeTransport()
    const { checks } = await report(linked(), { transport: transport.module }, ['--json', '--skip-network'])
    assert.deepEqual([checks.network.status, checks.network.detail], ['ok', 'skipped'])
    assert.equal(transport.calls.created, 0)
  })

  test('a transport that cannot load for lack of dependencies is a warn', async () => {
    const { DepsMissingError } = await import('../plugin/src/transport/index.js')
    const transport = {
      createTransport() {
        throw new DepsMissingError(new Error('x'))
      },
    }
    const { checks } = await report(linked(), { transport })
    assert.deepEqual([checks.network.status, checks.network.detail], ['warn', 'skipped: dependencies missing'])
    assert.equal(checks.network.fix, 'harness-collab setup')
  })

  test('a network library that fails to load is a warn with its code', async () => {
    const { DepsLoadError } = await import('../plugin/src/transport/index.js')
    const transport = {
      createTransport() {
        throw new DepsLoadError(Object.assign(new Error('no prebuild'), { code: 'ADDON_NOT_FOUND' }))
      },
    }
    const { checks } = await report(linked(), { transport })
    assert.deepEqual(
      [checks.network.status, checks.network.detail],
      ['warn', 'skipped: the network library failed to load (ADDON_NOT_FOUND)'],
    )
  })

  test('a check that throws does not stop the others', async () => {
    const exec = async () => {
      throw Object.assign(new Error('secret detail'), { code: 'EACCES' })
    }
    const { status, checks } = await report(linked(), { exec })
    assert.equal(status, 1)
    assert.deepEqual([checks.claude.status, checks.claude.detail], ['fail', 'check crashed: EACCES'])
    assert.equal(checks['claude-flags'].detail, 'check crashed: EACCES')
    assert.equal(checks.network.status, 'ok')
    assert.equal(checks.link.status, 'ok')
  })

  test('--json has ok, checks[] with name/status/detail/fix, and env', async () => {
    const { ok, env, checks, status } = await report(linked())
    assert.equal(status, 0)
    assert.equal(ok, true)
    assert.deepEqual(env, { platform: process.platform, arch: process.arch, node: '22.14.0', claude: '2.1.358' })
    for (const check of Object.values(checks)) {
      assert.deepEqual(Object.keys(check), ['name', 'status', 'detail', 'fix'])
      assert.equal(check.status, 'ok')
      assert.equal(check.fix, null)
    }
  })

  test('with a node online the socket is left alone and the node still answers', async () => {
    const alice = linked()
    const { io } = createIo(alice.root, alice.env, { transport: createMemoryHub() })
    const node = await startNode({ root: alice.root, sessionId: 's1', io })
    sandbox.defer(() => node.stop('test over'))
    const before = lstatSync(alice.socket).ino
    const { status, checks } = await report(alice)
    assert.equal(status, 0)
    assert.deepEqual([checks.socket.status, checks.socket.detail], ['ok', `node online (pid ${process.pid})`])
    assert.equal(lstatSync(alice.socket).ino, before)
    assert.equal((await ipcRequest(alice.socket, { op: 'status' }, { timeoutMs: 5000 })).ok, true)
  })

  test('a socket directory that cannot be written fails, naming it', async () => {
    const alice = linked()
    const run = dirname(alice.socket)
    mkdirSync(run, { mode: 0o500 })
    const { status, checks } = await report(alice)
    assert.equal(status, 1)
    assert.deepEqual([checks.socket.status, checks.socket.detail], ['fail', `${run} is not writable`])
    assert.equal(checks.socket.fix, `chmod 700 ${run}`)
    assert.equal(lstatSync(run).mode & 0o777, 0o500)
  })

  test('a git that hangs does not stop the report, which says that git did not answer', async () => {
    const alice = linked()
    writeFileSync(join(sandbox.base, 'git'), '#!/bin/sh\nexec /bin/sleep 120\n', { mode: 0o755 })
    alice.env.PATH = sandbox.base
    const startedAt = performance.now()
    const { status, checks } = await report(alice)
    assert.ok(performance.now() - startedAt < 20_000)
    assert.equal(status, 0)
    assert.equal(checks.link.detail, 'linked (git did not answer; using the current directory)')
  })

  test('a missing state home is ok and stays missing', async () => {
    const alice = sandbox.harness('Alice', { linked: false })
    const home = join(sandbox.base, 'absent', 'deeper')
    alice.env.HARNESS_COLLAB_HOME = home
    const { checks } = await report(alice)
    assert.deepEqual([checks['state-dir'].status, checks['state-dir'].detail], ['ok', 'will be created on first use'])
    assert.equal(checks.socket.status, 'ok')
    assert.equal(existsSync(dirname(home)), false)
  })

  test('a state home open to others is a warn, and keeps its mode', async () => {
    const alice = linked()
    const home = /** @type {string} */ (alice.env.HARNESS_COLLAB_HOME)
    chmodSync(home, 0o755)
    const { status, checks } = await report(alice)
    assert.equal(status, 0)
    assert.equal(checks['state-dir'].status, 'warn')
    assert.equal(checks['state-dir'].fix, `chmod 700 ${home}`)
    assert.equal(lstatSync(home).mode & 0o777, 0o755)
  })

  test('a state variable that is not an absolute path is a warn that names it', async () => {
    const alice = sandbox.harness('Alice', { linked: false })
    alice.env.HARNESS_COLLAB_HOME = 'relative/state'
    const home = join(sandbox.base, 'Alice', '.config', 'harness-collab')
    const warning = (/** @type {string} */ name) => ({
      name: 'state-dir',
      status: 'warn',
      detail: `${name} is not an absolute path, so it is ignored; using ${home}`,
      fix: `set ${name} to an absolute path, or unset it`,
    })
    assert.deepEqual((await report(alice)).checks['state-dir'], warning('HARNESS_COLLAB_HOME'))
    delete alice.env.HARNESS_COLLAB_HOME
    alice.env.XDG_CONFIG_HOME = './config'
    assert.deepEqual((await report(alice)).checks['state-dir'], warning('XDG_CONFIG_HOME'))
    // A worse problem comes first.
    mkdirSync(dirname(home))
    writeFileSync(home, '')
    assert.equal((await report(alice)).checks['state-dir'].status, 'fail')
    // Not looked at, so not ignored.
    alice.env.HARNESS_COLLAB_HOME = join(sandbox.base, 'Alice', 'h')
    assert.equal((await report(alice)).checks['state-dir'].status, 'ok')
  })

  test('a state home that is a file fails', async () => {
    const alice = sandbox.harness('Alice', { linked: false })
    const home = join(sandbox.base, 'file')
    writeFileSync(home, '')
    alice.env.HARNESS_COLLAB_HOME = home
    const { checks } = await report(alice)
    assert.equal(checks['state-dir'].status, 'fail')
  })

  test('a full run changes nothing and prints no secret', async () => {
    const alice = linked()
    mkdirSync(join(sandbox.base, 'Alice', 'h', 'run'), { mode: 0o700 })
    const before = snapshot(sandbox.base)
    const human = await doctor(alice)
    const json = await doctor(alice, ['--json'])
    assert.deepEqual(snapshot(sandbox.base), before)
    const secrets = /** @type {import('../plugin/src/state.js').Secrets} */ (readSecrets(alice.key, alice.env))
    for (const { stdout } of [human, json]) {
      assert.ok(!stdout.includes(secrets.invite) && !stdout.includes(secrets.seed))
    }
  })

  test('usage errors exit 2 and quote nothing', async () => {
    const alice = linked()
    for (const args of [['--nope'], ['hc_secret'], ['--json=hc_secret']]) {
      const { status, stdout, stderr } = await doctor(alice, args)
      assert.equal(status, 2)
      assert.equal(stdout, '')
      assert.equal(stderr, 'usage: harness-collab doctor [--json] [--skip-network]\n')
    }
  })
})
