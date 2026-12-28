import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import fs, {
  closeSync,
  cpSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { connect } from 'node:net'
import { basename, dirname, join } from 'node:path'
import { afterEach, beforeEach, test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { QUESTION_MAX_CHARS } from '../plugin/src/config.js'
import { Members } from '../plugin/src/members.js'
import { PeerMesh } from '../plugin/src/mesh.js'
import { startNode } from '../plugin/src/node/daemon.js'
import { ipcRequest } from '../plugin/src/node/ipc.js'
import { readLock } from '../plugin/src/node/lock.js'
import { markerPath } from '../plugin/src/paths.js'
import { ResponderError, runResponder } from '../plugin/src/responder/run.js'
import { membersPath, readMarker, writeMarker } from '../plugin/src/state.js'
import { DepsMissingError } from '../plugin/src/transport/index.js'
import { createMemoryHub } from '../plugin/src/transport/memory.js'
import { BIN, closing, createIo, createSandbox, until } from './support/node.js'

/** @typedef {import('./support/node.js').Harness} Harness */
/** @typedef {import('../plugin/src/transport/index.js').TransportModule} TransportModule */
/** @typedef {import('../plugin/src/cli.js').Responder} Responder */

/** @type {import('./support/node.js').Sandbox} */
let sandbox
/** @type {TransportModule} */
let hub

beforeEach(() => {
  sandbox = createSandbox()
  hub = createMemoryHub()
})
afterEach(() => sandbox.cleanup())

/** @type {Responder} */
const answers = async ({ question, askerName }) => ({
  body: `to ${askerName}: ${question}`,
  meta: { ms: 12, usd: 0.01, turns: 2, redactions: 1 },
  redactedKinds: ['api_key'],
})

/**
 * @param {Harness} harness
 * @param {{ responder?: Responder, transport?: TransportModule }} [extra]
 */
async function online(harness, { responder = answers, transport = hub } = {}) {
  const { io, output } = createIo(harness.root, harness.env, { responder, transport })
  const handle = await startNode({ root: harness.root, sessionId: 's1', io })
  sandbox.defer(() => handle.stop('test over'))
  return { handle, output }
}

const request = (/** @type {Harness} */ harness, /** @type {object} */ message) =>
  /** @type {Promise<any>} */ (ipcRequest(harness.socket, message, { timeoutMs: 5000 }))

const ask = (/** @type {Harness} */ harness, question = 'why?') => request(harness, { op: 'ask', question })

const peerCount = async (/** @type {Harness} */ harness) => (await request(harness, { op: 'status' })).peers.length

async function pair(/** @type {Responder} */ responder = answers) {
  const alice = sandbox.harness('Alice')
  const bob = sandbox.harness('Bob')
  const a = await online(alice)
  const b = await online(bob, { responder })
  await until(async () => (await peerCount(alice)) === 1 && (await peerCount(bob)) === 1)
  return { alice, bob, a, b }
}

const isGone = (/** @type {Harness} */ harness) => !existsSync(harness.lock) && !existsSync(harness.socket)

test('two nodes: ask over IPC on A is answered by the responder on B, labelled with B owner', async () => {
  const { alice, bob } = await pair()
  const { ok, id, results } = await ask(alice)
  assert.equal(ok, true)
  assert.match(id, /^q_[0-9a-f]{8}$/)
  assert.equal(results.length, 1)
  assert.equal(results[0].label, bob.label)
  assert.equal(results[0].status, 'answered')
  assert.equal(results[0].body, 'to Alice: why?')
})

test('the responder receives the harness root, the marker and the environment of the node', async () => {
  /** @type {any} */
  let received
  const { alice, bob } = await pair(async (options) => {
    received = options
    return answers(options)
  })
  await ask(alice)
  assert.equal(received.root, bob.root)
  assert.equal(received.marker.owner.name, 'Bob')
  assert.equal(received.env, bob.env)
})

test('each question uses the marker as it is on disk, and is declined when that cannot be read', async () => {
  /** @type {any[]} */
  const markers = []
  const { alice, bob } = await pair(async (options) => {
    markers.push(options.marker)
    return answers(options)
  })
  const marker = /** @type {import('../plugin/src/state.js').Marker} */ (readMarker(bob.root))
  await ask(alice)
  writeMarker(bob.root, { ...marker, exclude: ['private/**'], model: 'sonnet' })
  await ask(alice)
  writeFileSync(markerPath(bob.root), '{"version":')
  const declined = async () => {
    const [{ status, reason }] = (await ask(alice)).results
    assert.deepEqual([status, reason], ['declined', 'responder_error'])
  }
  await declined()
  writeFileSync(markerPath(bob.root), JSON.stringify({ ...marker, exclude: 'private/**' }))
  await declined()
  rmSync(markerPath(bob.root))
  await declined()
  assert.equal(bob.logs().filter(({ event }) => event === 'marker-unreadable').length, 3)
  writeMarker(bob.root, marker)
  await ask(alice)
  assert.deepEqual(
    markers.map(({ exclude, model }) => [exclude, model]),
    [
      [[], undefined],
      [['private/**'], 'sonnet'],
      [[], undefined],
    ],
  )
})

test('responder failure on B reaches A as declined: responder_error and B stays up', async () => {
  const { alice, bob } = await pair(async () => {
    throw new ResponderError('CLAUDE_ERROR', 'not logged in')
  })
  const { results } = await ask(alice)
  assert.equal(results[0].status, 'declined')
  assert.equal(results[0].reason, 'responder_error')
  assert.equal((await request(bob, { op: 'status' })).ok, true)
  const decline = bob.logs().find(({ event }) => event === 'decline-out')
  assert.equal(decline.reason, 'responder_error')
  assert.equal(bob.logs().find(({ event }) => event === 'responder-failed').detail, 'not logged in')
})

test('status over IPC describes the node', async () => {
  const { alice, bob } = await pair()
  const { startedAt, peers, ...rest } = await request(alice, { op: 'status' })
  assert.deepEqual(rest, {
    ok: true,
    pid: process.pid,
    sessionId: 's1',
    network: alice.network,
    owner: 'Alice',
    spend: { usdLastHour: 0, limitUsd: null, estimated: false },
  })
  assert.ok(Date.parse(startedAt) <= Date.now())
  assert.equal(peers[0].publicKey, bob.publicKey)
})

test('invalid ask requests are refused', async () => {
  const alice = sandbox.harness('Alice')
  await online(alice)
  for (const fields of [
    {},
    { question: '' },
    { question: 7 },
    { question: 'x'.repeat(QUESTION_MAX_CHARS + 1) },
    { question: 'x', timeoutMs: 0 },
    { question: 'x', timeoutMs: '10' },
    { question: 'x', timeoutMs: null },
    { question: 'x', timeoutMs: 86_400_001 },
  ]) {
    assert.deepEqual(await request(alice, { op: 'ask', ...fields }), { ok: false, error: 'bad_request' })
  }
  const { results } = await request(alice, { op: 'ask', question: 'x' })
  assert.deepEqual(results, [])
})

test('questions, answers and redaction counts are logged without the answer body', async () => {
  const { alice, bob } = await pair(async () => ({ ...(await answers(any)), body: 'the-answer-body' }))
  const { id } = await ask(alice, 'where is the parser?')
  const strip = (/** @type {any} */ { ts, ...entry }) => entry
  const find = (/** @type {Harness} */ on, /** @type {string} */ name) =>
    strip(on.logs().find(({ event }) => event === name))
  assert.deepEqual(find(bob, 'question-in'), {
    event: 'question-in',
    peer: alice.label,
    id,
    question: 'where is the parser?',
  })
  assert.deepEqual(find(bob, 'answer-out'), {
    event: 'answer-out',
    id,
    ms: 12,
    usd: 0.01,
    turns: 2,
    redactions: 1,
    redactedKinds: ['api_key'],
  })
  assert.deepEqual(find(alice, 'question-out'), { event: 'question-out', id, question: 'where is the parser?' })
  assert.deepEqual(find(alice, 'answer-in'), { event: 'answer-in', peer: bob.label, id })
  for (const on of [alice, bob]) {
    assert.equal(on.logs()[0].event, 'node-start')
    assert.ok(on.logs().some(({ event }) => event === 'peer-join'))
    assert.doesNotMatch(on.logText(), /the-answer-body/)
  }
})
const any = /** @type {Parameters<Responder>[0]} */ ({ question: '', askerName: '' })

test('a node that leaves says bye, and its peer logs the departure', async () => {
  const { alice, bob, b } = await pair()
  await b.handle.stop('stopped')
  assert.equal(await b.handle.done, 0)
  assert.ok(isGone(bob))
  await until(() => alice.logs().some(({ event }) => event === 'peer-leave'))
  assert.equal(membersOf(alice).length, 1)
  assert.equal(bob.logs().at(-1).event, 'node-stop')
  assert.equal(bob.logs().at(-1).reason, 'stopped')
})

const membersOf = (/** @type {Harness} */ harness) => new Members(membersPath(harness.key, harness.env)).list()

test('a member that stops and returns keeps its firstSeen; one that leaves is forgotten', async () => {
  const { alice, bob } = await pair()
  const [{ firstSeen }] = membersOf(alice)
  assert.deepEqual(await request(bob, { op: 'stop' }), { ok: true })
  await until(async () => isGone(bob) && (await peerCount(alice)) === 0)
  assert.equal(membersOf(alice)[0].firstSeen, firstSeen)

  await sleep(5)
  await online(bob)
  await until(async () => (await peerCount(alice)) === 1)
  assert.equal(membersOf(alice)[0].firstSeen, firstSeen)
  assert.deepEqual(
    alice
      .logs()
      .filter(({ event }) => event === 'peer-join')
      .map(({ isNew }) => isNew),
    [true, false],
  )

  assert.equal((await bob.run(['leave'])).status, 0)
  await until(async () => (await peerCount(alice)) === 0)
  assert.deepEqual(membersOf(alice), [])
})

test('only leaving: true makes a stop a departure for good', async () => {
  const { alice, bob } = await pair()
  await request(bob, { op: 'stop', leaving: 'yes' })
  await until(async () => (await peerCount(alice)) === 0)
  assert.equal(membersOf(alice).length, 1)
})

test('a secret in a question is removed before it is logged or sent', async () => {
  const { alice, bob } = await pair()
  const secret = `sk-${'a1b2c3d4'.repeat(4)}`
  const response = await ask(alice, `why does ${secret} fail for alice@corp.io?`)
  assert.equal(response.redactions, 2)
  assert.equal(response.results[0].body, 'to Alice: why does [redacted] fail for [redacted]?')
  for (const on of [alice, bob]) assert.ok(!on.logText().includes(secret))
  assert.equal(
    alice.logs().find(({ event }) => event === 'question-out').question,
    'why does [redacted] fail for [redacted]?',
  )
  assert.equal((await ask(alice)).redactions, 0)
})

test('a question that grows over the limit when filtered is still sent', async () => {
  const { alice } = await pair(async (options) => ({ ...(await answers(options)), body: `${options.question.length}` }))
  const { results } = await ask(alice, 'pwd:x\n'.repeat(QUESTION_MAX_CHARS / 6))
  assert.equal(results[0].body, `${QUESTION_MAX_CHARS}`)
  assert.equal((await ask(alice, 'pwd:x\n'.repeat(QUESTION_MAX_CHARS / 6))).shortened, true)
  assert.equal((await ask(alice, 'pwd:x')).shortened, false)
})

/** Alice and Bob online, where Bob's `claude` is a script that writes its arguments to the file `ran`. */
async function pairWithClaude() {
  const bin = join(sandbox.base, 'bin')
  const ran = join(sandbox.base, 'ran')
  const result = { type: 'result', subtype: 'success', result: 'from claude', total_cost_usd: 0.02, num_turns: 1 }
  mkdirSync(bin)
  writeFileSync(join(bin, 'claude'), `#!/bin/sh\nprintf '%s\\n' "$@" > '${ran}'\necho '${JSON.stringify(result)}'\n`, {
    mode: 0o755,
  })
  const alice = sandbox.harness('Alice')
  const bob = sandbox.harness('Bob')
  bob.env.PATH = `${bin}:${bob.env.PATH}`
  await online(alice)
  await online(bob, { responder: runResponder })
  await until(async () => (await peerCount(alice)) === 1 && (await peerCount(bob)) === 1)
  const marker = /** @type {import('../plugin/src/state.js').Marker} */ (readMarker(bob.root))
  return { alice, bob, marker, ran }
}

test('a limit in the marker applies to the next question, and one that is invalid declines it', async () => {
  const { alice, bob, marker, ran } = await pairWithClaude()
  const spend = async () => (await request(bob, { op: 'status' })).spend
  /** @returns {Promise<[string, string | undefined]>} */
  const outcome = async () => {
    const [{ status, reason }] = (await ask(alice)).results
    return [status, reason]
  }
  const budget = () => {
    const args = readFileSync(ran, 'utf8').split('\n')
    rmSync(ran)
    return args.includes('--max-budget-usd') ? args[args.indexOf('--max-budget-usd') + 1] : null
  }
  assert.deepEqual(await outcome(), ['answered', undefined])
  assert.equal(budget(), null)

  assert.equal((await bob.run(['limit', '0.05'])).status, 0)
  assert.deepEqual(await spend(), { usdLastHour: 0.02, limitUsd: 0.05, estimated: false })
  assert.deepEqual(await outcome(), ['answered', undefined])
  assert.equal(budget(), '0.03')

  for (const maxUsdPerHour of ['0.05', 0.009, null]) {
    writeMarker(bob.root, { ...marker, maxUsdPerHour })
    assert.deepEqual(await outcome(), ['declined', 'responder_error'])
  }
  assert.equal(existsSync(ran), false)
  assert.equal(bob.logs().filter(({ event }) => event === 'limit-invalid').length, 3)
  // The same goes for the other limits.
  for (const field of ['maxQuestionsPerMemberPerHour', 'maxConcurrentAnswers', 'maxAnswerSeconds']) {
    writeMarker(bob.root, { ...marker, [field]: 0 })
    assert.deepEqual(await outcome(), ['declined', 'responder_error'])
    const { event, field: logged } = bob
      .logs()
      .filter((entry) => entry.event === 'limit-invalid')
      .at(-1)
    assert.deepEqual([event, logged], ['limit-invalid', field])
  }
  writeMarker(bob.root, marker)
  assert.equal(existsSync(ran), false)

  assert.equal((await bob.run(['limit', '0.04'])).status, 0)
  assert.deepEqual(await outcome(), ['declined', 'rate_limited'])
  assert.equal(existsSync(ran), false)
  assert.equal(bob.logs().filter(({ event }) => event === 'spend-limit').length, 1)

  assert.equal((await bob.run(['limit', 'off'])).status, 0)
  assert.deepEqual(await outcome(), ['answered', undefined])
  assert.equal(budget(), null)
  assert.equal((await spend()).limitUsd, null)
})

test('an exclude entry that cannot be applied declines the question without starting the responder', async () => {
  const { alice, bob, marker, ran } = await pairWithClaude()
  writeMarker(bob.root, { ...marker, exclude: ['notes/**', 'hidden-name).md'] })
  const [declined] = (await ask(alice)).results
  assert.deepEqual([declined.status, declined.reason], ['declined', 'responder_error'])
  assert.equal(existsSync(ran), false)
  const { ts, id, ...entry } = bob.logs().find(({ event }) => event === 'exclude-invalid')
  assert.deepEqual(entry, { event: 'exclude-invalid', entry: 2 })
  assert.doesNotMatch(bob.logText(), /hidden-name/)
  assert.equal((await request(bob, { op: 'status' })).spend.usdLastHour, 0)

  writeMarker(bob.root, { ...marker, exclude: ['notes/**'] })
  assert.equal((await ask(alice)).results[0].body, 'from claude')
  assert.equal(existsSync(ran), true)
  assert.equal((await request(bob, { op: 'status' })).spend.usdLastHour, 0.02)
})

test('a second stop during shutdown is ignored', async () => {
  const alice = sandbox.harness('Alice')
  const { handle } = await online(alice)
  await Promise.all([handle.stop('first'), handle.stop('internal error')])
  assert.equal(await handle.done, 0)
  assert.deepEqual(
    alice
      .logs()
      .filter(({ event }) => event === 'node-stop')
      .map(({ reason }) => reason),
    ['first'],
  )
})

test('the limits on questions and on answers at a time apply to the next question', async () => {
  const { alice, bob, marker, ran } = await pairWithClaude()
  const outcome = async () => {
    const [{ status, reason }] = (await ask(alice)).results
    return reason ?? status
  }
  for (let i = 0; i < 2; i++) assert.equal(await outcome(), 'answered')
  writeMarker(bob.root, { ...marker, maxQuestionsPerMemberPerHour: 2 })
  assert.equal(await outcome(), 'rate_limited')
  writeMarker(bob.root, { ...marker, maxQuestionsPerMemberPerHour: 3 })
  assert.equal(await outcome(), 'answered')
  writeMarker(bob.root, marker)
  assert.equal(await outcome(), 'answered')

  // From here on, `claude` leaves a line and hangs.
  rmSync(ran)
  const [bin] = String(bob.env.PATH).split(':')
  writeFileSync(join(bin, 'claude'), `#!/bin/sh\necho x >> '${ran}'\nexec sleep 60\n`, { mode: 0o755 })
  const started = () => (existsSync(ran) ? readFileSync(ran, 'utf8').length / 2 : 0)
  writeMarker(bob.root, { ...marker, maxConcurrentAnswers: 1 })
  // One runs and three wait.
  const waiting = [1, 2, 3, 4].map(() => ask(alice))
  await until(() => started() === 1)
  await until(() => alice.logs().filter(({ event }) => event === 'question-out').length === 9)
  assert.equal((await request(bob, { op: 'status' })).ok, true)
  assert.equal(started(), 1)
  assert.equal((await request(bob, { op: 'stop' })).ok, true)
  await Promise.all(waiting)
})

test('the limit on the time of an answer reaches the responder of the next question', async () => {
  /** @type {any[]} */
  const given = []
  const { alice, bob } = await pair(async (options) => {
    given.push(options.timeoutMs)
    return answers(options)
  })
  await ask(alice)
  const marker = /** @type {import('../plugin/src/state.js').Marker} */ (readMarker(bob.root))
  writeMarker(bob.root, { ...marker, maxAnswerSeconds: 7 })
  await ask(alice)
  assert.deepEqual(given, [null, 7000])
})

test('a member that goes offline takes the processes that were answering it along', async () => {
  /** @type {import('node:child_process').ChildProcess[]} */
  const children = []
  const { alice, bob, a } = await pair((options) => {
    const spawnFn = /** @type {any} */ (
      () => {
        const child = /** @type {typeof spawn} */ (options.spawnFn)(
          process.execPath,
          ['-e', 'setInterval(() => {}, 1000)'],
          { stdio: ['ignore', 'pipe', 'pipe'] },
        )
        children.push(child)
        return child
      }
    )
    return runResponder({ ...options, spawnFn })
  })
  const asked = [ask(alice, 'one'), ask(alice, 'two')]
  await until(() => children.length === 2)
  await a.handle.stop('stopped')
  await until(() => children.every(({ signalCode }) => signalCode === 'SIGTERM'))
  for (const response of asked) assert.deepEqual(await response, { ok: false, error: 'stopped' })
  // Each counts as an estimate.
  await until(async () => (await request(bob, { op: 'status' })).spend.usdLastHour === 1.2)
  assert.equal(bob.logs().filter(({ event }) => event === 'question-dropped').length, 2)
  assert.ok(!bob.logs().some(({ event }) => event === 'decline-out'))
})

test('an answer that is ready after its asker has left is logged as not sent, with its cost', async () => {
  /** @type {(() => void)[]} */
  const finish = []
  const { bob, alice, a } = await pair(
    (options) => new Promise((resolve) => finish.push(() => resolve(answers(options)))),
  )
  assert.equal((await bob.run(['limit', '5'])).status, 0)
  const asked = ask(alice)
  await until(() => finish.length === 1)
  await a.handle.stop('stopped')
  await asked
  await until(() => bob.logs().some(({ event }) => event === 'asker-left'))
  finish[0]()
  await until(() => bob.logs().some(({ event }) => event === 'answer-unsent'))
  assert.equal(bob.logs().find(({ event }) => event === 'answer-unsent').usd, 0.01)
  assert.ok(!bob.logs().some(({ event }) => event === 'answer-out'))
})

test('stopping ends every process that a responder left running', async () => {
  /** @type {import('node:child_process').ChildProcess[]} */
  const children = []
  const { alice, b } = await pair(async ({ spawnFn }) => {
    const child = /** @type {typeof spawn} */ (spawnFn)(process.execPath, ['-e', 'setInterval(() => {}, 1000)'])
    children.push(child)
    await closing(child)()
    throw new Error('killed')
  })
  const asked = [1, 2, 3].map(() => ask(alice))
  await until(() => children.length === 3 && children.every(({ pid }) => pid))
  await b.handle.stop('stopped')
  for (const response of asked) assert.equal((await response).results[0].status, 'left')
  await until(() => children.every(({ signalCode }) => signalCode === 'SIGTERM'))
})

test('stopping also ends what a wrapper started, even when only that ignores SIGTERM', async () => {
  const { alice, bob, ran } = await pairWithClaude()
  const [bin] = String(bob.env.PATH).split(':')
  const worker = `sh -c 'trap "" TERM; echo $$ > "$1"; for i in 1 2 3 4 5 6 7 8 9; do sleep 1; done' worker '${ran}'`
  writeFileSync(join(bin, 'claude'), `#!/bin/sh\n${worker} &\nwait\n`, { mode: 0o755 })
  const asked = ask(alice)
  await until(() => existsSync(ran) && readFileSync(ran, 'utf8').endsWith('\n'))
  const pid = Number(readFileSync(ran, 'utf8'))
  assert.equal(process.kill(pid, 0), true)
  assert.equal((await request(bob, { op: 'stop' })).ok, true)
  await asked
  await until(() => {
    try {
      return !process.kill(pid, 0)
    } catch {
      return true
    }
  }, 5000)
})

test('a process that ignores SIGTERM is killed 1 s later, before the node has stopped', async () => {
  /** @type {import('node:child_process').ChildProcess | undefined} */
  let child
  let ready = false
  const { alice, b } = await pair(async ({ spawnFn }) => {
    const script = "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000); console.log('ready')"
    child = /** @type {typeof spawn} */ (spawnFn)(process.execPath, ['-e', script])
    child.stdout?.once('data', () => {
      ready = true
    })
    await closing(child)()
    throw new Error('killed')
  })
  sandbox.defer(async () => child?.kill('SIGKILL'))
  const asked = ask(alice)
  await until(() => ready)
  const startedAt = performance.now()
  await b.handle.stop('stopped')
  const ms = performance.now() - startedAt
  assert.ok(ms >= 950 && ms < 3000, `${ms} ms`)
  await until(() => child?.signalCode === 'SIGKILL')
  await asked
})

test('a client that never reads its response does not hold up the shutdown', async (t) => {
  t.mock.method(PeerMesh.prototype, 'peers', () => ['x'.repeat(5_000_000)])
  const alice = sandbox.harness('Alice')
  const { handle } = await online(alice)
  const client = connect(alice.socket, () => client.write('{"op":"status"}\n'))
  client.on('error', () => {})
  sandbox.defer(async () => client.destroy())
  await once(client, 'readable')
  const startedAt = performance.now()
  await handle.stop('stopped')
  assert.ok(performance.now() - startedAt < 2000)
  assert.ok(isGone(alice))
})

test('a failing IPC operation is logged without its message', async (t) => {
  t.mock.method(PeerMesh.prototype, 'ask', () => Promise.reject(new TypeError('cannot send: why-marker')))
  const alice = sandbox.harness('Alice')
  await online(alice)
  assert.deepEqual(await ask(alice, 'something else'), { ok: false, error: 'internal' })
  const { ts, ...entry } = alice.logs().find(({ event }) => event === 'ipc-failed')
  assert.deepEqual(entry, { event: 'ipc-failed', op: 'ask', error: 'TypeError' })
  assert.doesNotMatch(alice.logText(), /why-marker/)
})

test('a question in flight gets its response before the IPC server closes', async () => {
  const { alice, a } = await pair(() => new Promise(() => {}))
  const asked = ask(alice)
  await until(() => alice.logs().some(({ event }) => event === 'question-out'))
  await a.handle.stop('stopped')
  assert.deepEqual(await asked, { ok: false, error: 'stopped' })
})

test('shutdown finishes within 5 s when the transport hangs', async () => {
  const alice = sandbox.harness('Alice')
  const { handle } = await online(alice, {
    transport: {
      ...hub,
      createTransport: (options) => ({
        ...hub.createTransport(options),
        start: () => new Promise(() => {}),
        destroy: () => new Promise(() => {}),
      }),
    },
  })
  assert.equal((await request(alice, { op: 'status' })).ok, true)
  const startedAt = performance.now()
  await handle.stop('stopped')
  assert.ok(performance.now() - startedAt < 5000)
  assert.ok(isGone(alice))
})

test('a network that fails to announce is logged and leaves the node up', async () => {
  const alice = sandbox.harness('Alice')
  await online(alice, {
    transport: {
      ...hub,
      createTransport: (options) => ({
        ...hub.createTransport(options),
        start: () => Promise.reject(new Error('no route')),
      }),
    },
  })
  await until(() => alice.logs().some(({ event }) => event === 'network-failed'))
  assert.equal((await request(alice, { op: 'status' })).ok, true)
})

test('missing dependencies: exits 1 with the message, leaving no lock or socket', async () => {
  const alice = sandbox.harness('Alice')
  const failure = new DepsMissingError(null)
  const result = await alice.run(['up', '--session', 's1'], {
    transport: {
      ...hub,
      createTransport() {
        throw failure
      },
    },
  })
  assert.deepEqual(result, { status: 1, stdout: '', stderr: `${failure.message}\n` })
  assert.ok(isGone(alice))
})

test('without its dependencies the node never takes the lock or opens its socket', async () => {
  const alice = sandbox.harness('Alice')
  const plugin = join(sandbox.base, 'plugin')
  cpSync(fileURLToPath(new URL('../plugin', import.meta.url)), plugin, {
    recursive: true,
    filter: (source) => basename(source) !== 'node_modules',
  })
  // Runs before the plugin: writes down every file it creates and every socket it listens on.
  const trace = join(sandbox.base, 'trace')
  const spy = join(sandbox.base, 'spy.mjs')
  writeFileSync(trace, '')
  writeFileSync(
    spy,
    `import fs from 'node:fs'
    import { syncBuiltinESMExports } from 'node:module'
    import net from 'node:net'
    const { writeFileSync } = fs
    const trace = fs.openSync(${JSON.stringify(trace)}, 'a')
    const { listen } = net.Server.prototype
    const note = (path) => fs.writeSync(trace, path + '\\n')
    fs.writeFileSync = (path, ...rest) => {
      note(path)
      return writeFileSync(path, ...rest)
    }
    net.Server.prototype.listen = function (...args) {
      note(args[0])
      return listen.apply(this, args)
    }
    syncBuiltinESMExports()`,
  )
  const up = (/** @type {NodeJS.ProcessEnv} */ env) => {
    const child = spawn(
      process.execPath,
      ['--import', pathToFileURL(spy).href, join(plugin, 'bin', 'harness-collab'), 'up', '--session', 's1'],
      { cwd: alice.root, env: { ...alice.env, ...env }, stdio: ['ignore', 'ignore', 'pipe'] },
    )
    sandbox.defer(async () => child.kill('SIGKILL'))
    let stderr = ''
    child.stderr.setEncoding('utf8').on('data', (text) => {
      stderr += text
    })
    const ended = closing(child)
    const closed = async () => ({ code: (await ended())[0], stderr })
    return { child, closed }
  }
  assert.deepEqual(await up({}).closed(), {
    code: 1,
    stderr: 'Runtime dependencies are missing. Run: harness-collab setup\n',
  })
  assert.equal(readFileSync(trace, 'utf8'), '')
  assert.ok(isGone(alice))
  assert.equal(alice.logText(), '')

  // The spy does see both when the transport loads.
  const working = up({ HARNESS_COLLAB_TRANSPORT: 'memory' })
  await until(() => readFileSync(trace, 'utf8').includes(alice.socket))
  assert.ok(readFileSync(trace, 'utf8').includes(alice.lock))
  working.child.kill('SIGTERM')
  await working.closed()
})

test('a failure after listening: up exits 1 with the message, leaving no lock or socket', async (t) => {
  const alice = sandbox.harness('Alice')
  const { chmodSync } = fs
  t.after(syncBuiltinESMExports)
  t.mock.method(fs, 'chmodSync', (/** @type {string} */ path, /** @type {number} */ mode) => {
    if (path === alice.socket) throw Object.assign(new Error('refused'), { code: 'EPERM' })
    chmodSync(path, mode)
  })
  syncBuiltinESMExports()
  const { status, stdout, stderr } = await alice.run(['up', '--session', 's1'], { transport: hub })
  assert.equal(status, 1)
  assert.equal(stdout, '')
  assert.match(stderr, /^harness-collab: cannot open the local socket .*\(EPERM\)\n$/)
  assert.ok(isGone(alice))
})

test('unlinked harness: up exits 1 with "this harness is not linked"', async () => {
  const alice = sandbox.harness('Alice', { linked: false })
  const { status, stdout, stderr } = await alice.run(['up', '--session', 's1'])
  assert.equal(status, 1)
  assert.equal(stdout, '')
  assert.match(stderr, /this harness is not linked/)
})

test('up on a broken link exits 1 with the repair hint', async () => {
  const alice = sandbox.harness('Alice')
  rmSync(markerPath(alice.root))
  assert.deepEqual(await alice.run(['up', '--session', 's1']), {
    status: 1,
    stdout: '',
    stderr: 'harness-collab: the link is incomplete. Run /harness-collab:disconnect to repair it.\n',
  })
})

test('up without a valid session id is a usage error', async () => {
  const alice = sandbox.harness('Alice')
  for (const args of [[], ['--session'], ['--session', ''], ['--session', 'a\nb'], ['--session', 'x'.repeat(201)]]) {
    const { status, stderr } = await alice.run(['up', ...args])
    assert.equal(status, 2)
    assert.match(stderr, /usage: harness-collab up --session <id>/)
  }
  assert.ok(isGone(alice))
})

test('up refuses a socket directory that is a symlink', async () => {
  const alice = sandbox.harness('Alice')
  symlinkSync(sandbox.base, dirname(alice.socket))
  const { status, stderr } = await alice.run(['up', '--session', 's1'], { transport: hub })
  assert.equal(status, 1)
  assert.match(stderr, /not a private directory/)
  assert.ok(isGone(alice))
})

// The real CLI

/** @param {Harness} harness */
async function spawnUp(harness, session = 's1') {
  const node = sandbox.cli(harness, ['up', '--session', session])
  await until(() => {
    if (node.child.exitCode !== null) throw new Error(`up exited: ${node.output.stderr}`)
    return existsSync(harness.socket) && request(harness, { op: 'status' }).catch(() => null)
  })
  return node
}

test('second up on the same harness exits 1 naming the responsible session', async () => {
  const alice = sandbox.harness('Alice')
  await spawnUp(alice, 'session-one')
  const second = sandbox.cli(alice, ['up', '--session', 'session-two'])
  assert.equal(await second.closed(), 1)
  assert.match(second.output.stderr, /already online in session session-one/)
  assert.equal(second.output.stdout, '')
  assert.equal((await request(alice, { op: 'status' })).sessionId, 'session-one')
})

test('IPC stop, SIGTERM, SIGINT and SIGHUP exit 0, release the lock, remove the socket and print one line', async () => {
  const alice = sandbox.harness('Alice')
  for (const reason of ['stopped', 'sigterm', 'sigint', 'sighup']) {
    const node = await spawnUp(alice)
    assert.equal((await readLock(alice.key, alice.env))?.pid, node.child.pid)
    assert.equal(statSync(alice.lock).mode & 0o777, 0o600)
    // Nothing on stdout until it stops.
    assert.deepEqual(node.output, { stdout: '', stderr: '' })
    if (reason === 'stopped') assert.deepEqual(await request(alice, { op: 'stop' }), { ok: true })
    else node.child.kill(/** @type {NodeJS.Signals} */ (reason.toUpperCase()))
    assert.equal(await node.closed(), 0)
    assert.deepEqual(node.output, { stdout: `harness-collab node stopped (${reason})\n`, stderr: '' })
    assert.ok(isGone(alice))
  }
})

test('the node stops when the process that launched it exits', async () => {
  const alice = sandbox.harness('Alice')
  const outPath = join(sandbox.base, 'out')
  const out = openSync(outPath, 'w')
  const script = `
    require('node:child_process').spawn(process.execPath, process.argv.slice(1), { stdio: 'inherit' })
    process.stdin.once('data', () => process.exit(0))
  `
  const parent = spawn(process.execPath, ['-e', script, BIN, 'up', '--session', 's1'], {
    cwd: alice.root,
    env: { ...alice.env, HARNESS_COLLAB_TRANSPORT: 'memory' },
    stdio: ['pipe', out, out],
  })
  closeSync(out)
  sandbox.defer(async () => parent.kill('SIGKILL'))
  sandbox.defer(() => request(alice, { op: 'stop' }))
  await until(() => existsSync(alice.socket) && request(alice, { op: 'status' }).catch(() => null))
  parent.stdin?.write('exit\n')
  await until(() => isGone(alice))
  await until(() => readFileSync(outPath, 'utf8') === 'harness-collab node stopped (parent exited)\n')
})

/**
 * Starts a node as the Bash tool of Claude Code does: through a shell that waits for it, with the session above that.
 * @param {Harness} harness
 * @param {NodeJS.ProcessEnv} [env]
 */
async function spawnThroughShell(harness, env = {}) {
  const outPath = join(sandbox.base, 'out')
  const out = openSync(outPath, 'w')
  const script = `
    const [command, ...args] = process.argv.slice(1)
    require('node:child_process').spawn('/bin/sh', ['-c', command, ...args], { stdio: 'inherit', detached: true })
    setInterval(() => {}, 1000)
  `
  const command = '"$0" "$1" up --session s1 < /dev/null; true'
  const session = spawn(process.execPath, ['-e', script, command, process.execPath, BIN], {
    cwd: harness.root,
    env: { ...harness.env, HARNESS_COLLAB_TRANSPORT: 'memory', ...env },
    stdio: ['ignore', out, out],
  })
  closeSync(out)
  sandbox.defer(async () => session.kill('SIGKILL'))
  sandbox.defer(() => request(harness, { op: 'stop' }))
  await until(() => existsSync(harness.socket) && request(harness, { op: 'status' }).catch(() => null))
  return { session, output: () => readFileSync(outPath, 'utf8') }
}

test('the node stops when the session above its wrapper shell is killed, and not before', async () => {
  const alice = sandbox.harness('Alice')
  const { session, output } = await spawnThroughShell(alice)
  const { pid, ancestors } = JSON.parse(readFileSync(alice.lock, 'utf8'))
  assert.equal(ancestors[1], session.pid)
  assert.ok(ancestors.includes(process.pid) && !ancestors.includes(1) && !ancestors.includes(pid), `${ancestors}`)
  // Longer than the interval of the watchdog.
  await sleep(2500)
  assert.equal((await request(alice, { op: 'status' })).pid, pid)

  const killedAt = performance.now()
  session.kill('SIGKILL')
  await until(() => isGone(alice), 10_000)
  const ms = performance.now() - killedAt
  assert.ok(ms < 8000, `${ms} ms`)
  await until(() => output() === 'harness-collab node stopped (parent exited)\n')
  assert.equal(alice.logs().at(-1).reason, 'parent exited')
  assert.ok(!alice.logs().some(({ event }) => event === 'ancestors-unknown'))
})

for (const [name, ps] of [
  ['fails', 'exit 1'],
  ['prints nonsense', 'echo nonsense'],
  ['hangs', 'exec sleep 30'],
]) {
  test(`when ps ${name}, the node watches its direct parent only, and logs that`, async () => {
    const alice = sandbox.harness('Alice')
    const bin = join(sandbox.base, 'bin')
    mkdirSync(bin)
    writeFileSync(join(bin, 'ps'), `#!/bin/sh\n${ps}\n`, { mode: 0o755 })
    alice.env.PATH = `${bin}:${alice.env.PATH}`
    const { output } = await spawnThroughShell(alice)
    assert.ok(alice.logs().some(({ event }) => event === 'ancestors-unknown'))
    const { ancestors } = JSON.parse(readFileSync(alice.lock, 'utf8'))
    assert.equal(ancestors.length, 1)
    process.kill(ancestors[0], 'SIGKILL')
    await until(() => isGone(alice), 10_000)
    await until(() => output() === 'harness-collab node stopped (parent exited)\n')
  })
}

test('a node whose parent is already gone when it starts stops at once, without going online', async () => {
  const alice = sandbox.harness('Alice')
  // A getter: before Node.js 24, a new `value` for this property is ignored without an error.
  const node = spawnScript(
    alice,
    `Object.defineProperty(process, 'ppid', { get: () => 1 })
    if (process.ppid !== 1) throw new Error('the parent was not replaced')`,
  )
  assert.deepEqual(await node.closed(), [0, null])
  assert.equal(node.output.text, 'harness-collab node stopped (parent exited)\n')
  assert.equal(alice.logText(), '')
  assert.ok(isGone(alice))
})

/**
 * Runs a node in a process of its own that something else holds open, as a network handle would.
 * @param {Harness} harness
 * @param {string} [setup] runs before the node starts. It can use `hub`, `transport`, `net` and `fs`
 */
function spawnScript(harness, setup = '') {
  const script = `
    import fs from 'node:fs'
    import { syncBuiltinESMExports } from 'node:module'
    import net from 'node:net'
    import { runNode } from ${JSON.stringify(new URL('../plugin/src/node/daemon.js', import.meta.url).href)}
    import { createMemoryHub } from ${JSON.stringify(new URL('../plugin/src/transport/memory.js', import.meta.url).href)}
    const hub = createMemoryHub()
    const transport = { ...hub }
    setInterval(() => {}, 1000)
    ${setup}
    const { stdout, stderr, stdin, env } = process
    const exit = (code) => process.exit(code)
    const io = { stdout, stderr, stdin, env, exit, cwd: process.cwd(), transport }
    process.exitCode = await runNode({ root: process.cwd(), sessionId: 's1', io })
  `
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
    cwd: harness.root,
    env: harness.env,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const output = { text: '' }
  for (const stream of [child.stdout, child.stderr]) {
    stream.on('data', (chunk) => {
      output.text += chunk
    })
  }
  const closed = closing(child)
  sandbox.defer(async () => {
    child.kill('SIGKILL')
    await closed()
  })
  const answers = () => existsSync(harness.socket) && request(harness, { op: 'status' }).catch(() => null)
  return { child, output, closed, ready: () => until(answers) }
}

const HANGING_DESTROY = `
  transport.createTransport = (options) => ({ ...hub.createTransport(options), destroy: () => new Promise(() => {}) })
`
// The server never reports that it has closed, and does not unlink its socket either.
const HANGING_CLOSE = 'net.Server.prototype.close = function () { return this }'

test('a shutdown that hangs is forced to end 5 s after it was requested', async () => {
  const alice = sandbox.harness('Alice')
  const node = spawnScript(alice, HANGING_CLOSE)
  await node.ready()
  const startedAt = performance.now()
  node.child.kill('SIGTERM')
  assert.deepEqual(await node.closed(), [0, null])
  const ms = performance.now() - startedAt
  assert.ok(ms > 4500 && ms < 7000, `${ms} ms`)
  assert.equal(node.output.text, 'harness-collab node stopped (sigterm)\n')
  assert.ok(isGone(alice))
})

test('a second signal during the shutdown ends it at once', async () => {
  const alice = sandbox.harness('Alice')
  const node = spawnScript(alice, HANGING_DESTROY + HANGING_CLOSE)
  await node.ready()
  const startedAt = performance.now()
  node.child.kill('SIGTERM')
  await sleep(300)
  assert.equal(node.child.exitCode, null)
  node.child.kill('SIGINT')
  assert.deepEqual(await node.closed(), [0, null])
  assert.ok(performance.now() - startedAt < 2000)
  assert.equal(node.output.text, 'harness-collab node stopped (sigterm)\n')
  assert.ok(isGone(alice))
})

test('a node that failed to start exits, whatever is still open', async () => {
  const alice = sandbox.harness('Alice')
  const node = spawnScript(
    alice,
    `const { chmodSync } = fs
    fs.chmodSync = (path, mode) => {
      if (path.endsWith('.sock')) throw Object.assign(new Error('refused'), { code: 'EPERM' })
      chmodSync(path, mode)
    }
    syncBuiltinESMExports()`,
  )
  assert.deepEqual(await node.closed(), [1, null])
  assert.match(node.output.text, /^harness-collab: cannot open the local socket .*\n$/)
  assert.ok(isGone(alice))
})

test('a crash stops the node and exits 1 within 5 s, even when the transport hangs', async () => {
  const alice = sandbox.harness('Alice')
  const boom = "process.once('SIGUSR2', () => { throw new Error('boom') })"
  const node = spawnScript(alice, HANGING_DESTROY + boom)
  await node.ready()
  const startedAt = performance.now()
  node.child.kill('SIGUSR2')
  assert.deepEqual(await node.closed(), [1, null])
  assert.ok(performance.now() - startedAt < 5000)
  assert.equal(node.output.text, 'harness-collab node stopped (internal error)\n')
  assert.match(alice.logs().find(({ event }) => event === 'internal-error').error, /boom/)
  assert.ok(isGone(alice))
})

test('of several nodes that find the lock of a dead one, exactly one goes online', async () => {
  const alice = sandbox.harness('Alice')
  const dead = await spawnUp(alice)
  dead.child.kill('SIGKILL')
  await dead.closed()
  const nodes = [1, 2, 3, 4].map((n) => sandbox.cli(alice, ['up', '--session', `s${n}`]))
  await until(() => nodes.filter(({ child }) => child.exitCode === 1).length === 3)
  // Its lock was enough to turn the others away: its socket may not be open yet.
  await until(() => request(alice, { op: 'status' }).catch(() => null))
  const survivor = nodes.find(({ child }) => child.exitCode === null)
  assert.equal((await request(alice, { op: 'status' })).pid, survivor?.child.pid)
  assert.equal((await readLock(alice.key, alice.env))?.pid, survivor?.child.pid)
})
