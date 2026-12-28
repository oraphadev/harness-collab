/**
 * How `claude` is invoked to answer a remote question. This is the barrier that keeps the question from writing,
 * running or reading anything beyond the harness.
 */
import { statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export const DEFAULT_DENY = [
  '.env*',
  '*.pem',
  '*.key',
  '*.p12',
  '*credentials*',
  '*secret*',
  '.git/**',
  'node_modules/**',
  '*.sql',
  '*.dump',
]

/** An entry of the marker's `exclude` that cannot become a deny rule, so what it names would be readable. */
export class ExcludeError extends Error {
  name = 'ExcludeError'
  code = 'EXCLUDE_INVALID'

  /** @param {number} entry its position, counted from 1. The message never quotes the entry */
  constructor(entry) {
    super(`exclude entry ${entry} cannot be applied`)
    this.entry = entry
  }
}

/** A `maxUsdPerHour` in the marker that is not a limit, so nobody knows how much its owner meant to allow. */
export class LimitError extends Error {
  name = 'LimitError'
  code = 'LIMIT_INVALID'

  constructor() {
    super('maxUsdPerHour is not a number greater than 0')
  }
}

const withoutDotSlash = (/** @type {string} */ entry) => entry.replace(/^(?:\.\/+)+/, '')

/**
 * A parenthesis or a line break would end the rule early, and a final backslash would keep it from ending. The rest
 * would make a rule that matches nothing: entries are patterns relative to the harness.
 * @param {unknown} entry
 */
function isApplicable(entry) {
  if (typeof entry !== 'string' || /[()\r\n]|\\$/.test(entry) || entry !== entry.trim()) return false
  const pattern = withoutDotSlash(entry)
  // One slash at the end names a directory.
  const segments = pattern.replace(/\/$/, '').split('/')
  return pattern === pattern.trim() && !pattern.startsWith('~') && !segments.some((name) => /^\.{0,2}$/.test(name))
}

/**
 * @param {string[]} exclude the marker's extra patterns
 * @returns {number[]} the positions, counted from 1, of the entries that cannot become a deny rule
 */
export const invalidExcludes = (exclude) => exclude.flatMap((entry, i) => (isApplicable(entry) ? [] : [i + 1]))

/**
 * @param {{ exclude: string[] }} options the marker's extra patterns
 * @returns {{ disableAllHooks: true, permissions: { deny: string[] } }}
 * @throws {ExcludeError}
 */
export function buildResponderSettings({ exclude }) {
  const [invalid] = invalidExcludes(exclude)
  if (invalid !== undefined) throw new ExcludeError(invalid)
  const extra = exclude.map(withoutDotSlash)
  const deny = [...new Set([...DEFAULT_DENY, ...extra])].map((pattern) => `Read(**/${pattern})`)
  return { disableAllHooks: true, permissions: { deny } }
}

/**
 * @param {{ maxUsdPerHour?: unknown }} marker
 * @returns {number | null} null when there is no limit
 * @throws {LimitError}
 */
export function spendLimit({ maxUsdPerHour }) {
  if (maxUsdPerHour === undefined) return null
  if (typeof maxUsdPerHour !== 'number' || !Number.isFinite(maxUsdPerHour) || maxUsdPerHour <= 0) throw new LimitError()
  return maxUsdPerHour
}

/** @param {{ maxUsdPerHour?: unknown }} marker */
export function hasInvalidLimit(marker) {
  try {
    spendLimit(marker)
    return false
  } catch {
    return true
  }
}

/**
 * What one run may cost: the rest of the limit, in whole cents. Rounded down, so that it never goes past the limit,
 * but at least one cent, because `claude` needs an amount.
 * @param {{ maxUsdPerHour?: unknown }} marker
 * @param {number} spentUsd what answering has cost in the last hour
 * @returns {number | null} null when there is no limit
 * @throws {LimitError}
 */
export function remainingBudget(marker, spentUsd) {
  const limit = spendLimit(marker)
  if (limit === null) return null
  // The small addition keeps a fraction such as 57.999999 from losing a cent.
  return Math.max(Math.floor((limit - spentUsd) * 100 + 1e-6) / 100, 0.01)
}

/**
 * @param {{ prompt: string, model: string, settings: object, addDirs: string[], maxBudgetUsd: number | null }} options
 * @returns {string[]}
 */
export function buildResponderArgs({ prompt, model, settings, addDirs, maxBudgetUsd }) {
  return [
    '-p',
    prompt,
    '--model',
    model,
    '--restricted',
    '--tools',
    'Read,Grep,Glob',
    '--permission-mode',
    'dontAsk',
    '--permission-prompts',
    'none',
    '--no-session-persistence',
    '--strict-mcp-config',
    ...(maxBudgetUsd === null ? [] : ['--max-budget-usd', maxBudgetUsd.toFixed(2)]),
    '--output-format',
    'json',
    '--settings',
    JSON.stringify(settings),
    ...addDirs.flatMap((dir) => ['--add-dir', dir]),
  ]
}

/**
 * @param {string} root
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string | null} where Claude Code keeps what it remembers about `root`, when it does
 */
export function autoMemoryDir(root, env = process.env) {
  const config = env.CLAUDE_CONFIG_DIR || join(env.HOME || homedir(), '.claude')
  const dir = join(config, 'projects', root.replace(/[^A-Za-z0-9]/g, '-'), 'memory')
  try {
    return statSync(dir).isDirectory() ? dir : null
  } catch {
    // Absent or unreadable: either way there is nothing to add.
    return null
  }
}
