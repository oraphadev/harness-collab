/** What a node does with a question: one from this machine goes to the peers, one from a peer to the responder. */
import { ASK_TIMEOUT_MS, QUESTION_MAX_CHARS } from '../config.js'
import { newQuestionId } from '../protocol.js'
import { redact } from '../redact.js'
import { ExcludeError, LimitError } from '../responder/command.js'
import { readMarker } from '../state.js'

/** @typedef {import('../mesh.js').PeerMesh} PeerMesh */
/** @typedef {(entry: { event: string, [field: string]: unknown }) => void} Log */

/** @type {Record<import('../mesh.js').Outcome['status'], string>} */
const RESULT_EVENTS = { answered: 'answer-in', declined: 'decline-in', timeout: 'timeout-in' }

/**
 * The IPC operation `ask`. The question is filtered before it goes anywhere: `redactions` counts what was removed, and
 * `shortened` says that the placeholders made it too long and it lost its end.
 * @param {{ mesh: () => PeerMesh | undefined, log: Log }} node `mesh` returns nothing while the network is loading
 * @returns {import('./ipc.js').Handler}
 */
export function createAskHandler({ mesh, log }) {
  return async ({ question, timeoutMs }) => {
    const valid =
      typeof question === 'string' &&
      question !== '' &&
      question.length <= QUESTION_MAX_CHARS &&
      typeof timeoutMs === 'number' &&
      timeoutMs > 0
    if (!valid) return { ok: false, error: 'bad_request' }
    const filtered = redact(question)
    // A placeholder may be longer than what it replaces.
    const shortened = filtered.text.length > QUESTION_MAX_CHARS
    const outgoing = filtered.text.slice(0, QUESTION_MAX_CHARS)
    const id = newQuestionId()
    log({ event: 'question-out', id, question: outgoing })
    const options = { id, timeoutMs: Math.min(timeoutMs, ASK_TIMEOUT_MS) }
    const { results } = (await mesh()?.ask(outgoing, options)) ?? { results: [] }
    for (const result of results) {
      const reason = result.status === 'declined' ? { reason: result.reason } : {}
      log({ event: RESULT_EVENTS[result.status], peer: result.label, id, ...reason })
    }
    return { ok: true, id, redactions: filtered.count, shortened, results }
  }
}

/**
 * The mesh's `onAsk` handler. The marker is read for each question, so that an edit to `exclude`, `model` or
 * `maxUsdPerHour` applies to the next one. Without a valid marker nobody knows what to exclude, so the question is
 * declined.
 * @param {{
 *   root: string,
 *   env: NodeJS.ProcessEnv,
 *   responder: import('../cli.js').Responder,
 *   spawnFn: typeof import('node:child_process').spawn,
 *   log: Log,
 * }} node
 * @returns {import('../mesh.js').AskHandler}
 */
export function createAnswerer({ root, env, responder, spawnFn, log }) {
  const currentMarker = (/** @type {string} */ id) => {
    try {
      const marker = readMarker(root)
      if (marker) return marker
      throw new Error('the marker is missing')
    } catch (error) {
      log({ event: 'marker-unreadable', id, error: String(error) })
      throw Object.assign(new Error('no valid marker'), { code: 'MARKER_UNREADABLE' })
    }
  }
  return async (peer, question, id, spentUsd) => {
    log({ event: 'question-in', peer: peer.label, id, question })
    try {
      const marker = currentMarker(id)
      const options = { root, question, askerName: peer.name, marker, spentUsd, spawnFn, env }
      const { body, meta, redactedKinds } = await responder(options)
      const { ms, usd, turns, redactions } = meta
      log({ event: 'answer-out', id, ms, usd, turns, redactions, redactedKinds })
      return { body, meta }
    } catch (error) {
      if (error instanceof ExcludeError) log({ event: 'exclude-invalid', id, entry: error.entry })
      if (error instanceof LimitError) log({ event: 'limit-invalid', id })
      // The mesh logs the failure and declines, but knows nothing about this detail.
      const { detail } = /** @type {{ detail?: unknown }} */ (error ?? {})
      if (detail) log({ event: 'responder-failed', id, detail })
      throw error
    }
  }
}
