import { readFileSync } from 'node:fs'

export const PROTOCOL_VERSION = 1
export const INVITE_PREFIX = 'hc_'
export const SECRET_BYTES = 32
export const QUESTION_MAX_CHARS = 4000
export const ANSWER_MAX_CHARS = 6000
export const ASK_TIMEOUT_MS = 90_000
/** How much longer than the node `ask` waits, so that the node is the one to report who did not answer. */
export const ASK_MARGIN_MS = 5000
/** Text of the answers that one `ask` prints: whoever has the invite can add members, and with them answers. */
export const ASK_OUTPUT_MAX_CHARS = 24_000
/** Git runs synchronously, where no timer of ours can interrupt it. For each git command of `ask`. */
export const ASK_GIT_TIMEOUT_MS = 1000
export const RESPONDER_TIMEOUT_MS = 120_000
export const RESPONDER_CONCURRENCY = 1
export const RESPONDER_MAX_QUEUED = 3
export const RESPONDER_MAX_BUDGET_USD = 0.6
/** For all peers together, whatever they are called: identities are cheap. */
export const RESPONDER_MAX_USD_PER_HOUR = 3.0
export const RESPONDER_MODEL = 'haiku'
export const RATE_LIMIT_PER_PEER_PER_HOUR = 20
export const REFUSALS_BEFORE_DROP = 20
export const FLOOD_MAX_MESSAGES = 100
export const FLOOD_WINDOW_MS = 10_000
export const MAX_PENDING_HANDSHAKES = 16
export const TOUCH_INTERVAL_MS = 60_000
export const ANSWER_CACHE_MS = 120_000
export const ANSWER_CACHE_MAX_PER_PEER = 64
export const CONNECT_WAIT_MS = 60_000
export const HANDSHAKE_TIMEOUT_MS = 10_000
export const NEW_MEMBER_DAYS = 7
export const MEMBER_PRUNE_DAYS = 30
export const MEMBERS_MAX = 500
export const CONTEXT_MAX_CHARS = 10_000
export const CONTEXT_MAX_MEMBERS = 20
export const MAX_LINE_BYTES = 65_536
export const LOG_MAX_BYTES = 5_000_000
export const MIN_CLAUDE_VERSION = '2.1.358'

/** @type {string} */
export const VERSION = JSON.parse(
  readFileSync(new URL('../.claude-plugin/plugin.json', import.meta.url), 'utf8'),
).version
