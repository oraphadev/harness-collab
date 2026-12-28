/** The two edits to the user's own project files, each with its exact reversal. */
import { lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { runGit } from './paths.js'
import { writeFileAtomic } from './state.js'

export const ASK_RULE = 'Bash(harness-collab ask *)'
const MARKER_LINE = '.claude/harness-collab.local.json'
const SETTINGS_LINE = '.claude/settings.local.json'

export class ProjectFileError extends Error {
  name = 'ProjectFileError'
}

/** @typedef {{ permissions?: { allow?: unknown[] } }} Settings */

export const settingsPath = (/** @type {string} */ root) => join(root, '.claude', 'settings.local.json')

const isObject = (/** @type {unknown} */ value) => typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * @param {string} path
 * @param {BufferEncoding} [encoding] `latin1` keeps every byte as it was
 * @returns {string | null} null when the file is absent
 */
function readIfPresent(path, encoding = 'utf8') {
  try {
    return readFileSync(path, encoding)
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code === 'ENOENT') return null
    throw error
  }
}

const isSymlink = (/** @type {string} */ path) => lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink() ?? false

/**
 * Rewrites a file of the user's in one step: a symlink stays a symlink and an existing file keeps its mode.
 *
 * @param {string} path
 * @param {string | Buffer} data
 * @throws {ProjectFileError} for a symlink that leads nowhere, which is left as it is
 */
export function rewrite(path, data) {
  let target = path
  let mode = 0o644
  try {
    target = realpathSync(path)
    mode = statSync(target).mode & 0o777
  } catch (error) {
    // Renaming onto the link would replace it with a regular file.
    if (isSymlink(path)) throw new ProjectFileError(`${path} is a broken symbolic link`)
    if (/** @type {NodeJS.ErrnoException} */ (error).code !== 'ENOENT') throw error
  }
  writeFileAtomic(target, data, mode)
}

/**
 * @param {string} path
 * @returns {{ settings: Settings, text: string } | null} null when the file is absent
 * @throws {ProjectFileError} when the file is not something our rule can be added to
 */
function readSettings(path) {
  const text = readIfPresent(path)
  if (text === null) return null
  let settings
  try {
    settings = JSON.parse(text)
  } catch {
    throw new ProjectFileError(`${path} is not valid JSON`)
  }
  const { permissions = {} } = isObject(settings) ? settings : { permissions: null }
  if (!isObject(permissions) || !(permissions.allow === undefined || Array.isArray(permissions.allow))) {
    throw new ProjectFileError(`${path} has an unexpected structure around permissions.allow`)
  }
  return { settings, text }
}

/**
 * @param {string} path
 * @param {Settings} settings
 * @param {string} [previous] the text being replaced, whose indentation and final newline are kept
 */
function writeSettings(path, settings, previous) {
  const indent = previous?.match(/^(\t|[ ]+)/m)?.[1] ?? 2
  const end = previous === undefined || previous.endsWith('\n') ? '\n' : ''
  rewrite(path, `${JSON.stringify(settings, null, indent)}${end}`)
}

/**
 * @param {string} root
 * @returns {{ created: boolean, added: boolean }} whether the settings file did not exist before, and whether the rule
 *   was not in it yet
 * @throws {ProjectFileError}
 */
export function addAskPermission(root) {
  const path = settingsPath(root)
  const existing = readSettings(path)
  const settings = existing?.settings ?? {}
  settings.permissions ??= {}
  settings.permissions.allow ??= []
  const added = !settings.permissions.allow.includes(ASK_RULE)
  if (added) {
    settings.permissions.allow.push(ASK_RULE)
    mkdirSync(dirname(path), { recursive: true })
    writeSettings(path, settings, existing?.text)
  }
  return { created: existing === null, added }
}

/**
 * @param {string} root
 * @param {{ deleteIfCreated: boolean }} options delete the file (never a symlink) when nothing but our rule was ever in it
 */
