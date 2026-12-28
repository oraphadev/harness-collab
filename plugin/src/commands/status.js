import { setTimeout as sleep } from 'node:timers/promises'
import { parseArgs } from 'node:util'

export const summary = 'Show the network, online peers and known members'

export const usage = 'usage: harness-collab status [--json] [--wait-online <ms>] [--wait-peers <ms>]'
/** @type {import('../cli.js').Command['parameters']} */
export const parameters = [
  ['--json', 'Print one JSON object'],
  ['--wait-online <ms>', 'Wait up to this long for the node to be online'],
  ['--wait-peers <ms>', 'Then, if the node is online, wait up to this long for a member to be online'],
]
const POLL_INTERVAL_MS = 250
const IPC_TIMEOUT_MS = 2000
/** As long as `up` accepts. */
const SESSION_ID_MAX_CHARS = 200

/** @typedef {import('../mesh.js').PeerInfo} PeerInfo */
/** @typedef {import('../members.js').Member} Member */
/** @typedef {{ usdLastHour: number, limitUsd: number | null, estimated: boolean }} Spend `limitUsd` is null without a limit */
/** @typedef {{ node: NodeStatus, peers: PeerInfo[], spend: Spend | null }} NodeReport */
/**
 * @typedef {{
 *   online: boolean,
 *   pid: number | null,
 *   sessionId: string | null,
 *   startedAt: string | null,
 * }} NodeStatus
 */
/**
 * @typedef {{
 *   linked: boolean,
 *   broken: boolean,
 *   owner: string | null,
 *   network: string | null,
 *   fingerprint: string | null,
 *   node: NodeStatus,
 *   spend: Spend | null,
 *   limits: import('../answer-limits.js').AnswerLimits | null,
 *   peers: PeerInfo[],
 *   members: Member[],
 *   warnings: string[],
 * }} Status `limits` has null for each one that is not set, or that cannot be used: there is a warning then
 */

/** @type {NodeStatus} */
const OFFLINE = { online: false, pid: null, sessionId: null, startedAt: null }
/** @type {NodeReport} */
const NO_NODE = { node: OFFLINE, peers: [], spend: null }

const isAmount = (/** @type {unknown} */ value) => typeof value === 'number' && Number.isFinite(value) && value >= 0

/**
 * @param {any} value what the node sent
 * @returns {Spend | null}
 */
function toSpend(value) {
  const { usdLastHour, limitUsd, estimated } = value ?? {}
  if (!isAmount(usdLastHour) || !(limitUsd === null || isAmount(limitUsd))) return null
  return { usdLastHour, limitUsd, estimated: estimated === true }
}

/**
 * @param {string[]} args
 * @throws {TypeError} on bad usage
 */
function parse(args) {
  const { values } = parseArgs({
    args,
    options: {
      json: { type: 'boolean', default: false },
      'wait-online': { type: 'string', default: '0' },
      'wait-peers': { type: 'string', default: '0' },
    },
  })
  const waitMs = (/** @type {'wait-online' | 'wait-peers'} */ name) => {
    if (!/^\d+$/.test(values[name])) throw new TypeError(`--${name} must be a number of milliseconds`)
    return Number(values[name])
  }
  return { json: values.json, waitOnlineMs: waitMs('wait-online'), waitPeersMs: waitMs('wait-peers') }
}

/**
 * @param {string} socket
 * @returns {Promise<NodeReport>}
 */
async function queryNode(socket) {
  const [{ ipcRequest }, { displayDay, displayText, displayTimestamp }] = await Promise.all([
    import('../node/ipc.js'),
    import('../display.js'),
  ])
  const toPeer = (/** @type {Record<string, unknown>} */ { publicKey, name, fingerprint, label, newSince }) => ({
    publicKey: displayText(publicKey),
    name: displayText(name),
    fingerprint: displayText(fingerprint),
    label: displayText(label),
    newSince: displayDay(newSince),
  })
  try {
    const response = /** @type {any} */ (await ipcRequest(socket, { op: 'status' }, { timeoutMs: IPC_TIMEOUT_MS }))
    if (response?.ok !== true) return NO_NODE
    const { pid, sessionId, startedAt, peers, spend } = response
    const node = {
      online: true,
      pid: Number.isInteger(pid) ? pid : null,
      sessionId: displayText(sessionId, SESSION_ID_MAX_CHARS),
      startedAt: displayTimestamp(startedAt),
    }
    const known = Array.isArray(peers) ? peers.filter((peer) => peer !== null).map(toPeer) : []
    return { node, peers: known, spend: toSpend(spend) }
  } catch {
    return NO_NODE
  }
}

/**
 * Repeats `query` until `isMet` accepts its result or the time is over.
 * @template T
 * @param {T} current
 * @param {() => Promise<T>} query
 * @param {(result: T) => boolean} isMet
 * @param {number} ms
 */
async function poll(current, query, isMet, ms) {
  const deadline = performance.now() + ms
  let result = current
  while (!isMet(result)) {
    const remaining = deadline - performance.now()
    if (remaining <= 0) break
    await sleep(Math.min(POLL_INTERVAL_MS, remaining))
    result = await query()
  }
  return result
}

const ESTIMATED = ' (includes estimates for runs that reported no cost)'

/**
 * @param {Spend} spend
 * @param {(usd: number) => string} displayUsd
 * @param {boolean} invalidLimit whether the limit in the marker cannot be used, which the node reports as none
 */
