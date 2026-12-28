import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setImmediate as tick } from 'node:timers/promises'
import { main } from '../plugin/src/cli.js'
import { HANDSHAKE_TIMEOUT_MS } from '../plugin/src/config.js'
import { makeProof } from '../plugin/src/handshake.js'
import { deriveKeys, deriveProbeKeys, generateInvite, parseInvite } from '../plugin/src/invite.js'
import { Members } from '../plugin/src/members.js'
import { PeerMesh } from '../plugin/src/mesh.js'
import { encode } from '../plugin/src/protocol.js'
import { createMemoryHub } from '../plugin/src/transport/memory.js'
import { fakeTimers } from './support/node.js'

/** @typedef {import('../plugin/src/transport/index.js').TransportModule} TransportModule */

/**
 * @param {TransportModule} transport
 * @param {string[]} args
 */
function probe(transport, args) {
  const output = { stdout: '', stderr: '' }
  /** @param {'stdout'|'stderr'} name */
  const sink = (name) =>
    /** @type {NodeJS.WritableStream} */ (
      /** @type {unknown} */ ({
        write: (/** @type {string} */ text) => {
          output[name] += text
          return true
        },
      })
    )
  const io = {
    stdout: sink('stdout'),
    stderr: sink('stderr'),
    stdin: process.stdin,
    env: {},
    cwd: '.',
    transport,
  }
  return { output, done: main(['probe', ...args], io) }
}

/** @param {{ stdout: string }} output */
async function invite(output) {
  for (;;) {
    const match = /hc_[A-Za-z0-9_-]+/.exec(output.stdout)
    if (match) return match[0]
    await tick()
  }
}

/**
 * A transport module that records whether every transport it made was destroyed.
 * @param {TransportModule} hub
 */
function tracked(hub) {
  const state = { created: 0, destroyed: 0 }
  /** @type {TransportModule} */
  const module = {
    publicKeyFromSeed: hub.publicKeyFromSeed,
    createTransport: (options) => {
      const transport = hub.createTransport(options)
      const destroy = transport.destroy.bind(transport)
      state.created++
      transport.destroy = () => {
        state.destroyed++
        return destroy()
      }
      return transport
    },
  }
  return { module, state }
}

/**
 * A peer on the topic of `code` that sends `lines` on every connection.
 * @param {TransportModule} hub
 * @param {string} code
 * @param {string[]} lines
 */
async function intruder(hub, code, lines) {
  const { topic } = deriveProbeKeys(parseInvite(code))
  const transport = hub.createTransport({ seed: randomBytes(32), topic })
  transport.on('connection', (conn) => {
    for (const line of lines) conn.write(line)
  })
  await transport.start()
  return transport
}

const forgedHello = encode({ t: 'hello', proof: 'ab'.repeat(32) })

for (const duplicateConnections of [false, true]) {
  test(`probe pair prints timings and exits 0 (duplicate connections: ${duplicateConnections})`, async () => {
    const { module, state } = tracked(createMemoryHub({ duplicateConnections }))
    const a = probe(module, [])
    const code = await invite(a.output)
    assert.equal(a.output.stdout, `${code}\nOn the other machine run: harness-collab probe ${code}\n`)
    const b = probe(module, [code])
    assert.equal(await a.done, 0)
    assert.equal(await b.done, 0)
    assert.match(a.output.stdout, /^connected in \d+ ms, round trip \d+ ms$/m)
    assert.match(b.output.stdout, /^connected in \d+ ms, round trip \d+ ms\n$/)
    assert.equal(a.output.stderr + b.output.stderr, '')
    assert.deepEqual(state, { created: 2, destroyed: 2 })
  })
}

test('probe --json prints one event object per line', async () => {
  const hub = createMemoryHub()
  const a = probe(hub, ['--json'])
  const code = await invite(a.output)
  const b = probe(hub, [code, '--json'])
  assert.equal(await a.done, 0)
  assert.equal(await b.done, 0)
  const events = (/** @type {string} */ text) =>
    text
      .trimEnd()
      .split('\n')
      .map((line) => JSON.parse(line))
  const [first, second] = events(a.output.stdout)
  assert.deepEqual(first, { event: 'invite', code })
  for (const event of [second, ...events(b.output.stdout)]) {
    assert.deepEqual(Object.keys(event), ['event', 'connectMs', 'roundTripMs'])
    assert.equal(event.event, 'connected')
    assert.ok(Number.isInteger(event.connectMs) && Number.isInteger(event.roundTripMs))
  }
})