export function removeAskPermission(root, { deleteIfCreated }) {
  const path = settingsPath(root)
  let existing
  try {
    existing = readSettings(path)
  } catch (error) {
    if (error instanceof ProjectFileError) return
    throw error
  }
  if (existing === null) return
  const { settings, text } = existing
  const { permissions } = settings
  const changed = permissions?.allow?.includes(ASK_RULE) ?? false
  if (changed && permissions?.allow) {
    permissions.allow = permissions.allow.filter((rule) => rule !== ASK_RULE)
    if (permissions.allow.length === 0) delete permissions.allow
    if (Object.keys(permissions).length === 0) delete settings.permissions
  }
  // A symlink is the user's, even when what it points to is ours to empty.
  if (deleteIfCreated && Object.keys(settings).length === 0 && !isSymlink(path)) rmSync(path)
  else if (changed) writeSettings(path, settings, text)
}

/**
 * @param {string} root
 * @param {NodeJS.ProcessEnv} env
 * @returns {string | null} `info/exclude` of the repository shared by all worktrees, or null outside git
 */
export function excludePath(root, env = process.env) {
  try {
    return join(resolve(root, runGit(root, ['rev-parse', '--git-common-dir'], env)), 'info', 'exclude')
  } catch {
    return null
  }
}

/**
 * @param {string} line with its terminator
 * @param {string} entry
 */
const isEntry = (line, entry) => line.replace(/\r?\n$/, '') === entry

/** Each line with its own terminator. */
const splitLines = (/** @type {string} */ text) => text.split(/(?<=\n)/)

/**
 * Hides the marker from git, and with `settings` also a settings file that linking created.
 *
 * @param {string} root
 * @param {NodeJS.ProcessEnv} [env] environment used to run git
 * @param {{ settings?: boolean }} [options]
 * @returns {{ added: boolean, addedSettings: boolean, addedLeadingNewline: boolean }} whether the line of each was not
 *   there yet, and whether the line before them had to be terminated first
 */
export function addExclude(root, env = process.env, { settings = false } = {}) {
  const nothing = { added: false, addedSettings: false, addedLeadingNewline: false }
  const path = excludePath(root, env)
  if (path === null) return nothing
  const text = readIfPresent(path, 'latin1') ?? ''
  const lines = splitLines(text)
  const isMissing = (/** @type {string} */ entry) => !lines.some((line) => isEntry(line, entry))
  const added = isMissing(MARKER_LINE)
  const addedSettings = settings && isMissing(SETTINGS_LINE)
  if (!added && !addedSettings) return nothing
  const separator = text === '' || text.endsWith('\n') ? '' : '\n'
  const ours = `${added ? `${MARKER_LINE}\n` : ''}${addedSettings ? `${SETTINGS_LINE}\n` : ''}`
  mkdirSync(dirname(path), { recursive: true })
  rewrite(path, Buffer.from(`${text}${separator}${ours}`, 'latin1'))
  return { added, addedSettings, addedLeadingNewline: separator !== '' }
}

/**
 * @param {string} root
 * @param {NodeJS.ProcessEnv} [env] environment used to run git
 * @param {{ marker?: boolean, settings?: boolean, dropLeadingNewline?: boolean }} [options] which lines to remove, and
 *   whether to take out the newline that adding them had to insert, unless other lines follow by now
 */
export function removeExclude(
  root,
  env = process.env,
  { marker = true, settings = false, dropLeadingNewline = false } = {},
) {
  const path = excludePath(root, env)
  if (path === null) return
  const text = readIfPresent(path, 'latin1')
  if (text === null) return
  const lines = splitLines(text)
  const isOurs = (/** @type {string} */ line) =>
    (marker && isEntry(line, MARKER_LINE)) || (settings && isEntry(line, SETTINGS_LINE))
  let next = lines.filter((line) => !isOurs(line)).join('')
  if (dropLeadingNewline && isOurs(lines.at(-1) ?? '')) next = next.replace(/\n$/, '')
  if (next !== text) rewrite(path, Buffer.from(next, 'latin1'))
}