function spendLine({ usdLastHour, limitUsd, estimated }, displayUsd, invalidLimit) {
  const spent = usdLastHour.toFixed(2)
  const line =
    limitUsd === null
      ? `${spent} USD in the last hour (${invalidLimit ? 'invalid' : 'no'} limit)`
      : `${spent} of ${displayUsd(limitUsd)} USD in the last hour`
  return `  spend:   ${line}${estimated ? ESTIMATED : ''}`
}

/**
 * The limits that are set, except the one on spending, which is in the line above it.
 * @param {import('../answer-limits.js').AnswerLimits} limits
 * @param {typeof import('../answer-limits.js').describeLimit} describe
 * @returns {string[]} one line, or none
 */
function limitsLine(limits, describe) {
  const set = /** @type {(keyof typeof describe)[]} */ (Object.keys(describe)).flatMap((field) => {
    const value = limits[field]
    return value === null ? [] : [describe[field](value)]
  })
  return set.length === 0 ? [] : [`  limits:  ${set.join(', ')}`]
}

/**
 * @param {string} title
 * @param {string[]} lines
 */
const section = (title, lines) =>
  lines.length === 0 ? [`  ${title} (0): none`] : [`  ${title} (${lines.length}):`, ...lines.map((l) => `    - ${l}`)]

const since = (/** @type {string | null} */ day) => (day ? ` (new member since ${day})` : '')

/**
 * @param {string[]} args
 * @param {import('../cli.js').Io} io
 * @returns {Promise<number>}
 */
export async function run(args, io) {
  let options
  try {
    options = parse(args)
  } catch (error) {
    io.stderr.write(`${/** @type {Error} */ (error).message}\n${usage}\n`)
    return 2
  }
  const { env } = io
  const [{ findHarnessRoot, harnessKey, socketPath }, { linkState, membersPath, readMarker }, { Members }] =
    await Promise.all([import('../paths.js'), import('../state.js'), import('../members.js')])
  const root = findHarnessRoot(io.cwd, env)
  const link = root === null ? 'unlinked' : linkState(root, env)
  const marker = root !== null && link === 'linked' ? readMarker(root) : null

  if (root === null || !marker) {
    /** @type {Status} */
    const status = {
      linked: false,
      broken: link === 'broken',
      owner: null,
      network: null,
      fingerprint: null,
      node: OFFLINE,
      spend: null,
      limits: null,
      peers: [],
      members: [],
      warnings: [],
    }
    const { BROKEN_LINK, NOT_LINKED } = await import('../link.js')
    const notice = status.broken ? BROKEN_LINK : NOT_LINKED
    io.stdout.write(`${options.json ? JSON.stringify(status) : notice}\n`)
    return 0
  }

  const key = harnessKey(root)
  const query = () => queryNode(socketPath(key, env))
  let current = await query()
  current = await poll(current, query, ({ node }) => node.online, options.waitOnlineMs)
  // A node that did not start will have no peers either.
  if (current.node.online) current = await poll(current, query, ({ peers }) => peers.length > 0, options.waitPeersMs)

  const registry = new Members(membersPath(key, env))
  /** @type {Member[]} */
  let members = []
  /** @type {string[]} */
  let memberLines = []
  try {
    members = registry.list()
    memberLines = members.map(({ publicKey }) => registry.label(publicKey) + since(registry.newSince(publicKey)))
  } catch {
    // An unreadable registry says nothing about the network.
  }

  const { node, peers, spend } = current
  const [{ invalidExcludes }, limiting, { displayUsd }] = await Promise.all([
    import('../responder/command.js'),
    import('../answer-limits.js'),
    import('../display.js'),
  ])
  const warnings = invalidExcludes(marker.exclude).map(
    (entry) => `exclude entry ${entry} cannot be applied; questions are being declined`,
  )
  const invalidLimits = limiting.invalidLimits(marker)
  for (const field of invalidLimits) {
    warnings.push(`${limiting.invalidLimitMessage(field)}; questions are being declined`)
  }
  // As in the marker, which is what the node reads for each question. So they are right while it is offline too.
  const limits = limiting.usableLimits(marker)
  /** @type {Status} */
  const status = {
    linked: true,
    broken: false,
    owner: marker.owner.name,
    network: marker.network,
    fingerprint: marker.fingerprint,
    node,
    spend,
    limits,
    peers,
    members,
    warnings,
  }
  if (options.json) {
    io.stdout.write(`${JSON.stringify(status)}\n`)
    return 0
  }
  const online = `online (pid ${node.pid ?? 'unknown'}, session ${node.sessionId}, since ${node.startedAt ?? 'unknown'})`
  const lines = [
    'harness-collab status',
    `  owner:   ${status.owner} [${status.fingerprint}]`,
    `  network: ${status.network}`,
    `  node:    ${node.online ? online : 'offline'}`,
    ...warnings.map((warning) => `  warning: ${warning}`),
    ...(spend ? [spendLine(spend, displayUsd, invalidLimits.includes('maxUsdPerHour'))] : []),
    ...limitsLine(limits, limiting.describeLimit),
    ...section(
      'peers online',
      peers.map((peer) => peer.label + since(peer.newSince)),
    ),
    ...section('known members', memberLines),
  ]
  io.stdout.write(`${lines.join('\n')}\n`)
  return 0
}