test('probe alone times out with exit 1', async () => {
  const { module, state } = tracked(createMemoryHub())
  const a = probe(module, ['--timeout', '50'])
  assert.equal(await a.done, 1)
  assert.equal(a.output.stderr, 'no peer found within 50 ms\n')
  assert.deepEqual(state, { created: 1, destroyed: 1 })
})

test('probe --json reports a timeout as an event', async () => {
  const b = probe(createMemoryHub(), [generateInvite(), '--timeout', '20', '--json'])
  assert.equal(await b.done, 1)
  assert.deepEqual(JSON.parse(b.output.stdout), { event: 'timeout', timeoutMs: 20, peerSeen: false })
  assert.equal(b.output.stderr, 'no peer found within 20 ms\n')
})

for (const json of [false, true]) {
  const args = json ? ['--timeout', '50', '--json'] : ['--timeout', '50']
  const message = 'peer found but the round trip did not complete within 50 ms\n'
  const event = { event: 'timeout', timeoutMs: 50, peerSeen: true }

  test(`probe times out on an authenticated peer that never answers the ping (json: ${json})`, async (t) => {
    const timers = fakeTimers(t)
    const hub = createMemoryHub()
    const a = probe(hub, args)
    const { topic, authKey } = deriveProbeKeys(parseInvite(await invite(a.output)))
    const peer = hub.createTransport({ seed: randomBytes(32), topic })
    peer.on('connection', (conn) => {
      const proof = makeProof(authKey, conn.handshakeHash, peer.publicKey).toString('hex')
      conn.write(encode({ t: 'hello', proof }) + encode({ t: 'intro', name: 'probe' }))
    })
    await peer.start()
    for (let i = 0; i < 5; i++) await tick()
    timers.tick(50)
    timers.tick(HANDSHAKE_TIMEOUT_MS)
    assert.equal(await a.done, 1)
    assert.equal(a.output.stderr, message)
    if (json) assert.deepEqual(JSON.parse(a.output.stdout.trimEnd().split('\n')[1]), event)
    await peer.destroy()
  })

  test(`probe times out after a peer that connected and left (json: ${json})`, async () => {
    const hub = createMemoryHub()
    const a = probe(hub, args)
    const { topic } = deriveProbeKeys(parseInvite(await invite(a.output)))
    const peer = hub.createTransport({ seed: randomBytes(32), topic })
    peer.on('connection', (conn) => conn.end())
    await peer.start()
    assert.equal(await a.done, 1)
    assert.equal(a.output.stderr, message)
    if (json) assert.deepEqual(JSON.parse(a.output.stdout.trimEnd().split('\n')[1]), event)
    await peer.destroy()
  })
}

test('the timeout counts from the start of the command', async (t) => {
  const timers = fakeTimers(t)
  let now = 1000
  t.mock.method(performance, 'now', () => now)
  const hub = createMemoryHub()
  /** @type {TransportModule} */
  const slowToCreate = {
    publicKeyFromSeed: hub.publicKeyFromSeed,
    createTransport: (options) => {
      now += 40
      return hub.createTransport(options)
    },
  }
  const a = probe(slowToCreate, ['--timeout', '50'])
  await invite(a.output)
  let status
  a.done.then((code) => {
    status = code
  })
  timers.tick(10)
  for (let i = 0; i < 5; i++) await tick()
  assert.equal(status, 1)
  assert.equal(a.output.stderr, 'no peer found within 50 ms\n')
})

test('probe prints the invite before announcing, and times out if announcing never finishes', async () => {
  const hub = createMemoryHub()
  let printedAtStart = ''
  /** @type {TransportModule} */
  const stuck = {
    publicKeyFromSeed: hub.publicKeyFromSeed,
    createTransport: (options) => {
      const transport = hub.createTransport(options)
      transport.start = () => {
        printedAtStart = a.output.stdout
        return new Promise(() => {})
      }
      return transport
    },
  }
  const a = probe(stuck, ['--timeout', '20'])
  assert.equal(await a.done, 1)
  assert.match(printedAtStart, /^hc_\S+\nOn the other machine run: harness-collab probe hc_\S+\n$/)
  assert.equal(a.output.stdout, printedAtStart)
  assert.equal(a.output.stderr, 'no peer found within 20 ms\n')
})

test('probe reports a transport that fails to start', async () => {
  const hub = createMemoryHub()
  /** @type {TransportModule} */
  const broken = {
    publicKeyFromSeed: hub.publicKeyFromSeed,
    createTransport: (options) => {
      const transport = hub.createTransport(options)
      transport.start = () => Promise.reject(new Error('no network'))
      return transport
    },
  }
  const a = probe(broken, [])
  assert.equal(await a.done, 1)
  assert.equal(a.output.stderr, 'probe failed: no network\n')
})

test('probe rejects a peer that has a different invite on the same topic', async () => {
  const { module, state } = tracked(createMemoryHub())
  const a = probe(module, ['--json'])
  const code = await invite(a.output)
  const peer = await intruder(module, code, [forgedHello])
  assert.equal(await a.done, 1)
  assert.equal(a.output.stderr, 'peer failed authentication\n')
  assert.match(a.output.stdout, /\{"event":"auth_failed"\}\n$/)
  await peer.destroy()
  assert.equal(state.destroyed, 2)
})

test('probe rejects a peer that sends garbage', async () => {
  const hub = createMemoryHub()
  const a = probe(hub, [])
  const peer = await intruder(hub, await invite(a.output), ['not json\n'])
  assert.equal(await a.done, 1)
  assert.equal(a.output.stderr, 'peer failed authentication\n')
  await peer.destroy()
})

test('probe rejects a peer that does not authenticate in time', async (t) => {
  const timers = fakeTimers(t)
  const hub = createMemoryHub()
  const a = probe(hub, [])
  const peer = await intruder(hub, await invite(a.output), [])
  for (let i = 0; i < 5; i++) await tick()
  timers.tick(HANDSHAKE_TIMEOUT_MS)
  assert.equal(await a.done, 1)
  assert.equal(a.output.stderr, 'peer failed authentication\n')
  await peer.destroy()
})

test('probe rejects a peer that sends anything before its hello', async () => {
  const hub = createMemoryHub()
  const a = probe(hub, [])
  const code = await invite(a.output)
  const peer = await intruder(hub, code, [encode({ t: 'ask', id: 'q_00000000', body: 'ping' })])
  assert.equal(await a.done, 1)
  assert.equal(a.output.stderr, 'peer failed authentication\n')
  await peer.destroy()
})

test('a probe with the invite of a network never meets the nodes of that network', async (t) => {
  const hub = createMemoryHub()
  const code = generateInvite()
  const { topic, authKey } = deriveKeys(parseInvite(code))
  const base = mkdtempSync(join(tmpdir(), 'hc-probe-'))
  const members = new Members(join(base, 'members.json'))
  const transport = hub.createTransport({ seed: randomBytes(32), topic })
  let connections = 0
  let asked = 0
  transport.on('connection', () => connections++)
  const mesh = new PeerMesh({ transport, authKey, ownerName: 'Alice', members })
  mesh.onAsk(async () => ({ body: `${++asked}` }))
  t.after(async () => {
    await mesh.stop()
    rmSync(base, { recursive: true, force: true })
  })
  await mesh.start()

  const alone = probe(hub, [code, '--timeout', '50'])
  assert.equal(await alone.done, 1)
  assert.equal(alone.output.stderr, 'no peer found within 50 ms\n')
  // Two probes with that code still find each other.
  const pair = [probe(hub, [code]), probe(hub, [code])]
  assert.deepEqual(await Promise.all(pair.map(({ done }) => done)), [0, 0])
  assert.deepEqual([connections, asked, members.list()], [0, 0, []])
})

test('a malformed code exits 2 with the invite error', async () => {
  const b = probe(createMemoryHub(), ['hc_nope'])
  assert.equal(await b.done, 2)
  assert.match(b.output.stderr, /^invalid invite code: /)
})

test('bad arguments exit 2', async () => {
  for (const args of [
    ['--timeout', '0'],
    ['--timeout', '1.5'],
    ['--timeout', 'soon'],
    ['--timeout', '3000000000'],
    ['--timeout'],
    ['--nope'],
    ['one', 'two'],
  ]) {
    const run = probe(createMemoryHub(), args)
    assert.equal(await run.done, 2, args.join(' '))
    assert.notEqual(run.output.stderr, '')
  }
})
